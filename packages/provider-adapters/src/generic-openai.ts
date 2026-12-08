import { OpenAiCompatibleAdapter } from "./openai-compat.js";

/**
 * Generic HTTPS OpenAI-compatible adapter.
 * Every request flows through Stage 1 safeExternalFetch SSRF protection; never allows loopback/private/Docker host.
 */
export class GenericOpenAiCompatAdapter extends OpenAiCompatibleAdapter {
  constructor() {
    super({
      providerKey: "openai_compat",
      requireApiKey: false,
      includeStreamUsage: false,
    });
  }
}
