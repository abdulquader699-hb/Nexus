import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeletionLedgerError, FileDeletionLedger } from "./deletion-ledger.js";

describe("FileDeletionLedger integrity, PII absence, and tamper protection", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    dirs.length = 0;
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
        })
    ).toThrow(DeletionLedgerError);

    const ledger = new FileDeletionLedger({ filePath: ledgerPath, hmacSecret: secret });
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

    const all = await ledger.verifyAndReadAll();
    expect(all).toHaveLength(2);
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain("email");
    expect(serialized).not.toContain("password");

    // Wrong HMAC secret fails verification cleanly
    const wrongKeyLedger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: "different-secret-32bytes-minimum!",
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
