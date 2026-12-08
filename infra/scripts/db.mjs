#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "../..");
const composeFile = resolve(rootDir, "infra/docker-compose.yml");
const envFile = resolve(rootDir, ".env");

function loadDotEnv() {
  if (!existsSync(envFile)) return;
  const content = readFileSync(envFile, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function runDocker(args) {
  const result = spawnSync("docker", ["compose", "-f", composeFile, ...args], {
    stdio: "inherit",
    cwd: rootDir,
    env: process.env,
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      console.error(
        "[nexus:db] Docker CLI not found on PATH. Install WSL2 + Docker Desktop (see docs/DECISIONS.md D-002) and start Docker Desktop before running db:up."
      );
      process.exit(1);
    }
    throw result.error;
  }
  return result.status ?? 1;
}

loadDotEnv();
const action = process.argv[2] ?? "health";

if (action === "up") {
  const code = runDocker(["up", "-d", "--wait", "postgres"]);
  process.exit(code);
} else if (action === "down") {
  const code = runDocker(["stop", "postgres"]);
  process.exit(code);
} else if (action === "health") {
  const user = process.env.POSTGRES_USER || "nexus";
  const db = process.env.POSTGRES_DB || "nexus";
  const code = runDocker(["exec", "-T", "postgres", "pg_isready", "-U", user, "-d", db]);
  if (code === 0) {
    console.log("[nexus:db] PostgreSQL + pgvector container is healthy.");
  }
  process.exit(code);
} else {
  console.error(`Unknown db action: ${action}. Expected: up | down | health`);
  process.exit(1);
}
