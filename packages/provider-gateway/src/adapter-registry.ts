import { GeminiNativeAdapter } from "@nexus/integration-gemini";
import { NvidiaNimAdapter } from "@nexus/integration-nvidia";
import { OllamaLocalAdapter } from "@nexus/integration-ollama";
import {
  DeterministicTestAdapter,
  GenericOpenAiCompatAdapter,
  GroqAdapter,
  OpenRouterAdapter,
  type ProviderAdapter,
} from "@nexus/provider-adapters";
import type { ProviderKey } from "@nexus/shared-types";
import { GatewayError } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<ProviderKey, ProviderAdapter>();

  constructor(initialAdapters: ProviderAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.adapters.set(adapter.providerKey, adapter);
    }
  }

  register(adapter: ProviderAdapter): this {
    this.adapters.set(adapter.providerKey, adapter);
    return this;
  }

  get(providerKey: ProviderKey): ProviderAdapter {
    const adapter = this.adapters.get(providerKey);
    if (!adapter) {
      throw new GatewayError({
        code: "UNSUPPORTED_PROVIDER",
        errorClass: "policy_denied",
        httpStatus: 400,
        providerKey,
        message: `No adapter registered for provider '${providerKey}'.`,
      });
    }
    return adapter;
  }

  listProviderKeys(): ProviderKey[] {
    return Array.from(this.adapters.keys());
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  return new AdapterRegistry([
    new NvidiaNimAdapter(),
    new GeminiNativeAdapter(),
    new OllamaLocalAdapter(),
    new GroqAdapter(),
    new OpenRouterAdapter(),
    new GenericOpenAiCompatAdapter(),
    new DeterministicTestAdapter(),
  ]);
}
