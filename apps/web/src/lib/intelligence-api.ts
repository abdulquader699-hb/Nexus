import type {
  BillingClassification,
  CapabilityEvidenceDto,
  CapabilityName,
  ConversationDto,
  ConversationParameters,
  CredentialSharingScope,
  DataRetentionPolicy,
  GlobalModelCatalogDto,
  MessageStatus,
  ModelAvailability,
  ProviderCredentialSummaryDto,
  ProviderKey,
  RouterMode,
  TaskCategory,
  WorkspaceModelDto,
  WorkspacePlatformPolicyDto,
} from "@nexus/shared-types";
import { ApiClientError, apiFetch } from "./api";

export interface ProviderDescriptor {
  providerKey: ProviderKey;
  displayName: string;
  hosting: string;
  authType: string;
  requiresBaseUrl: boolean;
  localRuntimeEnabled?: boolean;
}

export interface WorkspaceProviderStatus {
  providerKey: ProviderKey;
  enabledCredentialsCount: number;
  totalCredentialsCount: number;
  activeCooldownCount: number;
}

export interface WorkspaceModelWithGovernance extends WorkspaceModelDto {
  credentialNickname: string;
  billingClassification: string;
  dataRetentionPolicy: string;
  termsVerifiedAt: string | null;
  termsEvidenceSource: string | null;
  globalCatalog: GlobalModelCatalogDto | null;
}

export interface RouteRuleDto {
  id: string;
  workspaceId: string;
  taskCategory: TaskCategory;
  routerMode: RouterMode;
  preferredModelId: string | null;
  fallbackModelIds: string[];
  updatedAt: string;
}

export interface RouteResolutionSelection {
  routerMode: RouterMode;
  taskCategory: TaskCategory;
  selectedModelId: string | null;
  platformCatalogModelId?: string | null;
  credentialOwnership?: "workspace" | "personal" | "platform";
  providerKey: ProviderKey;
  externalModelId: string;
  routeReason: string;
  requiredCapabilities: CapabilityName[];
  preferenceApplied: string | null;
  candidatesEvaluated: number;
  candidatesExcluded: number;
  fallbackOrderModelIds: string[];
}

export interface WorkspacePlatformStatus {
  allowPlatformCredentials: boolean;
  workspaceOptOut: boolean;
  isSuspended: boolean;
  memberCanUse: boolean;
  configuredProviders: ProviderKey[];
}

export interface PlatformAdminWorkspaceEntry {
  workspaceId: string;
  name: string;
  slug: string;
  lifecycleState: string;
  createdAt: string;
  policy: WorkspacePlatformPolicyDto;
}

export interface WorkspaceAiLimitsDto {
  workspaceId: string;
  requestsPerUserPerMinute: number;
  requestsPerWorkspacePerMinute: number;
  maxConcurrentStreamsPerUser: number;
  maxConcurrentStreamsPerWorkspace: number;
  maxOutputTokensCap: number | null;
  allowFreeTrialProviders: boolean;
  allowedProviderKeys: ProviderKey[] | null;
  updatedAt: string;
}

export interface ConversationMessageDto {
  id: string;
  workspaceId: string;
  conversationId: string;
  parentMessageId: string | null;
  siblingIndex: number;
  role: string;
  status: MessageStatus;
  content: string;
  modelUsed: string | null;
  providerUsed: string | null;
  routeReason: string | null;
  parameters: Record<string, unknown> | null;
  tokenUsage: Record<string, unknown> | null;
  latencyMs: number | null;
  failureCode: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDetailResponse {
  conversation: ConversationDto;
  activeBranchMessages: ConversationMessageDto[];
  allMessages: ConversationMessageDto[];
}

export interface AttachmentMetadataDto {
  id: string;
  workspaceId: string;
  conversationId: string;
  messageId: string | null;
  filename: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

export interface UsageEventDto {
  id: string;
  userId: string | null;
  actorLabel?: string | null;
  credentialOwnership?: "workspace" | "personal" | "platform";
  providerKey: ProviderKey;
  externalModelId: string;
  status: string;
  httpStatus: number | null;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reportedCostUsd: string | null;
  routeReason: string;
  createdAt: string;
}

export interface UsageSummaryResponse {
  items: UsageEventDto[];
  summary: {
    totalEvents: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    knownCostUsdTotal: string;
    knownCostEventCount: number;
    unknownCostEventCount: number;
  };
}

export interface CredentialTestResult {
  ok: boolean;
  providerKey: string;
  discoveredCount: number;
  sampleModels: string[];
  latencyMs: number;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface NormalizedUsagePayload {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  usageSource: "provider_reported" | "estimated" | "not_reported";
  costStatus: "known" | "unknown";
  estimatedCostUsd: string | null;
  pricingEvidence: string | null;
}

export type StreamSseEvent =
  | {
      type: "stream_start";
      requestId: string;
      providerKey: ProviderKey;
      externalModelId: string;
      workspaceModelId: string | null;
      credentialId: string | null;
      routeSelection: {
        routerMode: RouterMode;
        taskCategory: TaskCategory;
        routeReason: string;
        preferenceApplied: string | null;
      };
      slotId: string | null;
    }
  | { type: "text_delta"; requestId: string; delta: string }
  | {
      type: "tool_call_delta";
      requestId: string;
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "usage"; requestId: string; usage: NormalizedUsagePayload }
  | {
      type: "provider_done";
      requestId: string;
      finishReason: string | null;
      latencyMs: number;
    }
  | {
      type: "error";
      requestId: string;
      error: {
        code: string;
        message: string;
        providerKey: ProviderKey | null;
        errorClass: string;
        httpStatus: number | null;
        retryAfterSeconds: number | null;
      };
    }
  | { type: "cancelled"; requestId: string; reason: string }
  | {
      type: "stream_end";
      requestId: string;
      terminalStatus: "completed" | "failed" | "cancelled" | "interrupted";
    };

export interface StreamTurnRequestPayload {
  clientRequestId: string;
  mode?: "send" | "edit" | "regenerate";
  targetMessageId?: string;
  content?: string;
  attachmentIds?: string[];
  selectedModelId?: string;
  platformCatalogModelId?: string;
  routerMode?: RouterMode;
  taskCategory?: TaskCategory;
  allowFailedKeyRecovery?: boolean;
  parameters?: {
    temperature?: number;
    maxOutputTokens?: number;
    reasoningEffort?: "low" | "medium" | "high";
  };
}

export type StreamInvocationOutcome =
  | { kind: "streamed" }
  | {
      kind: "in_progress";
      message: string;
      clientRequestId: string;
      recordId: string;
    };

function readFileAsBase64(file: File, onReadProgress?: (pct: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (ev) => {
      if (ev.lengthComputable && onReadProgress) {
        onReadProgress(Math.round((ev.loaded / ev.total) * 30));
      }
    };
    reader.onerror = () => reject(new Error("Failed to read file bytes."));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export const intelligenceApi = {
  listProviders: () => apiFetch<{ items: ProviderDescriptor[] }>("/api/v1/providers"),
  listCatalogModels: (providerKey?: ProviderKey) =>
    apiFetch<{ items: GlobalModelCatalogDto[] }>(
      `/api/v1/catalog/models${providerKey ? `?providerKey=${encodeURIComponent(providerKey)}` : ""}`
    ),

  listCredentials: (workspaceId: string) =>
    apiFetch<{ items: ProviderCredentialSummaryDto[]; platformManagedAvailable: boolean }>(
      `/api/v1/workspaces/${workspaceId}/credentials`
    ),
  createCredential: (
    workspaceId: string,
    payload: {
      providerKey: ProviderKey;
      nickname: string;
      sharingScope: CredentialSharingScope;
      baseUrl?: string;
      secret?: string;
      priority?: number;
      billingClassification: BillingClassification;
      dataRetentionPolicy: DataRetentionPolicy;
      termsEvidenceSource?: string;
    }
  ) =>
    apiFetch<{ credential: ProviderCredentialSummaryDto }>(
      `/api/v1/workspaces/${workspaceId}/credentials`,
      { method: "POST", body: JSON.stringify(payload) }
    ),
  updateCredential: (
    workspaceId: string,
    credentialId: string,
    payload: {
      nickname?: string;
      sharingScope?: CredentialSharingScope;
      baseUrl?: string | null;
      secret?: string;
      isEnabled?: boolean;
      priority?: number;
      billingClassification?: BillingClassification;
      dataRetentionPolicy?: DataRetentionPolicy;
    }
  ) =>
    apiFetch<{ credential: ProviderCredentialSummaryDto }>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    ),
  testCredential: (workspaceId: string, credentialId: string) =>
    apiFetch<CredentialTestResult>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}/test`,
      { method: "POST", body: JSON.stringify({}) }
    ),
  deleteCredential: (workspaceId: string, credentialId: string) =>
    apiFetch<{ deleted: boolean }>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}`,
      { method: "DELETE" }
    ),

  listWorkspaceProviders: (workspaceId: string) =>
    apiFetch<{
      items: WorkspaceProviderStatus[];
      platformManagedAvailable: boolean;
      localOllamaEnabled: boolean;
    }>(`/api/v1/workspaces/${workspaceId}/providers`),
  listWorkspaceModels: (workspaceId: string) =>
    apiFetch<{
      items: WorkspaceModelWithGovernance[];
      platformModels?: GlobalModelCatalogDto[];
      platformStatus?: WorkspacePlatformStatus;
    }>(`/api/v1/workspaces/${workspaceId}/models`),
  syncModels: (workspaceId: string, credentialId: string) =>
    apiFetch<{ syncedCount: number }>(`/api/v1/workspaces/${workspaceId}/models/sync`, {
      method: "POST",
      body: JSON.stringify({ credentialId }),
    }),
  probeModel: (workspaceId: string, workspaceModelId: string, capabilities?: CapabilityName[]) =>
    apiFetch<{ evidence: CapabilityEvidenceDto[] }>(
      `/api/v1/workspaces/${workspaceId}/models/${workspaceModelId}/probe`,
      { method: "POST", body: JSON.stringify(capabilities ? { capabilities } : {}) }
    ),
  setModelAvailability: (
    workspaceId: string,
    workspaceModelId: string,
    availabilityState: ModelAvailability
  ) =>
    apiFetch<{ id: string; availabilityState: ModelAvailability }>(
      `/api/v1/workspaces/${workspaceId}/models/${workspaceModelId}`,
      { method: "PATCH", body: JSON.stringify({ availabilityState }) }
    ),

  listRoutes: (workspaceId: string) =>
    apiFetch<{ items: RouteRuleDto[] }>(`/api/v1/workspaces/${workspaceId}/routes`),
  saveRoute: (
    workspaceId: string,
    taskCategory: TaskCategory,
    payload: {
      routerMode: RouterMode;
      preferredModelId: string | null;
      fallbackModelIds: string[];
    }
  ) =>
    apiFetch<{ route: RouteRuleDto }>(
      `/api/v1/workspaces/${workspaceId}/routes/${taskCategory}`,
      { method: "PUT", body: JSON.stringify(payload) }
    ),
  resolveRoute: (
    workspaceId: string,
    payload: {
      routerMode?: RouterMode;
      taskCategory?: TaskCategory;
      selectedModelId?: string;
      platformCatalogModelId?: string;
      streaming?: boolean;
      requiredCapabilities?: CapabilityName[];
      preferNemotron?: boolean;
    }
  ) =>
    apiFetch<{ selection: RouteResolutionSelection }>(
      `/api/v1/workspaces/${workspaceId}/routes/resolve`,
      { method: "POST", body: JSON.stringify(payload) }
    ),

  getAiLimits: (workspaceId: string) =>
    apiFetch<{ limits: WorkspaceAiLimitsDto }>(`/api/v1/workspaces/${workspaceId}/ai-limits`),
  updateAiLimits: (
    workspaceId: string,
    payload: Partial<Omit<WorkspaceAiLimitsDto, "workspaceId" | "updatedAt">>
  ) =>
    apiFetch<{ limits: WorkspaceAiLimitsDto }>(`/api/v1/workspaces/${workspaceId}/ai-limits`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  listConversations: (workspaceId: string) =>
    apiFetch<{ items: ConversationDto[] }>(
      `/api/v1/workspaces/${workspaceId}/conversations`
    ),
  createConversation: (
    workspaceId: string,
    payload: {
      title?: string;
      projectId?: string;
      folderName?: string;
      isTemporary?: boolean;
      systemInstruction?: string;
      selectedModelId?: string;
      routerMode?: RouterMode;
      defaultParameters?: ConversationParameters;
    }
  ) =>
    apiFetch<{ conversation: ConversationDto }>(
      `/api/v1/workspaces/${workspaceId}/conversations`,
      { method: "POST", body: JSON.stringify(payload) }
    ),
  getConversation: (workspaceId: string, conversationId: string) =>
    apiFetch<ConversationDetailResponse>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}`
    ),
  updateConversation: (
    workspaceId: string,
    conversationId: string,
    payload: {
      title?: string;
      folderName?: string | null;
      isPinned?: boolean;
      systemInstruction?: string | null;
      selectedModelId?: string | null;
      routerMode?: RouterMode;
      defaultParameters?: ConversationParameters | null;
      activeLeafMessageId?: string;
    }
  ) =>
    apiFetch<{ conversation: ConversationDto }>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    ),
  deleteConversation: (workspaceId: string, conversationId: string) =>
    apiFetch<{ deleted: boolean }>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}`,
      { method: "DELETE" }
    ),
  endConversationSession: (workspaceId: string, conversationId: string) =>
    apiFetch<{ ended: boolean; purgedAttachmentsCount: number }>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/end-session`,
      { method: "POST", body: JSON.stringify({}) }
    ),

  listAttachments: (workspaceId: string, conversationId: string) =>
    apiFetch<{ items: AttachmentMetadataDto[] }>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/attachments`
    ),
  getAttachmentDownloadUrl: (workspaceId: string, conversationId: string, attachmentId: string) =>
    `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/attachments/${attachmentId}`,
  uploadAttachment: async (
    workspaceId: string,
    conversationId: string,
    file: File,
    onProgress?: (pct: number) => void
  ): Promise<AttachmentMetadataDto> => {
    const contentBase64 = await readFileAsBase64(file, onProgress);
    const mimeType = file.type || "text/plain";

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        "POST",
        `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/attachments`,
        true
      );
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.setRequestHeader("X-NEXUS-CSRF", "1");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(30 + Math.round((ev.loaded / ev.total) * 70));
        }
      };
      xhr.onerror = () => reject(new ApiClientError(0, "NETWORK_ERROR", "Upload network error."));
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || "{}") as {
            attachment?: AttachmentMetadataDto;
            error?: { code?: string; message?: string; details?: unknown };
          };
          if (xhr.status >= 200 && xhr.status < 300 && parsed.attachment) {
            onProgress?.(100);
            resolve(parsed.attachment);
            return;
          }
          reject(
            new ApiClientError(
              xhr.status,
              parsed.error?.code ?? `HTTP_${xhr.status}`,
              parsed.error?.message ?? `Upload failed (${xhr.status})`,
              parsed.error?.details
            )
          );
        } catch {
          reject(new ApiClientError(xhr.status, `HTTP_${xhr.status}`, "Upload failed."));
        }
      };
      xhr.send(
        JSON.stringify({
          filename: file.name,
          mimeType,
          contentBase64,
        })
      );
    });
  },
  deleteAttachment: (workspaceId: string, conversationId: string, attachmentId: string) =>
    apiFetch<{ deleted: boolean }>(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/attachments/${attachmentId}`,
      { method: "DELETE" }
    ),

  streamConversation: async (params: {
    workspaceId: string;
    conversationId: string;
    payload: StreamTurnRequestPayload;
    signal?: AbortSignal;
    onEvent: (ev: StreamSseEvent) => void;
  }): Promise<StreamInvocationOutcome> => {
    const res = await fetch(
      `/api/v1/workspaces/${params.workspaceId}/conversations/${params.conversationId}/stream`,
      {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-NEXUS-CSRF": "1",
        },
        body: JSON.stringify(params.payload),
        signal: params.signal,
      }
    );

    if (res.status === 202) {
      const json = (await res.json()) as {
        error?: { message?: string };
        idempotency?: { clientRequestId: string; recordId: string };
      };
      return {
        kind: "in_progress",
        message:
          json.error?.message ??
          "An identical request is already executing; awaiting completion.",
        clientRequestId: json.idempotency?.clientRequestId ?? params.payload.clientRequestId,
        recordId: json.idempotency?.recordId ?? "",
      };
    }

    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `Stream request failed (${res.status})`;
      let details: unknown;
      try {
        const parsed = (await res.json()) as {
          error?: { code?: string; message?: string; details?: unknown };
        };
        if (parsed.error?.message) {
          code = parsed.error.code ?? code;
          message = parsed.error.message;
          details = parsed.error.details;
        }
      } catch {
        // ignore
      }
      throw new ApiClientError(res.status, code, message, details);
    }

    const reader = res.body?.getReader();
    if (!reader) {
      throw new ApiClientError(500, "EMPTY_BODY", "Streaming response body unavailable.");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    const dispatchBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const raw = dataLines.join("\n");
      try {
        const parsed = JSON.parse(raw) as StreamSseEvent;
        params.onEvent(parsed);
      } catch {
        // ignore keepalive comments or malformed frame fragments
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundaryIdx = buffer.indexOf("\n\n");
        while (boundaryIdx !== -1) {
          const frame = buffer.slice(0, boundaryIdx);
          buffer = buffer.slice(boundaryIdx + 2);
          if (frame.trim()) {
            dispatchBlock(frame);
          }
          boundaryIdx = buffer.indexOf("\n\n");
        }
      }
      if (buffer.trim()) {
        dispatchBlock(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    return { kind: "streamed" };
  },

  getUsage: (workspaceId: string, limit = 50) =>
    apiFetch<UsageSummaryResponse>(
      `/api/v1/workspaces/${workspaceId}/usage?limit=${encodeURIComponent(String(limit))}`
    ),

  exportConversation: async (
    workspaceId: string,
    conversationId: string,
    format: "markdown" | "json"
  ): Promise<{ filename: string; content: string }> => {
    const res = await fetch(
      `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/export?format=${format}`,
      { credentials: "include" }
    );
    if (!res.ok) {
      throw new ApiClientError(res.status, `HTTP_${res.status}`, `Export failed (${res.status})`);
    }
    const content = await res.text();
    const disp = res.headers.get("content-disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(disp);
    const filename = match?.[1] ?? `conversation-${conversationId.slice(0, 8)}.${format === "json" ? "json" : "md"}`;
    return { filename, content };
  },

  getWorkspacePlatformPolicy: (workspaceId: string) =>
    apiFetch<{ policy: WorkspacePlatformPolicyDto; configuredProviders: ProviderKey[] }>(
      `/api/v1/workspaces/${workspaceId}/platform-policy`
    ),
  updateWorkspacePlatformOptOut: (workspaceId: string, workspaceOptOut: boolean) =>
    apiFetch<{ policy: WorkspacePlatformPolicyDto; configuredProviders: ProviderKey[] }>(
      `/api/v1/workspaces/${workspaceId}/platform-policy`,
      { method: "PATCH", body: JSON.stringify({ workspaceOptOut }) }
    ),
  adminListWorkspaces: () =>
    apiFetch<{ configuredProviders: ProviderKey[]; items: PlatformAdminWorkspaceEntry[] }>(
      "/api/v1/platform/admin/workspaces"
    ),
  adminUpdateWorkspacePlatformPolicy: (
    workspaceId: string,
    payload: {
      allowPlatformCredentials: boolean;
      isSuspended?: boolean;
      suspensionReason?: string | null;
      allowedProviderKeys?: ProviderKey[] | null;
      allowedExternalModelIds?: string[] | null;
      dailyRequestLimit?: number;
      monthlyRequestLimit?: number;
      monthlyTokenLimit?: number | null;
      monthlySpendCapUsd?: number | null;
      perUserDailyRequestLimit?: number;
    }
  ) =>
    apiFetch<{ policy: WorkspacePlatformPolicyDto }>(
      `/api/v1/platform/admin/workspaces/${workspaceId}/platform-policy`,
      { method: "PUT", body: JSON.stringify(payload) }
    ),
  adminUnsuspendWorkspacePlatformPolicy: (workspaceId: string) =>
    apiFetch<{ unsuspended: boolean }>(
      `/api/v1/platform/admin/workspaces/${workspaceId}/platform-policy/unsuspend`,
      { method: "POST", body: JSON.stringify({}) }
    ),
};
