import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import type { AttachmentStorage, DeletionLedgerMode, FileDeletionLedger } from "@nexus/security";
import { createDbClient, createDbPool } from "./client.js";
import { runIntelligenceGarbageCollection } from "./gc.js";
import { reconcileDeletionTombstones } from "./lifecycle.js";

const SAFE_PG_IDENTIFIER_RE = /^[a-zA-Z0-9_]{1,63}$/;

export class BackupRestoreError extends Error {
  readonly code: string;

  constructor(message: string, code = "BACKUP_RESTORE_ERROR") {
    super(message);
    this.name = "BackupRestoreError";
    this.code = code;
  }
}

export interface ParsedDatabaseTarget {
  user: string;
  database: string;
  host: string;
  port: string;
}

export function parseDatabaseUrlTarget(connectionString: string): ParsedDatabaseTarget {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new BackupRestoreError("Invalid DATABASE_URL format.", "INVALID_DATABASE_URL");
  }
  const user = decodeURIComponent(parsed.username || "nexus");
  const database = parsed.pathname.replace(/^\/+/, "") || "nexus";
  if (!SAFE_PG_IDENTIFIER_RE.test(user) || !SAFE_PG_IDENTIFIER_RE.test(database)) {
    throw new BackupRestoreError(
      "Database user or name contains unsafe identifier characters.",
      "UNSAFE_DB_IDENTIFIER"
    );
  }
  return {
    user,
    database,
    host: parsed.hostname || "127.0.0.1",
    port: parsed.port || "5432",
  };
}

export function replaceDatabaseNameInUrl(connectionString: string, dbName: string): string {
  if (!SAFE_PG_IDENTIFIER_RE.test(dbName)) {
    throw new BackupRestoreError(`Unsafe target database identifier: ${dbName}`, "UNSAFE_DB_IDENTIFIER");
  }
  const parsed = new URL(connectionString);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function assertNotPublicWebPath(resolvedPath: string): void {
  const normalized = resolvedPath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/apps/web/public")) {
    throw new BackupRestoreError(
      "Backup files cannot be placed under apps/web/public.",
      "FORBIDDEN_BACKUP_PATH"
    );
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function runDockerProcess(
  args: string[],
  options: {
    stdoutFilePath?: string;
    stdinFilePath?: string;
  } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stderrChunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    child.stderr.on("data", (d: Buffer) => stderrChunks.push(d));

    let closed = false;
    let exitCode = 1;
    let outFinished = !options.stdoutFilePath;
    let settled = false;

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const maybeResolve = () => {
      if (!settled && closed && outFinished) {
        settled = true;
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
        });
      }
    };

    if (options.stdoutFilePath) {
      const outStream = createWriteStream(options.stdoutFilePath, { mode: 0o600 });
      outStream.once("finish", () => {
        outFinished = true;
        maybeResolve();
      });
      outStream.once("error", finishError);
      child.stdout.pipe(outStream);
    } else {
      child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d));
    }

    if (options.stdinFilePath) {
      const inStream = createReadStream(options.stdinFilePath);
      inStream.on("error", (err) => {
        child.kill();
        finishError(err);
      });
      child.stdin.on("error", () => undefined);
      inStream.pipe(child.stdin);
    } else {
      child.stdin.end();
    }

    child.on("error", finishError);
    child.on("close", (code) => {
      closed = true;
      exitCode = code ?? 1;
      maybeResolve();
    });
  });
}

export type BackupRestoreMode = "development" | "production";

export interface BackupHmacKeyRing {
  activeKeyId: string;
  keys: Record<string, string>;
}

export interface BackupMetadata {
  format: "pg_custom";
  database: string;
  sha256: string;
  byteSize: number;
  createdAt: string;
  activeKeyVersion: string;
  note: string;
  signatureVersion?: 1;
  signatureKeyId?: string;
  hmacSha256?: string;
}

function deriveBackupArchiveHmacKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("nexus:backup-archive:hmac:v1", "utf8").digest();
}

function computeBackupSignaturePayload(meta: {
  signatureVersion: 1;
  signatureKeyId: string;
  format: string;
  database: string;
  sha256: string;
  byteSize: number;
  createdAt: string;
  activeKeyVersion: string;
}): string {
  return JSON.stringify([
    meta.signatureVersion,
    meta.signatureKeyId,
    meta.format,
    meta.database,
    meta.sha256,
    meta.byteSize,
    meta.createdAt,
    meta.activeKeyVersion,
  ]);
}

function signBackupMetadata(meta: BackupMetadata, ring: BackupHmacKeyRing): BackupMetadata {
  const keyId = ring.activeKeyId;
  const secret = ring.keys[keyId];
  if (!secret || secret.trim().length < 16) {
    throw new BackupRestoreError(
      `Backup HMAC key "${keyId}" must be at least 16 characters.`,
      "BACKUP_HMAC_KEY_REQUIRED"
    );
  }
  const canonical = computeBackupSignaturePayload({
    signatureVersion: 1,
    signatureKeyId: keyId,
    format: meta.format,
    database: meta.database,
    sha256: meta.sha256,
    byteSize: meta.byteSize,
    createdAt: meta.createdAt,
    activeKeyVersion: meta.activeKeyVersion,
  });
  const hmacKey = deriveBackupArchiveHmacKey(secret.trim());
  const hmacSha256 = createHmac("sha256", hmacKey).update(canonical, "utf8").digest("hex");
  return {
    ...meta,
    signatureVersion: 1,
    signatureKeyId: keyId,
    hmacSha256,
  };
}

function resolveBackupHmacKeyRing(options: {
  backupHmacSecret?: string | null;
  backupHmacKeys?: BackupHmacKeyRing | null;
}): BackupHmacKeyRing | null {
  if (options.backupHmacKeys) {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.backupHmacKeys.keys)) {
      const trimmed = typeof v === "string" ? v.trim() : "";
      if (trimmed.length >= 16) cleaned[k] = trimmed;
    }
    if (Object.keys(cleaned).length > 0 && cleaned[options.backupHmacKeys.activeKeyId]) {
      return { activeKeyId: options.backupHmacKeys.activeKeyId, keys: cleaned };
    }
    return null;
  }
  const single = options.backupHmacSecret?.trim();
  if (single && single.length >= 16) {
    return { activeKeyId: "1", keys: { "1": single } };
  }
  return null;
}

export function loadBackupHmacKeyRingFromEnv(
  env: Record<string, string | undefined> = process.env
): BackupHmacKeyRing | null {
  const activeKeyId = env.NEXUS_ACTIVE_BACKUP_KEY_ID?.trim() || "1";
  const keys: Record<string, string> = {};

  if (env.NEXUS_BACKUP_HMAC_KEYS_JSON) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.NEXUS_BACKUP_HMAC_KEYS_JSON);
    } catch {
      throw new BackupRestoreError(
        "NEXUS_BACKUP_HMAC_KEYS_JSON must be valid JSON.",
        "BACKUP_HMAC_KEY_INVALID"
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BackupRestoreError(
        "NEXUS_BACKUP_HMAC_KEYS_JSON must map key IDs to secrets.",
        "BACKUP_HMAC_KEY_INVALID"
      );
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length >= 16) {
        keys[k] = v.trim();
      } else {
        throw new BackupRestoreError(
          `Backup HMAC key "${k}" in NEXUS_BACKUP_HMAC_KEYS_JSON must be >= 16 characters.`,
          "BACKUP_HMAC_KEY_INVALID"
        );
      }
    }
  }

  const single = env.NEXUS_BACKUP_HMAC_KEY?.trim();
  if (single) {
    if (single.length < 16) {
      throw new BackupRestoreError(
        "NEXUS_BACKUP_HMAC_KEY must be at least 16 characters.",
        "BACKUP_HMAC_KEY_INVALID"
      );
    }
    keys[activeKeyId] ??= single;
  }

  if (Object.keys(keys).length === 0) return null;
  if (!keys[activeKeyId]) {
    throw new BackupRestoreError(
      `Active backup HMAC key ID "${activeKeyId}" is not configured.`,
      "BACKUP_HMAC_KEY_REQUIRED"
    );
  }
  return { activeKeyId, keys };
}

export async function createDatabaseBackup(options: {
  databaseUrl: string;
  mode: BackupRestoreMode;
  backupHmacSecret?: string | null;
  backupHmacKeys?: BackupHmacKeyRing | null;
  allowUnsignedInDev?: boolean;
  backupDir?: string;
  outputPath?: string;
  containerName?: string;
  activeKeyVersion?: string;
}): Promise<{ filePath: string; metaPath: string; metadata: BackupMetadata }> {
  const effectiveMode: BackupRestoreMode = options.mode === "development" ? "development" : "production";
  const ring = resolveBackupHmacKeyRing(options);
  if (!ring && !(effectiveMode === "development" && options.allowUnsignedInDev === true)) {
    throw new BackupRestoreError(
      "Backup HMAC signing key (>= 16 chars) is required unless explicitly skipped with allowUnsignedInDev in development mode.",
      "BACKUP_HMAC_KEY_REQUIRED"
    );
  }

  const target = parseDatabaseUrlTarget(options.databaseUrl);
  const containerName = options.containerName ?? "nexus-postgres";
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseDir = path.resolve(options.backupDir ?? "./backups");
  const finalPath = path.resolve(
    options.outputPath ?? path.join(baseDir, `nexus_${target.database}_${timestamp}.dump`)
  );
  assertNotPublicWebPath(finalPath);

  const parentDir = path.dirname(finalPath);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await fs.chmod(parentDir, 0o700).catch(() => undefined);

  const parentStat = await fs.lstat(parentDir);
  if (parentStat.isSymbolicLink()) {
    throw new BackupRestoreError("Backup directory must not be a symlink.", "SYMLINK_FORBIDDEN");
  }

  const tempPath = `${finalPath}.${randomBytes(4).toString("hex")}.tmp`;

  try {
    const dumpRes = await runDockerProcess(
      [
        "exec",
        "-i",
        containerName,
        "pg_dump",
        "-U",
        target.user,
        "-d",
        target.database,
        "-Fc",
        "-Z",
        "6",
        "--no-owner",
      ],
      { stdoutFilePath: tempPath }
    );
    if (dumpRes.exitCode !== 0) {
      throw new BackupRestoreError(
        `pg_dump failed (${dumpRes.exitCode}): ${dumpRes.stderr.slice(0, 300)}`,
        "PG_DUMP_FAILED"
      );
    }

    const stat = await fs.stat(tempPath);
    if (stat.size <= 0) {
      throw new BackupRestoreError("pg_dump produced an empty archive.", "EMPTY_BACKUP");
    }

    // Verify archive table of contents using pg_restore --list before committing final path
    const listRes = await runDockerProcess(
      ["exec", "-i", containerName, "pg_restore", "--list"],
      { stdinFilePath: tempPath }
    );
    if (listRes.exitCode !== 0 || listRes.stdout.trim().length === 0) {
      throw new BackupRestoreError(
        `Backup archive integrity check (pg_restore --list) failed: ${listRes.stderr.slice(0, 300)}`,
        "ARCHIVE_VERIFICATION_FAILED"
      );
    }

    await fs.rename(tempPath, finalPath);
    await fs.chmod(finalPath, 0o600).catch(() => undefined);

    const sha256 = await computeFileSha256(finalPath);
    const unsignedMeta: BackupMetadata = {
      format: "pg_custom",
      database: target.database,
      sha256,
      byteSize: stat.size,
      createdAt: new Date().toISOString(),
      activeKeyVersion: options.activeKeyVersion ?? "1",
      note: "Encrypted provider credentials remain ciphertext in PostgreSQL dumps; plaintext provider secrets and external NEXUS_MASTER_KEY / NEXUS_BACKUP_HMAC_KEY / ledger HMAC keys require separate custody.",
    };
    const metadata = ring ? signBackupMetadata(unsignedMeta, ring) : unsignedMeta;

    const metaPath = `${finalPath}.meta.json`;
    await fs.writeFile(metaPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
    await fs.chmod(metaPath, 0o600).catch(() => undefined);

    return { filePath: finalPath, metaPath, metadata };
  } finally {
    await fs.unlink(tempPath).catch(() => undefined);
  }
}

export const REQUIRED_FORCE_RLS_TABLES = [
  "workspace_settings",
  "workspace_invitations",
  "workspace_platform_policies",
  "projects",
  "audit_events",
  "provider_credentials",
  "workspace_models",
  "workspace_model_capability_evidence",
  "provider_cooldowns",
  "model_routes",
  "model_route_fallbacks",
  "workspace_ai_limits",
  "conversations",
  "messages",
  "active_stream_slots",
  "chat_idempotency_records",
  "message_attachments",
  "usage_events",
] as const;

export interface RestoredDbVerificationReport {
  nexusAppRoleValid: boolean;
  forceRlsTablesVerified: number;
  readOnlyCatalogVerified: boolean;
  migrationsCount: number;
  rowCounts: {
    users: number;
    workspaces: number;
    projects: number;
    providerCredentials: number;
    conversations: number;
    globalModelCatalog: number;
    deletionTombstones: number;
  };
  resurrectedUsersCount: number;
  resurrectedWorkspacesCount: number;
}

export async function verifyRestoredDatabaseState(
  adminPool: Pool,
  options: {
    deletionLedger?: FileDeletionLedger | null;
    ledgerMode?: DeletionLedgerMode;
    expectedMinMigrations?: number;
  } = {}
): Promise<RestoredDbVerificationReport> {
  const minMigrations = options.expectedMinMigrations ?? 10;

  const roleRes = await adminPool.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'nexus_app' LIMIT 1");
  const roleRow = roleRes.rows[0];
  if (!roleRow || roleRow.rolsuper || roleRow.rolbypassrls) {
    throw new BackupRestoreError(
      "Restored DB nexus_app role is missing or retains superuser/bypassrls.",
      "RESTORE_ROLE_VERIFICATION_FAILED"
    );
  }

  const rlsRes = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    has_select: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
            has_table_privilege('nexus_app', c.oid, 'SELECT') AS has_select
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])`,
    [REQUIRED_FORCE_RLS_TABLES]
  );

  const rlsByName = new Map(rlsRes.rows.map((r) => [r.relname, r]));
  for (const tbl of REQUIRED_FORCE_RLS_TABLES) {
    const info = rlsByName.get(tbl);
    if (!info || !info.relrowsecurity || !info.relforcerowsecurity || !info.has_select) {
      throw new BackupRestoreError(
        `Restored DB table "${tbl}" failed FORCE ROW LEVEL SECURITY or nexus_app grant verification.`,
        "RESTORE_RLS_VERIFICATION_FAILED"
      );
    }
  }

  const catRes = await adminPool.query<{
    can_select: boolean;
    can_insert: boolean;
    can_update: boolean;
  }>(
    `SELECT
       has_table_privilege('nexus_app', 'public.global_model_catalog', 'SELECT') AS can_select,
       has_table_privilege('nexus_app', 'public.global_model_catalog', 'INSERT') AS can_insert,
       has_table_privilege('nexus_app', 'public.global_model_catalog', 'UPDATE') AS can_update`
  );
  const cat = catRes.rows[0];
  const readOnlyCatalogVerified = Boolean(cat && cat.can_select && !cat.can_insert && !cat.can_update);
  if (!readOnlyCatalogVerified) {
    throw new BackupRestoreError(
      "Restored DB global_model_catalog write protections for nexus_app are missing.",
      "RESTORE_CATALOG_PRIV_FAILED"
    );
  }

  const migRes = await adminPool.query<{ cnt: number }>(
    "SELECT count(*)::int AS cnt FROM drizzle.__drizzle_migrations"
  );
  const migrationsCount = migRes.rows[0]?.cnt ?? 0;
  if (migrationsCount < minMigrations) {
    throw new BackupRestoreError(
      `Restored DB migrations count (${migrationsCount}) is below expected minimum (${minMigrations}).`,
      "RESTORE_MIGRATIONS_INCOMPLETE"
    );
  }

  const countsRes = await adminPool.query<{
    users: number;
    workspaces: number;
    projects: number;
    provider_credentials: number;
    conversations: number;
    global_model_catalog: number;
    deletion_tombstones: number;
  }>(`SELECT
    (SELECT count(*)::int FROM "user") AS users,
    (SELECT count(*)::int FROM "workspaces") AS workspaces,
    (SELECT count(*)::int FROM "projects") AS projects,
    (SELECT count(*)::int FROM "provider_credentials") AS provider_credentials,
    (SELECT count(*)::int FROM "conversations") AS conversations,
    (SELECT count(*)::int FROM "global_model_catalog") AS global_model_catalog,
    (SELECT count(*)::int FROM "deletion_tombstones") AS deletion_tombstones
  `);
  const c = countsRes.rows[0]!;

  let resurrectedUsersCount = 0;
  let resurrectedWorkspacesCount = 0;
  if (options.deletionLedger) {
    const entries = await options.deletionLedger.verifyAndReadAll({
      mode: options.ledgerMode ?? "production",
    });
    const deadUsers = entries.filter((e) => e.entityType === "user").map((e) => e.entityId);
    const deadWorkspaces = entries.filter((e) => e.entityType === "workspace").map((e) => e.entityId);

    if (deadUsers.length > 0) {
      const uRes = await adminPool.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM "user" WHERE id = ANY($1::text[])`,
        [deadUsers]
      );
      resurrectedUsersCount = uRes.rows[0]?.cnt ?? 0;
    }
    if (deadWorkspaces.length > 0) {
      const wRes = await adminPool.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM "workspaces" WHERE id = ANY($1::uuid[])`,
        [deadWorkspaces]
      );
      resurrectedWorkspacesCount = wRes.rows[0]?.cnt ?? 0;
    }
  }

  if (resurrectedUsersCount > 0 || resurrectedWorkspacesCount > 0) {
    throw new BackupRestoreError(
      `Anti-resurrection check failed: ${resurrectedUsersCount} deleted users and ${resurrectedWorkspacesCount} deleted workspaces remain.`,
      "ANTI_RESURRECTION_VIOLATION"
    );
  }

  return {
    nexusAppRoleValid: true,
    forceRlsTablesVerified: REQUIRED_FORCE_RLS_TABLES.length,
    readOnlyCatalogVerified,
    migrationsCount,
    rowCounts: {
      users: c.users,
      workspaces: c.workspaces,
      projects: c.projects,
      providerCredentials: c.provider_credentials,
      conversations: c.conversations,
      globalModelCatalog: c.global_model_catalog,
      deletionTombstones: c.deletion_tombstones,
    },
    resurrectedUsersCount,
    resurrectedWorkspacesCount,
  };
}

export interface RestoreVerificationSummary {
  restoredDatabase: string;
  isStagingDatabase: boolean;
  reconciled: {
    verifiedLedgerEntries: number;
    workspacesRePurged: number;
    usersRePurged: number;
    blobsEnqueued: number;
  };
  gcBlobsDeleted: number;
  verification: RestoredDbVerificationReport;
  stagingDropped: boolean;
}

export async function restoreAndVerifyBackup(options: {
  databaseUrl: string;
  backupFilePath: string;
  deletionLedger: FileDeletionLedger;
  mode: BackupRestoreMode;
  backupHmacSecret?: string | null;
  backupHmacKeys?: BackupHmacKeyRing | null;
  allowUnsignedInDev?: boolean;
  attachmentStorage?: AttachmentStorage | null;
  targetDb?: string;
  allowOverwriteLive?: boolean;
  keepStaging?: boolean;
  containerName?: string;
  expectedMinMigrations?: number;
  /** Test-only hook to verify interrupted restore cleanup without corrupting live DB. */
  simulateInterruptAfterRestore?: boolean;
  onVerifiedBeforeCleanup?: (ctx: { restoredPool: Pool; targetDb: string }) => Promise<void>;
}): Promise<RestoreVerificationSummary> {
  const effectiveMode: BackupRestoreMode = options.mode === "development" ? "development" : "production";
  const ring = resolveBackupHmacKeyRing(options);
  const allowUnsigned = effectiveMode === "development" && options.allowUnsignedInDev === true;

  if (!ring && !allowUnsigned) {
    throw new BackupRestoreError(
      "Backup HMAC verification key (>= 16 chars) is required in production restore mode.",
      "BACKUP_HMAC_KEY_REQUIRED"
    );
  }

  const source = parseDatabaseUrlTarget(options.databaseUrl);
  const containerName = options.containerName ?? "nexus-postgres";
  const resolvedBackup = path.resolve(options.backupFilePath);
  assertNotPublicWebPath(resolvedBackup);

  const stat = await fs.lstat(resolvedBackup).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
    throw new BackupRestoreError(
      "Backup file does not exist or is invalid/empty.",
      "INVALID_BACKUP_FILE"
    );
  }

  const metaPath = `${resolvedBackup}.meta.json`;
  const metaRaw = await fs.readFile(metaPath, "utf8").catch(() => null);
  if (!metaRaw && !allowUnsigned) {
    throw new BackupRestoreError(
      "Backup metadata sidecar (.meta.json) is missing; refusing restore.",
      "BACKUP_METADATA_MISSING"
    );
  }

  if (metaRaw) {
    let meta: Partial<BackupMetadata>;
    try {
      meta = JSON.parse(metaRaw) as Partial<BackupMetadata>;
    } catch {
      throw new BackupRestoreError(
        "Backup metadata sidecar (.meta.json) contains invalid JSON.",
        "BACKUP_METADATA_CORRUPT"
      );
    }

    const actualSha = await computeFileSha256(resolvedBackup);
    if (!meta.sha256 || meta.sha256 !== actualSha || meta.byteSize !== stat.size) {
      throw new BackupRestoreError(
        "Backup SHA-256 or byteSize verification failed; refusing restore.",
        "BACKUP_CHECKSUM_MISMATCH"
      );
    }

    if (!allowUnsigned || meta.hmacSha256) {
      if (!ring) {
        throw new BackupRestoreError(
          "Backup HMAC verification key is unavailable.",
          "BACKUP_HMAC_KEY_REQUIRED"
        );
      }
      if (
        meta.signatureVersion !== 1 ||
        typeof meta.signatureKeyId !== "string" ||
        typeof meta.hmacSha256 !== "string" ||
        meta.hmacSha256.length === 0
      ) {
        throw new BackupRestoreError(
          "Backup HMAC signature missing in .meta.json; unkeyed metadata is rejected.",
          "BACKUP_SIGNATURE_MISSING"
        );
      }
      const verifySecret = ring.keys[meta.signatureKeyId];
      if (!verifySecret) {
        throw new BackupRestoreError(
          `Backup signature key ID "${meta.signatureKeyId}" is missing from configured key ring.`,
          "BACKUP_SIGNATURE_KEY_UNKNOWN"
        );
      }
      const canonical = computeBackupSignaturePayload({
        signatureVersion: 1,
        signatureKeyId: meta.signatureKeyId,
        format: String(meta.format ?? ""),
        database: String(meta.database ?? ""),
        sha256: meta.sha256,
        byteSize: meta.byteSize,
        createdAt: String(meta.createdAt ?? ""),
        activeKeyVersion: String(meta.activeKeyVersion ?? ""),
      });
      const expectedHmac = createHmac("sha256", deriveBackupArchiveHmacKey(verifySecret))
        .update(canonical, "utf8")
        .digest("hex");
      const a = Buffer.from(meta.hmacSha256, "utf8");
      const b = Buffer.from(expectedHmac, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new BackupRestoreError(
          "Backup HMAC signature verification failed; dump and/or metadata may have been tampered.",
          "BACKUP_SIGNATURE_INVALID"
        );
      }
    }
  }

  // Verify external durable deletion ledger integrity strictly BEFORE touching PostgreSQL
  await options.deletionLedger.verifyAndReadAll({ mode: effectiveMode });

  const defaultStaging = `nexus_restore_verify_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const targetDb = options.targetDb ?? defaultStaging;
  if (!SAFE_PG_IDENTIFIER_RE.test(targetDb) || targetDb === "postgres") {
    throw new BackupRestoreError(`Refusing unsafe restore target DB: ${targetDb}`, "UNSAFE_TARGET_DB");
  }

  const isStagingDatabase = targetDb !== source.database;
  if (!isStagingDatabase && !options.allowOverwriteLive) {
    throw new BackupRestoreError(
      "Refusing to overwrite live database during staging verification without allowOverwriteLive.",
      "LIVE_OVERWRITE_FORBIDDEN"
    );
  }

  const adminControlPool = createDbPool(replaceDatabaseNameInUrl(options.databaseUrl, "postgres"), {
    max: 2,
  });
  adminControlPool.on("error", () => undefined);

  let createdTargetDb = false;
  let restoredPool: Pool | null = null;
  let stagingDropped = false;

  try {
    if (isStagingDatabase) {
      await adminControlPool.query(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE)`);
      await adminControlPool.query(`CREATE DATABASE "${targetDb}" OWNER "${source.user}"`);
      createdTargetDb = true;
    }

    const restoreRes = await runDockerProcess(
      [
        "exec",
        "-i",
        containerName,
        "pg_restore",
        "-U",
        source.user,
        "-d",
        targetDb,
        "--no-owner",
        "--exit-on-error",
      ],
      { stdinFilePath: resolvedBackup }
    );
    if (restoreRes.exitCode !== 0) {
      throw new BackupRestoreError(
        `pg_restore failed (${restoreRes.exitCode}): ${restoreRes.stderr.slice(0, 400)}`,
        "PG_RESTORE_FAILED"
      );
    }

    if (options.simulateInterruptAfterRestore) {
      throw new BackupRestoreError("Simulated restore interruption.", "RESTORE_INTERRUPTED");
    }

    const targetUrl = replaceDatabaseNameInUrl(options.databaseUrl, targetDb);
    restoredPool = createDbPool(targetUrl, { max: 4 });
    restoredPool.on("error", () => undefined);
    const restoredDb = createDbClient(restoredPool);

    // Reconcile durable deletion ledger tombstones BEFORE verification/exposure
    const reconciled = await reconcileDeletionTombstones(restoredDb, {
      deletionLedger: options.deletionLedger,
      ledgerMode: effectiveMode,
    });

    let gcBlobsDeleted = 0;
    if (options.attachmentStorage) {
      const gcRes = await runIntelligenceGarbageCollection(
        restoredPool,
        restoredDb,
        options.attachmentStorage,
        { deletionLedger: options.deletionLedger, ledgerMode: effectiveMode }
      );
      gcBlobsDeleted = gcRes.blobsDeleted;
    }

    const verification = await verifyRestoredDatabaseState(restoredPool, {
      deletionLedger: options.deletionLedger,
      ledgerMode: effectiveMode,
      expectedMinMigrations: options.expectedMinMigrations,
    });

    if (options.onVerifiedBeforeCleanup) {
      await options.onVerifiedBeforeCleanup({ restoredPool, targetDb });
    }

    if (createdTargetDb && !options.keepStaging) {
      await restoredPool.end();
      restoredPool = null;
      await adminControlPool
        .query(`DROP DATABASE IF EXISTS "${targetDb}"`)
        .catch(() =>
          adminControlPool.query(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE)`)
        );
      stagingDropped = true;
    }

    return {
      restoredDatabase: targetDb,
      isStagingDatabase,
      reconciled,
      gcBlobsDeleted,
      verification,
      stagingDropped,
    };
  } catch (err) {
    if (restoredPool) {
      await restoredPool.end().catch(() => undefined);
      restoredPool = null;
    }
    if (createdTargetDb) {
      await adminControlPool
        .query(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE)`)
        .catch(() => undefined);
    }
    throw err;
  } finally {
    if (restoredPool) {
      await restoredPool.end().catch(() => undefined);
    }
    await adminControlPool.end().catch(() => undefined);
  }
}
