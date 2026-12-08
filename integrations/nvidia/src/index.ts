import { OpenAiCompatibleAdapter } from "@nexus/provider-adapters";

export const NVIDIA_DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";

/**
 * NVIDIA NIM / API Catalog Adapter.
 * Uses OpenAI-compatible API via Stage 1 SSRF-protected safeExternalFetch.
 * Does not hardcode context windows, pricing, or unverified model capabilities.
 */
export class NvidiaNimAdapter extends OpenAiCompatibleAdapter {
  constructor() {
    super({
      providerKey: "nvidia",
      defaultBaseUrl: NVIDIA_DEFAULT_BASE_URL,
      requireApiKey: true,
      includeStreamUsage: true,
      parseModelExtras: (raw) => {
        const displayName = typeof raw.id === "string" ? raw.id : undefined;
        return {
          displayName,
          // Never guess contextWindow unless NVIDIA /v1/models explicitly returns one
          contextWindow:
            typeof raw.context_window === "number" ? raw.context_window : undefined,
        };
      },
    });
  }
}
