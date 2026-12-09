import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const ApiEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  BETTER_AUTH_URL: z.string().url().default("http://127.0.0.1:4000"),
  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  NEXUS_STORAGE_DIR: z.string().default("./data/attachments"),
  NEXUS_DELETION_LEDGER_PATH: z.string().default("./data/deletion-ledger/tombstones.jsonl"),
  TRUST_PROXY: z
    .string()
    .optional()
    .default("false")
    .transform((raw): boolean | number => {
      const normalized = raw.trim().toLowerCase();
      if (normalized === "" || normalized === "false" || normalized === "0") return false;
      if (normalized === "true") return true;
      const hops = Number.parseInt(normalized, 10);
      if (Number.isFinite(hops) && hops > 0 && hops <= 10) return hops;
      return false;
    }),
  ENABLE_API_DOCS: z
    .string()
    .optional()
    .default("false")
    .transform((v) => v.trim().toLowerCase() === "true"),
  NEXUS_PLATFORM_ADMIN_USER_IDS: z.string().optional().default(""),
  AUTH_ACCOUNT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100).default(10),
  NEXUS_MASTER_KEY: z.string().optional(),
  NEXUS_ACTIVE_KEY_VERSION: z.string().optional(),
  NEXUS_MASTER_KEYS_JSON: z.string().optional(),
  NEXUS_DELETION_LEDGER_HMAC_KEY: z.string().optional(),
  NEXUS_BACKUP_HMAC_KEY: z.string().optional(),
  NEXUS_BACKUP_HMAC_KEYS_JSON: z.string().optional(),
  NEXUS_ACTIVE_BACKUP_KEY_ID: z.string().optional(),
  NEXUS_PLATFORM_NVIDIA_API_KEY: z.string().optional(),
  NEXUS_PLATFORM_GEMINI_API_KEY: z.string().optional(),
  NEXUS_PLATFORM_GROQ_API_KEY: z.string().optional(),
  NEXUS_PLATFORM_OPENROUTER_API_KEY: z.string().optional(),
});

export type ApiEnv = z.infer<typeof ApiEnvSchema>;

export function loadRootEnvFile(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function parseApiEnv(overrides?: Partial<Record<string, string>>): ApiEnv {
  const merged = { ...process.env, ...overrides };
  const parsed = ApiEnvSchema.parse(merged);
  return {
    ...parsed,
    // Anchor relative paths to repository root so subprocess cwd differences never drift
    NEXUS_STORAGE_DIR: isAbsolute(parsed.NEXUS_STORAGE_DIR)
      ? parsed.NEXUS_STORAGE_DIR
      : resolve(REPO_ROOT, parsed.NEXUS_STORAGE_DIR),
    NEXUS_DELETION_LEDGER_PATH: isAbsolute(parsed.NEXUS_DELETION_LEDGER_PATH)
      ? parsed.NEXUS_DELETION_LEDGER_PATH
      : resolve(REPO_ROOT, parsed.NEXUS_DELETION_LEDGER_PATH),
  };
}

export function resolveAllowedWebOrigins(env: ApiEnv): string[] {
  const origins = new Set<string>([env.WEB_ORIGIN]);
  if (env.NODE_ENV !== "production") {
    try {
      const parsed = new URL(env.WEB_ORIGIN);
      const portPart = parsed.port ? `:${parsed.port}` : "";
      if (parsed.hostname === "localhost") {
        origins.add(`${parsed.protocol}//127.0.0.1${portPart}`);
      } else if (parsed.hostname === "127.0.0.1") {
        origins.add(`${parsed.protocol}//localhost${portPart}`);
      }
    } catch {
      // ignore invalid URL
    }
  }
  return [...origins];
}
