import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type DeletionEntityType = "user" | "workspace";
export type DeletionLedgerState = "purging" | "purged" | "deleted";
export type DeletionLedgerMode = "development" | "production";

export interface DeletionLedgerGenesisRecord {
  version: 1;
  kind: "ledger_genesis";
  initializedAt: string;
  prevHash: "GENESIS";
  entryHash: string;
  hmac: string;
}

export interface DeletionLedgerEntry {
  version: 1;
  seq: number;
  entityType: DeletionEntityType;
  entityId: string;
  entityIdHash: string;
  state: DeletionLedgerState;
  requestedAt: string | null;
  purgedAt: string;
  recordedAt: string;
  prevHash: string;
  entryHash: string;
  hmac: string;
}

export interface FileDeletionLedgerOptions {
  filePath: string;
  /**
   * Secret (>= 16 chars) used to derive the domain-separated ledger HMAC-SHA256 key.
   * Required in "production" mode; SHA-256-only verification is never accepted as production verification.
   */
  hmacSecret?: string | null;
  /**
   * Explicit operational mode (required at call sites; defaults fail-closed to "production" if omitted at runtime):
   * - "production": Fail-closed verification & append. Rejects missing HMAC secret, ENOENT missing file,
   *   0-byte/truncated files, "unsigned" records, corrupted JSON, or broken chains/HMACs.
   * - "development": Explicit development/test mode permitting local dev bootstrapping and optional test entries.
   */
  mode: DeletionLedgerMode;
}

export class DeletionLedgerError extends Error {
  readonly code: string;

  constructor(message: string, code = "DELETION_LEDGER_ERROR") {
    super(message);
    this.name = "DeletionLedgerError";
    this.code = code;
  }
}

export function hashDeletedEntityId(entityType: DeletionEntityType, entityId: string): string {
  return createHash("sha256").update(`${entityType}:${entityId}`, "utf8").digest("hex");
}

function deriveLedgerHmacKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("nexus:deletion-ledger:hmac:v1", "utf8").digest();
}

function computeGenesisPayloadHash(initializedAt: string): string {
  const canonical = JSON.stringify([1, "ledger_genesis", initializedAt, "GENESIS"]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function computeCanonicalPayloadHash(params: {
  version: 1;
  seq: number;
  entityType: DeletionEntityType;
  entityId: string;
  entityIdHash: string;
  state: DeletionLedgerState;
  requestedAt: string | null;
  purgedAt: string;
  recordedAt: string;
  prevHash: string;
}): string {
  const canonical = JSON.stringify([
    params.version,
    params.seq,
    params.entityType,
    params.entityId,
    params.entityIdHash,
    params.state,
    params.requestedAt,
    params.purgedAt,
    params.recordedAt,
    params.prevHash,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "utf8");
  const b = Buffer.from(bHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Independently persisted, append-only, tamper-evident deletion manifest (`D-025`).
 * Stored outside PostgreSQL (and outside apps/web/public) so restoring an older database
 * backup cannot silently resurrect explicitly deleted users or workspaces.
 *
 * Contains zero passwords, provider secrets, emails, or personal display names.
 */
export class FileDeletionLedger {
  private readonly ledgerFilePath: string;
  private readonly ledgerDirPath: string;
  private readonly hmacKey: Buffer | null;
  private readonly configuredMode: DeletionLedgerMode;
  private static readonly processQueues = new Map<string, Promise<unknown>>();

  constructor(options: FileDeletionLedgerOptions) {
    const resolved = path.resolve(options.filePath);
    const normalizedLower = resolved.replace(/\\/g, "/").toLowerCase();
    if (normalizedLower.includes("/apps/web/public")) {
      throw new DeletionLedgerError(
        "Deletion ledger path cannot be placed under apps/web/public.",
        "LEDGER_PUBLIC_PATH_FORBIDDEN"
      );
    }
    this.ledgerFilePath = resolved;
    this.ledgerDirPath = path.dirname(resolved);
    // Fail closed to "production" if a JS caller omits or spoofs mode
    this.configuredMode = options.mode === "development" ? "development" : "production";
    const trimmed = options.hmacSecret?.trim();
    this.hmacKey = trimmed && trimmed.length >= 16 ? deriveLedgerHmacKey(trimmed) : null;
  }

  get filePath(): string {
    return this.ledgerFilePath;
  }

  get mode(): DeletionLedgerMode {
    return this.configuredMode;
  }

  get hasHmacKey(): boolean {
    return this.hmacKey !== null;
  }

  private resolveEffectiveMode(overrideMode?: DeletionLedgerMode): DeletionLedgerMode {
    // Production mode can never be silently downgraded by a caller override
    if (this.configuredMode === "production" || overrideMode === "production") {
      return "production";
    }
    return "development";
  }

  private assertProductionKeyIfRequired(effectiveMode: DeletionLedgerMode): void {
    if (effectiveMode === "production" && !this.hmacKey) {
      throw new DeletionLedgerError(
        "HMAC integrity secret (>= 16 chars) is required in production deletion ledger mode.",
        "LEDGER_HMAC_KEY_REQUIRED"
      );
    }
  }

  private async ensureSafeTarget(createDirIfMissing: boolean): Promise<void> {
    if (createDirIfMissing) {
      await fs.mkdir(this.ledgerDirPath, { recursive: true, mode: 0o700 });
      await fs.chmod(this.ledgerDirPath, 0o700).catch(() => undefined);
    }

    try {
      const dirStat = await fs.lstat(this.ledgerDirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new DeletionLedgerError(
          "Deletion ledger directory must be a non-symlink directory.",
          "LEDGER_SYMLINK_FORBIDDEN"
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && !createDirIfMissing) {
        return;
      }
      throw err;
    }

    try {
      const fileStat = await fs.lstat(this.ledgerFilePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new DeletionLedgerError(
          "Deletion ledger target must be a regular non-symlink file.",
          "LEDGER_SYMLINK_FORBIDDEN"
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
  }

  private signEntryHash(entryHash: string): string {
    if (!this.hmacKey) return "unsigned";
    return createHmac("sha256", this.hmacKey).update(entryHash, "utf8").digest("hex");
  }

  private verifyHmacValue(
    entryHash: string,
    actualHmac: unknown,
    effectiveMode: DeletionLedgerMode,
    label: string
  ): void {
    if (typeof actualHmac !== "string" || actualHmac.length === 0) {
      throw new DeletionLedgerError(
        `Deletion ledger missing HMAC field at ${label}.`,
        "LEDGER_HMAC_INVALID"
      );
    }
    if (effectiveMode === "production") {
      this.assertProductionKeyIfRequired("production");
      if (actualHmac === "unsigned") {
        throw new DeletionLedgerError(
          `Unsigned deletion ledger record rejected in production mode at ${label}.`,
          "LEDGER_HMAC_INVALID"
        );
      }
    }
    if (this.hmacKey) {
      const expectedMac = this.signEntryHash(entryHash);
      if (!constantTimeHexEqual(actualHmac, expectedMac)) {
        throw new DeletionLedgerError(
          `Deletion ledger HMAC verification failed at ${label}.`,
          "LEDGER_HMAC_INVALID"
        );
      }
    }
  }

  private verifyGenesisRecord(
    record: Partial<DeletionLedgerGenesisRecord>,
    effectiveMode: DeletionLedgerMode
  ): void {
    if (
      record.version !== 1 ||
      record.kind !== "ledger_genesis" ||
      record.prevHash !== "GENESIS" ||
      typeof record.initializedAt !== "string" ||
      record.initializedAt.length === 0 ||
      typeof record.entryHash !== "string"
    ) {
      throw new DeletionLedgerError(
        "Deletion ledger genesis header is malformed or truncated.",
        "LEDGER_INVALID_ENTRY"
      );
    }
    const expectedEntryHash = computeGenesisPayloadHash(record.initializedAt);
    if (!constantTimeHexEqual(record.entryHash, expectedEntryHash)) {
      throw new DeletionLedgerError(
        "Deletion ledger genesis header hash mismatch.",
        "LEDGER_ENTRY_TAMPERED"
      );
    }
    this.verifyHmacValue(record.entryHash, record.hmac, effectiveMode, "genesis");
  }

  private verifyEntryIntegrity(
    entry: Partial<DeletionLedgerEntry>,
    expectedSeq: number,
    expectedPrevHash: string,
    effectiveMode: DeletionLedgerMode
  ): asserts entry is DeletionLedgerEntry {
    if (
      entry.version !== 1 ||
      typeof entry.seq !== "number" ||
      (entry.entityType !== "user" && entry.entityType !== "workspace") ||
      typeof entry.entityId !== "string" ||
      entry.entityId.length === 0 ||
      typeof entry.entityIdHash !== "string" ||
      entry.entityIdHash.length === 0 ||
      (entry.state !== "purging" && entry.state !== "purged" && entry.state !== "deleted") ||
      (entry.requestedAt !== null && typeof entry.requestedAt !== "string") ||
      typeof entry.purgedAt !== "string" ||
      entry.purgedAt.length === 0 ||
      typeof entry.recordedAt !== "string" ||
      entry.recordedAt.length === 0 ||
      typeof entry.prevHash !== "string" ||
      typeof entry.entryHash !== "string"
    ) {
      throw new DeletionLedgerError(
        `Deletion ledger entry at seq=${expectedSeq} is missing required fields or malformed.`,
        "LEDGER_INVALID_ENTRY"
      );
    }

    if (entry.seq !== expectedSeq || entry.prevHash !== expectedPrevHash) {
      throw new DeletionLedgerError(
        `Deletion ledger chain continuity broken at seq=${expectedSeq}.`,
        "LEDGER_CHAIN_TAMPERED"
      );
    }

    const expectedEntityHash = hashDeletedEntityId(entry.entityType, entry.entityId);
    if (!constantTimeHexEqual(entry.entityIdHash, expectedEntityHash)) {
      throw new DeletionLedgerError(
        `Deletion ledger entity hash mismatch at seq=${entry.seq}.`,
        "LEDGER_ENTITY_HASH_MISMATCH"
      );
    }

    const expectedEntryHash = computeCanonicalPayloadHash({
      version: entry.version,
      seq: entry.seq,
      entityType: entry.entityType,
      entityId: entry.entityId,
      entityIdHash: entry.entityIdHash,
      state: entry.state,
      requestedAt: entry.requestedAt,
      purgedAt: entry.purgedAt,
      recordedAt: entry.recordedAt,
      prevHash: entry.prevHash,
    });
    if (!constantTimeHexEqual(entry.entryHash, expectedEntryHash)) {
      throw new DeletionLedgerError(
        `Deletion ledger entry hash mismatch at seq=${entry.seq}.`,
        "LEDGER_ENTRY_TAMPERED"
      );
    }

    this.verifyHmacValue(entry.entryHash, entry.hmac, effectiveMode, `seq=${entry.seq}`);
  }

  /**
   * Explicitly initializes a brand-new deletion ledger with an HMAC-signed genesis record.
   * Refuses to overwrite an existing ledger file; if the file already exists, verifies its integrity.
   */
  async initializeEmpty(): Promise<{ created: boolean; filePath: string }> {
    this.assertProductionKeyIfRequired(this.configuredMode);
    return this.withFileLock(async () => {
      try {
        await fs.lstat(this.ledgerFilePath);
        await this.verifyAndReadAll({ mode: this.configuredMode });
        return { created: false, filePath: this.ledgerFilePath };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      const initializedAt = new Date().toISOString();
      const entryHash = computeGenesisPayloadHash(initializedAt);
      const genesis: DeletionLedgerGenesisRecord = {
        version: 1,
        kind: "ledger_genesis",
        initializedAt,
        prevHash: "GENESIS",
        entryHash,
        hmac: this.signEntryHash(entryHash),
      };

      const handle = await fs.open(this.ledgerFilePath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(genesis)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(this.ledgerFilePath, 0o600).catch(() => undefined);
      return { created: true, filePath: this.ledgerFilePath };
    });
  }

  async verifyAndReadAll(options?: { mode?: DeletionLedgerMode }): Promise<DeletionLedgerEntry[]> {
    const effectiveMode = this.resolveEffectiveMode(options?.mode);
    this.assertProductionKeyIfRequired(effectiveMode);
    await this.ensureSafeTarget(false);

    let raw: string;
    try {
      raw = await fs.readFile(this.ledgerFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (effectiveMode === "production") {
          throw new DeletionLedgerError(
            `Deletion ledger file not found at ${this.ledgerFilePath}; refusing to silently initialize an empty ledger in production mode.`,
            "LEDGER_MISSING"
          );
        }
        return [];
      }
      throw err;
    }

    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0) {
      if (effectiveMode === "production") {
        throw new DeletionLedgerError(
          "Deletion ledger file is empty or truncated; refusing to accept empty history without a signed genesis or entry chain.",
          "LEDGER_EMPTY_OR_TRUNCATED"
        );
      }
      return [];
    }

    const parsedRecords: Record<string, unknown>[] = [];
    for (let i = 0; i < lines.length; i++) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]!);
      } catch (err) {
        throw new DeletionLedgerError(
          `Deletion ledger corrupt JSON at line ${i + 1}: ${(err as Error).message}`,
          "LEDGER_CORRUPT_JSON"
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new DeletionLedgerError(
          `Deletion ledger invalid JSON object at line ${i + 1}.`,
          "LEDGER_INVALID_ENTRY"
        );
      }
      parsedRecords.push(parsed as Record<string, unknown>);
    }

    let startIdx = 0;
    if (parsedRecords[0]?.kind === "ledger_genesis") {
      this.verifyGenesisRecord(parsedRecords[0] as Partial<DeletionLedgerGenesisRecord>, effectiveMode);
      startIdx = 1;
    }

    const entries: DeletionLedgerEntry[] = [];
    let expectedPrevHash = "GENESIS";

    for (let i = startIdx; i < parsedRecords.length; i++) {
      const seq = entries.length + 1;
      const candidate = parsedRecords[i] as Partial<DeletionLedgerEntry>;
      this.verifyEntryIntegrity(candidate, seq, expectedPrevHash, effectiveMode);
      expectedPrevHash = candidate.entryHash;
      entries.push(candidate);
    }

    return entries;
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = FileDeletionLedger.processQueues.get(this.ledgerFilePath) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const next = new Promise<void>((res) => {
      releaseQueue = res;
    });
    FileDeletionLedger.processQueues.set(this.ledgerFilePath, next);
    await prev.catch(() => undefined);

    const lockPath = `${this.ledgerFilePath}.lock`;
    await this.ensureSafeTarget(true);

    let lockAcquired = false;
    const deadline = Date.now() + 5_000;
    try {
      while (!lockAcquired) {
        try {
          const fh = await fs.open(lockPath, "wx", 0o600);
          await fh.close();
          lockAcquired = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
          if (Date.now() > deadline) {
            throw new DeletionLedgerError(
              "Timed out acquiring deletion ledger lock.",
              "LEDGER_LOCK_TIMEOUT"
            );
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      return await fn();
    } finally {
      if (lockAcquired) {
        await fs.unlink(lockPath).catch(() => undefined);
      }
      releaseQueue();
    }
  }

  async append(input: {
    entityType: DeletionEntityType;
    entityId: string;
    state?: DeletionLedgerState;
    requestedAt?: Date | string | null;
    purgedAt?: Date | string;
  }): Promise<DeletionLedgerEntry> {
    this.assertProductionKeyIfRequired(this.configuredMode);
    return this.withFileLock(async () => {
      const entries = await this.verifyAndReadAll({ mode: this.configuredMode });
      const state = input.state ?? "deleted";

      // Idempotent if identical entity + state already persisted
      const existing = entries.find(
        (e) =>
          e.entityType === input.entityType &&
          e.entityId === input.entityId &&
          e.state === state
      );
      if (existing) {
        return existing;
      }

      const seq = entries.length + 1;
      const prevHash = entries.length > 0 ? entries[entries.length - 1]!.entryHash : "GENESIS";
      const entityIdHash = hashDeletedEntityId(input.entityType, input.entityId);
      const requestedAt =
        input.requestedAt instanceof Date
          ? input.requestedAt.toISOString()
          : (input.requestedAt ?? null);
      const purgedAt =
        input.purgedAt instanceof Date
          ? input.purgedAt.toISOString()
          : (input.purgedAt ?? new Date().toISOString());
      const recordedAt = new Date().toISOString();

      const entryHash = computeCanonicalPayloadHash({
        version: 1,
        seq,
        entityType: input.entityType,
        entityId: input.entityId,
        entityIdHash,
        state,
        requestedAt,
        purgedAt,
        recordedAt,
        prevHash,
      });
      const hmac = this.signEntryHash(entryHash);

      const entry: DeletionLedgerEntry = {
        version: 1,
        seq,
        entityType: input.entityType,
        entityId: input.entityId,
        entityIdHash,
        state,
        requestedAt,
        purgedAt,
        recordedAt,
        prevHash,
        entryHash,
        hmac,
      };

      const handle = await fs.open(this.ledgerFilePath, "a", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(entry)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(this.ledgerFilePath, 0o600).catch(() => undefined);

      return entry;
    });
  }
}
