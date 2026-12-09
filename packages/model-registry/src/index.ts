import { and, eq, inArray } from "drizzle-orm";
import {
  auditEvents,
  globalModelCatalog,
  providerCredentials,
  withWorkspaceScope,
  workspaceModelCapabilityEvidence,
  workspaceModels,
  type NexusDatabase,
} from "@nexus/db";
import type { AdapterAuthContext, ProviderAdapter } from "@nexus/provider-adapters";
import type {
  CapabilityEvidenceDto,
  CapabilityName,
  CapabilityState,
  GlobalModelCatalogDto,
  ModelAvailability,
  ProviderKey,
  VerificationMethod,
  WorkspaceModelDto,
} from "@nexus/shared-types";

const ALL_CAPABILITIES: readonly CapabilityName[] = [
  "streaming",
  "tools",
  "vision",
  "structured_output",
  "reasoning_effort",
];

export interface WorkspaceModelWithGovernance extends WorkspaceModelDto {
  credentialNickname: string;
  billingClassification: string;
  dataRetentionPolicy: string;
  termsVerifiedAt: string | null;
  termsEvidenceSource: string | null;
  globalCatalog: GlobalModelCatalogDto | null;
}

export async function listGlobalCatalog(db: NexusDatabase): Promise<GlobalModelCatalogDto[]> {
  const rows = await db.select().from(globalModelCatalog);
  return rows.map((r) => ({
    id: r.id,
    providerKey: r.providerKey as ProviderKey,
    externalModelId: r.externalModelId,
    displayName: r.displayName,
    version: r.version,
    modelLicenseType: r.modelLicenseType as GlobalModelCatalogDto["modelLicenseType"],
    licenseName: r.licenseName,
    commercialUseAllowed: r.commercialUseAllowed,
    inferenceHosting: r.inferenceHosting as GlobalModelCatalogDto["inferenceHosting"],
    defaultBillingClassification:
      r.defaultBillingClassification as GlobalModelCatalogDto["defaultBillingClassification"],
    defaultRetentionPolicy:
      r.defaultRetentionPolicy as GlobalModelCatalogDto["defaultRetentionPolicy"],
    officialLimitsUrl: r.officialLimitsUrl,
    termsVerifiedAt: r.termsVerifiedAt ? r.termsVerifiedAt.toISOString() : null,
    termsEvidenceSource: r.termsEvidenceSource,
    contextWindow: r.contextWindow,
  }));
}

export async function listWorkspaceModels(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    providerKey?: ProviderKey;
    capability?: CapabilityName;
  }
): Promise<WorkspaceModelWithGovernance[]> {
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      const whereClause = params.providerKey
        ? and(
            eq(workspaceModels.workspaceId, workspaceId),
            eq(workspaceModels.providerKey, params.providerKey)
          )
        : eq(workspaceModels.workspaceId, workspaceId);

      const rows = await tx
        .select({
          model: workspaceModels,
          credentialNickname: providerCredentials.nickname,
          billingClassification: providerCredentials.billingClassification,
          dataRetentionPolicy: providerCredentials.dataRetentionPolicy,
          termsVerifiedAt: providerCredentials.termsVerifiedAt,
          termsEvidenceSource: providerCredentials.termsEvidenceSource,
          catalog: globalModelCatalog,
        })
        .from(workspaceModels)
        .innerJoin(
          providerCredentials,
          and(
            eq(providerCredentials.workspaceId, workspaceModels.workspaceId),
            eq(providerCredentials.id, workspaceModels.credentialId)
          )
        )
        .leftJoin(globalModelCatalog, eq(globalModelCatalog.id, workspaceModels.globalCatalogId))
        .where(whereClause);

      if (rows.length === 0) return [];

      const modelIds = rows.map((r) => r.model.id);
      const evidenceRows = await tx
        .select()
        .from(workspaceModelCapabilityEvidence)
        .where(
          and(
            eq(workspaceModelCapabilityEvidence.workspaceId, workspaceId),
            inArray(workspaceModelCapabilityEvidence.workspaceModelId, modelIds)
          )
        );

      const evidenceByModel = new Map<string, CapabilityEvidenceDto[]>();
      for (const ev of evidenceRows) {
        const list = evidenceByModel.get(ev.workspaceModelId) ?? [];
        list.push({
          capability: ev.capability as CapabilityName,
          state: ev.state as CapabilityState,
          verificationMethod: ev.verificationMethod as VerificationMethod,
          evidenceSummary: ev.evidenceSummary,
          verifiedAt: ev.verifiedAt ? ev.verifiedAt.toISOString() : null,
          measuredLatencyMs: ev.measuredLatencyMs,
        });
        evidenceByModel.set(ev.workspaceModelId, list);
      }

      const mapped: WorkspaceModelWithGovernance[] = rows.map((r) => ({
        id: r.model.id,
        workspaceId: r.model.workspaceId,
        credentialId: r.model.credentialId,
        globalCatalogId: r.model.globalCatalogId,
        providerKey: r.model.providerKey as ProviderKey,
        externalModelId: r.model.externalModelId,
        displayName: r.model.displayName,
        version: r.model.version,
        availabilityState: r.model.availabilityState as ModelAvailability,
        contextWindow: r.model.contextWindow,
        pricingMetadata: (r.model.pricingMetadata as Record<string, unknown> | null) ?? null,
        capabilities: evidenceByModel.get(r.model.id) ?? [],
        updatedAt: r.model.updatedAt.toISOString(),
        credentialNickname: r.credentialNickname,
        billingClassification: r.billingClassification,
        dataRetentionPolicy: r.dataRetentionPolicy,
        termsVerifiedAt: r.termsVerifiedAt ? r.termsVerifiedAt.toISOString() : null,
        termsEvidenceSource: r.termsEvidenceSource,
        globalCatalog: r.catalog
          ? {
              id: r.catalog.id,
              providerKey: r.catalog.providerKey as ProviderKey,
              externalModelId: r.catalog.externalModelId,
              displayName: r.catalog.displayName,
              version: r.catalog.version,
              modelLicenseType: r.catalog.modelLicenseType as GlobalModelCatalogDto["modelLicenseType"],
              licenseName: r.catalog.licenseName,
              commercialUseAllowed: r.catalog.commercialUseAllowed,
              inferenceHosting: r.catalog.inferenceHosting as GlobalModelCatalogDto["inferenceHosting"],
              defaultBillingClassification:
                r.catalog.defaultBillingClassification as GlobalModelCatalogDto["defaultBillingClassification"],
              defaultRetentionPolicy:
                r.catalog.defaultRetentionPolicy as GlobalModelCatalogDto["defaultRetentionPolicy"],
              officialLimitsUrl: r.catalog.officialLimitsUrl,
              termsVerifiedAt: r.catalog.termsVerifiedAt
                ? r.catalog.termsVerifiedAt.toISOString()
                : null,
              termsEvidenceSource: r.catalog.termsEvidenceSource,
              contextWindow: r.catalog.contextWindow,
            }
          : null,
      }));

      if (params.capability) {
        return mapped.filter((m) =>
          m.capabilities.some(
            (c) => c.capability === params.capability && c.state === "supported"
          )
        );
      }
      return mapped;
    }
  );
}

/**
 * Synchronizes workspace models explicitly:
 * - Workspace-shared credentials require admin/owner role.
 * - Personal credentials may be synced only by their owner (member+).
 * Never calls provider discovery before authorization, and never infers capabilities from names.
 */
export async function syncWorkspaceModels(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    credentialId: string;
    adapter: ProviderAdapter;
    authContext: AdapterAuthContext;
    signal?: AbortSignal;
  }
): Promise<{ syncedCount: number }> {
  // Authorize workspace membership, role, and credential sharing_scope BEFORE external discovery
  const targetCred = await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, role, userId }) => {
      const [cred] = await tx
        .select({
          id: providerCredentials.id,
          providerKey: providerCredentials.providerKey,
          sharingScope: providerCredentials.sharingScope,
          createdByUserId: providerCredentials.createdByUserId,
        })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.id, params.credentialId)
          )
        )
        .limit(1);

      if (!cred) {
        throw new Error("Credential not found in workspace.");
      }
      if (cred.providerKey !== params.adapter.providerKey) {
        throw new Error("Adapter providerKey does not match credential providerKey.");
      }
      if (cred.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
        throw new Error("Workspace-shared model sync requires admin or owner role.");
      }
      if (cred.sharingScope === "personal" && cred.createdByUserId !== userId) {
        throw new Error("Personal credential model sync is restricted to the credential owner.");
      }
      return cred;
    }
  );

  // Fetch live models outside the DB transaction so connections are not held open across network calls
  const discovered = await params.adapter.discoverModels(params.authContext, params.signal);

  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, role, userId }) => {
      const [cred] = await tx
        .select({
          id: providerCredentials.id,
          providerKey: providerCredentials.providerKey,
          sharingScope: providerCredentials.sharingScope,
          createdByUserId: providerCredentials.createdByUserId,
        })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.id, targetCred.id)
          )
        )
        .limit(1);

      if (!cred) {
        throw new Error("Credential not found in workspace.");
      }
      if (cred.providerKey !== params.adapter.providerKey) {
        throw new Error("Adapter providerKey does not match credential providerKey.");
      }
      if (cred.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
        throw new Error("Workspace-shared model sync requires admin or owner role.");
      }
      if (cred.sharingScope === "personal" && cred.createdByUserId !== userId) {
        throw new Error("Personal credential model sync is restricted to the credential owner.");
      }

      const catalogRows = await tx
        .select({
          id: globalModelCatalog.id,
          externalModelId: globalModelCatalog.externalModelId,
        })
        .from(globalModelCatalog)
        .where(eq(globalModelCatalog.providerKey, cred.providerKey));

      const catalogMap = new Map(catalogRows.map((c) => [c.externalModelId, c.id]));

      let syncedCount = 0;
      for (const item of discovered) {
        const globalCatalogId = catalogMap.get(item.externalModelId) ?? null;

        const [upserted] = await tx
          .insert(workspaceModels)
          .values({
            workspaceId,
            credentialId: cred.id,
            globalCatalogId,
            providerKey: item.providerKey,
            externalModelId: item.externalModelId,
            displayName: item.displayName,
            version: item.version,
            availabilityState: "unverified",
            contextWindow: item.contextWindow,
            pricingMetadata: item.pricingMetadata,
          })
          .onConflictDoUpdate({
            target: [
              workspaceModels.workspaceId,
              workspaceModels.credentialId,
              workspaceModels.externalModelId,
            ],
            set: {
              globalCatalogId,
              displayName: item.displayName,
              version: item.version,
              contextWindow: item.contextWindow,
              pricingMetadata: item.pricingMetadata,
              updatedAt: new Date(),
            },
          })
          .returning({ id: workspaceModels.id });

        if (!upserted) continue;

        const existingEvidence = await tx
          .select({
            capability: workspaceModelCapabilityEvidence.capability,
            verificationMethod: workspaceModelCapabilityEvidence.verificationMethod,
          })
          .from(workspaceModelCapabilityEvidence)
          .where(
            and(
              eq(workspaceModelCapabilityEvidence.workspaceId, workspaceId),
              eq(workspaceModelCapabilityEvidence.workspaceModelId, upserted.id)
            )
          );
        const existingMethodByCap = new Map(
          existingEvidence.map((e) => [e.capability, e.verificationMethod])
        );

        const metaByCap = new Map(
          item.metadataCapabilities.map((cap) => [cap.capability, cap])
        );

        for (const capName of ALL_CAPABILITIES) {
          const fromApi = metaByCap.get(capName);
          const existingMethod = existingMethodByCap.get(capName);
          if (fromApi) {
            if (!existingMethod) {
              await tx.insert(workspaceModelCapabilityEvidence).values({
                workspaceId,
                workspaceModelId: upserted.id,
                capability: capName,
                state: fromApi.state,
                verificationMethod: fromApi.verificationMethod,
                evidenceSummary: fromApi.evidenceSummary,
                verifiedAt: fromApi.verifiedAt ? new Date(fromApi.verifiedAt) : new Date(),
                measuredLatencyMs: fromApi.measuredLatencyMs,
              });
            } else if (existingMethod !== "live_probe") {
              await tx
                .update(workspaceModelCapabilityEvidence)
                .set({
                  state: fromApi.state,
                  verificationMethod: fromApi.verificationMethod,
                  evidenceSummary: fromApi.evidenceSummary,
                  verifiedAt: fromApi.verifiedAt ? new Date(fromApi.verifiedAt) : new Date(),
                  measuredLatencyMs: fromApi.measuredLatencyMs,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(workspaceModelCapabilityEvidence.workspaceId, workspaceId),
                    eq(workspaceModelCapabilityEvidence.workspaceModelId, upserted.id),
                    eq(workspaceModelCapabilityEvidence.capability, capName)
                  )
                );
            }
          } else {
            await tx
              .insert(workspaceModelCapabilityEvidence)
              .values({
                workspaceId,
                workspaceModelId: upserted.id,
                capability: capName,
                state: "unknown",
                verificationMethod: "unverified",
                evidenceSummary: "Discovered via model list; capability not yet verified.",
                verifiedAt: null,
                measuredLatencyMs: null,
              })
              .onConflictDoNothing({
                target: [
                  workspaceModelCapabilityEvidence.workspaceId,
                  workspaceModelCapabilityEvidence.workspaceModelId,
                  workspaceModelCapabilityEvidence.capability,
                ],
              });
          }
        }

        syncedCount += 1;
      }

      await tx.insert(auditEvents).values({
        workspaceId,
        userId: params.userId,
        action: "models.synced",
        resourceType: "provider_credential",
        resourceId: cred.id,
        metadata: { providerKey: cred.providerKey, syncedCount },
      });

      return { syncedCount };
    }
  );
}

export async function probeWorkspaceModel(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    workspaceModelId: string;
    adapter: ProviderAdapter;
    authContext: AdapterAuthContext;
    capabilitiesToProbe?: CapabilityName[];
    signal?: AbortSignal;
  }
): Promise<CapabilityEvidenceDto[]> {
  // Confirm workspace model ownership and sharing_scope authorization before running external probe
  const target = await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, role, userId }) => {
      const [row] = await tx
        .select({
          id: workspaceModels.id,
          providerKey: workspaceModels.providerKey,
          externalModelId: workspaceModels.externalModelId,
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
            eq(workspaceModels.id, params.workspaceModelId)
          )
        )
        .limit(1);
      if (!row) throw new Error("Workspace model not found.");
      if (row.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
        throw new Error("Workspace-shared model probe requires admin or owner role.");
      }
      if (row.sharingScope === "personal" && row.createdByUserId !== userId) {
        throw new Error("Personal model probe is restricted to the credential owner.");
      }
      return row;
    }
  );

  if (target.providerKey !== params.adapter.providerKey) {
    throw new Error("Adapter providerKey mismatch for workspace model probe.");
  }

  const report = await params.adapter.probeCapabilities(
    {
      externalModelId: target.externalModelId,
      capabilitiesToProbe: params.capabilitiesToProbe,
      abortSignal: params.signal,
    },
    params.authContext
  );

  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, role, userId }) => {
      const [verifyModel] = await tx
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
            eq(workspaceModels.id, target.id)
          )
        )
        .limit(1);
      if (!verifyModel) throw new Error("Workspace model not found.");
      if (verifyModel.sharingScope === "workspace" && role !== "owner" && role !== "admin") {
        throw new Error("Workspace-shared model probe requires admin or owner role.");
      }
      if (verifyModel.sharingScope === "personal" && verifyModel.createdByUserId !== userId) {
        throw new Error("Personal model probe is restricted to the credential owner.");
      }

      for (const ev of report.evidence) {
        await tx
          .insert(workspaceModelCapabilityEvidence)
          .values({
            workspaceId,
            workspaceModelId: target.id,
            capability: ev.capability,
            state: ev.state,
            verificationMethod: ev.verificationMethod,
            evidenceSummary: ev.evidenceSummary,
            verifiedAt: ev.verifiedAt ? new Date(ev.verifiedAt) : null,
            measuredLatencyMs: ev.measuredLatencyMs,
          })
          .onConflictDoUpdate({
            target: [
              workspaceModelCapabilityEvidence.workspaceId,
              workspaceModelCapabilityEvidence.workspaceModelId,
              workspaceModelCapabilityEvidence.capability,
            ],
            set: {
              state: ev.state,
              verificationMethod: ev.verificationMethod,
              evidenceSummary: ev.evidenceSummary,
              verifiedAt: ev.verifiedAt ? new Date(ev.verifiedAt) : null,
              measuredLatencyMs: ev.measuredLatencyMs,
              updatedAt: new Date(),
            },
          });
      }

      const streamSupported = report.evidence.some(
        (e) => e.capability === "streaming" && e.state === "supported"
      );
      if (streamSupported) {
        await tx
          .update(workspaceModels)
          .set({ availabilityState: "verified", updatedAt: new Date() })
          .where(
            and(
              eq(workspaceModels.workspaceId, workspaceId),
              eq(workspaceModels.id, target.id)
            )
          );
      }

      await tx.insert(auditEvents).values({
        workspaceId,
        userId: params.userId,
        action: "model.probed",
        resourceType: "workspace_model",
        resourceId: target.id,
        metadata: {
          externalModelId: target.externalModelId,
          verifiedCapabilities: report.evidence.filter((e) => e.state === "supported").map((e) => e.capability),
        },
      });

      return report.evidence;
    }
  );
}
