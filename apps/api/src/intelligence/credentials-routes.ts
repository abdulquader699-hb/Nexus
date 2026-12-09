import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { auditEvents, providerCredentials, withWorkspaceScope } from "@nexus/db";
import { ProviderAdapterError } from "@nexus/provider-adapters";
import { resolveDecryptedCredentialForCall, sanitizeGatewayErrorMessage } from "@nexus/provider-gateway";
import {
  loadOllamaIsolationConfig,
  redactSensitiveObject,
  validateExternalEndpointUrl,
  validateIsolatedOllamaUrl,
} from "@nexus/security";
import {
  ApiErrorSchema,
  CreateProviderCredentialSchema,
  ProviderCredentialSummarySchema,
  UpdateProviderCredentialSchema,
  type ProviderCredentialSummaryDto,
  type ProviderKey,
} from "@nexus/shared-types";
import {
  HttpError,
  isPlatformManagedCredentialConfigured,
  type IntelligenceContext,
} from "./context.js";

function toCredentialSummary(
  row: typeof providerCredentials.$inferSelect
): ProviderCredentialSummaryDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    createdByUserId: row.createdByUserId ?? null,
    providerKey: row.providerKey as ProviderKey,
    nickname: row.nickname,
    sharingScope: (row.sharingScope as "personal" | "workspace") ?? "workspace",
    baseUrl: row.baseUrl,
    keyVersion: row.keyVersion,
    keyFingerprint: row.keyFingerprint,
    isEnabled: row.isEnabled,
    priority: row.priority,
    billingClassification:
      row.billingClassification as ProviderCredentialSummaryDto["billingClassification"],
    dataRetentionPolicy:
      row.dataRetentionPolicy as ProviderCredentialSummaryDto["dataRetentionPolicy"],
    termsVerifiedAt: row.termsVerifiedAt ? row.termsVerifiedAt.toISOString() : null,
    termsEvidenceSource: row.termsEvidenceSource,
    lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function validateCredentialBaseUrl(
  providerKey: ProviderKey,
  baseUrl: string | null | undefined
): Promise<void> {
  if (!baseUrl) return;
  if (providerKey === "ollama") {
    validateIsolatedOllamaUrl(baseUrl, loadOllamaIsolationConfig());
    return;
  }
  await validateExternalEndpointUrl(baseUrl);
}

export function registerCredentialRoutes(
  app: FastifyInstance,
  ctx: IntelligenceContext
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/v1/workspaces/:workspaceId/credentials",
    {
      schema: {
        tags: ["Intelligence - Credentials"],
        summary: "List accessible workspace & personal credentials (never returns secrets)",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z
            .object({
              items: z.array(ProviderCredentialSummarySchema),
              platformManagedAvailable: z.boolean(),
            })
            .meta({
              examples: [
                {
                  items: [],
                  platformManagedAvailable: false,
                },
              ],
            }),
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
          const rows = await tx
            .select()
            .from(providerCredentials)
            .where(eq(providerCredentials.workspaceId, workspaceId))
            .orderBy(providerCredentials.priority, desc(providerCredentials.updatedAt));
          return rows.map(toCredentialSummary);
        }
      );

      return {
        items,
        platformManagedAvailable: isPlatformManagedCredentialConfigured(),
      };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/credentials",
    {
      schema: {
        tags: ["Intelligence - Credentials"],
        summary: "Add an AES-256-GCM encrypted provider credential",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: CreateProviderCredentialSchema.meta({
          examples: [
            {
              providerKey: "nvidia",
              nickname: "Workspace NVIDIA NIM",
              sharingScope: "workspace",
              secret: "nvapi-example-write-only",
              billingClassification: "free_trial",
              dataRetentionPolicy: "may_retain_for_improvement",
            },
          ],
        }),
        response: {
          201: z.object({ credential: ProviderCredentialSummarySchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const sharingScope = request.body.sharingScope;
      const minimumRole = sharingScope === "workspace" ? "admin" : "member";

      // Verify workspace membership and role BEFORE resolving/probing external URL DNS
      await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole },
        async () => undefined
      );

      await validateCredentialBaseUrl(request.body.providerKey, request.body.baseUrl);
      const credentialId = randomUUID();
      const encrypted =
        request.body.secret !== undefined
          ? ctx.getCipher().encrypt(request.body.secret, {
              workspaceId: request.params.workspaceId,
              credentialId,
              providerKey: request.body.providerKey,
            })
          : null;

      const created = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole },
        async ({ tx, workspaceId, userId }) => {
          const [inserted] = await tx
            .insert(providerCredentials)
            .values({
              id: credentialId,
              workspaceId,
              createdByUserId: userId,
              providerKey: request.body.providerKey,
              nickname: request.body.nickname,
              sharingScope,
              baseUrl: request.body.baseUrl ?? null,
              encryptedSecret: encrypted?.encryptedSecret ?? null,
              encryptionVersion: encrypted?.encryptionVersion ?? 1,
              keyVersion: encrypted?.keyVersion ?? 1,
              keyFingerprint: encrypted?.keyFingerprint ?? "unauthenticated",
              isEnabled: true,
              priority: request.body.priority ?? 100,
              billingClassification: request.body.billingClassification,
              dataRetentionPolicy: request.body.dataRetentionPolicy,
              termsVerifiedAt: request.body.termsVerifiedAt
                ? new Date(request.body.termsVerifiedAt)
                : null,
              termsEvidenceSource: request.body.termsEvidenceSource ?? null,
            })
            .returning();

          if (!inserted) {
            throw new Error("Failed to insert provider credential.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "credential.created",
            resourceType: "provider_credential",
            resourceId: inserted.id,
            metadata: redactSensitiveObject({
              providerKey: inserted.providerKey,
              nickname: inserted.nickname,
              sharingScope: inserted.sharingScope,
              keyFingerprint: inserted.keyFingerprint,
            }),
          });

          return toCredentialSummary(inserted);
        }
      );

      return reply.status(201).send({ credential: created });
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/credentials/:credentialId",
    {
      schema: {
        tags: ["Intelligence - Credentials"],
        summary: "Update credential metadata, secret, activation, or workspace sharing",
        params: z.object({
          workspaceId: z.string().uuid(),
          credentialId: z.string().uuid(),
        }),
        body: UpdateProviderCredentialSchema,
        response: {
          200: z.object({ credential: ProviderCredentialSummarySchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const updated = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId, role }) => {
          const [existing] = await tx
            .select()
            .from(providerCredentials)
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, request.params.credentialId)
              )
            )
            .limit(1);

          if (!existing) {
            throw new HttpError(404, "CREDENTIAL_NOT_FOUND", "Provider credential not found.");
          }

          const isAdminOrOwner = role === "owner" || role === "admin";
          const nextScope =
            request.body.sharingScope ??
            (existing.sharingScope as "personal" | "workspace");

          if (existing.sharingScope === "personal" && existing.createdByUserId !== userId) {
            throw new HttpError(403, "FORBIDDEN", "Personal credentials are private to their owner.");
          }
          if (
            (existing.sharingScope === "workspace" || nextScope === "workspace") &&
            !isAdminOrOwner
          ) {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only workspace owner/admin may manage or share workspace credentials."
            );
          }
          if (
            request.body.sharingScope !== undefined &&
            request.body.sharingScope !== existing.sharingScope &&
            existing.createdByUserId !== userId
          ) {
            throw new HttpError(
              403,
              "FORBIDDEN",
              "Only the credential creator may change sharing scope."
            );
          }

          if (request.body.baseUrl !== undefined && request.body.baseUrl !== null) {
            await validateCredentialBaseUrl(
              existing.providerKey as ProviderKey,
              request.body.baseUrl
            );
          }

          const reEncrypted =
            request.body.secret !== undefined
              ? ctx.getCipher().encrypt(request.body.secret, {
                  workspaceId,
                  credentialId: existing.id,
                  providerKey: existing.providerKey,
                })
              : null;

          const [saved] = await tx
            .update(providerCredentials)
            .set({
              ...(request.body.nickname !== undefined ? { nickname: request.body.nickname } : {}),
              ...(request.body.sharingScope !== undefined
                ? { sharingScope: request.body.sharingScope }
                : {}),
              ...(request.body.baseUrl !== undefined ? { baseUrl: request.body.baseUrl } : {}),
              ...(request.body.isEnabled !== undefined ? { isEnabled: request.body.isEnabled } : {}),
              ...(request.body.priority !== undefined ? { priority: request.body.priority } : {}),
              ...(request.body.billingClassification !== undefined
                ? { billingClassification: request.body.billingClassification }
                : {}),
              ...(request.body.dataRetentionPolicy !== undefined
                ? { dataRetentionPolicy: request.body.dataRetentionPolicy }
                : {}),
              ...(request.body.termsVerifiedAt !== undefined
                ? {
                    termsVerifiedAt: request.body.termsVerifiedAt
                      ? new Date(request.body.termsVerifiedAt)
                      : null,
                  }
                : {}),
              ...(request.body.termsEvidenceSource !== undefined
                ? { termsEvidenceSource: request.body.termsEvidenceSource }
                : {}),
              ...(reEncrypted
                ? {
                    encryptedSecret: reEncrypted.encryptedSecret,
                    encryptionVersion: reEncrypted.encryptionVersion,
                    keyVersion: reEncrypted.keyVersion,
                    keyFingerprint: reEncrypted.keyFingerprint,
                  }
                : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, existing.id)
              )
            )
            .returning();

          if (!saved) {
            throw new Error("Credential update failed.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "credential.updated",
            resourceType: "provider_credential",
            resourceId: saved.id,
            metadata: redactSensitiveObject({
              providerKey: saved.providerKey,
              isEnabled: saved.isEnabled,
              sharingScope: saved.sharingScope,
              secretRotated: Boolean(reEncrypted),
            }),
          });

          return toCredentialSummary(saved);
        }
      );

      return { credential: updated };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/credentials/:credentialId/test",
    {
      schema: {
        tags: ["Intelligence - Credentials"],
        summary: "Test credential connectivity via ProviderAdapter without exposing secrets",
        params: z.object({
          workspaceId: z.string().uuid(),
          credentialId: z.string().uuid(),
        }),
        response: {
          200: z
            .object({
              ok: z.boolean(),
              providerKey: z.string(),
              discoveredCount: z.number().int(),
              sampleModels: z.array(z.string()),
              latencyMs: z.number().int(),
              errorCode: z.string().nullable(),
              errorMessage: z.string().nullable(),
            })
            .meta({
              examples: [
                {
                  ok: true,
                  providerKey: "nvidia",
                  discoveredCount: 12,
                  sampleModels: ["nvidia/llama-3.1-nemotron-70b-instruct"],
                  latencyMs: 145,
                  errorCode: null,
                  errorMessage: null,
                },
              ],
            }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const credMeta = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId, role }) => {
          const [row] = await tx
            .select()
            .from(providerCredentials)
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, request.params.credentialId)
              )
            )
            .limit(1);

          if (!row) {
            throw new HttpError(404, "CREDENTIAL_NOT_FOUND", "Provider credential not found.");
          }
          if (row.sharingScope === "personal" && row.createdByUserId !== userId) {
            throw new HttpError(403, "FORBIDDEN", "Personal credentials are private to their owner.");
          }
          if (row.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only workspace owner/admin may test workspace credentials."
            );
          }
          return row;
        }
      );

      const decrypted = await resolveDecryptedCredentialForCall(ctx.db, ctx.getCipher(), {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        credentialId: credMeta.id,
        expectedProviderKey: credMeta.providerKey as ProviderKey,
      });

      const started = Date.now();
      const adapter = ctx.adapters.get(credMeta.providerKey as ProviderKey);
      let ok = false;
      let discoveredCount = 0;
      let sampleModels: string[] = [];
      let errorCode: string | null = null;
      let errorMessage: string | null = null;

      try {
        const models = await adapter.discoverModels({
          apiKey: decrypted.apiKey,
          baseUrl: decrypted.baseUrl ?? undefined,
          testFixture:
            credMeta.providerKey === "test_adapter" && ctx.testConnectionFixtureResolver
              ? ctx.testConnectionFixtureResolver(credMeta.id)
              : undefined,
        });
        ok = true;
        discoveredCount = models.length;
        sampleModels = models.slice(0, 5).map((m) => m.externalModelId);
      } catch (err) {
        ok = false;
        const norm =
          err instanceof ProviderAdapterError
            ? err
            : new ProviderAdapterError({
                providerKey: credMeta.providerKey as ProviderKey,
                errorClass: "network_error",
                message: err instanceof Error ? err.message : "Provider connection test failed.",
              });
        errorCode = norm.errorClass;
        errorMessage = sanitizeGatewayErrorMessage(norm.message, [decrypted.apiKey]);
      }

      const latencyMs = Math.max(0, Date.now() - started);

      await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          await tx
            .update(providerCredentials)
            .set({
              ...(ok
                ? { lastSuccessAt: new Date(), lastErrorCode: null, lastErrorMessage: null }
                : { lastErrorCode: errorCode, lastErrorMessage: errorMessage }),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, credMeta.id)
              )
            );

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "credential.tested",
            resourceType: "provider_credential",
            resourceId: credMeta.id,
            metadata: { ok, errorCode, discoveredCount, latencyMs },
          });
        }
      );

      return {
        ok,
        providerKey: credMeta.providerKey,
        discoveredCount,
        sampleModels,
        latencyMs,
        errorCode,
        errorMessage,
      };
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/credentials/:credentialId",
    {
      schema: {
        tags: ["Intelligence - Credentials"],
        summary: "Delete a provider credential (cascades workspace models)",
        params: z.object({
          workspaceId: z.string().uuid(),
          credentialId: z.string().uuid(),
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
      const sess = await ctx.requireSession(request);
      await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId, role }) => {
          const [existing] = await tx
            .select()
            .from(providerCredentials)
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, request.params.credentialId)
              )
            )
            .limit(1);

          if (!existing) {
            throw new HttpError(404, "CREDENTIAL_NOT_FOUND", "Provider credential not found.");
          }
          if (existing.sharingScope === "personal" && existing.createdByUserId !== userId) {
            throw new HttpError(403, "FORBIDDEN", "Personal credentials are private to their owner.");
          }
          if (existing.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only workspace owner/admin may delete workspace credentials."
            );
          }

          await tx
            .delete(providerCredentials)
            .where(
              and(
                eq(providerCredentials.workspaceId, workspaceId),
                eq(providerCredentials.id, existing.id)
              )
            );

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "credential.deleted",
            resourceType: "provider_credential",
            resourceId: existing.id,
            metadata: { providerKey: existing.providerKey, sharingScope: existing.sharingScope },
          });
        }
      );

      return { deleted: true };
    }
  );
}
