import type { CapabilityEvidenceDto } from "@nexus/shared-types";
import { OPENROUTER_MAX_DISCOVERY_JSON_BYTES } from "./http.js";
import { OpenAiCompatibleAdapter } from "./openai-compat.js";

function parseNonNegativeTokenPriceUsd(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Normalizes OpenRouter `/api/v1/models` `pricing` fields (USD per token strings)
 * into verified per-1M USD rates expected by `@nexus/provider-gateway`.
 * Returns `null` when pricing is absent, non-numeric, or negative (never invents $0).
 */
export function normalizeOpenRouterPricing(rawPricing: unknown): Record<string, unknown> | null {
  if (!rawPricing || typeof rawPricing !== "object" || Array.isArray(rawPricing)) {
    return null;
  }
  const obj = rawPricing as Record<string, unknown>;
  const promptPerToken = parseNonNegativeTokenPriceUsd(obj.prompt);
  const completionPerToken = parseNonNegativeTokenPriceUsd(obj.completion);
  if (promptPerToken === null || completionPerToken === null) {
    return null;
  }

  if (promptPerToken === 0 && completionPerToken === 0) {
    return {
      verifiedFree: true,
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
      currency: "USD",
      pricingSource: "openrouter_models_api",
    };
  }

  return {
    promptPerMillionUsd: Number((promptPerToken * 1_000_000).toFixed(6)),
    completionPerMillionUsd: Number((completionPerToken * 1_000_000).toFixed(6)),
    currency: "USD",
    pricingSource: "openrouter_models_api",
  };
}

export class OpenRouterAdapter extends OpenAiCompatibleAdapter {
  constructor() {
    super({
      providerKey: "openrouter",
      defaultBaseUrl: "https://openrouter.ai/api/v1",
      requireApiKey: true,
      includeStreamUsage: true,
      discoveryMaxBytes: OPENROUTER_MAX_DISCOVERY_JSON_BYTES,
      parseModelExtras: (raw) => {
        const displayName = typeof raw.name === "string" ? raw.name : undefined;
        const contextWindow =
          typeof raw.context_length === "number" ? raw.context_length : undefined;
        const caps: CapabilityEvidenceDto[] = [];
        const arch = raw.architecture as { input_modalities?: unknown } | undefined;
        if (Array.isArray(arch?.input_modalities)) {
          const hasImage = arch.input_modalities.includes("image");
          caps.push({
            capability: "vision",
            state: hasImage ? "supported" : "unsupported",
            verificationMethod: "provider_api_metadata",
            evidenceSummary: `OpenRouter architecture.input_modalities=${JSON.stringify(
              arch.input_modalities
            )}`,
            verifiedAt: new Date().toISOString(),
            measuredLatencyMs: null,
          });
        }
        return {
          displayName,
          contextWindow,
          pricingMetadata: normalizeOpenRouterPricing(raw.pricing),
          metadataCapabilities: caps,
        };
      },
    });
  }
}
