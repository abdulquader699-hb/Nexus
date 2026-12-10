import { describe, expect, it } from "vitest";
import {
  CancellationRequestSchema,
  CompanionDeviceSummarySchema,
  CreateProjectSchema,
  DevelopmentWsClientEventSchema,
  DevelopmentWsServerEventSchema,
  NEXUS_NAV_ITEMS,
  ProjectContextSearchRequestSchema,
  ProviderCredentialSummarySchema,
  StreamMessageRequestSchema,
  StructuredCommandRequestSchema,
  SubmitHumanApprovalDecisionSchema,
  UpdateProviderCredentialSchema,
  UpdateWorkspaceSettingsSchema,
  UpsertProjectLocalBindingSchema,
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

  it("aligns NEXUS_NAV_ITEMS phase metadata with authoritative ROADMAP.md (D-033)", () => {
    const phaseMap = Object.fromEntries(
      NEXUS_NAV_ITEMS.map((item) => [item.id, { phase: item.availableInPhase, implemented: item.implemented }])
    );

    expect(NEXUS_NAV_ITEMS).toHaveLength(15);
    expect(phaseMap.home).toEqual({ phase: 1, implemented: true });
    expect(phaseMap.intelligence).toEqual({ phase: 2, implemented: true });
    expect(phaseMap.development).toEqual({ phase: 3, implemented: false });
    expect(phaseMap.companion).toEqual({ phase: 3, implemented: false });
    expect(phaseMap.agents).toEqual({ phase: 4, implemented: false });
    expect(phaseMap.knowledge).toEqual({ phase: 5, implemented: false });
    expect(phaseMap.library).toEqual({ phase: 5, implemented: false });
    expect(phaseMap.automation).toEqual({ phase: 6, implemented: false });
    expect(phaseMap.integrations).toEqual({ phase: 7, implemented: false });
    expect(phaseMap.design).toEqual({ phase: 8, implemented: false });
    expect(phaseMap.animation).toEqual({ phase: 9, implemented: false });
    expect(phaseMap.tasks).toEqual({ phase: 10, implemented: false });
    expect(phaseMap.analytics).toEqual({ phase: 10, implemented: false });
  });

  it("validates Phase 3 DTO contracts and rejects malformed companion, approval, WS & command payloads", () => {
    const validBinding = UpsertProjectLocalBindingSchema.parse({
      deviceId: "11111111-1111-4111-8111-111111111111",
      executionMode: "windows_native",
      rootPathHash: "a".repeat(64),
      displayRootLabel: "C:\\src\\nexus",
    });
    expect(validBinding.executionMode).toBe("windows_native");

    // Non-SHA256 root hash must fail
    expect(
      UpsertProjectLocalBindingSchema.safeParse({
        deviceId: "11111111-1111-4111-8111-111111111111",
        executionMode: "wsl2_ubuntu_2404",
        wslDistro: "Ubuntu-22.04",
        rootPathHash: "not-a-hash",
        displayRootLabel: "/home/dev/nexus",
      }).success
    ).toBe(false);

    // Structured command enforces shell: false literal and bounded timeout
    expect(
      StructuredCommandRequestSchema.safeParse({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        deviceId: "33333333-3333-4333-8333-333333333333",
        executionMode: "windows_native",
        executable: "pnpm",
        args: ["test"],
        constraints: { shell: true, timeoutMs: 30_000, maxOutputBytes: 1024, envAllowlist: [] },
      }).success
    ).toBe(false);

    const devSummary = CompanionDeviceSummarySchema.parse({
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      userId: "user_1",
      deviceName: "Workstation-LOQ",
      osPlatform: "win32",
      keyFingerprint: "ed25519:abcd1234",
      status: "active",
      lastSeenAt: null,
      revokedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
    });
    expect(devSummary.status).toBe("active");

    expect(
      SubmitHumanApprovalDecisionSchema.safeParse({ decision: "bypass_all" }).success
    ).toBe(false);

    expect(
      DevelopmentWsClientEventSchema.safeParse({
        type: "pty_resize",
        sessionId: "33333333-3333-4333-8333-333333333333",
        cols: 120,
        rows: 40,
      }).success
    ).toBe(true);

    expect(
      DevelopmentWsServerEventSchema.safeParse({
        type: "exec_exit",
        execRunId: "33333333-3333-4333-8333-333333333333",
        status: "cancelled",
        exitCode: null,
      }).success
    ).toBe(true);

    expect(
      CancellationRequestSchema.safeParse({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        targetKind: "agent_run",
        targetId: "22222222-2222-4222-8222-222222222222",
      }).success
    ).toBe(true);

    expect(
      ProjectContextSearchRequestSchema.parse({ query: "withWorkspaceScope" }).mode
    ).toBe("lexical");
  });
});
