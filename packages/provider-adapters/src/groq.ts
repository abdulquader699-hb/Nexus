import { OpenAiCompatibleAdapter } from "./openai-compat.js";

export class GroqAdapter extends OpenAiCompatibleAdapter {
  constructor() {
    super({
      providerKey: "groq",
      defaultBaseUrl: "https://api.groq.com/openai/v1",
      requireApiKey: true,
      includeStreamUsage: true,
    });
  }
}
