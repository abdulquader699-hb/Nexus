import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  companionDevices,
  companionPairings,
  humanApprovalRequests,
  projectLocalBindings,
  projects,
  securityAuditEvents,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import { hashDeletedEntityId } from "@nexus/security";
import {
  ApiErrorSchema,
  CompanionDeviceSummarySchema,
  CompanionPairingSummarySchema,
  ConfirmCompanionPairingSchema,
  CreateCompanionPairingSchema,
  ExchangeCompanionPairingSchema,
  ProjectLocalBindingSummarySchema,
  UpsertProjectLocalBindingSchema,
} from "@nexus/shared-types";
import { type CompanionHub, CompanionHubError } from "./companion-hub.js";
import { HttpError, type SessionInfo } from "./intelligence/context.js";

const PAIRING_TTL_MS = 5 * 60_000;
const SAS_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateSasCode(): string {
  const bytes = randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += SAS_ALPHABET[bytes[i]! % SAS_ALPHABET.length]!;
  }
  return code;
}

function validateEd25519SpkiPem(publicKeyPem: string): { fingerprint: string } {
  let keyObj;
  try {
    keyObj = createPublicKey(publicKeyPem);
  } catch {
    throw new HttpError(400, "INVALID_PUBLIC_KEY", "Device publicKeyPem is not a valid PEM public key.");
  }
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new HttpError(400, "UNSUPPORTED_KEY_TYPE", "Companion devices must use Ed25519 public keys.");
  }
  const spki = keyObj.export({ type: "spki", format: "der" });
  const digest = createHash("sha256").update(spki).digest("hex").slice(0, 16);
  return { fingerprint: `ed25519:${digest}` };
}

function toDeviceDto(row: typeof companionDevices.$inferSelect, isConnected: boolean) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    deviceName: row.deviceName,
    osPlatform: row.osPlatform,
    keyFingerprint: row.keyFingerprint,
    status: row.status,
    isConnected,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toPairingDto(row: typeof companionPairings.$inferSelect) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    sasCode: row.sasCode,
    deviceName: row.deviceName,
    osPlatform: row.osPlatform,
    keyFingerprint: row.keyFingerprint,
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toBindingDto(row: typeof projectLocalBindings.$inferSelect) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    userId: row.userId,
    deviceId: row.deviceId,
    executionMode: row.executionMode,
    wslDistro: row.wslDistro,
    rootPathHash: row.rootPathHash,
    displayRootLabel: row.displayRootLabel,
    isActive: row.isActive,
    lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function registerCompanionRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
    hub: CompanionHub;
  }
): void {
  const { db, requireSession, hub } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Outbound Ed25519-authenticated WSS endpoint dialed by apps/companion
  app.get("/api/v1/companion/ws", { websocket: true }, (socket) => {
    void hub.attachSocket(socket);
  });

  // 1. Initiate a short-lived pairing session (authenticated workspace member+)
  typed.post(
    "/api/v1/workspaces/:workspaceId/companion/pairings",
    {
      schema: {
        tags: ["Companion"],
        summary: "Initiate a one-time Workstation Companion pairing code and SAS challenge",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: CreateCompanionPairingSchema.partial().default({}),
        response: {
          201: z.object({
            pairing: CompanionPairingSummarySchema,
            pairingCode: z.string(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await requireSession(request);
      const { workspaceId } = request.params;
      const rawPairingCode = randomBytes(24).toString("base64url");
      const tokenHash = createHash("sha256").update(rawPairingCode).digest("hex");
      const sasCode = generateSasCode();
      const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);

      const created = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member", requireActiveWorkspace: true },
        async ({ tx }) => {
          const [row] = await tx
            .insert(companionPairings)
            .values({
              workspaceId,
              userId: sess.user.id,
              tokenHash,
              sasCode,
              deviceName: request.body.deviceNameHint ?? null,
              status: "pending",
              expiresAt,
            })
            .returning();

          if (!row) {
            throw new Error("Failed to insert companion pairing.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "companion.pairing_initiated",
            resourceType: "companion_pairing",
            resourceId: row.id,
            metadata: { expiresAt: expiresAt.toISOString() },
          });

          return row;
        }
      );

      return reply.status(201).send({
        pairing: toPairingDto(created),
        pairingCode: rawPairingCode,
      });
    }
  );

  // 2. Companion CLI calls this unauthenticated endpoint possessing the 256-bit one-time pairingCode
  typed.post(
    "/api/v1/companion/pairings/exchange",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["Companion"],
        summary: "Exchange one-time pairing code for public key registration (awaiting SAS confirmation)",
        body: ExchangeCompanionPairingSchema,
        response: {
          200: z.object({
            pairingId: z.string().uuid(),
            workspaceId: z.string().uuid(),
            sasCode: z.string(),
            suggestedDeviceId: z.string().uuid(),
          }),
          400: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const { fingerprint } = validateEd25519SpkiPem(request.body.publicKeyPem);
      const tokenHash = createHash("sha256").update(request.body.pairingCode.trim()).digest("hex");

      return db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT set_config('app.current_pairing_token_hash', ${tokenHash}, true)`
        );

        const [row] = await tx
          .select()
          .from(companionPairings)
          .where(eq(companionPairings.tokenHash, tokenHash))
          .for("update")
          .limit(1);

        if (!row) {
          throw new HttpError(409, "INVALID_PAIRING_CODE", "Pairing code is invalid or unknown.");
        }
        if (row.expiresAt.getTime() <= Date.now()) {
          await tx
            .update(companionPairings)
            .set({ status: "expired" })
            .where(eq(companionPairings.id, row.id));
          throw new HttpError(409, "PAIRING_EXPIRED", "Pairing challenge has expired.");
        }
        if (row.status !== "pending") {
          throw new HttpError(
            409,
            "PAIRING_ALREADY_USED",
            `Pairing challenge cannot be exchanged in state '${row.status}'.`
          );
        }

        const [updated] = await tx
          .update(companionPairings)
          .set({
            deviceName: request.body.deviceName,
            osPlatform: request.body.osPlatform,
            companionVersion: request.body.companionVersion,
            publicKeyPem: request.body.publicKeyPem,
            keyFingerprint: fingerprint,
            status: "awaiting_confirm",
          })
          .where(eq(companionPairings.id, row.id))
          .returning();

        if (!updated) {
          throw new Error("Failed to update pairing state during exchange.");
        }

        return {
          pairingId: updated.id,
          workspaceId: updated.workspaceId,
          sasCode: updated.sasCode,
          suggestedDeviceId: updated.id,
        };
      });
    }
  );

  // 3. List user's own pending/awaiting pairings inside this workspace
  typed.get(
    "/api/v1/workspaces/:workspaceId/companion/pairings",
    {
      schema: {
        tags: ["Companion"],
        summary: "List current user's active or awaiting-confirmation Companion pairings",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(CompanionPairingSummarySchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId } = request.params;

      const rows = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select()
            .from(companionPairings)
            .where(
              and(
                eq(companionPairings.workspaceId, workspaceId),
                eq(companionPairings.userId, sess.user.id)
              )
            )
            .orderBy(desc(companionPairings.createdAt))
            .limit(20)
      );

      return { items: rows.map(toPairingDto) };
    }
  );

  // 4. Confirm exchanged pairing via Short Authentication String (SAS)
  typed.post(
    "/api/v1/workspaces/:workspaceId/companion/pairings/:pairingId/confirm",
    {
      schema: {
        tags: ["Companion"],
        summary: "Confirm a Companion pairing using its Short Authentication String (SAS)",
        params: z.object({ workspaceId: z.string().uuid(), pairingId: z.string().uuid() }),
        body: ConfirmCompanionPairingSchema.extend({
          deviceId: z.string().uuid().optional(),
        }),
        response: {
          200: z.object({ device: CompanionDeviceSummarySchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, pairingId } = request.params;

      const createdDevice = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member", requireActiveWorkspace: true },
        async ({ tx }) => {
          const [pairing] = await tx
            .select()
            .from(companionPairings)
            .where(
              and(
                eq(companionPairings.id, pairingId),
                eq(companionPairings.workspaceId, workspaceId),
                eq(companionPairings.userId, sess.user.id)
              )
            )
            .for("update")
            .limit(1);

          if (!pairing) {
            throw new HttpError(404, "PAIRING_NOT_FOUND", "Companion pairing session not found.");
          }
          if (pairing.expiresAt.getTime() <= Date.now()) {
            await tx
              .update(companionPairings)
              .set({ status: "expired" })
              .where(eq(companionPairings.id, pairing.id));
            throw new HttpError(409, "PAIRING_EXPIRED", "Pairing challenge has expired.");
          }
          if (pairing.status !== "awaiting_confirm" || !pairing.publicKeyPem || !pairing.osPlatform) {
            throw new HttpError(
              409,
              "PAIRING_NOT_READY",
              "Workstation has not yet completed key exchange for this pairing."
            );
          }
          if (pairing.sasCode.toUpperCase() !== request.body.sasCode.trim().toUpperCase()) {
            throw new HttpError(
              409,
              "SAS_MISMATCH",
              "Short Authentication String verification failed; pairing rejected."
            );
          }

          await tx
            .update(companionPairings)
            .set({ status: "confirmed", confirmedAt: new Date() })
            .where(eq(companionPairings.id, pairing.id));

          const [deviceRow] = await tx
            .insert(companionDevices)
            .values({
              id: request.body.deviceId ?? pairing.id,
              workspaceId,
              userId: sess.user.id,
              deviceName: pairing.deviceName ?? "Workstation",
              osPlatform: pairing.osPlatform,
              publicKeyPem: pairing.publicKeyPem,
              keyFingerprint: pairing.keyFingerprint ?? "ed25519",
              status: "active",
            })
            .returning();

          if (!deviceRow) {
            throw new Error("Failed to register confirmed companion device.");
          }

          await tx.insert(securityAuditEvents).values({
            workspaceId,
            actorUserId: sess.user.id,
            actorUserIdHash: hashDeletedEntityId("user", sess.user.id),
            action: "companion.device_paired",
            resourceType: "companion_device",
            resourceId: deviceRow.id,
            metadata: {
              osPlatform: deviceRow.osPlatform,
              keyFingerprint: deviceRow.keyFingerprint,
            },
          });

          return deviceRow;
        }
      );

      return { device: toDeviceDto(createdDevice, hub.isDeviceConnected(createdDevice.id)) };
    }
  );

  // 5. List current user's paired Companion devices (owner-private FORCE RLS)
  typed.get(
    "/api/v1/workspaces/:workspaceId/companion/devices",
    {
      schema: {
        tags: ["Companion"],
        summary: "List current user's paired Companion workstations in this workspace",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(CompanionDeviceSummarySchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId } = request.params;

      const rows = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select()
            .from(companionDevices)
            .where(
              and(
                eq(companionDevices.workspaceId, workspaceId),
                eq(companionDevices.userId, sess.user.id)
              )
            )
            .orderBy(desc(companionDevices.createdAt))
      );

      return {
        items: rows.map((r) => toDeviceDto(r, r.status === "active" && hub.isDeviceConnected(r.id))),
      };
    }
  );

  // 6. Revoke a paired Companion device and immediately terminate active WSS connection & child processes
  typed.delete(
    "/api/v1/workspaces/:workspaceId/companion/devices/:deviceId",
    {
      schema: {
        tags: ["Companion"],
        summary: "Revoke a paired Companion device and disconnect its active session",
        params: z.object({ workspaceId: z.string().uuid(), deviceId: z.string().uuid() }),
        response: {
          200: z.object({ revoked: z.boolean(), deviceId: z.string().uuid() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, deviceId } = request.params;

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [existing] = await tx
            .select()
            .from(companionDevices)
            .where(
              and(
                eq(companionDevices.id, deviceId),
                eq(companionDevices.workspaceId, workspaceId),
                eq(companionDevices.userId, sess.user.id)
              )
            )
            .limit(1);

          if (!existing) {
            throw new HttpError(404, "DEVICE_NOT_FOUND", "Companion device not found.");
          }

          await tx
            .update(companionDevices)
            .set({
              status: "revoked",
              revokedAt: new Date(),
              revokedReason: "Revoked via NEXUS API",
            })
            .where(eq(companionDevices.id, deviceId));

          await tx
            .update(projectLocalBindings)
            .set({ isActive: false, revokedAt: new Date(), updatedAt: new Date() })
            .where(
              and(
                eq(projectLocalBindings.workspaceId, workspaceId),
                eq(projectLocalBindings.userId, sess.user.id),
                eq(projectLocalBindings.deviceId, deviceId)
              )
            );

          await tx
            .update(humanApprovalRequests)
            .set({
              status: "denied",
              decisionReason: "Revoked when Companion device was revoked.",
              decidedAt: new Date(),
              claimToken: null,
              replayPayload: null,
              replayPayloadEnc: null,
              replayEncryptionVersion: null,
              replayKeyVersion: null,
            })
            .where(
              and(
                eq(humanApprovalRequests.workspaceId, workspaceId),
                eq(humanApprovalRequests.userId, sess.user.id),
                eq(humanApprovalRequests.deviceId, deviceId),
                inArray(humanApprovalRequests.status, ["pending", "approved"])
              )
            );

          await tx.insert(securityAuditEvents).values({
            workspaceId,
            actorUserId: sess.user.id,
            actorUserIdHash: hashDeletedEntityId("user", sess.user.id),
            action: "companion.device_revoked",
            resourceType: "companion_device",
            resourceId: deviceId,
            metadata: { keyFingerprint: existing.keyFingerprint },
          });
        }
      );

      hub.revokeAndDisconnectDevice(deviceId, "Device revoked by user");
      return { revoked: true, deviceId };
    }
  );

  // 7. Project-local bindings (per-user FORCE RLS)
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/local-bindings",
    {
      schema: {
        tags: ["Companion"],
        summary: "List user's local Companion project bindings",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(ProjectLocalBindingSummarySchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;

      const rows = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select()
            .from(projectLocalBindings)
            .where(
              and(
                eq(projectLocalBindings.workspaceId, workspaceId),
                eq(projectLocalBindings.projectId, projectId),
                eq(projectLocalBindings.userId, sess.user.id)
              )
            )
            .orderBy(desc(projectLocalBindings.updatedAt))
      );

      return { items: rows.map(toBindingDto) };
    }
  );

  typed.put(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/local-bindings",
    {
      schema: {
        tags: ["Companion"],
        summary: "Register or update API metadata for a user's project-local Companion binding",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: UpsertProjectLocalBindingSchema,
        response: {
          200: z.object({ binding: ProjectLocalBindingSummarySchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const body = request.body;

      const binding = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member", requireActiveWorkspace: true },
        async ({ tx }) => {
          const [proj] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.workspaceId, workspaceId), eq(projects.id, projectId)))
            .limit(1);
          if (!proj) {
            throw new HttpError(404, "PROJECT_NOT_FOUND", "Workspace project not found.");
          }

          const [device] = await tx
            .select()
            .from(companionDevices)
            .where(
              and(
                eq(companionDevices.id, body.deviceId),
                eq(companionDevices.workspaceId, workspaceId),
                eq(companionDevices.userId, sess.user.id)
              )
            )
            .limit(1);
          if (!device) {
            throw new HttpError(
              404,
              "DEVICE_NOT_FOUND",
              "Paired Companion device not found for current user."
            );
          }
          if (device.status !== "active") {
            throw new HttpError(
              409,
              "DEVICE_REVOKED",
              "Cannot bind a project to a revoked Companion device."
            );
          }

          const wslDistro = body.executionMode === "wsl2_ubuntu_2404" ? "Ubuntu-24.04" : null;
          const now = new Date();

          const [existing] = await tx
            .select()
            .from(projectLocalBindings)
            .where(
              and(
                eq(projectLocalBindings.workspaceId, workspaceId),
                eq(projectLocalBindings.projectId, projectId),
                eq(projectLocalBindings.userId, sess.user.id),
                eq(projectLocalBindings.deviceId, body.deviceId)
              )
            )
            .limit(1);

          const saved = existing
            ? (
                await tx
                  .update(projectLocalBindings)
                  .set({
                    executionMode: body.executionMode,
                    wslDistro,
                    rootPathHash: body.rootPathHash.toLowerCase(),
                    displayRootLabel: body.displayRootLabel,
                    isActive: true,
                    revokedAt: null,
                    updatedAt: now,
                  })
                  .where(eq(projectLocalBindings.id, existing.id))
                  .returning()
              )[0]
            : (
                await tx
                  .insert(projectLocalBindings)
                  .values({
                    workspaceId,
                    projectId,
                    userId: sess.user.id,
                    deviceId: body.deviceId,
                    executionMode: body.executionMode,
                    wslDistro,
                    rootPathHash: body.rootPathHash.toLowerCase(),
                    displayRootLabel: body.displayRootLabel,
                    isActive: true,
                  })
                  .returning()
              )[0];

          if (!saved) {
            throw new Error("Failed to persist project local binding.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "companion.project_binding_updated",
            resourceType: "project_local_binding",
            resourceId: saved.id,
            metadata: { projectId, deviceId: body.deviceId, executionMode: body.executionMode },
          });

          return saved;
        }
      );

      return { binding: toBindingDto(binding) };
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/local-bindings/:bindingId",
    {
      schema: {
        tags: ["Companion"],
        summary: "Revoke a project-local Companion binding",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          bindingId: z.string().uuid(),
        }),
        response: {
          200: z.object({ revoked: z.boolean(), bindingId: z.string().uuid() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId, bindingId } = request.params;

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [row] = await tx
            .select()
            .from(projectLocalBindings)
            .where(
              and(
                eq(projectLocalBindings.id, bindingId),
                eq(projectLocalBindings.workspaceId, workspaceId),
                eq(projectLocalBindings.projectId, projectId),
                eq(projectLocalBindings.userId, sess.user.id)
              )
            )
            .limit(1);
          if (!row) {
            throw new HttpError(404, "BINDING_NOT_FOUND", "Project local binding not found.");
          }
          await tx
            .update(projectLocalBindings)
            .set({ isActive: false, revokedAt: new Date(), updatedAt: new Date() })
            .where(eq(projectLocalBindings.id, bindingId));

          await tx.insert(securityAuditEvents).values({
            workspaceId,
            actorUserId: sess.user.id,
            actorUserIdHash: hashDeletedEntityId("user", sess.user.id),
            action: "companion.project_binding_revoked",
            resourceType: "project_local_binding",
            resourceId: bindingId,
            metadata: { projectId, deviceId: row.deviceId },
          });
        }
      );

      return { revoked: true, bindingId };
    }
  );

  // 8. Real live verification probe through all 3 boundaries (API -> signed WSS -> Companion OS grant & realpath)
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/local-bindings/:bindingId/verify",
    {
      schema: {
        tags: ["Companion"],
        summary: "Verify live Companion access against locally confirmed OS project grant",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          bindingId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            verified: z.boolean(),
            entryCount: z.number().int(),
            sampleNames: z.array(z.string()),
            verifiedAt: z.string(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId, bindingId } = request.params;

      const context = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, role }) => {
          const [binding] = await tx
            .select()
            .from(projectLocalBindings)
            .where(
              and(
                eq(projectLocalBindings.id, bindingId),
                eq(projectLocalBindings.workspaceId, workspaceId),
                eq(projectLocalBindings.projectId, projectId),
                eq(projectLocalBindings.userId, sess.user.id)
              )
            )
            .limit(1);

          if (!binding) {
            throw new HttpError(404, "BINDING_NOT_FOUND", "Project local binding not found.");
          }
          if (!binding.isActive) {
            throw new HttpError(409, "BINDING_REVOKED", "Project local binding is revoked.");
          }
          return { binding, role };
        }
      );

      try {
        const result = await hub.dispatchRpc<{
          entries: Array<{ name: string; kind: string; relativePath: string }>;
        }>({
          deviceId: context.binding.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: context.role,
          executionMode: context.binding.executionMode,
          toolKey: "fs.list_dir",
          operation: { kind: "list_dir", relativePath: "." },
        });

        const verifiedAt = new Date();
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx
              .update(projectLocalBindings)
              .set({ lastVerifiedAt: verifiedAt, updatedAt: verifiedAt })
              .where(eq(projectLocalBindings.id, bindingId));
          }
        );

        return {
          verified: true,
          entryCount: result.entries.length,
          sampleNames: result.entries.slice(0, 10).map((e) => e.name),
          verifiedAt: verifiedAt.toISOString(),
        };
      } catch (err) {
        if (err instanceof CompanionHubError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }
  );
}
