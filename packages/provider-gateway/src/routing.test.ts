import { describe, expect, it } from "vitest";
import { ProviderAdapterError } from "@nexus/provider-adapters";
import type { CapabilityEvidenceDto, CapabilityName } from "@nexus/shared-types";
import {
  DEFAULT_GATEWAY_RETRY_POLICY,
  decideRetryOrFailover,
  deriveRequiredCapabilities,
  normalizeUsageAndCost,
  sanitizeGatewayErrorMessage,
  selectRoutingCandidates,
  type GatewayCandidateModel,
  type LoadedRoutingWorkspaceState,
} from "./index.js";

function cap(
  capability: CapabilityName,
  state: "supported" | "unsupported" | "unknown",
  measuredLatencyMs: number | null = null
): CapabilityEvidenceDto {
  return {
    capability,
    state,
    verificationMethod: state === "unknown" ? "unverified" : "live_probe",
    evidenceSummary: `test-${capability}-${state}`,
    verifiedAt: state === "unknown" ? null : "2026-12-09T00:00:00.000Z",
    measuredLatencyMs,
  };
}

function makeCandidate(overrides: Partial<GatewayCandidateModel> = {}): GatewayCandidateModel {
  return {
    workspaceModelId: "11111111-1111-1111-1111-111111111111",
    workspaceId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    credentialId: "22222222-2222-2222-2222-222222222222",
    credentialNickname: "Default Cred",
    credentialIsEnabled: true,
    credentialBaseUrl: null,
    credentialPriority: 100,
    providerKey: "nvidia",
    externalModelId: "meta/llama-3.3-70b-instruct",
    displayName: "Llama 3.3 70B",
    availabilityState: "verified",
    contextWindow: 131072,
    pricingMetadata: null,
    billingClassification: "paid",
    dataRetentionPolicy: "no_training",
    capabilities: [cap("streaming", "supported", 180), cap("tools", "supported", 210)],
    globalCatalog: null,
    ...overrides,
  };
}

function makeState(candidates: GatewayCandidateModel[]): LoadedRoutingWorkspaceState {
  return {
    policy: {
      allowFreeTrialProviders: true,
      allowedProviderKeys: null,
      maxOutputTokensCap: null,
    },
    routePreference: null,
    candidates,
    activeCooldowns: [],
  };
}

describe("ProviderGateway routing, capability filtering, pricing, and retry unit rules", () => {
  it("never treats unknown capabilities as supported", () => {
    const unknownVision = makeCandidate({
      workspaceModelId: "10000000-0000-0000-0000-000000000001",
      capabilities: [cap("streaming", "supported", 120), cap("vision", "unknown")],
    });
    const verifiedVision = makeCandidate({
      workspaceModelId: "10000000-0000-0000-0000-000000000002",
      providerKey: "gemini",
      externalModelId: "gemini-2.5-flash",
      capabilities: [cap("streaming", "supported", 150), cap("vision", "supported", 160)],
    });

    const res = selectRoutingCandidates({
      state: makeState([unknownVision, verifiedVision]),
      routerMode: "vision",
      requiredCapabilities: deriveRequiredCapabilities({
        streaming: true,
        routerMode: "vision",
        taskCategory: "vision",
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "Describe image" },
              { type: "image_base64", mimeType: "image/png", base64Data: "AA==" },
            ],
          },
        ],
      }),
    });

    expect(res.selection.selectedModelId).toBe(verifiedVision.workspaceModelId);
    expect(res.orderedCandidates).toHaveLength(1);
    expect(res.selection.candidatesExcluded).toBe(1);

    // Reject manual selection if required capability is unknown
    expect(() =>
      selectRoutingCandidates({
        state: makeState([unknownVision]),
        routerMode: "manual",
        selectedModelId: unknownVision.workspaceModelId,
        requiredCapabilities: ["vision"],
      })
    ).toThrow(/required capability 'vision' is 'unknown'/);
  });

  it("evaluates manual, auto, best_reasoning, coding, fast, local_only, cost_optimised, and Nemotron preference cleanly", () => {
    const fastModel = makeCandidate({
      workspaceModelId: "20000000-0000-0000-0000-000000000001",
      providerKey: "groq",
      externalModelId: "llama-3.1-8b-instant",
      pricingMetadata: { promptPerMillionUsd: 0.05, completionPerMillionUsd: 0.08, pricingSource: "groq-pricing" },
      capabilities: [cap("streaming", "supported", 45)],
    });
    const reasoningModel = makeCandidate({
      workspaceModelId: "20000000-0000-0000-0000-000000000002",
      providerKey: "gemini",
      externalModelId: "gemini-2.5-pro",
      pricingMetadata: { promptPerMillionUsd: 1.25, completionPerMillionUsd: 5.0, pricingSource: "gemini-pricing" },
      capabilities: [
        cap("streaming", "supported", 320),
        cap("reasoning_effort", "supported", 400),
      ],
    });
    const nemotronModel = makeCandidate({
      workspaceModelId: "20000000-0000-0000-0000-000000000003",
      providerKey: "nvidia",
      externalModelId: "nvidia/llama-3.1-nemotron-70b-instruct",
      displayName: "NVIDIA Nemotron 70B",
      pricingMetadata: null, // Unknown pricing — must NOT win cost_optimised!
      capabilities: [
        cap("streaming", "supported", 210),
        cap("tools", "supported", 220),
        cap("structured_output", "supported", 230),
        cap("reasoning_effort", "supported", 250),
      ],
    });
    const localOllama = makeCandidate({
      workspaceModelId: "20000000-0000-0000-0000-000000000004",
      providerKey: "ollama",
      externalModelId: "qwen2.5-coder:7b",
      billingClassification: "local_self_hosted",
      dataRetentionPolicy: "local_private",
      capabilities: [cap("streaming", "supported", 90), cap("tools", "supported", 100)],
    });

    const state = makeState([fastModel, reasoningModel, nemotronModel, localOllama]);

    // Fast picks lowest verified latency
    expect(
      selectRoutingCandidates({ state, routerMode: "fast", requiredCapabilities: ["streaming"] })
        .selection.selectedModelId
    ).toBe(fastModel.workspaceModelId);

    // Best reasoning prioritizes verified reasoning capability
    const reasoningChoice = selectRoutingCandidates({
      state,
      routerMode: "best_reasoning",
      requiredCapabilities: ["streaming"],
    });
    expect([reasoningModel.workspaceModelId, nemotronModel.workspaceModelId]).toContain(
      reasoningChoice.selection.selectedModelId
    );

    // Coding prioritizes verified tools + structured_output
    expect(
      selectRoutingCandidates({
        state,
        routerMode: "coding",
        taskCategory: "debugging",
        requiredCapabilities: ["streaming"],
      }).selection.selectedModelId
    ).toBe(nemotronModel.workspaceModelId);

    // Cost optimised prioritizes verified lowest cost without inventing $0 for null pricingMetadata
    const costChoice = selectRoutingCandidates({
      state,
      routerMode: "cost_optimised",
      requiredCapabilities: ["streaming"],
    });
    expect(costChoice.selection.selectedModelId).toBe(fastModel.workspaceModelId);
    expect(costChoice.selection.routeReason).toContain("verifiedBlendedPer1MUsd=0.13");

    // Local only fails when Ollama disabled, succeeds only with local Ollama when enabled
    expect(() =>
      selectRoutingCandidates({
        state,
        routerMode: "local_only",
        requiredCapabilities: ["streaming"],
        ollamaEnabled: false,
      })
    ).toThrow(/No eligible workspace model/);

    const localChoice = selectRoutingCandidates({
      state,
      routerMode: "local_only",
      requiredCapabilities: ["streaming"],
      ollamaEnabled: true,
    });
    expect(localChoice.orderedCandidates.map((c) => c.workspaceModelId)).toEqual([
      localOllama.workspaceModelId,
    ]);

    // Configurable Nemotron preference (only applied when requested!)
    const autoNoNemotron = selectRoutingCandidates({
      state: makeState([fastModel, nemotronModel]),
      routerMode: "auto",
      requiredCapabilities: ["streaming"],
    });
    expect(autoNoNemotron.selection.preferenceApplied).toBeNull();

    const autoWithNemotron = selectRoutingCandidates({
      state: makeState([fastModel, nemotronModel]),
      routerMode: "auto",
      requiredCapabilities: ["streaming"],
      preferences: { preferNemotron: true },
    });
    expect(autoWithNemotron.selection.selectedModelId).toBe(nemotronModel.workspaceModelId);
    expect(autoWithNemotron.selection.preferenceApplied).toBe("prefer_nemotron");
  });

  it("enforces usage & cost-unknown accounting without inventing zero cost", () => {
    const unknownCost = normalizeUsageAndCost(
      { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      null
    );
    expect(unknownCost.costStatus).toBe("unknown");
    expect(unknownCost.estimatedCostUsd).toBeNull();
    expect(unknownCost.usageSource).toBe("provider_reported");

    const missingTokens = normalizeUsageAndCost(
      { promptTokens: null, completionTokens: null, totalTokens: null },
      { promptPerMillionUsd: 0.5, completionPerMillionUsd: 1.5 }
    );
    expect(missingTokens.costStatus).toBe("unknown");
    expect(missingTokens.estimatedCostUsd).toBeNull();
    expect(missingTokens.usageSource).toBe("not_reported");

    const knownCost = normalizeUsageAndCost(
      { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      { promptPerMillionUsd: 0.5, completionPerMillionUsd: 1.5, pricingSource: "test-tariff" }
    );
    expect(knownCost.costStatus).toBe("known");
    expect(knownCost.estimatedCostUsd).toBe("0.001250");
  });

  it("blocks retries on auth/invalid_model, blocks failover post-first-token, and redacts secrets", () => {
    const authDecision = decideRetryOrFailover({
      err: new ProviderAdapterError({
        providerKey: "nvidia",
        errorClass: "auth_error",
        httpStatus: 401,
        message: "bad key",
      }),
      firstTokenEmitted: false,
      attemptForCandidate: 1,
      allowFailover: false,
      hasNextCandidate: true,
      remainingDeadlineMs: 10_000,
      policy: DEFAULT_GATEWAY_RETRY_POLICY,
    });
    expect(authDecision.action).toBe("abort");

    const postToken5xx = decideRetryOrFailover({
      err: new ProviderAdapterError({
        providerKey: "nvidia",
        errorClass: "provider_outage",
        httpStatus: 503,
        message: "upstream down",
      }),
      firstTokenEmitted: true,
      attemptForCandidate: 1,
      allowFailover: true,
      hasNextCandidate: true,
      remainingDeadlineMs: 10_000,
      policy: DEFAULT_GATEWAY_RETRY_POLICY,
    });
    expect(postToken5xx.action).toBe("abort");
    expect(postToken5xx.reason).toBe("post_first_token_no_retry_or_failover");

    const preToken5xx = decideRetryOrFailover({
      err: new ProviderAdapterError({
        providerKey: "nvidia",
        errorClass: "provider_outage",
        httpStatus: 503,
        message: "upstream hiccup",
      }),
      firstTokenEmitted: false,
      attemptForCandidate: 1,
      allowFailover: true,
      hasNextCandidate: true,
      remainingDeadlineMs: 10_000,
      policy: DEFAULT_GATEWAY_RETRY_POLICY,
      rng: () => 0.5,
    });
    expect(preToken5xx.action).toBe("retry_same");
    expect(preToken5xx.delayMs).toBe(150);

    const sanitized = sanitizeGatewayErrorMessage(
      "Upstream rejected Authorization: Bearer super-secret-key-999 and x-goog-api-key=AIzaFakeSecret",
      ["super-secret-key-999"]
    );
    expect(sanitized).not.toContain("super-secret-key-999");
    expect(sanitized).not.toContain("AIzaFakeSecret");
    expect(sanitized).toContain("[REDACTED]");
  });

  it("P0-07: produces a strict total order without NaN when comparing multiple unmeasured/unpriced models in fast & cost_optimised modes", () => {
    const unmeasuredPref = makeCandidate({
      workspaceModelId: "30000000-0000-0000-0000-000000000001",
      providerKey: "nvidia",
      externalModelId: "unmeasured-preferred",
      credentialPriority: 100,
      capabilities: [cap("streaming", "supported", null)],
      pricingMetadata: null,
    });
    const unmeasuredOther = makeCandidate({
      workspaceModelId: "30000000-0000-0000-0000-000000000002",
      providerKey: "groq",
      externalModelId: "unmeasured-other",
      credentialPriority: 10,
      capabilities: [cap("streaming", "supported", null)],
      pricingMetadata: null,
    });
    const unmeasuredZzz = makeCandidate({
      workspaceModelId: "30000000-0000-0000-0000-000000000003",
      providerKey: "openrouter",
      externalModelId: "unmeasured-zzz",
      credentialPriority: 10,
      capabilities: [cap("streaming", "supported", null)],
      pricingMetadata: null,
    });

    const stateForward = makeState([unmeasuredZzz, unmeasuredOther, unmeasuredPref]);
    const stateReverse = makeState([unmeasuredPref, unmeasuredOther, unmeasuredZzz]);
    const prefs = { preferProviderKey: "nvidia" as const };

    const fastFwd = selectRoutingCandidates({
      state: stateForward,
      routerMode: "fast",
      requiredCapabilities: ["streaming"],
      preferences: prefs,
    });
    const fastRev = selectRoutingCandidates({
      state: stateReverse,
      routerMode: "fast",
      requiredCapabilities: ["streaming"],
      preferences: prefs,
    });
    expect(fastFwd.orderedCandidates.map((c) => c.workspaceModelId)).toEqual([
      unmeasuredPref.workspaceModelId,
      unmeasuredOther.workspaceModelId,
      unmeasuredZzz.workspaceModelId,
    ]);
    expect(fastRev.orderedCandidates.map((c) => c.workspaceModelId)).toEqual(
      fastFwd.orderedCandidates.map((c) => c.workspaceModelId)
    );

    const costFwd = selectRoutingCandidates({
      state: stateForward,
      routerMode: "cost_optimised",
      requiredCapabilities: ["streaming"],
      preferences: prefs,
    });
    const costRev = selectRoutingCandidates({
      state: stateReverse,
      routerMode: "cost_optimised",
      requiredCapabilities: ["streaming"],
      preferences: prefs,
    });
    expect(costFwd.orderedCandidates.map((c) => c.workspaceModelId)).toEqual([
      unmeasuredPref.workspaceModelId,
      unmeasuredOther.workspaceModelId,
      unmeasuredZzz.workspaceModelId,
    ]);
    expect(costRev.orderedCandidates.map((c) => c.workspaceModelId)).toEqual(
      costFwd.orderedCandidates.map((c) => c.workspaceModelId)
    );
  });
});
