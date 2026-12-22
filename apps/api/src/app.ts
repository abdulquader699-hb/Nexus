import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import websocket from "@fastify/websocket";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { z } from "zod";
import {
  auditEvents,
  createWorkspaceWithDefaults,
  LifecycleError,
  projects,
  runIntelligenceGarbageCollection,
  StreamConcurrencyLimitError,
  TenantAuthorizationError,
  user,
  withWorkspaceScope,
  workspaceMembers,
  workspaces,
  workspaceSettings,
  type NexusDatabase,
} from "@nexus/db";
import { isAccentAllowedForTheme } from "@nexus/design-tokens";
import type { TestAdapterFixture } from "@nexus/provider-adapters";
import {
  type AdapterRegistry,
  type GatewayCandidateModel,
  GatewayError,
  GatewayIdempotencyConflictError,
  GatewayIdempotencyFailedError,
  GatewayIdempotencyInProgressError,
} from "@nexus/provider-gateway";
import {
  type AttachmentStorage,
  AttachmentValidationError,
  type CredentialCipher,
  DeletionLedgerError,
  FileDeletionLedger,
  LOG_REDACT_PATHS,
  redactSensitiveObject,
  slugifyIdentifier,
  SsrfValidationError,
} from "@nexus/security";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  CreateWorkspaceSchema,
  HealthResponseSchema,
  ProjectSchema,
  UpdateProjectSchema,
  UpdateWorkspaceSchema,
  UpdateWorkspaceSettingsSchema,
  WorkspaceSchema,
  WorkspaceSettingsSchema,
} from "@nexus/shared-types";
import { createAuth } from "./auth.js";
import { resolveAllowedWebOrigins, type ApiEnv } from "./env.js";
import { registerAttachmentRoutes } from "./intelligence/attachments-routes.js";
import { createIntelligenceContext, HttpError } from "./intelligence/context.js";
import { registerConversationAndUsageRoutes } from "./intelligence/conversations-routes.js";
import { registerCredentialRoutes } from "./intelligence/credentials-routes.js";
import { registerModelsAndRoutingRoutes } from "./intelligence/models-routes.js";
import { registerLifecycleRoutes } from "./lifecycle-routes.js";
import { registerMembershipRoutes } from "./membership-routes.js";
import { CompanionHub } from "./companion-hub.js";
import { registerCompanionRoutes } from "./companion-routes.js";
import { registerDevelopmentRoutes } from "./development-routes.js";
import {
  DevelopmentWsSessionRegistry,
  registerDevelopmentWebSocket,
  terminateUserTerminalSessionsInWorkspace,
} from "./development-ws.js";
import { DevelopmentWsTicketStore } from "./development-ws-tickets.js";
import {
  assertPlatformAdminAndAudit,
  isPlatformAdminAuthorized,
  parsePlatformAdminAllowlist,
} from "./platform-admin.js";
import { registerPlatformPolicyRoutes } from "./platform-policy-routes.js";

export interface BuildAppOptions {
  env: ApiEnv;
  platformEnv?: Record<string, string | undefined>;
  db: NexusDatabase;
  pool: Pool;
  cipher?: CredentialCipher | null;
  attachmentStorage?: AttachmentStorage;
  deletionLedger?: FileDeletionLedger;
  adapters?: AdapterRegistry;
  testFixtureResolver?: (candidate: GatewayCandidateModel) => TestAdapterFixture | undefined;
  testConnectionFixtureResolver?: (credentialId: string) => TestAdapterFixture | undefined;
  /** Periodic GC sweeper for temporary chat expiry and queued blob purges (enabled by default in runtime server). */
  enableBackgroundGc?: boolean;
  gcIntervalMs?: number;
}

function toWebHeaders(rawHeaders: FastifyRequest["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export async function buildApp({
  env,
  platformEnv,
  db,
  pool,
  cipher,
  attachmentStorage,
  deletionLedger: providedLedger,
  adapters,
  testFixtureResolver,
  testConnectionFixtureResolver,
  enableBackgroundGc = false,
  gcIntervalMs = 5 * 60_000,
}: BuildAppOptions): Promise<FastifyInstance> {
  const ledgerMode = env.NODE_ENV === "production" ? "production" : "development";
  const deletionLedger =
    providedLedger ??
    new FileDeletionLedger({
      filePath: env.NEXUS_DELETION_LEDGER_PATH,
      hmacSecret:
        env.NEXUS_DELETION_LEDGER_HMAC_KEY ||
        env.NEXUS_MASTER_KEY ||
        (ledgerMode === "development" ? env.BETTER_AUTH_SECRET : undefined),
      mode: ledgerMode,
    });
  const platformAdminAllowlist = parsePlatformAdminAllowlist(env.NEXUS_PLATFORM_ADMIN_USER_IDS);
  const allowedOriginSet = new Set(resolveAllowedWebOrigins(env));

  // Bounded account-keyed auth rate limiter (prevents credential stuffing across rotating IPs)
  const accountAuthWindows = new Map<string, { count: number; resetAt: number }>();
  const consumeAccountAuthAttempt = (normalizedEmail: string): { allowed: boolean; retryAfterSeconds: number } => {
    const nowMs = Date.now();
    const key = createHash("sha256").update(normalizedEmail).digest("hex");
    const existing = accountAuthWindows.get(key);
    if (!existing || existing.resetAt <= nowMs) {
      if (accountAuthWindows.size > 5000) {
        for (const [k, v] of accountAuthWindows.entries()) {
          if (v.resetAt <= nowMs) accountAuthWindows.delete(k);
        }
      }
      accountAuthWindows.set(key, { count: 1, resetAt: nowMs + 60_000 });
      return { allowed: true, retryAfterSeconds: 60 };
    }
    existing.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
    return {
      allowed: existing.count <= env.AUTH_ACCOUNT_RATE_LIMIT_MAX,
      retryAfterSeconds,
    };
  };

  const resolvedTrustProxy: boolean | ((_address: string, hop: number) => boolean) =
    typeof env.TRUST_PROXY === "number"
      ? (_address, hop) => hop < Number(env.TRUST_PROXY)
      : env.TRUST_PROXY;

  const app = Fastify({
    trustProxy: resolvedTrustProxy,
    logger: {
      level: env.LOG_LEVEL,
      redact: {
        paths: LOG_REDACT_PATHS,
        censor: "[REDACTED]",
      },
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  await app.register(cors, {
    origin: [...allowedOriginSet],
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-NEXUS-CSRF"],
  });

  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
  });

  await app.register(websocket, {
    options: { maxPayload: 2 * 1024 * 1024 },
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "NEXUS Platform API",
        version: "0.2.0",
        description:
          "Multi-tenant API for NEXUS (Phase 1 Core + Phase 2 Stage 4 Intelligence Engine Routes)",
      },
      servers: [{ url: env.BETTER_AUTH_URL }],
      tags: [
        { name: "Intelligence - Credentials", description: "AES-256-GCM encrypted provider credentials (never returns secrets)" },
        { name: "Intelligence - Providers & Models", description: "Global model catalog, workspace model sync, and explicit capability probing" },
        { name: "Intelligence - Routing & Limits", description: "Routing modes, fallback chains, explainability, and AI rate/concurrency limits" },
        { name: "Intelligence - Conversations", description: "Private conversations, branching, completions, and SSE streaming" },
        { name: "Intelligence - Attachments", description: "Authenticated AttachmentStorage uploads and downloads" },
        { name: "Intelligence - Usage & Accounting", description: "Tenant-isolated usage events and verified cost accounting" },
        { name: "Development Studio", description: "Workspace-scoped workstation file, structured execution and interactive terminal plane (Stage 3.2 Increment 1)" },
        { name: "Companion", description: "Outbound Ed25519 workstation Companion pairing, device registry and project-local bindings" },
      ],
      components: {
        examples: {
          SuccessCompletion: {
            summary: "Completed assistant turn",
            value: {
              requestId: "req-123",
              idempotencyReused: false,
              providerKey: "nvidia",
              externalModelId: "nvidia/llama-3.1-nemotron-70b-instruct",
              routeReason: "mode=auto; task=general; selected=nvidia:nvidia/llama-3.1-nemotron-70b-instruct",
              content: "Hello from NEXUS.",
              usage: {
                promptTokens: 12,
                completionTokens: 8,
                totalTokens: 20,
                usageSource: "provider_reported",
                costStatus: "unknown",
                estimatedCostUsd: null,
                pricingEvidence: null,
              },
              latencyMs: 142,
            },
          },
          ValidationError: {
            summary: "Zod schema validation failure (400)",
            value: {
              error: {
                code: "VALIDATION_ERROR",
                message: "Request validation failed",
                requestId: "req-124",
              },
            },
          },
          AuthenticationError: {
            summary: "Unauthenticated request (401)",
            value: {
              error: {
                code: "UNAUTHORIZED",
                message: "Authentication required.",
                requestId: "req-125",
              },
            },
          },
          AuthorizationError: {
            summary: "Workspace role or private conversation denied (403)",
            value: {
              error: {
                code: "INSUFFICIENT_ROLE",
                message: "Only workspace owner/admin may manage or share workspace credentials.",
                requestId: "req-126",
              },
            },
          },
          RateLimitError: {
            summary: "Rate limit or active stream concurrency cap exceeded (429)",
            value: {
              error: {
                code: "STREAM_CONCURRENCY_LIMIT",
                message: "Workspace concurrent stream limit reached (5/5).",
                requestId: "req-127",
              },
            },
          },
          ProviderFailureError: {
            summary: "Normalized upstream provider outage / cooldown (429/502)",
            value: {
              error: {
                code: "PROVIDER_RATE_LIMIT",
                message: "Upstream provider returned 429 rate limit.",
                requestId: "req-128",
                details: {
                  providerKey: "gemini",
                  errorClass: "rate_limit",
                  retryAfterSeconds: 30,
                  rateLimitScope: "model",
                },
              },
            },
          },
          IdempotencyConflict: {
            summary: "Idempotency key reused with mismatched payload (409)",
            value: {
              error: {
                code: "IDEMPOTENCY_CONFLICT",
                message: "Duplicate clientRequestId supplied with a different request payload.",
                requestId: "req-129",
              },
            },
          },
          IdempotencyInProgress: {
            summary: "Identical idempotent request still processing (202)",
            value: {
              error: {
                code: "IDEMPOTENCY_IN_PROGRESS",
                message: "An identical request with this clientRequestId is currently processing; poll or retry once finalized.",
                requestId: "req-130",
              },
              idempotency: {
                status: "in_progress",
                clientRequestId: "11111111-1111-4111-8111-111111111111",
                recordId: "22222222-2222-4222-8222-222222222222",
              },
            },
          },
          StreamingEvents: {
            summary: "Normalized SSE stream sequence",
            value: [
              "event: stream_start\ndata: {\"type\":\"stream_start\",\"providerKey\":\"nvidia\"}\n\n",
              "event: text_delta\ndata: {\"type\":\"text_delta\",\"delta\":\"Hello\"}\n\n",
              "event: usage\ndata: {\"type\":\"usage\",\"usage\":{\"costStatus\":\"unknown\"}}\n\n",
              "event: provider_done\ndata: {\"type\":\"provider_done\",\"finishReason\":\"stop\"}\n\n",
              "event: stream_end\ndata: {\"type\":\"stream_end\",\"terminalStatus\":\"completed\"}\n\n",
            ],
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: "/documentation",
  });

  const auth = createAuth(db, env);

  // Operational edge controls: production Swagger/OpenAPI gate + strict Origin/CSRF header protection
  app.addHook("onRequest", async (request, reply) => {
    const cleanPath = request.url.split("?")[0] ?? "";

    // 1. Protect /documentation & /documentation/* in production unless ENABLE_API_DOCS=true or verified platform_admin
    if (
      (cleanPath === "/documentation" || cleanPath.startsWith("/documentation/")) &&
      env.NODE_ENV === "production" &&
      !env.ENABLE_API_DOCS
    ) {
      const sessionData = await auth.api.getSession({
        headers: toWebHeaders(request.headers),
      });
      if (!sessionData?.user) {
        return reply.status(401).send({
          error: {
            code: "UNAUTHORIZED",
            message: "Authentication required for API documentation in production.",
            requestId: request.id,
          },
        });
      }
      try {
        await assertPlatformAdminAndAudit(db, {
          userId: sessionData.user.id,
          allowlist: platformAdminAllowlist,
          action: "platform_admin.documentation_accessed",
          resourceType: "documentation",
          resourceId: cleanPath,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          return reply.status(err.statusCode).send({
            error: {
              code: err.code,
              message: err.message,
              requestId: request.id,
            },
          });
        }
        throw err;
      }
    }

    // 2. Strict Origin/Referer & X-NEXUS-CSRF custom header guard on all /api/v1/* state-changing requests
    const method = request.method.toUpperCase();
    const isMutation =
      method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    if (isMutation && cleanPath.startsWith("/api/v1/")) {
      const extractOrigin = (raw: string): string | null => {
        try {
          return new URL(raw).origin;
        } catch {
          return null;
        }
      };

      const originHeader = request.headers.origin;
      if (typeof originHeader === "string" && originHeader.length > 0) {
        const parsedOrigin = extractOrigin(originHeader);
        if (!parsedOrigin || !allowedOriginSet.has(parsedOrigin)) {
          return reply.status(403).send({
            error: {
              code: "CSRF_ORIGIN_REJECTED",
              message: "Cross-origin state-changing request rejected.",
              requestId: request.id,
            },
          });
        }
      } else if (typeof request.headers.referer === "string" && request.headers.referer.length > 0) {
        const parsedRefererOrigin = extractOrigin(request.headers.referer);
        if (!parsedRefererOrigin || !allowedOriginSet.has(parsedRefererOrigin)) {
          return reply.status(403).send({
            error: {
              code: "CSRF_ORIGIN_REJECTED",
              message: "Cross-origin referer on state-changing request rejected.",
              requestId: request.id,
            },
          });
        }
      }

      const csrfHeader = request.headers["x-nexus-csrf"];
      if (csrfHeader !== "1") {
        return reply.status(403).send({
          error: {
            code: "CSRF_HEADER_REQUIRED",
            message: "Missing required X-NEXUS-CSRF header for state-changing API request.",
            requestId: request.id,
          },
        });
      }
    }
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof GatewayIdempotencyInProgressError) {
      return reply.status(202).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
        },
        idempotency: {
          status: "in_progress",
          clientRequestId: err.clientRequestId,
          recordId: err.recordId,
        },
      });
    }

    if (err instanceof GatewayIdempotencyConflictError) {
      return reply.status(409).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
        },
      });
    }

    if (err instanceof GatewayIdempotencyFailedError) {
      return reply.status(409).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
          details: {
            previousStatus: err.previousStatus,
            recordId: err.recordId,
            clientRequestId: err.clientRequestId,
          },
        },
      });
    }

    if (err instanceof GatewayError) {
      if (err.retryAfterSeconds !== null) {
        reply.header("Retry-After", String(err.retryAfterSeconds));
      }
      const mappedStatus =
        err.httpStatus ??
        (err.errorClass === "rate_limit"
          ? 429
          : err.errorClass === "auth_error"
            ? 401
            : err.errorClass === "policy_denied"
              ? 403
              : err.errorClass === "validation_error" || err.errorClass === "no_eligible_model"
                ? 400
                : err.errorClass === "invalid_model"
                  ? 404
                  : err.errorClass === "timeout"
                    ? 504
                    : 502);
      return reply.status(mappedStatus).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
          details: {
            providerKey: err.providerKey,
            errorClass: err.errorClass,
            retryAfterSeconds: err.retryAfterSeconds,
            rateLimitScope: err.rateLimitScope,
          },
        },
      });
    }

    if (err instanceof AttachmentValidationError || err instanceof SsrfValidationError) {
      return reply.status(400).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
        },
      });
    }

    if (
      err instanceof TenantAuthorizationError ||
      err instanceof HttpError ||
      err instanceof StreamConcurrencyLimitError ||
      err instanceof LifecycleError
    ) {
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
          ...(err instanceof LifecycleError && err.details !== undefined
            ? { details: err.details }
            : {}),
        },
      });
    }

    if (err instanceof DeletionLedgerError) {
      request.log.error({ code: err.code }, "Deletion ledger error");
      return reply.status(500).send({
        error: {
          code: err.code,
          message: "Deletion integrity ledger error.",
          requestId: request.id,
        },
      });
    }

    const fastifyErr = err as { statusCode?: number; validation?: unknown; code?: string; message?: string };
    if (fastifyErr.validation) {
      return reply.status(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          requestId: request.id,
          details: fastifyErr.validation,
        },
      });
    }

    const status = fastifyErr.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err: redactSensitiveObject(err) }, "Unhandled API error");
    }
    return reply.status(status).send({
      error: {
        code: fastifyErr.code ?? "INTERNAL_ERROR",
        message: status >= 500 ? "Internal server error" : (fastifyErr.message ?? "Request failed"),
        requestId: request.id,
      },
    });
  });

  // Mount Better Auth handler for all /api/v1/auth/* routes
  app.all("/api/v1/auth/*", {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: "1 minute",
      },
    },
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const cleanAuthPath = request.url.split("?")[0] ?? "";
      if (
        request.method.toUpperCase() === "POST" &&
        cleanAuthPath.includes("/sign-in") &&
        request.body &&
        typeof request.body === "object"
      ) {
        const emailVal = (request.body as { email?: unknown }).email;
        if (typeof emailVal === "string" && emailVal.trim().length > 0) {
          const check = consumeAccountAuthAttempt(emailVal.trim().toLowerCase());
          if (!check.allowed) {
            reply.header("Retry-After", String(check.retryAfterSeconds));
            return reply.status(429).send({
              error: {
                code: "ACCOUNT_RATE_LIMIT_EXCEEDED",
                message: "Too many sign-in attempts for this account. Please retry shortly.",
                requestId: request.id,
              },
            });
          }
        }
      }

      const url = new URL(request.url, env.BETTER_AUTH_URL);
      const headers = toWebHeaders(request.headers);
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const body =
        hasBody && request.body !== undefined
          ? typeof request.body === "string"
            ? request.body
            : JSON.stringify(request.body)
          : undefined;

      const webRequest = new Request(url.toString(), {
        method: request.method,
        headers,
        body,
      });

      const webResponse = await auth.handler(webRequest);
      reply.status(webResponse.status);

      webResponse.headers.forEach((val, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        reply.header(key, val);
      });

      const setCookies =
        typeof (webResponse.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
          ? (webResponse.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
          : [];
      if (setCookies.length > 0) {
        reply.header("set-cookie", setCookies);
      } else {
        const singleCookie = webResponse.headers.get("set-cookie");
        if (singleCookie) reply.header("set-cookie", singleCookie);
      }

      const text = await webResponse.text();
      return reply.send(text);
    },
  });

  async function requireSession(request: FastifyRequest) {
    const sessionData = await auth.api.getSession({
      headers: toWebHeaders(request.headers),
    });
    if (!sessionData?.user) {
      throw new HttpError(401, "UNAUTHORIZED", "Authentication required.");
    }
    return sessionData;
  }

  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/v1/health",
    {
      schema: {
        response: {
          200: HealthResponseSchema,
          503: HealthResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      try {
        await pool.query("SELECT 1");
        return reply.status(200).send({
          status: "ok",
          version: "0.1.0",
          database: "connected",
          timestamp: new Date().toISOString(),
        });
      } catch {
        return reply.status(503).send({
          status: "degraded",
          version: "0.1.0",
          database: "unreachable",
          timestamp: new Date().toISOString(),
        });
      }
    }
  );

  typed.get(
    "/api/v1/me",
    {
      schema: {
        response: {
          200: z.object({
            user: z.object({
              id: z.string(),
              name: z.string(),
              email: z.string(),
              isPlatformAdmin: z.boolean().optional(),
            }),
            workspaces: z.array(WorkspaceSchema),
          }),
          401: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const rows = await db
        .select({
          id: workspaces.id,
          name: workspaces.name,
          slug: workspaces.slug,
          role: workspaceMembers.role,
          lifecycleState: workspaces.lifecycleState,
          deletionRequestedAt: workspaces.deletionRequestedAt,
          graceExpiresAt: workspaces.graceExpiresAt,
          createdAt: workspaces.createdAt,
          updatedAt: workspaces.updatedAt,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(eq(workspaceMembers.userId, sess.user.id))
        .orderBy(workspaces.createdAt);

      const visibleWorkspaces = rows.filter(
        (r) => r.lifecycleState !== "purging" && r.lifecycleState !== "deleted"
      );

      const [uRow] = await db
        .select({ platformRole: user.platformRole })
        .from(user)
        .where(eq(user.id, sess.user.id))
        .limit(1);
      const isPlatformAdmin = isPlatformAdminAuthorized({
        userId: sess.user.id,
        dbPlatformRole: uRow?.platformRole,
        allowlist: platformAdminAllowlist,
      });

      return {
        user: {
          id: sess.user.id,
          name: sess.user.name,
          email: sess.user.email,
          isPlatformAdmin,
        },
        workspaces: visibleWorkspaces.map((r) => ({
          id: r.id,
          name: r.name,
          slug: r.slug,
          role: r.role,
          lifecycleState: r.lifecycleState,
          deletionRequestedAt: r.deletionRequestedAt
            ? r.deletionRequestedAt.toISOString()
            : null,
          graceExpiresAt: r.graceExpiresAt ? r.graceExpiresAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    }
  );

  typed.get(
    "/api/v1/workspaces",
    {
      schema: {
        response: {
          200: z.object({ items: z.array(WorkspaceSchema) }),
          401: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const rows = await db
        .select({
          id: workspaces.id,
          name: workspaces.name,
          slug: workspaces.slug,
          role: workspaceMembers.role,
          lifecycleState: workspaces.lifecycleState,
          deletionRequestedAt: workspaces.deletionRequestedAt,
          graceExpiresAt: workspaces.graceExpiresAt,
          createdAt: workspaces.createdAt,
          updatedAt: workspaces.updatedAt,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(eq(workspaceMembers.userId, sess.user.id))
        .orderBy(workspaces.createdAt);

      const visibleWorkspaces = rows.filter(
        (r) => r.lifecycleState !== "purging" && r.lifecycleState !== "deleted"
      );

      return {
        items: visibleWorkspaces.map((r) => ({
          id: r.id,
          name: r.name,
          slug: r.slug,
          role: r.role,
          lifecycleState: r.lifecycleState,
          deletionRequestedAt: r.deletionRequestedAt
            ? r.deletionRequestedAt.toISOString()
            : null,
          graceExpiresAt: r.graceExpiresAt ? r.graceExpiresAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    }
  );

  typed.post(
    "/api/v1/workspaces",
    {
      schema: {
        body: CreateWorkspaceSchema,
        response: {
          201: z.object({ workspace: WorkspaceSchema }),
          401: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await requireSession(request);
      const created = await createWorkspaceWithDefaults(db, {
        name: request.body.name,
        ownerUserId: sess.user.id,
      });
      return reply.status(201).send({
        workspace: {
          id: created.id,
          name: created.name,
          slug: created.slug,
          role: created.role,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        },
      });
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        body: UpdateWorkspaceSchema,
        response: {
          200: z.object({ workspace: WorkspaceSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const updated = await withWorkspaceScope(
        db,
        {
          workspaceId: request.params.workspaceId,
          userId: sess.user.id,
          minimumRole: "admin",
        },
        async ({ tx, workspaceId, role }) => {
          const [ws] = await tx
            .update(workspaces)
            .set({ name: request.body.name, updatedAt: new Date() })
            .where(eq(workspaces.id, workspaceId))
            .returning();
          if (!ws) throw new HttpError(404, "NOT_FOUND", "Workspace not found.");

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "workspace.updated",
            resourceType: "workspace",
            resourceId: workspaceId,
            metadata: { name: ws.name },
          });

          return {
            id: ws.id,
            name: ws.name,
            slug: ws.slug,
            role,
            createdAt: ws.createdAt.toISOString(),
            updatedAt: ws.updatedAt.toISOString(),
          };
        }
      );
      return { workspace: updated };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/projects",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(ProjectSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const items = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx, workspaceId }) => {
          const rows = await tx
            .select()
            .from(projects)
            .where(eq(projects.workspaceId, workspaceId))
            .orderBy(desc(projects.updatedAt));
          return rows.map((p) => ({
            id: p.id,
            workspaceId: p.workspaceId,
            name: p.name,
            slug: p.slug,
            description: p.description,
            status: p.status,
            createdByUserId: p.createdByUserId,
            createdAt: p.createdAt.toISOString(),
            updatedAt: p.updatedAt.toISOString(),
          }));
        }
      );
      return { items };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/projects",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        body: CreateProjectSchema,
        response: {
          201: z.object({ project: ProjectSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await requireSession(request);
      const project = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const slug = `${slugifyIdentifier(request.body.name)}-${Math.random().toString(36).slice(2, 6)}`;
          const [created] = await tx
            .insert(projects)
            .values({
              workspaceId,
              name: request.body.name,
              slug,
              description: request.body.description ?? null,
              createdByUserId: sess.user.id,
            })
            .returning();
          if (!created) throw new Error("Project insert failed");

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "project.created",
            resourceType: "project",
            resourceId: created.id,
            metadata: { name: created.name, slug: created.slug },
          });

          return {
            id: created.id,
            workspaceId: created.workspaceId,
            name: created.name,
            slug: created.slug,
            description: created.description,
            status: created.status,
            createdByUserId: created.createdByUserId,
            createdAt: created.createdAt.toISOString(),
            updatedAt: created.updatedAt.toISOString(),
          };
        }
      );
      return reply.status(201).send({ project });
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/projects/:projectId",
    {
      schema: {
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
        }),
        body: UpdateProjectSchema,
        response: {
          200: z.object({ project: ProjectSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const project = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const [updated] = await tx
            .update(projects)
            .set({
              ...(request.body.name !== undefined ? { name: request.body.name } : {}),
              ...(request.body.description !== undefined ? { description: request.body.description } : {}),
              ...(request.body.status !== undefined ? { status: request.body.status } : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(projects.id, request.params.projectId),
                eq(projects.workspaceId, workspaceId)
              )
            )
            .returning();

          if (!updated) {
            throw new HttpError(404, "PROJECT_NOT_FOUND", "Project not found in workspace.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "project.updated",
            resourceType: "project",
            resourceId: updated.id,
            metadata: redactSensitiveObject({ status: updated.status, name: updated.name }),
          });

          return {
            id: updated.id,
            workspaceId: updated.workspaceId,
            name: updated.name,
            slug: updated.slug,
            description: updated.description,
            status: updated.status,
            createdByUserId: updated.createdByUserId,
            createdAt: updated.createdAt.toISOString(),
            updatedAt: updated.updatedAt.toISOString(),
          };
        }
      );
      return { project };
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/projects/:projectId",
    {
      schema: {
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
        }),
        response: {
          200: z.object({ deleted: z.boolean() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId }) => {
          const [deleted] = await tx
            .delete(projects)
            .where(
              and(
                eq(projects.id, request.params.projectId),
                eq(projects.workspaceId, workspaceId)
              )
            )
            .returning({ id: projects.id });

          if (!deleted) {
            throw new HttpError(404, "PROJECT_NOT_FOUND", "Project not found in workspace.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "project.deleted",
            resourceType: "project",
            resourceId: deleted.id,
            metadata: {},
          });
        }
      );
      return { deleted: true };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/settings",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ settings: WorkspaceSettingsSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const settings = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx, workspaceId }) => {
          const [row] = await tx
            .select()
            .from(workspaceSettings)
            .where(eq(workspaceSettings.workspaceId, workspaceId))
            .limit(1);
          if (!row) {
            const [inserted] = await tx
              .insert(workspaceSettings)
              .values({ workspaceId })
              .returning();
            if (!inserted) throw new Error("Failed to initialize settings");
            return {
              workspaceId: inserted.workspaceId,
              theme: inserted.theme,
              accentColor: inserted.accentColor,
              density: inserted.density,
              sidebarCollapsed: inserted.sidebarCollapsed,
              animationIntensity: inserted.animationIntensity,
              reducedMotion: inserted.reducedMotion,
              updatedAt: inserted.updatedAt.toISOString(),
            };
          }
          return {
            workspaceId: row.workspaceId,
            theme: row.theme,
            accentColor: row.accentColor,
            density: row.density,
            sidebarCollapsed: row.sidebarCollapsed,
            animationIntensity: row.animationIntensity,
            reducedMotion: row.reducedMotion,
            updatedAt: row.updatedAt.toISOString(),
          };
        }
      );
      return { settings };
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/settings",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        body: UpdateWorkspaceSettingsSchema,
        response: {
          200: z.object({ settings: WorkspaceSettingsSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const settings = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId }) => {
          const [existing] = await tx
            .select()
            .from(workspaceSettings)
            .where(eq(workspaceSettings.workspaceId, workspaceId))
            .limit(1);

          const effectiveTheme = request.body.theme ?? existing?.theme ?? "dark";
          const effectiveAccent = request.body.accentColor ?? existing?.accentColor ?? "#8B9CF7";
          if (!isAccentAllowedForTheme(effectiveAccent, effectiveTheme)) {
            throw new HttpError(
              400,
              "INVALID_ACCENT_CONTRAST",
              "Accent color does not meet WCAG AA contrast requirements for the active theme."
            );
          }

          const [updated] = await tx
            .update(workspaceSettings)
            .set({
              ...(request.body.theme !== undefined ? { theme: request.body.theme } : {}),
              ...(request.body.accentColor !== undefined
                ? { accentColor: request.body.accentColor }
                : {}),
              ...(request.body.density !== undefined ? { density: request.body.density } : {}),
              ...(request.body.sidebarCollapsed !== undefined
                ? { sidebarCollapsed: request.body.sidebarCollapsed }
                : {}),
              ...(request.body.animationIntensity !== undefined
                ? { animationIntensity: request.body.animationIntensity }
                : {}),
              ...(request.body.reducedMotion !== undefined
                ? { reducedMotion: request.body.reducedMotion }
                : {}),
              updatedAt: new Date(),
            })
            .where(eq(workspaceSettings.workspaceId, workspaceId))
            .returning();

          if (!updated) throw new Error("Workspace settings update failed");

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "settings.updated",
            resourceType: "workspace_settings",
            resourceId: workspaceId,
            metadata: redactSensitiveObject(request.body),
          });

          return {
            workspaceId: updated.workspaceId,
            theme: updated.theme,
            accentColor: updated.accentColor,
            density: updated.density,
            sidebarCollapsed: updated.sidebarCollapsed,
            animationIntensity: updated.animationIntensity,
            reducedMotion: updated.reducedMotion,
            updatedAt: updated.updatedAt.toISOString(),
          };
        }
      );
      return { settings };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/audit-events",
    {
      schema: {
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                action: z.string(),
                resourceType: z.string(),
                resourceId: z.string().nullable(),
                createdAt: z.string(),
              })
            ),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const items = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const rows = await tx
            .select({
              id: auditEvents.id,
              action: auditEvents.action,
              resourceType: auditEvents.resourceType,
              resourceId: auditEvents.resourceId,
              createdAt: auditEvents.createdAt,
            })
            .from(auditEvents)
            .where(eq(auditEvents.workspaceId, workspaceId))
            .orderBy(desc(auditEvents.createdAt))
            .limit(25);
          return rows.map((r) => ({
            id: r.id,
            action: r.action,
            resourceType: r.resourceType,
            resourceId: r.resourceId,
            createdAt: r.createdAt.toISOString(),
          }));
        }
      );
      return { items };
    }
  );

  const intelligenceCtx = createIntelligenceContext({
    env,
    platformEnv,
    db,
    requireSession,
    cipher,
    attachmentStorage,
    adapters,
    testFixtureResolver,
    testConnectionFixtureResolver,
  });

  const companionHub = new CompanionHub(db);
  const developmentWsTickets = new DevelopmentWsTicketStore({ ttlMs: 30_000 });
  const developmentWsSessions = new DevelopmentWsSessionRegistry();

  registerCredentialRoutes(app, intelligenceCtx);
  registerModelsAndRoutingRoutes(app, intelligenceCtx);
  registerAttachmentRoutes(app, intelligenceCtx);
  registerConversationAndUsageRoutes(app, intelligenceCtx);
  registerMembershipRoutes(app, {
    db,
    attachmentStorage: intelligenceCtx.attachmentStorage,
    onMemberRemoved: (workspaceId, targetUserId) => {
      developmentWsTickets.revokeForWorkspaceUser(workspaceId, targetUserId);
      developmentWsSessions.revokeForWorkspaceUser(
        workspaceId,
        targetUserId,
        "Workspace membership removed."
      );
      companionHub.disconnectUserDevicesInWorkspace(workspaceId, targetUserId);
    },
    onMemberRoleChanged: (workspaceId, targetUserId, newRole) => {
      if (newRole === "viewer") {
        developmentWsTickets.revokeForWorkspaceUser(workspaceId, targetUserId);
        developmentWsSessions.revokeForWorkspaceUser(
          workspaceId,
          targetUserId,
          "Workspace role demoted to viewer."
        );
        companionHub.suspendUserDevicesInWorkspace(
          workspaceId,
          targetUserId,
          "Workspace role demoted to viewer."
        );
        void terminateUserTerminalSessionsInWorkspace({
          db,
          hub: companionHub,
          workspaceId,
          userId: targetUserId,
        });
      }
    },
    requireSession,
  });
  registerCompanionRoutes(app, {
    db,
    requireSession,
    hub: companionHub,
  });
  registerDevelopmentRoutes(app, {
    db,
    requireSession,
    hub: companionHub,
    wsTickets: developmentWsTickets,
    getCipher: intelligenceCtx.getCipher,
  });
  registerDevelopmentWebSocket(app, {
    db,
    hub: companionHub,
    wsTickets: developmentWsTickets,
    wsSessions: developmentWsSessions,
    allowedOrigins: allowedOriginSet,
  });
  app.addHook("onClose", async () => {
    companionHub.closeAll();
  });
  registerPlatformPolicyRoutes(app, {
    db,
    requireSession,
    platformAdminAllowlist,
    platformEnv: intelligenceCtx.platformEnv,
  });
  registerLifecycleRoutes(app, {
    db,
    requireSession,
    deletionLedger,
    attachmentStorage: intelligenceCtx.attachmentStorage,
  });

  typed.get(
    "/api/v1/platform/admin/status",
    {
      schema: {
        tags: ["Platform Administration"],
        summary: "Verify fail-closed platform administrator authorization (P25-Q1)",
        response: {
          200: z.object({
            authorized: z.boolean(),
            userId: z.string(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await assertPlatformAdminAndAudit(db, {
        userId: sess.user.id,
        allowlist: platformAdminAllowlist,
        action: "platform_admin.status_checked",
        resourceType: "platform_admin",
        resourceId: sess.user.id,
      });
      return {
        authorized: true,
        userId: sess.user.id,
      };
    }
  );

  // Confirm pgvector availability check helper is reachable at startup in logs
  app.addHook("onReady", async () => {
    try {
      await db.execute(sql`SELECT 1`);
    } catch {
      app.log.warn("Database unreachable on API startup; /api/v1/health will report degraded.");
    }
  });

  // Lightweight periodic GC sweeper for expired temporary chats, retention windows, grace-period workspaces & retryable blob purges
  if (enableBackgroundGc) {
    const gcAbort = new AbortController();
    let inFlightSweep: Promise<void> | null = null;

    const triggerSweep = () => {
      if (gcAbort.signal.aborted || inFlightSweep) return;
      inFlightSweep = runIntelligenceGarbageCollection(pool, db, intelligenceCtx.attachmentStorage, {
        deletionLedger,
        signal: gcAbort.signal,
      })
        .then((summary) => {
          if (
            summary.expiredOrTerminatedPurged > 0 ||
            summary.workspacesPurged > 0 ||
            summary.blobsDeleted > 0 ||
            summary.blobsFailed > 0
          ) {
            app.log.info({ gc: summary }, "Intelligence garbage collection sweep completed");
          }
        })
        .catch((err) => {
          app.log.warn({ err }, "Intelligence garbage collection sweep failed");
        })
        .finally(() => {
          inFlightSweep = null;
        });
    };

    const gcTimer = setInterval(triggerSweep, Math.max(5_000, gcIntervalMs));
    gcTimer.unref();

    app.addHook("onClose", async () => {
      clearInterval(gcTimer);
      gcAbort.abort();
      if (inFlightSweep) {
        await inFlightSweep.catch(() => undefined);
      }
    });
  }

  return app;
}
