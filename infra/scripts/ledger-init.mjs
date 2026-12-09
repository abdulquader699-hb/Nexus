#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { FileDeletionLedger } from "../../packages/security/dist/index.js";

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

loadDotEnv();
const devModeRequested = process.argv.includes("--dev-mode");
if (devModeRequested && process.env.NODE_ENV === "production") {
  console.error("[nexus:ledger:init] Refusing --dev-mode when NODE_ENV=production.");
  process.exit(1);
}
const mode = devModeRequested ? "development" : "production";

const rawLedger = process.env.NEXUS_DELETION_LEDGER_PATH ?? "./data/deletion-ledger/tombstones.jsonl";
const ledgerPath = isAbsolute(rawLedger) ? rawLedger : resolve(repoRoot, rawLedger);
const hmacSecret =
  process.env.NEXUS_DELETION_LEDGER_HMAC_KEY ??
  process.env.NEXUS_MASTER_KEY ??
  (mode === "development" ? process.env.BETTER_AUTH_SECRET : null) ??
  null;

try {
  const ledger = new FileDeletionLedger({
    filePath: ledgerPath,
    hmacSecret,
    mode,
  });
  const res = await ledger.initializeEmpty();
  console.log(
    "[nexus:ledger:init] Deletion ledger ready:",
    JSON.stringify({ mode, created: res.created, filePath: res.filePath, hmacProtected: ledger.hasHmacKey })
  );
} catch (err) {
  console.error("[nexus:ledger:init] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
