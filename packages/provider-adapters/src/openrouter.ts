import type { CapabilityEvidenceDto } from "@nexus/shared-types";
import { OPENROUTER_MAX_DISCOVERY_JSON_BYTES } from "./http.js";
import { OpenAiCompatibleAdapter } from "./openai-compat.js";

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
          metadataCapabilities: caps,
        };
      },
    });
  }
}
