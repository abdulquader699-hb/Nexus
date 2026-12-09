#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  loadBackupHmacKeyRingFromEnv,
  restoreAndVerifyBackup,
} from "../../packages/db/dist/backup-restore.js";
import { FileDeletionLedger, LocalDiskAttachmentStorage } from "../../packages/security/dist/index.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const envFile = resolve(repoRoot, ".env");

function loadDotEnv() {
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

loadDotEnv();
const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("[nexus:restore] DATABASE_URL is required.");
  process.exit(1);
}

const devModeRequested = process.argv.includes("--dev-mode");
const allowUnsignedRequested = process.argv.includes("--dev-allow-unsigned");
if ((devModeRequested || allowUnsignedRequested) && process.env.NODE_ENV === "production") {
  console.error("[nexus:restore] Refusing --dev-mode / --dev-allow-unsigned when NODE_ENV=production.");
  process.exit(1);
}
const mode = devModeRequested ? "development" : "production";

const fileArg =
  getArg("--file") ??
  process.argv.slice(2).find((a) => !a.startsWith("-"));
if (!fileArg) {
  console.error(
    "[nexus:restore] Usage: pnpm db:restore -- --file <path/to/backup.dump> [--target-db <name>] [--keep-staging] [--force-live] [--dev-mode [--dev-allow-unsigned]]"
  );
  process.exit(1);
}

const resolvedFile = isAbsolute(fileArg) ? fileArg : resolve(repoRoot, fileArg);
const rawStorage = process.env.NEXUS_STORAGE_DIR ?? "./data/attachments";
const storageDir = isAbsolute(rawStorage) ? rawStorage : resolve(repoRoot, rawStorage);
const rawLedger = process.env.NEXUS_DELETION_LEDGER_PATH ?? "./data/deletion-ledger/tombstones.jsonl";
const ledgerPath = isAbsolute(rawLedger) ? rawLedger : resolve(repoRoot, rawLedger);

const ledgerHmacSecret =
  process.env.NEXUS_DELETION_LEDGER_HMAC_KEY ?? process.env.NEXUS_MASTER_KEY ?? null;

const ledger = new FileDeletionLedger({
  filePath: ledgerPath,
  hmacSecret: ledgerHmacSecret,
  mode,
});
const storage = new LocalDiskAttachmentStorage(storageDir);

const abortHandler = () => {
  console.error("[nexus:restore] Restore interrupted by signal; exiting non-zero.");
  process.exit(130);
};
process.once("SIGINT", abortHandler);
process.once("SIGTERM", abortHandler);

try {
  const backupHmacKeys = loadBackupHmacKeyRingFromEnv(process.env);
  const summary = await restoreAndVerifyBackup({
    databaseUrl: dbUrl,
    backupFilePath: resolvedFile,
    deletionLedger: ledger,
    mode,
    backupHmacKeys,
    allowUnsignedInDev: mode === "development" && allowUnsignedRequested,
    attachmentStorage: storage,
    targetDb: getArg("--target-db"),
    keepStaging: process.argv.includes("--keep-staging"),
    allowOverwriteLive: process.argv.includes("--force-live"),
  });
  console.log(
    "[nexus:restore] Staging restore & anti-resurrection verified:",
    JSON.stringify({ mode, ...summary })
  );
} catch (err) {
  console.error("[nexus:restore] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
