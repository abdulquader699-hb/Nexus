import { describe, expect, it } from "vitest";
import {
  CreateProjectSchema,
  ProviderCredentialSummarySchema,
  StreamMessageRequestSchema,
  UpdateProviderCredentialSchema,
  UpdateWorkspaceSettingsSchema,
} from "./index.js";

describe("shared-types schemas", () => {
  it("validates project creation input", () => {
    const parsed = CreateProjectSchema.parse({ name: "  Signova Fix  ", description: "Bug triage" });
    expect(parsed.name).toBe("Signova Fix");
  });

  it("rejects low-contrast accent color for dark theme", () => {
    const result = UpdateWorkspaceSettingsSchema.safeParse({
      theme: "dark",
      accentColor: "#11151C",
    });
    expect(result.success).toBe(false);
  });

  it("accepts accessible accent color for light theme", () => {
    const result = UpdateWorkspaceSettingsSchema.safeParse({
      theme: "light",
      accentColor: "#4355C7",
    });
    expect(result.success).toBe(true);
  });

  it("enforces write-only credential summary without secrets and allows omitted secret on update", () => {
    const update = UpdateProviderCredentialSchema.parse({ nickname: "Updated NVIDIA Key" });
    expect(update.secret).toBeUndefined();

    const parsed = ProviderCredentialSummarySchema.parse({
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      providerKey: "nvidia",
      nickname: "NVIDIA Eval",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      keyVersion: 1,
      keyFingerprint: "...1234 (abcd1234)",
      isEnabled: true,
      priority: 10,
      billingClassification: "free_trial",
      dataRetentionPolicy: "may_retain_for_improvement",
      termsVerifiedAt: null,
      termsEvidenceSource: null,
      lastSuccessAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    expect("encryptedSecret" in parsed).toBe(false);
  });

  it("validates chat stream request idempotency UUID and attachment limit", () => {
    const valid = StreamMessageRequestSchema.parse({
      clientRequestId: "33333333-3333-4333-8333-333333333333",
      mode: "send",
      content: "Explain Phase 2.",
    });
    expect(valid.mode).toBe("send");

    const tooManyAttachments = StreamMessageRequestSchema.safeParse({
      clientRequestId: "33333333-3333-4333-8333-333333333333",
      attachmentIds: [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
      ],
    });
    expect(tooManyAttachments.success).toBe(false);
  });
});
