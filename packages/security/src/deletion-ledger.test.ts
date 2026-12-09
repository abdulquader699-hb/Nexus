import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeletionLedgerError, FileDeletionLedger } from "./deletion-ledger.js";

describe("FileDeletionLedger integrity, explicit operational modes, PII absence, and fail-closed verification", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    dirs.length = 0;
  });

  it("enforces fail-closed production mode (missing file, missing key, zero-byte truncation, unsigned records) while supporting explicit bootstrap", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-ledger-modes-"));
    dirs.push(tmpDir);
    const ledgerPath = path.join(tmpDir, "prod-tombstones.jsonl");
    const secret = "test-master-secret-32bytes-min-1234";

    // Missing HMAC key in production mode fails closed
    const missingKeyLedger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: null,
      mode: "production",
    });
    await expect(missingKeyLedger.verifyAndReadAll()).rejects.toMatchObject({
      code: "LEDGER_HMAC_KEY_REQUIRED",
    });
    await expect(missingKeyLedger.initializeEmpty()).rejects.toMatchObject({
      code: "LEDGER_HMAC_KEY_REQUIRED",
    });

    // Production mode fails closed on ENOENT (never silently synthesizes an empty ledger)
    const prodLedger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: secret,
      mode: "production",
    });
    await expect(prodLedger.verifyAndReadAll()).rejects.toMatchObject({
      code: "LEDGER_MISSING",
    });
    await expect(
      prodLedger.append({ entityType: "user", entityId: "u-1", state: "purged" })
    ).rejects.toMatchObject({ code: "LEDGER_MISSING" });

    // Explicit bootstrap creates a signed genesis header cleanly
    const initRes = await prodLedger.initializeEmpty();
    expect(initRes.created).toBe(true);
    const initialEntries = await prodLedger.verifyAndReadAll();
    expect(initialEntries).toEqual([]);

    // Idempotent second initializeEmpty preserves existing file without overwriting
    const initAgain = await prodLedger.initializeEmpty();
    expect(initAgain.created).toBe(false);

    // Appending after explicit initialization succeeds
    await prodLedger.append({ entityType: "user", entityId: "u-1", state: "purged" });
    expect(await prodLedger.verifyAndReadAll()).toHaveLength(1);

    // Truncating to 0 bytes fails closed in production mode
    await fs.writeFile(ledgerPath, "", "utf8");
    await expect(prodLedger.verifyAndReadAll()).rejects.toMatchObject({
      code: "LEDGER_EMPTY_OR_TRUNCATED",
    });

    // Development-mode unsigned entries MUST fail closed under production verification
    const devUnsignedPath = path.join(tmpDir, "dev-unsigned.jsonl");
    const devUnsigned = new FileDeletionLedger({
      filePath: devUnsignedPath,
      hmacSecret: null,
      mode: "development",
    });
    await devUnsigned.initializeEmpty();
    await devUnsigned.append({ entityType: "user", entityId: "u-dev", state: "purged" });
    expect(await devUnsigned.verifyAndReadAll()).toHaveLength(1);

    // Attempting production verification on a dev-mode unsigned file fails closed
    await expect(devUnsigned.verifyAndReadAll({ mode: "production" })).rejects.toMatchObject({
      code: "LEDGER_HMAC_KEY_REQUIRED",
    });
    const keyedProdVerifier = new FileDeletionLedger({
      filePath: devUnsignedPath,
      hmacSecret: secret,
      mode: "production",
    });
    await expect(keyedProdVerifier.verifyAndReadAll()).rejects.toMatchObject({
      code: "LEDGER_HMAC_INVALID",
    });
  });

  it("appends chained HMAC-signed tombstones cleanly without PII, rejects tampering, and blocks public dir", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-ledger-"));
    dirs.push(tmpDir);
    const ledgerPath = path.join(tmpDir, "tombstones.jsonl");
    const secret = "test-master-secret-32bytes-min-1234";

    expect(
      () =>
        new FileDeletionLedger({
          filePath: path.join(tmpDir, "apps", "web", "public", "tombstones.jsonl"),
          hmacSecret: secret,
          mode: "production",
        })
    ).toThrow(DeletionLedgerError);

    const ledger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: secret,
      mode: "development",
    });
    await ledger.initializeEmpty();

    const e1 = await ledger.append({
      entityType: "user",
      entityId: "user-abc-123",
      state: "purged",
    });
    const e2 = await ledger.append({
      entityType: "workspace",
      entityId: "11111111-1111-4111-8111-111111111111",
      state: "deleted",
    });

    // Idempotent duplicate append returns existing entry
    const dup = await ledger.append({
      entityType: "workspace",
      entityId: "11111111-1111-4111-8111-111111111111",
      state: "deleted",
    });
    expect(dup.seq).toBe(2);
    expect(e2.prevHash).toBe(e1.entryHash);

    const all = await ledger.verifyAndReadAll({ mode: "production" });
    expect(all).toHaveLength(2);
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain("email");
    expect(serialized).not.toContain("password");

    // Wrong HMAC secret fails verification cleanly
    const wrongKeyLedger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: "different-secret-32bytes-minimum!",
      mode: "production",
    });
    await expect(wrongKeyLedger.verifyAndReadAll()).rejects.toMatchObject({
      code: "LEDGER_HMAC_INVALID",
    });

    // Mutating any byte in the file fails verification cleanly
    const content = await fs.readFile(ledgerPath, "utf8");
    const tampered = content.replace("user-abc-123", "user-abc-999");
    await fs.writeFile(ledgerPath, tampered, "utf8");
    await expect(ledger.verifyAndReadAll()).rejects.toThrow(DeletionLedgerError);
  });
});
