import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type DeletionEntityType = "user" | "workspace";
export type DeletionLedgerState = "purging" | "purged" | "deleted";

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
  private static readonly processQueues = new Map<string, Promise<unknown>>();

  constructor(options: { filePath: string; hmacSecret?: string | null }) {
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
    const trimmed = options.hmacSecret?.trim();
    this.hmacKey = trimmed && trimmed.length >= 16 ? deriveLedgerHmacKey(trimmed) : null;
  }

  get filePath(): string {
    return this.ledgerFilePath;
  }

  private async ensureSafeTarget(): Promise<void> {
    await fs.mkdir(this.ledgerDirPath, { recursive: true, mode: 0o700 });
    await fs.chmod(this.ledgerDirPath, 0o700).catch(() => undefined);

    const dirStat = await fs.lstat(this.ledgerDirPath);
    if (dirStat.isSymbolicLink()) {
      throw new DeletionLedgerError(
        "Deletion ledger directory must not be a symlink.",
        "LEDGER_SYMLINK_FORBIDDEN"
      );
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

  private verifyEntryIntegrity(
    entry: DeletionLedgerEntry,
    expectedSeq: number,
    expectedPrevHash: string
  ): void {
    if (entry.version !== 1 || entry.seq !== expectedSeq || entry.prevHash !== expectedPrevHash) {
      throw new DeletionLedgerError(
        `Deletion ledger chain continuity broken at seq=${expectedSeq}.`,
        "LEDGER_CHAIN_TAMPERED"
      );
    }

    const expectedEntityHash = hashDeletedEntityId(entry.entityType, entry.entityId);
    if (entry.entityIdHash !== expectedEntityHash) {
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
    if (entry.entryHash !== expectedEntryHash) {
      throw new DeletionLedgerError(
        `Deletion ledger entry hash mismatch at seq=${entry.seq}.`,
        "LEDGER_ENTRY_TAMPERED"
      );
    }

    if (this.hmacKey) {
      const expectedMac = this.signEntryHash(entry.entryHash);
      const a = Buffer.from(entry.hmac, "utf8");
      const b = Buffer.from(expectedMac, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new DeletionLedgerError(
          `Deletion ledger HMAC verification failed at seq=${entry.seq}.`,
          "LEDGER_HMAC_INVALID"
        );
      }
    }
  }

  async verifyAndReadAll(): Promise<DeletionLedgerEntry[]> {
    await this.ensureSafeTarget();

    let raw: string;
    try {
      raw = await fs.readFile(this.ledgerFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const entries: DeletionLedgerEntry[] = [];
    let expectedPrevHash = "GENESIS";

    for (let i = 0; i < lines.length; i++) {
      let parsed: DeletionLedgerEntry;
      try {
        parsed = JSON.parse(lines[i]!) as DeletionLedgerEntry;
      } catch (err) {
        throw new DeletionLedgerError(
          `Deletion ledger corrupt JSON at line ${i + 1}: ${(err as Error).message}`,
          "LEDGER_CORRUPT_JSON"
        );
      }

      this.verifyEntryIntegrity(parsed, i + 1, expectedPrevHash);
      expectedPrevHash = parsed.entryHash;
      entries.push(parsed);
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
    await this.ensureSafeTarget();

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
    return this.withFileLock(async () => {
      const entries = await this.verifyAndReadAll();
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
