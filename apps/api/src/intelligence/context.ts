import type { FastifyRequest } from "fastify";
import { eq, sql } from "drizzle-orm";
import { workspaceAiLimits, type NexusDatabase } from "@nexus/db";
import type { TestAdapterFixture } from "@nexus/provider-adapters";
import {
  createDefaultAdapterRegistry,
  ProviderGateway,
  type AdapterRegistry,
  type GatewayCandidateModel,
} from "@nexus/provider-gateway";
import {
  CredentialCipher,
  LocalDiskAttachmentStorage,
  loadMasterKeyRingFromEnv,
  type AttachmentStorage,
} from "@nexus/security";
import type { ApiEnv } from "../env.js";

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface SessionInfo {
  user: {
    id: string;
    name: string;
    email: string;
  };
}

export interface IntelligenceContext {
  env: ApiEnv;
  platformEnv: Record<string, string | undefined>;
  db: NexusDatabase;
  requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
  getCipher: () => CredentialCipher;
  adapters: AdapterRegistry;
  gateway: ProviderGateway;
  attachmentStorage: AttachmentStorage;
  testFixtureResolver?: (candidate: GatewayCandidateModel) => TestAdapterFixture | undefined;
  testConnectionFixtureResolver?: (credentialId: string) => TestAdapterFixture | undefined;
}

export function createIntelligenceContext(params: {
  env: ApiEnv;
  platformEnv?: Record<string, string | undefined>;
  db: NexusDatabase;
  requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
  cipher?: CredentialCipher | null;
  attachmentStorage?: AttachmentStorage;
  adapters?: AdapterRegistry;
  testFixtureResolver?: (candidate: GatewayCandidateModel) => TestAdapterFixture | undefined;
  testConnectionFixtureResolver?: (credentialId: string) => TestAdapterFixture | undefined;
}): IntelligenceContext {
  let cachedCipher: CredentialCipher | null | undefined = params.cipher;

  const getCipher = (): CredentialCipher => {
    if (cachedCipher) {
      return cachedCipher;
    }
    try {
      cachedCipher = new CredentialCipher(
        loadMasterKeyRingFromEnv({
          NEXUS_MASTER_KEY: params.env.NEXUS_MASTER_KEY ?? process.env.NEXUS_MASTER_KEY,
          NEXUS_ACTIVE_KEY_VERSION:
            params.env.NEXUS_ACTIVE_KEY_VERSION ?? process.env.NEXUS_ACTIVE_KEY_VERSION,
          NEXUS_MASTER_KEYS_JSON:
            params.env.NEXUS_MASTER_KEYS_JSON ?? process.env.NEXUS_MASTER_KEYS_JSON,
        })
      );
      return cachedCipher;
    } catch {
      throw new HttpError(
        503,
        "MASTER_KEY_UNCONFIGURED",
        "Server master encryption key is not configured for credential operations."
      );
    }
  };

  let safeCipherForGateway: CredentialCipher | null = params.cipher ?? null;
  if (safeCipherForGateway === null && params.cipher === undefined) {
    try {
      safeCipherForGateway = getCipher();
    } catch {
      safeCipherForGateway = null;
    }
  }

  const adapters = params.adapters ?? createDefaultAdapterRegistry();
  const gateway = new ProviderGateway({
    db: params.db,
    cipher: safeCipherForGateway,
    adapters,
  });

  const attachmentStorage =
    params.attachmentStorage ??
    new LocalDiskAttachmentStorage(params.env.NEXUS_STORAGE_DIR);

  const platformEnv: Record<string, string | undefined> = params.platformEnv ?? {
    NEXUS_PLATFORM_NVIDIA_API_KEY:
      params.env.NEXUS_PLATFORM_NVIDIA_API_KEY ?? process.env.NEXUS_PLATFORM_NVIDIA_API_KEY,
    NEXUS_PLATFORM_GEMINI_API_KEY:
      params.env.NEXUS_PLATFORM_GEMINI_API_KEY ?? process.env.NEXUS_PLATFORM_GEMINI_API_KEY,
    NEXUS_PLATFORM_GROQ_API_KEY:
      params.env.NEXUS_PLATFORM_GROQ_API_KEY ?? process.env.NEXUS_PLATFORM_GROQ_API_KEY,
    NEXUS_PLATFORM_OPENROUTER_API_KEY:
      params.env.NEXUS_PLATFORM_OPENROUTER_API_KEY ?? process.env.NEXUS_PLATFORM_OPENROUTER_API_KEY,
  };

  return {
    env: params.env,
    platformEnv,
    db: params.db,
    requireSession: params.requireSession,
    getCipher,
    adapters,
    gateway,
    attachmentStorage,
    testFixtureResolver: params.testFixtureResolver,
    testConnectionFixtureResolver: params.testConnectionFixtureResolver,
  };
}

/**
 * Enforces workspace_ai_limits per-user and per-workspace requests-per-minute caps
 * using indexed usage_events inside the active RLS transaction.
 */
export async function assertWithinWorkspaceRpmLimits(
  tx: Parameters<Parameters<NexusDatabase["transaction"]>[0]>[0],
  workspaceId: string,
  userId: string
): Promise<void> {
  const [limits] = await tx
    .select()
    .from(workspaceAiLimits)
    .where(eq(workspaceAiLimits.workspaceId, workspaceId))
    .limit(1);

  const maxPerUser = limits?.requestsPerUserPerMinute ?? 30;
  const maxPerWs = limits?.requestsPerWorkspacePerMinute ?? 120;

  const wsCountRes = await tx.execute(
    sql`SELECT count(*)::int AS cnt FROM usage_events WHERE workspace_id = ${workspaceId}::uuid AND created_at >= now() - interval '1 minute'`
  );
  const wsCount = Number((wsCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
  if (wsCount >= maxPerWs) {
    throw new HttpError(
      429,
      "WORKSPACE_RATE_LIMIT",
      `Workspace AI rate limit reached (${wsCount}/${maxPerWs} requests/minute).`
    );
  }

  const usrCountRes = await tx.execute(
    sql`SELECT count(*)::int AS cnt FROM usage_events WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId} AND created_at >= now() - interval '1 minute'`
  );
  const usrCount = Number((usrCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
  if (usrCount >= maxPerUser) {
    throw new HttpError(
      429,
      "USER_RATE_LIMIT",
      `User AI rate limit reached (${usrCount}/${maxPerUser} requests/minute).`
    );
  }
}

export function isPlatformManagedCredentialConfigured(
  platformEnv: Record<string, string | undefined> = process.env
): boolean {
  // Explicitly returns only a boolean availability indicator — never exposes secrets or raw keys.
  return Boolean(
    platformEnv.NEXUS_PLATFORM_NVIDIA_API_KEY ||
      platformEnv.NEXUS_PLATFORM_GEMINI_API_KEY ||
      platformEnv.NEXUS_PLATFORM_GROQ_API_KEY ||
      platformEnv.NEXUS_PLATFORM_OPENROUTER_API_KEY
  );
}

export function safeNotFoundIfMissing<T>(row: T | undefined, message = "Resource not found."): T {
  if (!row) {
    throw new HttpError(404, "NOT_FOUND", message);
  }
  return row;
}
