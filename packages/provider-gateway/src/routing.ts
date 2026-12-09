import { and, asc, eq, gt, inArray } from "drizzle-orm";
import {
  globalModelCatalog,
  modelRouteFallbacks,
  modelRoutes,
  providerCooldowns,
  providerCredentials,
  withWorkspaceScope,
  workspaceAiLimits,
  workspaceMembers,
  workspaceModelCapabilityEvidence,
  workspaceModels,
  workspacePlatformPolicies,
  type NexusDatabase,
} from "@nexus/db";
import type { AdapterMessage } from "@nexus/provider-adapters";
import { loadOllamaIsolationConfig } from "@nexus/security";
import type {
  BillingClassification,
  CapabilityEvidenceDto,
  CapabilityName,
  CapabilityState,
  DataRetentionPolicy,
  GlobalModelCatalogDto,
  ModelAvailability,
  ProviderKey,
  RouterMode,
  TaskCategory,
  VerificationMethod,
} from "@nexus/shared-types";
import { listConfiguredPlatformProviders } from "./platform-policy.js";
import { extractVerifiedPricingRates } from "./usage-cost.js";
import {
  GatewayError,
  type GatewayCandidateModel,
  type GatewayRouteSelection,
  type RoutingPreferences,
} from "./types.js";

export interface ActiveCooldownEntry {
  credentialId: string;
  scopeKey: string;
  reasonCode: string;
  cooldownUntil: Date;
  retryAfterSeconds: number | null;
}

export interface WorkspacePolicyConfig {
  allowFreeTrialProviders: boolean;
  allowedProviderKeys: ProviderKey[] | null;
  maxOutputTokensCap: number | null;
}

export interface WorkspaceRoutePreference {
  routerMode: RouterMode;
  preferredModelId: string | null;
  fallbackModelIds: string[];
}

export interface LoadedPlatformAccessState {
  allowPlatformCredentials: boolean;
  workspaceOptOut: boolean;
  isSuspended: boolean;
  suspensionReason: string | null;
  memberCanUse: boolean;
}

export interface LoadedRoutingWorkspaceState {
  policy: WorkspacePolicyConfig;
  routePreference: WorkspaceRoutePreference | null;
  candidates: GatewayCandidateModel[];
  activeCooldowns: ActiveCooldownEntry[];
  platformAccess?: LoadedPlatformAccessState;
}

export function deriveRequiredCapabilities(params: {
  streaming: boolean;
  routerMode: RouterMode;
  taskCategory: TaskCategory;
  messages: AdapterMessage[];
  structuredOutputJsonSchema?: Record<string, unknown>;
  reasoningEffort?: "low" | "medium" | "high";
  explicitRequired?: CapabilityName[];
}): CapabilityName[] {
  const required = new Set<CapabilityName>(params.explicitRequired ?? []);
  if (params.streaming) {
    required.add("streaming");
  }
  const hasImage = params.messages.some((m) =>
    m.parts.some((part) => part.type === "image_base64")
  );
  if (hasImage || params.routerMode === "vision" || params.taskCategory === "vision") {
    required.add("vision");
  }
  if (params.structuredOutputJsonSchema) {
    required.add("structured_output");
  }
  if (params.reasoningEffort) {
    required.add("reasoning_effort");
  }
  return Array.from(required);
}

function getCapabilityEvidence(
  candidate: GatewayCandidateModel,
  capability: CapabilityName
): CapabilityEvidenceDto | undefined {
  return candidate.capabilities.find((c) => c.capability === capability);
}

function isCapabilitySupported(
  candidate: GatewayCandidateModel,
  capability: CapabilityName
): boolean {
  // Unknown or missing capability evidence is NEVER treated as supported.
  return getCapabilityEvidence(candidate, capability)?.state === "supported";
}

function getActiveCooldownForCandidate(
  candidate: GatewayCandidateModel,
  cooldowns: ActiveCooldownEntry[],
  now: Date
): ActiveCooldownEntry | null {
  for (const cd of cooldowns) {
    if (cd.cooldownUntil.getTime() <= now.getTime()) continue;
    if (cd.scopeKey === `provider:${candidate.providerKey}`) {
      return cd;
    }
    if (cd.credentialId === candidate.credentialId) {
      if (
        cd.scopeKey === "credential" ||
        cd.scopeKey === `model:${candidate.externalModelId}`
      ) {
        return cd;
      }
    }
  }
  return null;
}

function isLocalCandidate(candidate: GatewayCandidateModel): boolean {
  if (candidate.providerKey === "ollama") return true;
  if (candidate.globalCatalog?.inferenceHosting === "local_self_hosted") return true;
  return candidate.billingClassification === "local_self_hosted";
}

function getMinimumVerifiedLatencyMs(candidate: GatewayCandidateModel): number | null {
  let minLatency: number | null = null;
  for (const ev of candidate.capabilities) {
    if (ev.state === "supported" && ev.measuredLatencyMs !== null) {
      minLatency =
        minLatency === null ? ev.measuredLatencyMs : Math.min(minLatency, ev.measuredLatencyMs);
    }
  }
  return minLatency;
}

function isNemotronCandidate(candidate: GatewayCandidateModel, pattern?: string): boolean {
  if (pattern) {
    return (
      candidate.externalModelId.toLowerCase().includes(pattern.toLowerCase()) ||
      candidate.displayName.toLowerCase().includes(pattern.toLowerCase())
    );
  }
  return (
    candidate.externalModelId.toLowerCase().includes("nemotron") ||
    candidate.displayName.toLowerCase().includes("nemotron")
  );
}

function getCandidateUnitCostScore(candidate: GatewayCandidateModel): {
  pricingKnown: boolean;
  blendedPerMillionUsd: number;
} {
  const rates = extractVerifiedPricingRates(candidate.pricingMetadata);
  if (!rates) {
    // Never invent $0 for unknown pricing metadata
    return { pricingKnown: false, blendedPerMillionUsd: Number.POSITIVE_INFINITY };
  }
  return {
    pricingKnown: true,
    blendedPerMillionUsd: rates.promptPerMillionUsd + rates.completionPerMillionUsd,
  };
}

export async function loadRoutingWorkspaceState(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    taskCategory: TaskCategory;
    platformEnv?: Record<string, string | undefined>;
    now?: Date;
  }
): Promise<LoadedRoutingWorkspaceState> {
  const now = params.now ?? new Date();
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      const [limitsRow] = await tx
        .select()
        .from(workspaceAiLimits)
        .where(eq(workspaceAiLimits.workspaceId, workspaceId))
        .limit(1);

      const policy: WorkspacePolicyConfig = {
        allowFreeTrialProviders: limitsRow?.allowFreeTrialProviders ?? true,
        allowedProviderKeys: (limitsRow?.allowedProviderKeys as ProviderKey[] | null) ?? null,
        maxOutputTokensCap: limitsRow?.maxOutputTokensCap ?? null,
      };

      const [routeRow] = await tx
        .select()
        .from(modelRoutes)
        .where(
          and(
            eq(modelRoutes.workspaceId, workspaceId),
            eq(modelRoutes.taskCategory, params.taskCategory)
          )
        )
        .limit(1);

      let fallbackModelIds: string[] = [];
      if (routeRow) {
        const fallbackRows = await tx
          .select({ workspaceModelId: modelRouteFallbacks.workspaceModelId })
          .from(modelRouteFallbacks)
          .where(
            and(
              eq(modelRouteFallbacks.workspaceId, workspaceId),
              eq(modelRouteFallbacks.routeId, routeRow.id)
            )
          )
          .orderBy(asc(modelRouteFallbacks.priorityOrder));
        fallbackModelIds = fallbackRows.map((r) => r.workspaceModelId);
      }

      const routePreference: WorkspaceRoutePreference | null = routeRow
        ? {
            routerMode: routeRow.routerMode as RouterMode,
            preferredModelId: routeRow.preferredModelId,
            fallbackModelIds,
          }
        : null;

      const joinedRows = await tx
        .select({
          model: workspaceModels,
          cred: providerCredentials,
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
        .where(eq(workspaceModels.workspaceId, workspaceId));

      const modelIds = joinedRows.map((r) => r.model.id);
      const evidenceByModel = new Map<string, CapabilityEvidenceDto[]>();
      if (modelIds.length > 0) {
        const evRows = await tx
          .select()
          .from(workspaceModelCapabilityEvidence)
          .where(
            and(
              eq(workspaceModelCapabilityEvidence.workspaceId, workspaceId),
              inArray(workspaceModelCapabilityEvidence.workspaceModelId, modelIds)
            )
          );
        for (const ev of evRows) {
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
      }

      const cooldownRows = await tx
        .select()
        .from(providerCooldowns)
        .where(
          and(
            eq(providerCooldowns.workspaceId, workspaceId),
            gt(providerCooldowns.cooldownUntil, now)
          )
        );

      const candidates: GatewayCandidateModel[] = joinedRows.map((r) => ({
        workspaceModelId: r.model.id,
        workspaceId: r.model.workspaceId,
        credentialId: r.cred.id,
        credentialOwnership: r.cred.sharingScope === "personal" ? "personal" : "workspace",
        credentialNickname: r.cred.nickname,
        credentialIsEnabled: r.cred.isEnabled,
        credentialBaseUrl: r.cred.baseUrl,
        credentialPriority: r.cred.priority,
        providerKey: r.model.providerKey as ProviderKey,
        externalModelId: r.model.externalModelId,
        displayName: r.model.displayName,
        availabilityState: r.model.availabilityState as ModelAvailability,
        contextWindow: r.model.contextWindow,
        pricingMetadata: r.model.pricingMetadata ?? null,
        billingClassification: r.cred.billingClassification as BillingClassification,
        dataRetentionPolicy: r.cred.dataRetentionPolicy as DataRetentionPolicy,
        capabilities: evidenceByModel.get(r.model.id) ?? [],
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
              defaultBillingClassification: r.catalog
                .defaultBillingClassification as GlobalModelCatalogDto["defaultBillingClassification"],
              defaultRetentionPolicy: r.catalog
                .defaultRetentionPolicy as GlobalModelCatalogDto["defaultRetentionPolicy"],
              officialLimitsUrl: r.catalog.officialLimitsUrl,
              termsVerifiedAt: r.catalog.termsVerifiedAt
                ? r.catalog.termsVerifiedAt.toISOString()
                : null,
              termsEvidenceSource: r.catalog.termsEvidenceSource,
              contextWindow: r.catalog.contextWindow,
            }
          : null,
      }));

      // D-024: Strictly opt-in platform-managed candidates (allow_platform_credentials = false by default)
      const [platPol] = await tx
        .select()
        .from(workspacePlatformPolicies)
        .where(eq(workspacePlatformPolicies.workspaceId, workspaceId))
        .limit(1);

      const [memberAccess] = await tx
        .select({ canUse: workspaceMembers.canUsePlatformCredentials })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, userId)
          )
        )
        .limit(1);

      const platformAccess: LoadedPlatformAccessState = {
        allowPlatformCredentials: platPol?.allowPlatformCredentials ?? false,
        workspaceOptOut: platPol?.workspaceOptOut ?? false,
        isSuspended: platPol?.isSuspended ?? false,
        suspensionReason: platPol?.suspensionReason ?? null,
        memberCanUse: memberAccess?.canUse ?? true,
      };

      if (
        platformAccess.allowPlatformCredentials &&
        !platformAccess.workspaceOptOut &&
        !platformAccess.isSuspended &&
        platformAccess.memberCanUse
      ) {
        const configuredProviders = listConfiguredPlatformProviders(
          params.platformEnv ?? process.env
        );
        const allowedProviders = platPol?.allowedProviderKeys
          ? configuredProviders.filter((pk) => platPol.allowedProviderKeys!.includes(pk))
          : configuredProviders;

        if (allowedProviders.length > 0) {
          const catalogRows = await tx
            .select()
            .from(globalModelCatalog)
            .where(inArray(globalModelCatalog.providerKey, allowedProviders));

          for (const cat of catalogRows) {
            if (
              platPol?.allowedExternalModelIds &&
              !platPol.allowedExternalModelIds.includes(cat.externalModelId)
            ) {
              continue;
            }
            const catDto: GlobalModelCatalogDto = {
              id: cat.id,
              providerKey: cat.providerKey as ProviderKey,
              externalModelId: cat.externalModelId,
              displayName: cat.displayName,
              version: cat.version,
              modelLicenseType: cat.modelLicenseType as GlobalModelCatalogDto["modelLicenseType"],
              licenseName: cat.licenseName,
              commercialUseAllowed: cat.commercialUseAllowed,
              inferenceHosting: cat.inferenceHosting as GlobalModelCatalogDto["inferenceHosting"],
              defaultBillingClassification:
                cat.defaultBillingClassification as GlobalModelCatalogDto["defaultBillingClassification"],
              defaultRetentionPolicy:
                cat.defaultRetentionPolicy as GlobalModelCatalogDto["defaultRetentionPolicy"],
              officialLimitsUrl: cat.officialLimitsUrl,
              termsVerifiedAt: cat.termsVerifiedAt ? cat.termsVerifiedAt.toISOString() : null,
              termsEvidenceSource: cat.termsEvidenceSource,
              contextWindow: cat.contextWindow,
            };

            candidates.push({
              workspaceModelId: `platform:${cat.id}`,
              workspaceId,
              credentialId: `platform:${cat.providerKey}`,
              credentialOwnership: "platform",
              credentialNickname: "Platform-Managed Allocation",
              credentialIsEnabled: true,
              credentialBaseUrl: null,
              credentialPriority: 500,
              providerKey: cat.providerKey as ProviderKey,
              externalModelId: cat.externalModelId,
              displayName: cat.displayName,
              availabilityState: "verified",
              contextWindow: cat.contextWindow,
              pricingMetadata: null,
              billingClassification: catDto.defaultBillingClassification,
              dataRetentionPolicy: catDto.defaultRetentionPolicy,
              capabilities: [
                {
                  capability: "streaming",
                  state: "supported",
                  verificationMethod: "curated_docs",
                  evidenceSummary: "Platform-managed catalog chat endpoint supports streaming.",
                  verifiedAt: catDto.termsVerifiedAt,
                  measuredLatencyMs: null,
                },
              ],
              globalCatalog: catDto,
            });
          }
        }
      }

      return {
        policy,
        routePreference,
        candidates,
        platformAccess,
        activeCooldowns: cooldownRows.map((c) => ({
          credentialId: c.credentialId,
          scopeKey: c.scopeKey,
          reasonCode: c.reasonCode,
          cooldownUntil: c.cooldownUntil,
          retryAfterSeconds: c.retryAfterSeconds,
        })),
      };
    }
  );
}

/**
 * Evaluates workspace policy, required capabilities, cooldowns, and routing mode
 * strictly from recorded evidence. Never treats unknown capability or pricing as supported/free.
 */
export function selectRoutingCandidates(params: {
  state: LoadedRoutingWorkspaceState;
  routerMode?: RouterMode;
  taskCategory?: TaskCategory;
  selectedModelId?: string;
  platformCatalogModelId?: string;
  requiredCapabilities: CapabilityName[];
  preferences?: RoutingPreferences;
  ollamaEnabled?: boolean;
  now?: Date;
}): {
  orderedCandidates: GatewayCandidateModel[];
  selection: GatewayRouteSelection;
} {
  const now = params.now ?? new Date();
  const taskCategory: TaskCategory = params.taskCategory ?? "general";
  const effectiveMode: RouterMode =
    (params.selectedModelId || params.platformCatalogModelId) && !params.routerMode
      ? "manual"
      : params.routerMode ?? params.state.routePreference?.routerMode ?? "auto";
  const ollamaEnabled = params.ollamaEnabled ?? loadOllamaIsolationConfig().enabled;
  const prefs = params.preferences ?? {};

  // Always enforce required capabilities directly derived from request + mode
  const reqCaps = new Set<CapabilityName>(params.requiredCapabilities);
  if (effectiveMode === "vision") {
    reqCaps.add("vision");
  }
  const requiredList = Array.from(reqCaps);

  // Validate policy / capability constraints helper
  const checkBaseEligibility = (
    candidate: GatewayCandidateModel
  ): { ok: true } | { ok: false; code: string; reason: string } => {
    if (!candidate.credentialIsEnabled) {
      return { ok: false, code: "CREDENTIAL_DISABLED", reason: "credential disabled" };
    }
    if (
      candidate.availabilityState === "retired" ||
      candidate.availabilityState === "deprecated"
    ) {
      return {
        ok: false,
        code: "MODEL_RETIRED",
        reason: `model availability is ${candidate.availabilityState}`,
      };
    }
    if (
      params.state.policy.allowedProviderKeys !== null &&
      !params.state.policy.allowedProviderKeys.includes(candidate.providerKey)
    ) {
      return {
        ok: false,
        code: "POLICY_PROVIDER_DISALLOWED",
        reason: `provider '${candidate.providerKey}' blocked by workspace allowedProviderKeys`,
      };
    }
    if (
      !params.state.policy.allowFreeTrialProviders &&
      candidate.billingClassification === "free_trial"
    ) {
      return {
        ok: false,
        code: "POLICY_FREE_TRIAL_DISALLOWED",
        reason: "free_trial providers disallowed by workspace policy",
      };
    }
    if (
      prefs.requireCommercialUseAllowed &&
      candidate.globalCatalog?.commercialUseAllowed !== true
    ) {
      return {
        ok: false,
        code: "POLICY_COMMERCIAL_UNVERIFIED",
        reason: "commercial use not verified in catalog",
      };
    }
    if (candidate.providerKey === "ollama" && !ollamaEnabled) {
      return {
        ok: false,
        code: "OLLAMA_DISABLED",
        reason: "local Ollama disabled (NEXUS_ENABLE_LOCAL_OLLAMA != true)",
      };
    }
    for (const cap of requiredList) {
      if (!isCapabilitySupported(candidate, cap)) {
        const ev = getCapabilityEvidence(candidate, cap);
        return {
          ok: false,
          code: "CAPABILITY_NOT_SUPPORTED",
          reason: `required capability '${cap}' is '${ev?.state ?? "unknown"}'`,
        };
      }
    }
    return { ok: true };
  };

  if (effectiveMode === "manual") {
    const manualPlatformId = params.platformCatalogModelId
      ? `platform:${params.platformCatalogModelId}`
      : null;
    const manualModelId =
      manualPlatformId ??
      params.selectedModelId ??
      params.state.routePreference?.preferredModelId ??
      null;
    if (!manualModelId) {
      throw new GatewayError({
        code: "MANUAL_MODEL_REQUIRED",
        errorClass: "validation_error",
        httpStatus: 400,
        message: "Manual routerMode requires selectedModelId or platformCatalogModelId.",
      });
    }
    if (manualPlatformId && params.state.platformAccess) {
      const pa = params.state.platformAccess;
      if (!pa.allowPlatformCredentials) {
        throw new GatewayError({
          code: "PLATFORM_CREDENTIALS_DISABLED",
          errorClass: "policy_denied",
          httpStatus: 403,
          message: "Platform-managed credentials are disabled for this workspace (D-024).",
        });
      }
      if (pa.workspaceOptOut) {
        throw new GatewayError({
          code: "PLATFORM_CREDENTIALS_OPTED_OUT",
          errorClass: "policy_denied",
          httpStatus: 403,
          message: "Workspace administrators have opted out of platform-managed credentials.",
        });
      }
      if (pa.isSuspended) {
        throw new GatewayError({
          code: "PLATFORM_POLICY_SUSPENDED",
          errorClass: "quota_exhausted",
          httpStatus: 429,
          message:
            pa.suspensionReason ?? "Platform-managed credential access is suspended due to limits.",
        });
      }
      if (!pa.memberCanUse) {
        throw new GatewayError({
          code: "MEMBER_PLATFORM_ACCESS_DENIED",
          errorClass: "policy_denied",
          httpStatus: 403,
          message: "Workspace policy disables platform-managed credentials for this member.",
        });
      }
    }
    const target = params.state.candidates.find((c) => c.workspaceModelId === manualModelId);
    if (!target) {
      throw new GatewayError({
        code: "MODEL_NOT_FOUND",
        errorClass: "invalid_model",
        httpStatus: 404,
        message: manualPlatformId
          ? "Selected platform-managed model is unavailable or not allowlisted in this workspace."
          : "Selected workspace model does not exist in this workspace.",
      });
    }
    const eligibility = checkBaseEligibility(target);
    if (!eligibility.ok) {
      throw new GatewayError({
        code: eligibility.code,
        errorClass:
          eligibility.code === "CAPABILITY_NOT_SUPPORTED" ? "policy_denied" : "policy_denied",
        httpStatus: 400,
        providerKey: target.providerKey,
        message: `Manual model '${target.externalModelId}' rejected: ${eligibility.reason}.`,
      });
    }
    const cd = getActiveCooldownForCandidate(target, params.state.activeCooldowns, now);
    if (cd) {
      const remainingSec = Math.max(
        1,
        Math.ceil((cd.cooldownUntil.getTime() - now.getTime()) / 1000)
      );
      throw new GatewayError({
        code: "PROVIDER_IN_COOLDOWN",
        errorClass: "rate_limit",
        httpStatus: 429,
        providerKey: target.providerKey,
        retryAfterSeconds: cd.retryAfterSeconds ?? remainingSec,
        rateLimitScope: cd.scopeKey === "credential" ? "credential" : "model",
        message: `Selected model '${target.externalModelId}' is in active rate-limit cooldown (${remainingSec}s remaining).`,
      });
    }

    const isPlat = target.credentialOwnership === "platform";
    return {
      orderedCandidates: [target],
      selection: {
        routerMode: "manual",
        taskCategory,
        selectedModelId: isPlat ? null : target.workspaceModelId,
        platformCatalogModelId: isPlat ? (target.globalCatalog?.id ?? null) : null,
        credentialId: isPlat ? null : target.credentialId,
        credentialOwnership: target.credentialOwnership ?? "workspace",
        providerKey: target.providerKey,
        externalModelId: target.externalModelId,
        routeReason: `manual selection (${isPlat ? "platform:" : ""}${target.providerKey}:${target.externalModelId})`,
        requiredCapabilities: requiredList,
        preferenceApplied: "explicit_manual_selection",
        candidatesEvaluated: 1,
        candidatesExcluded: 0,
        fallbackOrderModelIds: [],
      },
    };
  }

  // Automatic modes: filter by base eligibility, mode-specific constraints, and active cooldowns
  const eligible: GatewayCandidateModel[] = [];
  const cooledDown: Array<{ candidate: GatewayCandidateModel; cooldown: ActiveCooldownEntry }> = [];
  let excludedCount = 0;

  for (const candidate of params.state.candidates) {
    const eligibility = checkBaseEligibility(candidate);
    if (!eligibility.ok) {
      excludedCount += 1;
      continue;
    }
    if (effectiveMode === "local_only" && !isLocalCandidate(candidate)) {
      excludedCount += 1;
      continue;
    }
    const activeCd = getActiveCooldownForCandidate(candidate, params.state.activeCooldowns, now);
    if (activeCd) {
      cooledDown.push({ candidate, cooldown: activeCd });
      excludedCount += 1;
      continue;
    }
    eligible.push(candidate);
  }

  if (eligible.length === 0) {
    if (cooledDown.length > 0) {
      const soonest = cooledDown.reduce((best, cur) =>
        cur.cooldown.cooldownUntil.getTime() < best.cooldown.cooldownUntil.getTime() ? cur : best
      );
      const remainingSec = Math.max(
        1,
        Math.ceil((soonest.cooldown.cooldownUntil.getTime() - now.getTime()) / 1000)
      );
      throw new GatewayError({
        code: "ALL_ELIGIBLE_MODELS_IN_COOLDOWN",
        errorClass: "rate_limit",
        httpStatus: 429,
        providerKey: soonest.candidate.providerKey,
        retryAfterSeconds: soonest.cooldown.retryAfterSeconds ?? remainingSec,
        message: `All ${cooledDown.length} eligible model(s) are currently in rate-limit cooldown (earliest expires in ${remainingSec}s).`,
      });
    }

    throw new GatewayError({
      code: "NO_ELIGIBLE_MODEL",
      errorClass: "no_eligible_model",
      httpStatus: 400,
      message: `No eligible workspace model satisfies mode '${effectiveMode}' and required capabilities [${requiredList.join(", ")}].`,
    });
  }

  const routePreferredId = params.state.routePreference?.preferredModelId ?? null;
  const fallbackRank = new Map<string, number>();
  (params.state.routePreference?.fallbackModelIds ?? []).forEach((id, idx) => {
    fallbackRank.set(id, idx);
  });

  const scoreTuple = (c: GatewayCandidateModel): number[] => {
    const isRoutePreferred = routePreferredId === c.workspaceModelId ? 1 : 0;
    const fbIdx = fallbackRank.get(c.workspaceModelId);
    const fallbackBonus = fbIdx !== undefined ? 1000 - fbIdx : 0;
    const verifiedScore = c.availabilityState === "verified" ? 1 : 0;
    const providerPrefScore = prefs.preferProviderKey === c.providerKey ? 1 : 0;
    const nemotronScore =
      prefs.preferNemotron && isNemotronCandidate(c, prefs.nemotronPattern) ? 1 : 0;
    const credPriority = -c.credentialPriority; // lower priority integer runs first
    const latency = getMinimumVerifiedLatencyMs(c);
    const hasReasoning = isCapabilitySupported(c, "reasoning_effort") ? 1 : 0;
    const hasTools = isCapabilitySupported(c, "tools") ? 1 : 0;
    const hasStructured = isCapabilitySupported(c, "structured_output") ? 1 : 0;
    const costInfo = getCandidateUnitCostScore(c);

    switch (effectiveMode) {
      case "best_reasoning":
        return [
          hasReasoning,
          isRoutePreferred,
          nemotronScore,
          providerPrefScore,
          fallbackBonus,
          verifiedScore,
          c.contextWindow ?? -1,
          credPriority,
        ];
      case "coding":
        return [
          isRoutePreferred,
          hasTools + hasStructured,
          fallbackBonus,
          nemotronScore,
          providerPrefScore,
          verifiedScore,
          c.contextWindow ?? -1,
          credPriority,
        ];
      case "fast":
        return [
          latency !== null && Number.isFinite(latency) ? 1 : 0,
          latency !== null && Number.isFinite(latency) ? -latency : -1_000_000_000,
          isRoutePreferred,
          providerPrefScore,
          fallbackBonus,
          verifiedScore,
          credPriority,
        ];
      case "vision":
        return [
          isRoutePreferred,
          verifiedScore,
          latency !== null ? -latency : -1_000_000,
          providerPrefScore,
          fallbackBonus,
          credPriority,
        ];
      case "local_only":
        return [
          isRoutePreferred,
          verifiedScore,
          fallbackBonus,
          hasTools,
          credPriority,
        ];
      case "cost_optimised":
        return [
          costInfo.pricingKnown && Number.isFinite(costInfo.blendedPerMillionUsd) ? 1 : 0,
          costInfo.pricingKnown && Number.isFinite(costInfo.blendedPerMillionUsd)
            ? -costInfo.blendedPerMillionUsd
            : -1_000_000_000,
          isRoutePreferred,
          providerPrefScore,
          fallbackBonus,
          verifiedScore,
          credPriority,
        ];
      case "auto":
      default:
        return [
          isRoutePreferred,
          fallbackBonus,
          nemotronScore,
          providerPrefScore,
          verifiedScore,
          hasTools,
          credPriority,
        ];
    }
  };

  const ordered = [...eligible].sort((a, b) => {
    const sa = scoreTuple(a);
    const sb = scoreTuple(b);
    const len = Math.max(sa.length, sb.length);
    for (let i = 0; i < len; i++) {
      const rawA = sa[i] ?? 0;
      const rawB = sb[i] ?? 0;
      const va = Number.isFinite(rawA) ? rawA : -1_000_000_000;
      const vb = Number.isFinite(rawB) ? rawB : -1_000_000_000;
      if (va !== vb) return vb > va ? 1 : -1;
    }
    return a.workspaceModelId.localeCompare(b.workspaceModelId);
  });

  const primary = ordered[0]!;
  const reasons: string[] = [
    `mode=${effectiveMode}`,
    `task=${taskCategory}`,
    `selected=${primary.providerKey}:${primary.externalModelId}`,
  ];
  let preferenceApplied: string | null = null;

  if (routePreferredId === primary.workspaceModelId) {
    preferenceApplied = `workspace_route_preferred:${taskCategory}`;
    reasons.push("matched workspace route preferredModelId");
  } else if (prefs.preferNemotron && isNemotronCandidate(primary, prefs.nemotronPattern)) {
    preferenceApplied = "prefer_nemotron";
    reasons.push("matched configured Nemotron preference");
  } else if (prefs.preferProviderKey === primary.providerKey) {
    preferenceApplied = `prefer_provider:${primary.providerKey}`;
    reasons.push(`matched preferred provider '${primary.providerKey}'`);
  }

  if (effectiveMode === "best_reasoning") {
    reasons.push(
      `reasoning_effort=${getCapabilityEvidence(primary, "reasoning_effort")?.state ?? "unknown"}`
    );
  } else if (effectiveMode === "fast") {
    const ms = getMinimumVerifiedLatencyMs(primary);
    reasons.push(ms !== null ? `verifiedLatencyMs=${ms}` : "latency=unmeasured");
  } else if (effectiveMode === "cost_optimised") {
    const costInfo = getCandidateUnitCostScore(primary);
    reasons.push(
      costInfo.pricingKnown
        ? `verifiedBlendedPer1MUsd=${costInfo.blendedPerMillionUsd}`
        : "pricing=unknown"
    );
  }

  if (requiredList.length > 0) {
    reasons.push(`verifiedCaps=[${requiredList.join(",")}]`);
  }

  const primaryIsPlatform = primary.credentialOwnership === "platform";
  return {
    orderedCandidates: ordered,
    selection: {
      routerMode: effectiveMode,
      taskCategory,
      selectedModelId: primaryIsPlatform ? null : primary.workspaceModelId,
      platformCatalogModelId: primaryIsPlatform ? (primary.globalCatalog?.id ?? null) : null,
      credentialId: primaryIsPlatform ? null : primary.credentialId,
      credentialOwnership: primary.credentialOwnership ?? "workspace",
      providerKey: primary.providerKey,
      externalModelId: primary.externalModelId,
      routeReason: reasons.join("; "),
      requiredCapabilities: requiredList,
      preferenceApplied,
      candidatesEvaluated: params.state.candidates.length,
      candidatesExcluded: excludedCount,
      fallbackOrderModelIds: ordered.slice(1).map((m) => m.workspaceModelId),
    },
  };
}
