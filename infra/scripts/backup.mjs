#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  createDatabaseBackup,
  loadBackupHmacKeyRingFromEnv,
} from "../../packages/db/dist/backup-restore.js";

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
  console.error("[nexus:backup] DATABASE_URL is required.");
  process.exit(1);
}

const devModeRequested = process.argv.includes("--dev-mode");
const allowUnsignedRequested = process.argv.includes("--dev-allow-unsigned");
if ((devModeRequested || allowUnsignedRequested) && process.env.NODE_ENV === "production") {
  console.error("[nexus:backup] Refusing --dev-mode / --dev-allow-unsigned when NODE_ENV=production.");
  process.exit(1);
}
const mode = devModeRequested ? "development" : "production";

const outArg = getArg("--out");
const dirArg = getArg("--dir") ?? "./backups";
const outputPath = outArg ? (isAbsolute(outArg) ? outArg : resolve(repoRoot, outArg)) : undefined;
const backupDir = isAbsolute(dirArg) ? dirArg : resolve(repoRoot, dirArg);

try {
  const backupHmacKeys = loadBackupHmacKeyRingFromEnv(process.env);
  const res = await createDatabaseBackup({
    databaseUrl: dbUrl,
    mode,
    backupHmacKeys,
    allowUnsignedInDev: mode === "development" && allowUnsignedRequested,
    backupDir,
    outputPath,
    activeKeyVersion: process.env.NEXUS_ACTIVE_KEY_VERSION ?? "1",
  });
  console.log(
    "[nexus:backup] Verified custom-format backup created:",
    JSON.stringify({
      mode,
      filePath: res.filePath,
      metaPath: res.metaPath,
      byteSize: res.metadata.byteSize,
      sha256: res.metadata.sha256,
      signatureVersion: res.metadata.signatureVersion ?? null,
      signatureKeyId: res.metadata.signatureKeyId ?? null,
      signed: Boolean(res.metadata.hmacSha256),
      database: res.metadata.database,
    })
  );
} catch (err) {
  console.error("[nexus:backup] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
