import { and, eq } from "drizzle-orm";
import { usageEvents, withWorkspaceScope, type NexusDatabase } from "@nexus/db";
import type { AdapterTokenUsage } from "@nexus/provider-adapters";
import type { ProviderKey } from "@nexus/shared-types";
import type { GatewayNormalizedUsage, UsageSource } from "./types.js";

export interface VerifiedPricingRates {
  promptPerMillionUsd: number;
  completionPerMillionUsd: number;
  source: string;
}

function readFiniteNonNegativeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

/**
 * Extracts explicitly verified pricing metadata from workspace_models.pricing_metadata.
 * Returns null whenever pricing is missing or ambiguous rather than inventing $0.
 */
export function extractVerifiedPricingRates(
  pricingMetadata: Record<string, unknown> | null
): VerifiedPricingRates | null {
  if (!pricingMetadata) return null;

  if (pricingMetadata.verifiedFree === true) {
    const source =
      typeof pricingMetadata.pricingSource === "string"
        ? pricingMetadata.pricingSource
        : "verified_free_metadata";
    return { promptPerMillionUsd: 0, completionPerMillionUsd: 0, source };
  }

  const promptRate =
    readFiniteNonNegativeNumber(pricingMetadata.promptPerMillionUsd) ??
    readFiniteNonNegativeNumber(pricingMetadata.inputPer1MUsd);
  const completionRate =
    readFiniteNonNegativeNumber(pricingMetadata.completionPerMillionUsd) ??
    readFiniteNonNegativeNumber(pricingMetadata.outputPer1MUsd);

  if (promptRate === null || completionRate === null) {
    return null;
  }

  const source =
    typeof pricingMetadata.pricingSource === "string"
      ? pricingMetadata.pricingSource
      : "provider_pricing_metadata";
  return { promptPerMillionUsd: promptRate, completionPerMillionUsd: completionRate, source };
}

/**
 * Normalizes provider token counts and computes verified USD cost strictly when
 * both token counts and verified pricing rates exist. Never invents token counts or costs.
 */
export function normalizeUsageAndCost(
  rawUsage: AdapterTokenUsage | null | undefined,
  pricingMetadata: Record<string, unknown> | null,
  usageSourceOverride?: UsageSource
): GatewayNormalizedUsage {
  const promptTokens =
    rawUsage && typeof rawUsage.promptTokens === "number" && Number.isFinite(rawUsage.promptTokens)
      ? Math.max(0, Math.trunc(rawUsage.promptTokens))
      : null;
  const completionTokens =
    rawUsage &&
    typeof rawUsage.completionTokens === "number" &&
    Number.isFinite(rawUsage.completionTokens)
      ? Math.max(0, Math.trunc(rawUsage.completionTokens))
      : null;
  const totalTokens =
    rawUsage && typeof rawUsage.totalTokens === "number" && Number.isFinite(rawUsage.totalTokens)
      ? Math.max(0, Math.trunc(rawUsage.totalTokens))
      : promptTokens !== null && completionTokens !== null
        ? promptTokens + completionTokens
        : null;

  const hasAnyTokenCount =
    promptTokens !== null || completionTokens !== null || totalTokens !== null;
  const usageSource: UsageSource =
    usageSourceOverride ?? (hasAnyTokenCount ? "provider_reported" : "not_reported");

  const rates = extractVerifiedPricingRates(pricingMetadata);
  if (!rates || promptTokens === null || completionTokens === null) {
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      usageSource,
      costStatus: "unknown",
      estimatedCostUsd: null,
      pricingEvidence: rates?.source ?? null,
    };
  }

  const costUsd =
    (promptTokens * rates.promptPerMillionUsd +
      completionTokens * rates.completionPerMillionUsd) /
    1_000_000;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    usageSource,
    costStatus: "known",
    estimatedCostUsd: costUsd.toFixed(6),
    pricingEvidence: rates.source,
  };
}

export async function recordUsageEvent(
  db: NexusDatabase,
  params: {
    existingUsageEventId?: string;
    workspaceId: string;
    userId: string;
    projectId?: string;
    credentialId?: string | null;
    credentialOwnership?: "workspace" | "personal" | "platform";
    workspaceModelId?: string | null;
    providerKey: ProviderKey;
    externalModelId: string;
    status: "completed" | "failed" | "cancelled" | "interrupted";
    httpStatus: number | null;
    latencyMs: number;
    usage: GatewayNormalizedUsage;
    routeReason: string;
  }
): Promise<string> {
  const ownership = params.credentialOwnership ?? "workspace";
  const isPlatform = ownership === "platform";

  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      if (params.existingUsageEventId) {
        const [updated] = await tx
          .update(usageEvents)
          .set({
            status: params.status,
            httpStatus: params.httpStatus,
            latencyMs: Math.max(0, Math.trunc(params.latencyMs)),
            promptTokens: params.usage.promptTokens,
            completionTokens: params.usage.completionTokens,
            reportedCostUsd: params.usage.estimatedCostUsd,
            routeReason: `${params.routeReason} | usage=${params.usage.usageSource} | cost=${params.usage.costStatus}`.slice(
              0,
              500
            ),
          })
          .where(
            and(
              eq(usageEvents.workspaceId, workspaceId),
              eq(usageEvents.id, params.existingUsageEventId)
            )
          )
          .returning({ id: usageEvents.id });
        if (updated) {
          return updated.id;
        }
      }

      const [inserted] = await tx
        .insert(usageEvents)
        .values({
          workspaceId,
          userId,
          projectId: params.projectId ?? null,
          credentialId: isPlatform ? null : (params.credentialId ?? null),
          workspaceModelId: isPlatform ? null : (params.workspaceModelId ?? null),
          credentialOwnership: ownership,
          providerKey: params.providerKey,
          externalModelId: params.externalModelId,
          status: params.status,
          httpStatus: params.httpStatus,
          latencyMs: Math.max(0, Math.trunc(params.latencyMs)),
          promptTokens: params.usage.promptTokens,
          completionTokens: params.usage.completionTokens,
          reportedCostUsd: params.usage.estimatedCostUsd,
          routeReason: `${params.routeReason} | usage=${params.usage.usageSource} | cost=${params.usage.costStatus}`.slice(
            0,
            500
          ),
        })
        .returning({ id: usageEvents.id });
      if (!inserted) {
        throw new Error("Failed to insert usage event.");
      }
      return inserted.id;
    }
  );
}
