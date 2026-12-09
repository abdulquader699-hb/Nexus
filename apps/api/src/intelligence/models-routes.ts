import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  globalModelCatalog,
  modelRouteFallbacks,
  modelRoutes,
  providerCooldowns,
  providerCredentials,
  withWorkspaceScope,
  workspaceAiLimits,
  workspaceMembers,
  workspaceModels,
  workspacePlatformPolicies,
} from "@nexus/db";
import {
  listGlobalCatalog,
  listWorkspaceModels,
  probeWorkspaceModel,
  syncWorkspaceModels,
} from "@nexus/model-registry";
import {
  listConfiguredPlatformProviders,
  resolveDecryptedCredentialForCall,
} from "@nexus/provider-gateway";
import { loadOllamaIsolationConfig } from "@nexus/security";
import {
  ApiErrorSchema,
  CapabilityEvidenceDtoSchema,
  CapabilityNameSchema,
  GlobalModelCatalogDtoSchema,
  ModelAvailabilitySchema,
  ProviderKeySchema,
  RouterModeSchema,
  TaskCategorySchema,
  UpdateWorkspaceAiLimitsSchema,
  WorkspaceAiLimitsSchema,
  WorkspaceModelDtoSchema,
  type CapabilityName,
  type ProviderKey,
} from "@nexus/shared-types";
import {
  HttpError,
  isPlatformManagedCredentialConfigured,
  type IntelligenceContext,
} from "./context.js";

const PROVIDER_METADATA = [
  {
    providerKey: "nvidia" as const,
    displayName: "NVIDIA NIM / API Catalog",
    hosting: "cloud_third_party",
    authType: "bearer_api_key",
    requiresBaseUrl: false,
  },
  {
    providerKey: "gemini" as const,
    displayName: "Google Gemini (Native v1beta)",
    hosting: "cloud_third_party",
    authType: "x_goog_api_key",
    requiresBaseUrl: false,
  },
  {
    providerKey: "groq" as const,
    displayName: "Groq Cloud",
    hosting: "cloud_third_party",
    authType: "bearer_api_key",
    requiresBaseUrl: false,
  },
  {
    providerKey: "openrouter" as const,
    displayName: "OpenRouter",
    hosting: "cloud_third_party",
    authType: "bearer_api_key",
    requiresBaseUrl: false,
  },
  {
    providerKey: "ollama" as const,
    displayName: "Ollama (Isolated Local Runtime)",
    hosting: "local_self_hosted",
    authType: "optional_local",
    requiresBaseUrl: true,
  },
  {
    providerKey: "openai_compat" as const,
    displayName: "Custom HTTPS OpenAI-Compatible Endpoint",
    hosting: "user_custom_endpoint",
    authType: "bearer_api_key",
    requiresBaseUrl: true,
  },
  {
    providerKey: "test_adapter" as const,
    displayName: "Deterministic Test Adapter",
    hosting: "local_self_hosted",
    authType: "test_fixture",
    requiresBaseUrl: false,
  },
];

const RouteRuleDtoSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  taskCategory: TaskCategorySchema,
  routerMode: RouterModeSchema,
  preferredModelId: z.string().uuid().nullable(),
  fallbackModelIds: z.array(z.string().uuid()),
  updatedAt: z.string(),
});

export function registerModelsAndRoutingRoutes(
  app: FastifyInstance,
  ctx: IntelligenceContext
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/v1/providers",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "List supported provider adapter descriptors",
        response: {
          200: z.object({
            items: z.array(
              z.object({
                providerKey: ProviderKeySchema,
                displayName: z.string(),
                hosting: z.string(),
                authType: z.string(),
                requiresBaseUrl: z.boolean(),
                localRuntimeEnabled: z.boolean().optional(),
              })
            ),
          }),
          401: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      await ctx.requireSession(request);
      const ollamaEnabled = loadOllamaIsolationConfig().enabled;
      return {
        items: PROVIDER_METADATA.map((item) => ({
          ...item,
          ...(item.providerKey === "ollama" ? { localRuntimeEnabled: ollamaEnabled } : {}),
        })),
      };
    }
  );

  typed.get(
    "/api/v1/catalog/models",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "List curated read-only global model catalogue reference entries",
        querystring: z.object({
          providerKey: ProviderKeySchema.optional(),
        }),
        response: {
          200: z.object({ items: z.array(GlobalModelCatalogDtoSchema) }),
          401: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      await ctx.requireSession(request);
      const all = await listGlobalCatalog(ctx.db);
      const filtered = request.query.providerKey
        ? all.filter((entry) => entry.providerKey === request.query.providerKey)
        : all;
      return { items: filtered };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/providers",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "List available providers and cooldown status for the workspace",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                providerKey: ProviderKeySchema,
                enabledCredentialsCount: z.number().int(),
                totalCredentialsCount: z.number().int(),
                activeCooldownCount: z.number().int(),
              })
            ),
            platformManagedAvailable: z.boolean(),
            localOllamaEnabled: z.boolean(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const now = new Date();
      const items = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const creds = await tx
            .select()
            .from(providerCredentials)
            .where(eq(providerCredentials.workspaceId, workspaceId));

          const cooldowns = await tx
            .select()
            .from(providerCooldowns)
            .where(
              and(
                eq(providerCooldowns.workspaceId, workspaceId),
                gt(providerCooldowns.cooldownUntil, now)
              )
            );

          const byProvider = new Map<
            ProviderKey,
            { enabledCredentialsCount: number; totalCredentialsCount: number; credIds: Set<string> }
          >();
          for (const cred of creds) {
            const pk = cred.providerKey as ProviderKey;
            const entry = byProvider.get(pk) ?? {
              enabledCredentialsCount: 0,
              totalCredentialsCount: 0,
              credIds: new Set<string>(),
            };
            entry.totalCredentialsCount += 1;
            if (cred.isEnabled) entry.enabledCredentialsCount += 1;
            entry.credIds.add(cred.id);
            byProvider.set(pk, entry);
          }

          return Array.from(byProvider.entries()).map(([providerKey, info]) => {
            const activeCooldownCount = cooldowns.filter(
              (cd) => info.credIds.has(cd.credentialId)
            ).length;
            return {
              providerKey,
              enabledCredentialsCount: info.enabledCredentialsCount,
              totalCredentialsCount: info.totalCredentialsCount,
              activeCooldownCount,
            };
          });
        }
      );

      return {
        items,
        platformManagedAvailable: isPlatformManagedCredentialConfigured(ctx.platformEnv),
        localOllamaEnabled: loadOllamaIsolationConfig().enabled,
      };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/models",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "List workspace models with explicit per-capability evidence and governance",
        params: z.object({ workspaceId: z.string().uuid() }),
        querystring: z.object({
          providerKey: ProviderKeySchema.optional(),
          capability: CapabilityNameSchema.optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              WorkspaceModelDtoSchema.extend({
                credentialNickname: z.string(),
                billingClassification: z.string(),
                dataRetentionPolicy: z.string(),
                termsVerifiedAt: z.string().nullable(),
                termsEvidenceSource: z.string().nullable(),
                globalCatalog: GlobalModelCatalogDtoSchema.nullable(),
              })
            ),
            platformModels: z.array(GlobalModelCatalogDtoSchema).optional(),
            platformStatus: z
              .object({
                allowPlatformCredentials: z.boolean(),
                workspaceOptOut: z.boolean(),
                isSuspended: z.boolean(),
                memberCanUse: z.boolean(),
                configuredProviders: z.array(ProviderKeySchema),
              })
              .optional(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const items = await listWorkspaceModels(ctx.db, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        providerKey: request.query.providerKey,
        capability: request.query.capability,
      });

      const configuredProviders = listConfiguredPlatformProviders(ctx.platformEnv);
      const platformData = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const [pol] = await tx
            .select()
            .from(workspacePlatformPolicies)
            .where(eq(workspacePlatformPolicies.workspaceId, workspaceId))
            .limit(1);
          const [mem] = await tx
            .select({ canUse: workspaceMembers.canUsePlatformCredentials })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                eq(workspaceMembers.userId, userId)
              )
            )
            .limit(1);

          const allowPlatformCredentials = pol?.allowPlatformCredentials ?? false;
          const workspaceOptOut = pol?.workspaceOptOut ?? false;
          const isSuspended = pol?.isSuspended ?? false;
          const memberCanUse = mem?.canUse ?? true;

          if (
            !allowPlatformCredentials ||
            workspaceOptOut ||
            isSuspended ||
            !memberCanUse ||
            configuredProviders.length === 0
          ) {
            return {
              platformModels: [],
              platformStatus: {
                allowPlatformCredentials,
                workspaceOptOut,
                isSuspended,
                memberCanUse,
                configuredProviders,
              },
            };
          }

          const allowedProviders = pol?.allowedProviderKeys
            ? configuredProviders.filter((pk) => pol.allowedProviderKeys!.includes(pk))
            : configuredProviders;
          const filteredProviders = request.query.providerKey
            ? allowedProviders.filter((pk) => pk === request.query.providerKey)
            : allowedProviders;

          if (filteredProviders.length === 0) {
            return {
              platformModels: [],
              platformStatus: {
                allowPlatformCredentials,
                workspaceOptOut,
                isSuspended,
                memberCanUse,
                configuredProviders,
              },
            };
          }

          const catRows = await tx
            .select()
            .from(globalModelCatalog)
            .where(inArray(globalModelCatalog.providerKey, filteredProviders));

          const eligible = catRows.filter((row) =>
            pol?.allowedExternalModelIds
              ? pol.allowedExternalModelIds.includes(row.externalModelId)
              : true
          );

          return {
            platformModels: eligible.map((r) => ({
              id: r.id,
              providerKey: r.providerKey as ProviderKey,
              externalModelId: r.externalModelId,
              displayName: r.displayName,
              version: r.version,
              modelLicenseType: r.modelLicenseType as z.infer<
                typeof GlobalModelCatalogDtoSchema
              >["modelLicenseType"],
              licenseName: r.licenseName,
              commercialUseAllowed: r.commercialUseAllowed,
              inferenceHosting: r.inferenceHosting as z.infer<
                typeof GlobalModelCatalogDtoSchema
              >["inferenceHosting"],
              defaultBillingClassification: r.defaultBillingClassification as z.infer<
                typeof GlobalModelCatalogDtoSchema
              >["defaultBillingClassification"],
              defaultRetentionPolicy: r.defaultRetentionPolicy as z.infer<
                typeof GlobalModelCatalogDtoSchema
              >["defaultRetentionPolicy"],
              officialLimitsUrl: r.officialLimitsUrl,
              termsVerifiedAt: r.termsVerifiedAt ? r.termsVerifiedAt.toISOString() : null,
              termsEvidenceSource: r.termsEvidenceSource,
              contextWindow: r.contextWindow,
            })),
            platformStatus: {
              allowPlatformCredentials,
              workspaceOptOut,
              isSuspended,
              memberCanUse,
              configuredProviders,
            },
          };
        }
      );

      return { items, ...platformData };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/models/sync",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "Explicitly synchronize models for an enabled credential without guessing capabilities",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: z.object({ credentialId: z.string().uuid() }),
        response: {
          200: z.object({ syncedCount: z.number().int() }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const credRow = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, role, userId }) => {
          const [found] = await tx
            .select()
            .from(providerCredentials)
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, request.body.credentialId)
              )
            )
            .limit(1);
          if (!found) {
            throw new HttpError(404, "CREDENTIAL_NOT_FOUND", "Provider credential not found.");
          }
          if (found.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
            throw new HttpError(
              403,
              "FORBIDDEN",
              "Workspace-shared credential model sync requires admin or owner role."
            );
          }
          if (found.sharingScope === "personal" && found.createdByUserId !== userId) {
            throw new HttpError(404, "CREDENTIAL_NOT_FOUND", "Provider credential not found.");
          }
          return found;
        }
      );

      const decrypted = await resolveDecryptedCredentialForCall(ctx.db, ctx.getCipher(), {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        credentialId: credRow.id,
        expectedProviderKey: credRow.providerKey as ProviderKey,
      });

      const adapter = ctx.adapters.get(credRow.providerKey as ProviderKey);
      const result = await syncWorkspaceModels(ctx.db, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        credentialId: credRow.id,
        adapter,
        authContext: {
          apiKey: decrypted.apiKey,
          baseUrl: decrypted.baseUrl ?? undefined,
          testFixture:
            credRow.providerKey === "test_adapter" && ctx.testConnectionFixtureResolver
              ? ctx.testConnectionFixtureResolver(credRow.id)
              : undefined,
        },
      });

      return result;
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/models/:workspaceModelId/probe",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "Explicitly probe verified model capabilities via ProviderAdapter",
        params: z.object({
          workspaceId: z.string().uuid(),
          workspaceModelId: z.string().uuid(),
        }),
        body: z
          .object({
            capabilities: z.array(CapabilityNameSchema).min(1).max(5).optional(),
          })
          .default({}),
        response: {
          200: z.object({ evidence: z.array(CapabilityEvidenceDtoSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const modelRow = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, role, userId }) => {
          const [found] = await tx
            .select({
              id: workspaceModels.id,
              credentialId: workspaceModels.credentialId,
              providerKey: workspaceModels.providerKey,
              sharingScope: providerCredentials.sharingScope,
              createdByUserId: providerCredentials.createdByUserId,
            })
            .from(workspaceModels)
            .innerJoin(
              providerCredentials,
              and(
                eq(providerCredentials.workspaceId, workspaceModels.workspaceId),
                eq(providerCredentials.id, workspaceModels.credentialId)
              )
            )
            .where(
              and(
                eq(workspaceModels.workspaceId, workspaceId),
                eq(workspaceModels.id, request.params.workspaceModelId)
              )
            )
            .limit(1);
          if (!found) {
            throw new HttpError(404, "MODEL_NOT_FOUND", "Workspace model not found.");
          }
          if (found.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
            throw new HttpError(
              403,
              "FORBIDDEN",
              "Workspace-shared model probe requires admin or owner role."
            );
          }
          if (found.sharingScope === "personal" && found.createdByUserId !== userId) {
            throw new HttpError(404, "MODEL_NOT_FOUND", "Workspace model not found.");
          }
          return found;
        }
      );

      const decrypted = await resolveDecryptedCredentialForCall(ctx.db, ctx.getCipher(), {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        credentialId: modelRow.credentialId,
        expectedProviderKey: modelRow.providerKey as ProviderKey,
      });

      const adapter = ctx.adapters.get(modelRow.providerKey as ProviderKey);
      const evidence = await probeWorkspaceModel(ctx.db, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        workspaceModelId: modelRow.id,
        adapter,
        capabilitiesToProbe: request.body.capabilities as CapabilityName[] | undefined,
        authContext: {
          apiKey: decrypted.apiKey,
          baseUrl: decrypted.baseUrl ?? undefined,
          testFixture:
            modelRow.providerKey === "test_adapter" && ctx.testConnectionFixtureResolver
              ? ctx.testConnectionFixtureResolver(modelRow.credentialId)
              : undefined,
        },
      });

      return { evidence };
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/models/:workspaceModelId",
    {
      schema: {
        tags: ["Intelligence - Providers & Models"],
        summary: "Enable, verify, deprecate, or retire a workspace model",
        params: z.object({
          workspaceId: z.string().uuid(),
          workspaceModelId: z.string().uuid(),
        }),
        body: z.object({
          availabilityState: ModelAvailabilitySchema,
        }),
        response: {
          200: z.object({
            id: z.string().uuid(),
            availabilityState: ModelAvailabilitySchema,
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const saved = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, role, userId }) => {
          const [existingModel] = await tx
            .select({
              id: workspaceModels.id,
              sharingScope: providerCredentials.sharingScope,
              createdByUserId: providerCredentials.createdByUserId,
            })
            .from(workspaceModels)
            .innerJoin(
              providerCredentials,
              and(
                eq(providerCredentials.workspaceId, workspaceModels.workspaceId),
                eq(providerCredentials.id, workspaceModels.credentialId)
              )
            )
            .where(
              and(
                eq(workspaceModels.workspaceId, workspaceId),
                eq(workspaceModels.id, request.params.workspaceModelId)
              )
            )
            .limit(1);

          if (!existingModel) {
            throw new HttpError(404, "MODEL_NOT_FOUND", "Workspace model not found.");
          }
          if (existingModel.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
            throw new HttpError(
              403,
              "FORBIDDEN",
              "Workspace-shared model availability updates require admin or owner role."
            );
          }
          if (existingModel.sharingScope === "personal" && existingModel.createdByUserId !== userId) {
            throw new HttpError(404, "MODEL_NOT_FOUND", "Workspace model not found.");
          }

          const [updated] = await tx
            .update(workspaceModels)
            .set({
              availabilityState: request.body.availabilityState,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(workspaceModels.workspaceId, workspaceId),
                eq(workspaceModels.id, request.params.workspaceModelId)
              )
            )
            .returning({
              id: workspaceModels.id,
              availabilityState: workspaceModels.availabilityState,
            });

          if (!updated) {
            throw new HttpError(404, "MODEL_NOT_FOUND", "Workspace model not found.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "model.availability_updated",
            resourceType: "workspace_model",
            resourceId: updated.id,
            metadata: { availabilityState: updated.availabilityState },
          });

          return {
            id: updated.id,
            availabilityState: updated.availabilityState as z.infer<typeof ModelAvailabilitySchema>,
          };
        }
      );

      return saved;
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/routes",
    {
      schema: {
        tags: ["Intelligence - Routing & Limits"],
        summary: "List workspace model routing preferences and fallback chains",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(RouteRuleDtoSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const items = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const routes = await tx
            .select()
            .from(modelRoutes)
            .where(eq(modelRoutes.workspaceId, workspaceId));
          if (routes.length === 0) return [];

          const fbRows = await tx
            .select()
            .from(modelRouteFallbacks)
            .where(
              and(
                eq(modelRouteFallbacks.workspaceId, workspaceId),
                inArray(
                  modelRouteFallbacks.routeId,
                  routes.map((r) => r.id)
                )
              )
            )
            .orderBy(asc(modelRouteFallbacks.priorityOrder));

          const fbByRoute = new Map<string, string[]>();
          for (const fb of fbRows) {
            const list = fbByRoute.get(fb.routeId) ?? [];
            list.push(fb.workspaceModelId);
            fbByRoute.set(fb.routeId, list);
          }

          return routes.map((r) => ({
            id: r.id,
            workspaceId: r.workspaceId,
            taskCategory: r.taskCategory as z.infer<typeof TaskCategorySchema>,
            routerMode: r.routerMode as z.infer<typeof RouterModeSchema>,
            preferredModelId: r.preferredModelId,
            fallbackModelIds: fbByRoute.get(r.id) ?? [],
            updatedAt: r.updatedAt.toISOString(),
          }));
        }
      );
      return { items };
    }
  );

  typed.put(
    "/api/v1/workspaces/:workspaceId/routes/:taskCategory",
    {
      schema: {
        tags: ["Intelligence - Routing & Limits"],
        summary: "Configure routing mode, preferred model, and ordered fallback chain for a task category",
        params: z.object({
          workspaceId: z.string().uuid(),
          taskCategory: TaskCategorySchema,
        }),
        body: z.object({
          routerMode: RouterModeSchema,
          preferredModelId: z.string().uuid().nullable(),
          fallbackModelIds: z.array(z.string().uuid()).max(10).default([]),
        }),
        response: {
          200: z.object({ route: RouteRuleDtoSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const route = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, userId }) => {
          const checkModelIds = [
            ...(request.body.preferredModelId ? [request.body.preferredModelId] : []),
            ...request.body.fallbackModelIds,
          ];
          const uniqueCheck = Array.from(new Set(checkModelIds));
          if (uniqueCheck.length > 0) {
            const validRows = await tx
              .select({ id: workspaceModels.id })
              .from(workspaceModels)
              .innerJoin(
                providerCredentials,
                and(
                  eq(providerCredentials.workspaceId, workspaceModels.workspaceId),
                  eq(providerCredentials.id, workspaceModels.credentialId)
                )
              )
              .where(
                and(
                  eq(workspaceModels.workspaceId, workspaceId),
                  inArray(workspaceModels.id, uniqueCheck),
                  eq(providerCredentials.sharingScope, "workspace")
                )
              );
            if (validRows.length !== uniqueCheck.length) {
              throw new HttpError(
                400,
                "INVALID_ROUTE_MODEL",
                "Preferred or fallback model ID does not exist or is not a workspace-shared model."
              );
            }
          }

          const [saved] = await tx
            .insert(modelRoutes)
            .values({
              workspaceId,
              taskCategory: request.params.taskCategory,
              routerMode: request.body.routerMode,
              preferredModelId: request.body.preferredModelId,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [modelRoutes.workspaceId, modelRoutes.taskCategory],
              set: {
                routerMode: request.body.routerMode,
                preferredModelId: request.body.preferredModelId,
                updatedAt: new Date(),
              },
            })
            .returning();

          if (!saved) {
            throw new Error("Failed to save model route.");
          }

          await tx
            .delete(modelRouteFallbacks)
            .where(
              and(
                eq(modelRouteFallbacks.workspaceId, workspaceId),
                eq(modelRouteFallbacks.routeId, saved.id)
              )
            );

          const dedupFallbacks = Array.from(new Set(request.body.fallbackModelIds)).filter(
            (id) => id !== request.body.preferredModelId
          );
          for (let i = 0; i < dedupFallbacks.length; i++) {
            await tx.insert(modelRouteFallbacks).values({
              workspaceId,
              routeId: saved.id,
              workspaceModelId: dedupFallbacks[i]!,
              priorityOrder: i + 1,
            });
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "route.updated",
            resourceType: "model_route",
            resourceId: saved.id,
            metadata: {
              taskCategory: saved.taskCategory,
              routerMode: saved.routerMode,
              preferredModelId: saved.preferredModelId,
              fallbackCount: dedupFallbacks.length,
            },
          });

          return {
            id: saved.id,
            workspaceId: saved.workspaceId,
            taskCategory: saved.taskCategory as z.infer<typeof TaskCategorySchema>,
            routerMode: saved.routerMode as z.infer<typeof RouterModeSchema>,
            preferredModelId: saved.preferredModelId,
            fallbackModelIds: dedupFallbacks,
            updatedAt: saved.updatedAt.toISOString(),
          };
        }
      );

      return { route };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/routes/resolve",
    {
      schema: {
        tags: ["Intelligence - Routing & Limits"],
        summary: "Preview gateway model selection & explainability without executing inference",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: z.object({
          routerMode: RouterModeSchema.optional(),
          taskCategory: TaskCategorySchema.optional(),
          selectedModelId: z.string().uuid().optional(),
          platformCatalogModelId: z.string().uuid().optional(),
          streaming: z.boolean().default(true),
          requiredCapabilities: z.array(CapabilityNameSchema).optional(),
          preferNemotron: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            selection: z.object({
              routerMode: RouterModeSchema,
              taskCategory: TaskCategorySchema,
              selectedModelId: z.string().uuid().nullable(),
              platformCatalogModelId: z.string().uuid().nullable().optional(),
              credentialOwnership: z.enum(["workspace", "personal", "platform"]).optional(),
              providerKey: ProviderKeySchema,
              externalModelId: z.string(),
              routeReason: z.string(),
              requiredCapabilities: z.array(CapabilityNameSchema),
              preferenceApplied: z.string().nullable(),
              candidatesEvaluated: z.number().int(),
              candidatesExcluded: z.number().int(),
              fallbackOrderModelIds: z.array(z.string().uuid()),
            }),
          }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          429: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const res = await ctx.gateway.resolveRoute({
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        streaming: request.body.streaming,
        routerMode: request.body.routerMode,
        taskCategory: request.body.taskCategory,
        selectedModelId: request.body.selectedModelId,
        platformCatalogModelId: request.body.platformCatalogModelId,
        platformEnv: ctx.platformEnv,
        requiredCapabilities: request.body.requiredCapabilities,
        preferences:
          request.body.preferNemotron !== undefined
            ? { preferNemotron: request.body.preferNemotron }
            : undefined,
      });

      return {
        selection: {
          routerMode: res.selection.routerMode,
          taskCategory: res.selection.taskCategory,
          selectedModelId: res.selection.selectedModelId,
          platformCatalogModelId: res.selection.platformCatalogModelId ?? null,
          credentialOwnership: res.selection.credentialOwnership ?? "workspace",
          providerKey: res.selection.providerKey,
          externalModelId: res.selection.externalModelId,
          routeReason: res.selection.routeReason,
          requiredCapabilities: res.selection.requiredCapabilities,
          preferenceApplied: res.selection.preferenceApplied,
          candidatesEvaluated: res.selection.candidatesEvaluated,
          candidatesExcluded: res.selection.candidatesExcluded,
          fallbackOrderModelIds: res.selection.fallbackOrderModelIds,
        },
      };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/ai-limits",
    {
      schema: {
        tags: ["Intelligence - Routing & Limits"],
        summary: "Retrieve workspace AI rate, stream concurrency, and provider policy limits",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ limits: WorkspaceAiLimitsSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const limits = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId }) => {
          const [row] = await tx
            .select()
            .from(workspaceAiLimits)
            .where(eq(workspaceAiLimits.workspaceId, workspaceId))
            .limit(1);

          if (!row) {
            return {
              workspaceId,
              requestsPerUserPerMinute: 30,
              requestsPerWorkspacePerMinute: 120,
              maxConcurrentStreamsPerUser: 2,
              maxConcurrentStreamsPerWorkspace: 5,
              maxOutputTokensCap: null,
              allowFreeTrialProviders: true,
              allowedProviderKeys: null,
              updatedAt: new Date().toISOString(),
            };
          }

          return {
            workspaceId: row.workspaceId,
            requestsPerUserPerMinute: row.requestsPerUserPerMinute,
            requestsPerWorkspacePerMinute: row.requestsPerWorkspacePerMinute,
            maxConcurrentStreamsPerUser: row.maxConcurrentStreamsPerUser,
            maxConcurrentStreamsPerWorkspace: row.maxConcurrentStreamsPerWorkspace,
            maxOutputTokensCap: row.maxOutputTokensCap,
            allowFreeTrialProviders: row.allowFreeTrialProviders,
            allowedProviderKeys: (row.allowedProviderKeys as ProviderKey[] | null) ?? null,
            updatedAt: row.updatedAt.toISOString(),
          };
        }
      );

      return { limits };
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/ai-limits",
    {
      schema: {
        tags: ["Intelligence - Routing & Limits"],
        summary: "Update workspace AI rate, stream concurrency, and provider policy limits",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: UpdateWorkspaceAiLimitsSchema,
        response: {
          200: z.object({ limits: WorkspaceAiLimitsSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const limits = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, userId }) => {
          const [existing] = await tx
            .select()
            .from(workspaceAiLimits)
            .where(eq(workspaceAiLimits.workspaceId, workspaceId))
            .limit(1);

          const values = {
            workspaceId,
            requestsPerUserPerMinute:
              request.body.requestsPerUserPerMinute ?? existing?.requestsPerUserPerMinute ?? 30,
            requestsPerWorkspacePerMinute:
              request.body.requestsPerWorkspacePerMinute ??
              existing?.requestsPerWorkspacePerMinute ??
              120,
            maxConcurrentStreamsPerUser:
              request.body.maxConcurrentStreamsPerUser ??
              existing?.maxConcurrentStreamsPerUser ??
              2,
            maxConcurrentStreamsPerWorkspace:
              request.body.maxConcurrentStreamsPerWorkspace ??
              existing?.maxConcurrentStreamsPerWorkspace ??
              5,
            maxOutputTokensCap:
              request.body.maxOutputTokensCap !== undefined
                ? request.body.maxOutputTokensCap
                : (existing?.maxOutputTokensCap ?? null),
            allowFreeTrialProviders:
              request.body.allowFreeTrialProviders ?? existing?.allowFreeTrialProviders ?? true,
            allowedProviderKeys:
              request.body.allowedProviderKeys !== undefined
                ? request.body.allowedProviderKeys
                : (existing?.allowedProviderKeys ?? null),
            updatedAt: new Date(),
          };

          const [saved] = await tx
            .insert(workspaceAiLimits)
            .values(values)
            .onConflictDoUpdate({
              target: workspaceAiLimits.workspaceId,
              set: values,
            })
            .returning();

          if (!saved) throw new Error("Failed to save workspace AI limits.");

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "ai_limits.updated",
            resourceType: "workspace_ai_limits",
            resourceId: workspaceId,
            metadata: request.body,
          });

          return {
            workspaceId: saved.workspaceId,
            requestsPerUserPerMinute: saved.requestsPerUserPerMinute,
            requestsPerWorkspacePerMinute: saved.requestsPerWorkspacePerMinute,
            maxConcurrentStreamsPerUser: saved.maxConcurrentStreamsPerUser,
            maxConcurrentStreamsPerWorkspace: saved.maxConcurrentStreamsPerWorkspace,
            maxOutputTokensCap: saved.maxOutputTokensCap,
            allowFreeTrialProviders: saved.allowFreeTrialProviders,
            allowedProviderKeys: (saved.allowedProviderKeys as ProviderKey[] | null) ?? null,
            updatedAt: saved.updatedAt.toISOString(),
          };
        }
      );

      return { limits };
    }
  );
}
