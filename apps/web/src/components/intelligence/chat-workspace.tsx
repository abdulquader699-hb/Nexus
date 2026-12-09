"use client";

import * as React from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Lock,
  Menu,
  Paperclip,
  Pencil,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type {
  ConversationDto,
  ConversationParameters,
  GlobalModelCatalogDto,
  RouterMode,
  TaskCategory,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input, TheThread, cn } from "@nexus/ui";
import { ApiClientError } from "@/lib/api";
import {
  intelligenceApi,
  type AttachmentMetadataDto,
  type ConversationMessageDto,
  type NormalizedUsagePayload,
  type RouteResolutionSelection,
  type RouteRuleDto,
  type StreamSseEvent,
  type StreamTurnRequestPayload,
  type WorkspaceModelWithGovernance,
  type WorkspaceProviderStatus,
} from "@/lib/intelligence-api";
import { MarkdownRenderer } from "./markdown-renderer";
import { ModelAndRoutingControls } from "./model-selector";

const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

interface AlertBannerState {
  tone: "error" | "warning" | "info";
  code: string;
  message: string;
  recoverableFailedPayload?: StreamTurnRequestPayload;
}

function findDeepestLeafForSubtree(
  allMessages: ConversationMessageDto[],
  nodeId: string
): string {
  const childrenByParent = new Map<string, ConversationMessageDto[]>();
  for (const m of allMessages) {
    if (m.parentMessageId) {
      const list = childrenByParent.get(m.parentMessageId) ?? [];
      list.push(m);
      childrenByParent.set(m.parentMessageId, list);
    }
  }
  let curId = nodeId;
  const visited = new Set<string>([curId]);
  while (true) {
    const kids = childrenByParent.get(curId);
    if (!kids || kids.length === 0) break;
    const latest = kids[kids.length - 1]!;
    if (visited.has(latest.id)) break;
    visited.add(latest.id);
    curId = latest.id;
  }
  return curId;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ChatWorkspace({
  workspaceId,
  activeProjectName,
  conversation,
  activeBranchMessages,
  allMessages,
  attachments,
  models,
  platformModels = [],
  providerStatuses,
  routes,
  canUseIntelligence,
  onOpenMobileSidebar,
  onEnsureConversation,
  onRefreshConversation,
  onEndSession,
  onSwitchToProvidersTab,
  onThreadStatusChange,
}: {
  workspaceId: string;
  activeProjectName: string | null;
  conversation: ConversationDto | null;
  activeBranchMessages: ConversationMessageDto[];
  allMessages: ConversationMessageDto[];
  attachments: AttachmentMetadataDto[];
  models: WorkspaceModelWithGovernance[];
  platformModels?: GlobalModelCatalogDto[];
  providerStatuses: WorkspaceProviderStatus[];
  routes: RouteRuleDto[];
  canUseIntelligence: boolean;
  onOpenMobileSidebar: () => void;
  onEnsureConversation: () => Promise<ConversationDto>;
  onRefreshConversation: (conversationId: string) => Promise<void>;
  onEndSession: (conversationId: string) => Promise<void>;
  onSwitchToProvidersTab: () => void;
  onThreadStatusChange: (status: "idle" | "active" | "verified" | "error", label: string) => void;
}): React.ReactElement {
  const [prompt, setPrompt] = React.useState("");
  const [routerMode, setRouterMode] = React.useState<RouterMode>(
    conversation?.routerMode ?? "auto"
  );
  const [taskCategory, setTaskCategory] = React.useState<TaskCategory>("general");
  const [selectedModelId, setSelectedModelId] = React.useState<string | null>(
    conversation?.selectedModelId ?? null
  );
  const [selectedPlatformCatalogModelId, setSelectedPlatformCatalogModelId] =
    React.useState<string | null>(conversation?.defaultParameters?.platformCatalogModelId ?? null);
  const [exportingFormat, setExportingFormat] = React.useState<"markdown" | "json" | null>(null);
  const [resolvedRoute, setResolvedRoute] = React.useState<RouteResolutionSelection | null>(null);
  const [resolvingRoute, setResolvingRoute] = React.useState(false);
  const [routeResolveError, setRouteResolveError] = React.useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [systemInstructionDraft, setSystemInstructionDraft] = React.useState(
    conversation?.systemInstruction ?? ""
  );
  const [folderDraft, setFolderDraft] = React.useState(conversation?.folderName ?? "");
  const [temperatureDraft, setTemperatureDraft] = React.useState<string>("");
  const [maxTokensDraft, setMaxTokensDraft] = React.useState<string>("");
  const [reasoningEffortDraft, setReasoningEffortDraft] = React.useState<"" | "low" | "medium" | "high">("");

  const [streaming, setStreaming] = React.useState(false);
  const [streamBuffer, setStreamBuffer] = React.useState("");
  const [streamMeta, setStreamMeta] = React.useState<{
    providerKey: string;
    externalModelId: string;
    routeReason: string;
  } | null>(null);
  const [streamToolTraces, setStreamToolTraces] = React.useState<
    Array<{ index: number; name?: string; argumentsDelta?: string }>
  >([]);
  const [streamUsage, setStreamUsage] = React.useState<NormalizedUsagePayload | null>(null);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  const [editingMsgId, setEditingMsgId] = React.useState<string | null>(null);
  const [editingMsgContent, setEditingMsgContent] = React.useState("");
  const [copiedMsgId, setCopiedMsgId] = React.useState<string | null>(null);

  const [stagedAttachmentIds, setStagedAttachmentIds] = React.useState<string[]>([]);
  const [uploadProgress, setUploadProgress] = React.useState<number | null>(null);
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const [alertBanner, setAlertBanner] = React.useState<AlertBannerState | null>(null);
  const timelineEndRef = React.useRef<HTMLDivElement | null>(null);

  // Clear transient composer/branch/alert state ONLY when switching to a different conversation
  React.useEffect(() => {
    setResolvedRoute(null);
    setRouteResolveError(null);
    setStagedAttachmentIds([]);
    setEditingMsgId(null);
    setAlertBanner(null);
  }, [conversation?.id]);

  // Sync persisted configuration drafts when conversation metadata updates
  React.useEffect(() => {
    setRouterMode(conversation?.routerMode ?? "auto");
    setSelectedModelId(conversation?.selectedModelId ?? null);
    setSelectedPlatformCatalogModelId(
      conversation?.defaultParameters?.platformCatalogModelId ?? null
    );
    setSystemInstructionDraft(conversation?.systemInstruction ?? "");
    setFolderDraft(conversation?.folderName ?? "");
    setTemperatureDraft(
      conversation?.defaultParameters?.temperature !== undefined
        ? String(conversation.defaultParameters.temperature)
        : ""
    );
    setMaxTokensDraft(
      conversation?.defaultParameters?.maxOutputTokens !== undefined
        ? String(conversation.defaultParameters.maxOutputTokens)
        : ""
    );
    setReasoningEffortDraft(conversation?.defaultParameters?.reasoningEffort ?? "");
  }, [
    conversation?.id,
    conversation?.routerMode,
    conversation?.selectedModelId,
    conversation?.systemInstruction,
    conversation?.folderName,
    conversation?.defaultParameters,
  ]);

  React.useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [activeBranchMessages.length, streamBuffer]);

  const siblingsByParent = React.useMemo(() => {
    const map = new Map<string, ConversationMessageDto[]>();
    for (const msg of allMessages) {
      const key = msg.parentMessageId ?? "__ROOT__";
      const list = map.get(key) ?? [];
      list.push(msg);
      map.set(key, list);
    }
    return map;
  }, [allMessages]);

  const attachmentsById = React.useMemo(
    () => new Map(attachments.map((a) => [a.id, a])),
    [attachments]
  );

  const stagedAttachments = React.useMemo(
    () =>
      stagedAttachmentIds
        .map((id) => attachmentsById.get(id))
        .filter((a): a is AttachmentMetadataDto => Boolean(a)),
    [stagedAttachmentIds, attachmentsById]
  );

  const hasStagedImage = stagedAttachments.some((a) => IMAGE_MIME_TYPES.has(a.mimeType));
  const manualModel = models.find((m) => m.id === selectedModelId) ?? null;
  const manualModelSupportsVision =
    manualModel?.capabilities.some((c) => c.capability === "vision" && c.state === "supported") ??
    false;
  const manualModelSupportsReasoning =
    manualModel?.capabilities.some(
      (c) => c.capability === "reasoning_effort" && c.state === "supported"
    ) ?? false;

  async function handlePreviewRoute() {
    setRouteResolveError(null);
    setResolvingRoute(true);
    try {
      const res = await intelligenceApi.resolveRoute(workspaceId, {
        routerMode,
        taskCategory,
        selectedModelId: selectedModelId ?? undefined,
        platformCatalogModelId: selectedPlatformCatalogModelId ?? undefined,
        streaming: true,
        requiredCapabilities: [
          ...(hasStagedImage ? (["vision"] as const) : []),
          ...(reasoningEffortDraft ? (["reasoning_effort"] as const) : []),
        ],
      });
      setResolvedRoute(res.selection);
    } catch (err) {
      setResolvedRoute(null);
      setRouteResolveError(
        err instanceof ApiClientError ? err.message : "Could not resolve an eligible model."
      );
    } finally {
      setResolvingRoute(false);
    }
  }

  async function handleModeChange(nextMode: RouterMode) {
    setRouterMode(nextMode);
    if (conversation) {
      await intelligenceApi.updateConversation(workspaceId, conversation.id, {
        routerMode: nextMode,
      });
    }
  }

  async function handleModelSelectionChange(selection: {
    selectedModelId: string | null;
    platformCatalogModelId: string | null;
  }) {
    setSelectedModelId(selection.selectedModelId);
    setSelectedPlatformCatalogModelId(selection.platformCatalogModelId);
    const hasExplicit = Boolean(selection.selectedModelId || selection.platformCatalogModelId);
    const nextMode: RouterMode = hasExplicit ? "manual" : routerMode === "manual" ? "auto" : routerMode;
    setRouterMode(nextMode);
    if (conversation) {
      const nextDefaultParams: ConversationParameters | null =
        buildParameters() || selection.platformCatalogModelId
          ? {
              ...(buildParameters() ?? {}),
              ...(selection.platformCatalogModelId
                ? { platformCatalogModelId: selection.platformCatalogModelId }
                : {}),
            }
          : null;
      await intelligenceApi.updateConversation(workspaceId, conversation.id, {
        selectedModelId: selection.selectedModelId,
        routerMode: nextMode,
        defaultParameters: nextDefaultParams,
      });
    }
  }

  async function handleSaveConversationSettings(e: React.FormEvent) {
    e.preventDefault();
    const conv = await onEnsureConversation();
    const baseParams = buildParameters();
    const nextDefaultParams: ConversationParameters | null =
      baseParams || selectedPlatformCatalogModelId
        ? {
            ...(baseParams ?? {}),
            ...(selectedPlatformCatalogModelId
              ? { platformCatalogModelId: selectedPlatformCatalogModelId }
              : {}),
          }
        : null;
    await intelligenceApi.updateConversation(workspaceId, conv.id, {
      systemInstruction: systemInstructionDraft.trim() || null,
      folderName: folderDraft.trim() || null,
      defaultParameters: nextDefaultParams,
    });
    await onRefreshConversation(conv.id);
    setSettingsOpen(false);
  }

  async function handleExportConversation(format: "markdown" | "json") {
    if (!conversation) return;
    setExportingFormat(format);
    setAlertBanner(null);
    try {
      const { filename, content } = await intelligenceApi.exportConversation(
        workspaceId,
        conversation.id,
        format
      );
      const blob = new Blob([content], {
        type: format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      onThreadStatusChange("verified", `Exported ${format.toUpperCase()}`);
    } catch (err) {
      setAlertBanner({
        tone: "error",
        code: "EXPORT_FAILED",
        message: err instanceof ApiClientError ? err.message : "Failed to export conversation.",
      });
    } finally {
      setExportingFormat(null);
    }
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadError(null);

    if (stagedAttachmentIds.length >= 4) {
      setUploadError("Maximum 4 attachments allowed per message.");
      return;
    }

    setUploadProgress(5);
    onThreadStatusChange("active", "Uploading attachment...");
    try {
      const conv = await onEnsureConversation();
      const uploaded = await intelligenceApi.uploadAttachment(
        workspaceId,
        conv.id,
        file,
        (pct) => setUploadProgress(pct)
      );
      setStagedAttachmentIds((prev) => [...prev, uploaded.id]);
      await onRefreshConversation(conv.id);
      onThreadStatusChange("verified", "Attachment ready");
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.message : "Attachment upload failed.";
      setUploadError(msg);
      onThreadStatusChange("error", "Attachment upload rejected");
    } finally {
      setUploadProgress(null);
    }
  }

  async function handleRemoveStagedAttachment(convId: string, attachmentId: string) {
    setStagedAttachmentIds((prev) => prev.filter((id) => id !== attachmentId));
    await intelligenceApi.deleteAttachment(workspaceId, convId, attachmentId).catch(() => undefined);
    await onRefreshConversation(convId);
  }

  async function executeStreamTurn(payload: StreamTurnRequestPayload) {
    if (streaming || !canUseIntelligence) return;
    setAlertBanner(null);
    setStreaming(true);
    setStreamBuffer("");
    setStreamMeta(null);
    setStreamToolTraces([]);
    setStreamUsage(null);

    const ac = new AbortController();
    abortControllerRef.current = ac;
    onThreadStatusChange("active", "Streaming gateway response...");

    let convId: string | null = conversation?.id ?? null;
    try {
      const conv = await onEnsureConversation();
      convId = conv.id;

      let terminalOutcome: StreamSseEvent | null = null;
      let streamErrorEvent: Extract<StreamSseEvent, { type: "error" }> | null = null;

      const outcome = await intelligenceApi.streamConversation({
        workspaceId,
        conversationId: conv.id,
        payload,
        signal: ac.signal,
        onEvent: (ev) => {
          if (ev.type === "stream_start") {
            setStreamMeta({
              providerKey: ev.providerKey,
              externalModelId: ev.externalModelId,
              routeReason: ev.routeSelection.routeReason,
            });
          } else if (ev.type === "text_delta") {
            setStreamBuffer((prev) => prev + ev.delta);
          } else if (ev.type === "tool_call_delta") {
            setStreamToolTraces((prev) => [
              ...prev,
              { index: ev.index, name: ev.name, argumentsDelta: ev.argumentsDelta },
            ]);
          } else if (ev.type === "usage") {
            setStreamUsage(ev.usage);
          } else if (ev.type === "error") {
            streamErrorEvent = ev;
          } else if (ev.type === "stream_end") {
            terminalOutcome = ev;
          }
        },
      });

      if (outcome.kind === "in_progress") {
        setAlertBanner({
          tone: "info",
          code: "IDEMPOTENCY_IN_PROGRESS",
          message: outcome.message,
        });
        onThreadStatusChange("active", "Awaiting in-flight turn");
        return;
      }

      await onRefreshConversation(conv.id);

      const endEv = terminalOutcome as Extract<StreamSseEvent, { type: "stream_end" }> | null;
      const errEv = streamErrorEvent as Extract<StreamSseEvent, { type: "error" }> | null;

      if (endEv?.terminalStatus === "completed") {
        setStagedAttachmentIds([]);
        if (payload.mode === "send") setPrompt("");
        onThreadStatusChange("verified", "Response completed");
      } else if (endEv?.terminalStatus === "interrupted") {
        setAlertBanner({
          tone: "warning",
          code: errEv?.error.code ?? "STREAM_INTERRUPTED",
          message:
            errEv?.error.message ??
            "Stream interrupted mid-response; partial output was saved cleanly without switching providers.",
        });
        onThreadStatusChange("error", "Stream interrupted mid-response");
      } else if (endEv?.terminalStatus === "cancelled") {
        setAlertBanner({
          tone: "info",
          code: "CANCELLED",
          message: "Generation stopped by user request.",
        });
        onThreadStatusChange("idle", "Stream cancelled");
      } else if (errEv) {
        setAlertBanner({
          tone: "error",
          code: errEv.error.code,
          message: errEv.error.message,
        });
        onThreadStatusChange("error", errEv.error.code);
      }
    } catch (err) {
      if (ac.signal.aborted) {
        setAlertBanner({
          tone: "info",
          code: "CANCELLED",
          message: "Generation stopped by user request.",
        });
        onThreadStatusChange("idle", "Stream cancelled");
        if (convId) await onRefreshConversation(convId).catch(() => undefined);
      } else if (err instanceof ApiClientError) {
        const retryMsg =
          err.status === 429 && typeof (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds === "number"
            ? ` (Retry after ${(err.details as { retryAfterSeconds: number }).retryAfterSeconds}s)`
            : "";
        setAlertBanner({
          tone: err.status === 429 || err.code === "IDEMPOTENCY_CONFLICT" ? "warning" : "error",
          code: err.code,
          message: `${err.message}${retryMsg}`,
          recoverableFailedPayload:
            err.code === "IDEMPOTENCY_PREVIOUSLY_FAILED" ? payload : undefined,
        });
        onThreadStatusChange("error", err.code);
        if (convId) await onRefreshConversation(convId).catch(() => undefined);
      } else {
        setAlertBanner({
          tone: "error",
          code: "STREAM_ERROR",
          message: err instanceof Error ? err.message : "Streaming request failed.",
        });
        onThreadStatusChange("error", "Stream error");
      }
    } finally {
      abortControllerRef.current = null;
      setStreaming(false);
    }
  }

  function buildParameters(): StreamTurnRequestPayload["parameters"] | undefined {
    const parsedTemp = temperatureDraft.trim() ? Number.parseFloat(temperatureDraft) : undefined;
    const parsedMax = maxTokensDraft.trim() ? Number.parseInt(maxTokensDraft, 10) : undefined;
    const params: NonNullable<StreamTurnRequestPayload["parameters"]> = {
      ...(parsedTemp !== undefined && Number.isFinite(parsedTemp) ? { temperature: parsedTemp } : {}),
      ...(parsedMax !== undefined && Number.isInteger(parsedMax) && parsedMax > 0
        ? { maxOutputTokens: parsedMax }
        : {}),
      ...(reasoningEffortDraft ? { reasoningEffort: reasoningEffortDraft } : {}),
    };
    return Object.keys(params).length > 0 ? params : undefined;
  }

  async function handleSendSubmit(e?: React.FormEvent) {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed && stagedAttachmentIds.length === 0) return;
    await executeStreamTurn({
      clientRequestId: crypto.randomUUID(),
      mode: "send",
      content: trimmed || undefined,
      attachmentIds: stagedAttachmentIds.length > 0 ? stagedAttachmentIds : undefined,
      selectedModelId: selectedModelId ?? undefined,
      platformCatalogModelId: selectedPlatformCatalogModelId ?? undefined,
      routerMode,
      taskCategory,
      parameters: buildParameters(),
    });
  }

  async function handleSaveEditBranch(targetMessageId: string) {
    const trimmed = editingMsgContent.trim();
    if (!trimmed) return;
    setEditingMsgId(null);
    await executeStreamTurn({
      clientRequestId: crypto.randomUUID(),
      mode: "edit",
      targetMessageId,
      content: trimmed,
      selectedModelId: selectedModelId ?? undefined,
      platformCatalogModelId: selectedPlatformCatalogModelId ?? undefined,
      routerMode,
      taskCategory,
      parameters: buildParameters(),
    });
  }

  async function handleRegenerate(targetMessageId: string) {
    await executeStreamTurn({
      clientRequestId: crypto.randomUUID(),
      mode: "regenerate",
      targetMessageId,
      selectedModelId: selectedModelId ?? undefined,
      platformCatalogModelId: selectedPlatformCatalogModelId ?? undefined,
      routerMode,
      taskCategory,
      parameters: buildParameters(),
    });
  }

  async function handleContinue() {
    await executeStreamTurn({
      clientRequestId: crypto.randomUUID(),
      mode: "send",
      content: "Continue concisely from where your previous response stopped.",
      selectedModelId: selectedModelId ?? undefined,
      platformCatalogModelId: selectedPlatformCatalogModelId ?? undefined,
      routerMode,
      taskCategory,
      parameters: buildParameters(),
    });
  }

  async function handleSwitchBranch(siblingId: string) {
    if (!conversation) return;
    const leafId = findDeepestLeafForSubtree(allMessages, siblingId);
    await intelligenceApi.updateConversation(workspaceId, conversation.id, {
      activeLeafMessageId: leafId,
    });
    await onRefreshConversation(conversation.id);
  }

  async function handleCopyMessage(msg: ConversationMessageDto) {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedMsgId(msg.id);
      setTimeout(() => setCopiedMsgId(null), 1600);
    } catch {
      // ignore
    }
  }

  function handleStopStreaming() {
    abortControllerRef.current?.abort();
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--nexus-bg)]">
      {/* Thread Sub-Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            aria-label="Open conversations menu"
            className="rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-1.5 text-[var(--nexus-text)] lg:hidden"
          >
            <Menu className="h-4 w-4" aria-hidden="true" />
          </button>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-[var(--nexus-text)]">
                {conversation?.title ?? "New Intelligence Thread"}
              </h2>
              <Badge tone="neutral" className="hidden text-[10px] sm:inline-flex">
                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                Private
              </Badge>
              {activeProjectName ? (
                <Badge tone="development" className="hidden text-[10px] sm:inline-flex">
                  {activeProjectName}
                </Badge>
              ) : null}
              {conversation?.isTemporary ? (
                <Badge tone="warning" className="text-[10px]">
                  Temporary · 24h TTL
                </Badge>
              ) : null}
              {conversation?.folderName ? (
                <Badge tone="intelligence" className="text-[10px]">
                  {conversation.folderName}
                </Badge>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {conversation ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={streaming || exportingFormat !== null}
                onClick={() => void handleExportConversation("markdown")}
                aria-label="Export conversation as Markdown"
                className="h-8 px-2 text-xs"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {exportingFormat === "markdown" ? "Exporting..." : "Export MD"}
                </span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={streaming || exportingFormat !== null}
                onClick={() => void handleExportConversation("json")}
                aria-label="Export conversation as JSON"
                className="h-8 px-2 text-xs"
              >
                <span className="hidden sm:inline">
                  {exportingFormat === "json" ? "..." : "JSON"}
                </span>
              </Button>
            </>
          ) : null}
          {conversation?.isTemporary ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={streaming}
              onClick={() => void onEndSession(conversation.id)}
              className="h-8 border-[var(--nexus-warning)]/40 px-2.5 text-xs text-[var(--nexus-warning)] hover:bg-[var(--nexus-warning)]/10"
            >
              End Session
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            className="h-8 px-2.5 text-xs"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            Parameters
          </Button>
        </div>
      </div>

      {/* Collapsible Conversation Parameters Drawer */}
      {settingsOpen ? (
        <form
          onSubmit={(e) => void handleSaveConversationSettings(e)}
          className="grid gap-3 border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/60 p-3 text-xs sm:grid-cols-2 sm:px-4 lg:grid-cols-4"
        >
          <div className="sm:col-span-2">
            <label htmlFor="conv-sys-inst" className="block font-medium text-[var(--nexus-text)]">
              System instruction
            </label>
            <textarea
              id="conv-sys-inst"
              rows={2}
              value={systemInstructionDraft}
              onChange={(e) => setSystemInstructionDraft(e.target.value)}
              placeholder="Optional workspace/thread system prompt..."
              className="mt-1 w-full rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] p-2 text-xs text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
            />
          </div>

          <div>
            <label htmlFor="conv-folder-input" className="block font-medium text-[var(--nexus-text)]">
              Folder
            </label>
            <Input
              id="conv-folder-input"
              value={folderDraft}
              onChange={(e) => setFolderDraft(e.target.value)}
              placeholder="e.g. Architecture"
              className="mt-1 h-8 text-xs"
            />
            <div className="mt-2 grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="conv-temp-input" className="block text-[11px] text-[var(--nexus-muted-text)]">
                  Temperature
                </label>
                <Input
                  id="conv-temp-input"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  placeholder="Default"
                  value={temperatureDraft}
                  onChange={(e) => setTemperatureDraft(e.target.value)}
                  className="mt-0.5 h-8 text-xs"
                />
              </div>
              <div>
                <label htmlFor="conv-max-tok" className="block text-[11px] text-[var(--nexus-muted-text)]">
                  Max tokens
                </label>
                <Input
                  id="conv-max-tok"
                  type="number"
                  min={64}
                  max={131072}
                  placeholder="Default"
                  value={maxTokensDraft}
                  onChange={(e) => setMaxTokensDraft(e.target.value)}
                  className="mt-0.5 h-8 text-xs"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-2">
            <div>
              <label htmlFor="conv-reasoning" className="block font-medium text-[var(--nexus-text)]">
                Reasoning effort
              </label>
              <select
                id="conv-reasoning"
                value={reasoningEffortDraft}
                disabled={routerMode === "manual" && !manualModelSupportsReasoning}
                onChange={(e) =>
                  setReasoningEffortDraft(e.target.value as "" | "low" | "medium" | "high")
                }
                className="mt-1 h-8 w-full rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2 text-xs text-[var(--nexus-text)] disabled:opacity-50"
              >
                <option value="">Default (off)</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
              {routerMode === "manual" && !manualModelSupportsReasoning ? (
                <p className="mt-1 text-[10px] text-[var(--nexus-muted-text)]">
                  Unverified for selected model.
                </p>
              ) : null}
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setSettingsOpen(false)}
                className="h-8 text-xs"
              >
                Close
              </Button>
              <Button type="submit" size="sm" className="h-8 text-xs">
                Save thread
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {/* Model & Routing Bar */}
      <ModelAndRoutingControls
        models={models}
        platformModels={platformModels}
        providerStatuses={providerStatuses}
        routes={routes}
        routerMode={routerMode}
        taskCategory={taskCategory}
        selectedModelId={selectedModelId}
        selectedPlatformCatalogModelId={selectedPlatformCatalogModelId}
        resolvedRoute={resolvedRoute}
        resolvingRoute={resolvingRoute}
        routeResolveError={routeResolveError}
        disabled={streaming}
        onChangeRouterMode={(m) => void handleModeChange(m)}
        onChangeTaskCategory={setTaskCategory}
        onChangeModelSelection={(sel) => void handleModelSelectionChange(sel)}
        onPreviewRoute={() => void handlePreviewRoute()}
      />

      {/* Message Timeline */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        {!canUseIntelligence ? (
          <Card className="mx-auto max-w-2xl p-6 text-center">
            <h3 className="text-base font-semibold">Read-only Viewer Access</h3>
            <p className="mt-2 text-xs leading-relaxed text-[var(--nexus-muted-text)]">
              Private conversations and Intelligence inference require at least{" "}
              <strong className="text-[var(--nexus-text)]">member</strong> role in the active
              workspace. Contact a workspace owner or admin to upgrade your permissions.
            </p>
          </Card>
        ) : activeBranchMessages.length === 0 && !streaming ? (
          <div className="mx-auto max-w-2xl space-y-4 py-6">
            <Card className="p-5 sm:p-6">
              <div className="flex items-center justify-between gap-3">
                <Badge tone="intelligence">NEXUS Intelligence Workspace</Badge>
                <TheThread
                  status={models.length > 0 ? "verified" : "idle"}
                  label={
                    models.length > 0
                      ? `${models.length} workspace model(s) ready`
                      : "No workspace models synced"
                  }
                />
              </div>
              <h3 className="mt-3 text-lg font-semibold">
                Multi-provider reasoning, branching &amp; verified capability routing
              </h3>
              <p className="mt-1.5 text-xs leading-relaxed text-[var(--nexus-muted-text)]">
                Every request passes through NEXUS&apos;s Stage 3 Gateway and Stage 4 API with private
                RLS ownership, AAD-encrypted server credentials, streaming cancellation, and honest
                capability verification.
              </p>
              {models.length === 0 ? (
                <div className="mt-4 flex flex-wrap items-center gap-3 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-warning)]/40 bg-[var(--nexus-warning)]/10 p-3 text-xs">
                  <span className="text-[var(--nexus-text)]">
                    Connect a personal or workspace provider credential and sync models to start streaming.
                  </span>
                  <Button type="button" size="sm" onClick={onSwitchToProvidersTab}>
                    Configure Providers &amp; Models
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
            </Card>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4">
            {activeBranchMessages.map((msg, idx) => {
              const parentKey = msg.parentMessageId ?? "__ROOT__";
              const siblings = siblingsByParent.get(parentKey) ?? [];
              const siblingPosition = siblings.findIndex((s) => s.id === msg.id);
              const isUser = msg.role === "user";
              const isLastAssistant = !isUser && idx === activeBranchMessages.length - 1;
              const tokenUsage = msg.tokenUsage as
                | {
                    promptTokens?: number | null;
                    completionTokens?: number | null;
                    costStatus?: string;
                    estimatedCostUsd?: string | null;
                  }
                | null;
              const msgAttachments = attachments.filter((a) => a.messageId === msg.id);

              return (
                <article
                  key={msg.id}
                  aria-label={`${isUser ? "User" : "Assistant"} message`}
                  className={cn(
                    "rounded-[var(--nexus-radius-lg)] border p-3.5 sm:p-4",
                    isUser
                      ? "border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/70"
                      : "border-[var(--nexus-border)] bg-[var(--nexus-surface-1)]"
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nexus-border)]/70 pb-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={isUser ? "neutral" : "intelligence"}>
                        {isUser ? "You" : "NEXUS"}
                      </Badge>
                      {!isUser && msg.providerUsed ? (
                        <span className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-text)]">
                          {msg.providerUsed}:{msg.modelUsed}
                        </span>
                      ) : null}
                      {msg.providerUsed === "test_adapter" ? (
                        <Badge tone="warning" className="text-[10px]">
                          Test Fixture Only
                        </Badge>
                      ) : null}
                      {msg.status === "interrupted" ? (
                        <Badge tone="warning" className="text-[10px]">
                          Interrupted mid-stream
                        </Badge>
                      ) : msg.status === "failed" ? (
                        <Badge tone="error" className="text-[10px]">
                          Failed
                        </Badge>
                      ) : msg.status === "cancelled" ? (
                        <Badge tone="neutral" className="text-[10px]">
                          Cancelled
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--nexus-muted-text)]">
                      {siblings.length > 1 && siblingPosition >= 0 ? (
                        <div className="inline-flex items-center gap-0.5 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-1 py-0.5">
                          <GitBranch className="mr-0.5 h-3 w-3" aria-hidden="true" />
                          <button
                            type="button"
                            disabled={siblingPosition === 0 || streaming}
                            onClick={() => void handleSwitchBranch(siblings[siblingPosition - 1]!.id)}
                            aria-label="Previous branch"
                            className="rounded p-0.5 hover:text-[var(--nexus-text)] disabled:opacity-40"
                          >
                            <ChevronLeft className="h-3 w-3" />
                          </button>
                          <span className="px-1 font-[family-name:var(--font-geist-mono)] text-[10px]">
                            {siblingPosition + 1}/{siblings.length}
                          </span>
                          <button
                            type="button"
                            disabled={siblingPosition >= siblings.length - 1 || streaming}
                            onClick={() => void handleSwitchBranch(siblings[siblingPosition + 1]!.id)}
                            aria-label="Next branch"
                            className="rounded p-0.5 hover:text-[var(--nexus-text)] disabled:opacity-40"
                          >
                            <ChevronRight className="h-3 w-3" />
                          </button>
                        </div>
                      ) : null}
                      <time dateTime={msg.createdAt}>
                        {new Date(msg.createdAt).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </time>
                    </div>
                  </div>

                  {/* Attached files for this turn */}
                  {msgAttachments.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {msgAttachments.map((att) => (
                        <a
                          key={att.id}
                          href={intelligenceApi.getAttachmentDownloadUrl(
                            workspaceId,
                            msg.conversationId,
                            att.id
                          )}
                          className="inline-flex items-center gap-1.5 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 py-1 text-xs text-[var(--nexus-text)] hover:border-[var(--nexus-accent)]"
                        >
                          {IMAGE_MIME_TYPES.has(att.mimeType) ? (
                            <ImageIcon className="h-3.5 w-3.5 text-[var(--nexus-intelligence)]" aria-hidden="true" />
                          ) : (
                            <FileText className="h-3.5 w-3.5 text-[var(--nexus-intelligence)]" aria-hidden="true" />
                          )}
                          <span>{att.filename}</span>
                          <span className="text-[10px] text-[var(--nexus-muted-text)]">
                            ({formatByteSize(att.byteSize)})
                          </span>
                        </a>
                      ))}
                    </div>
                  ) : null}

                  {/* Body or Inline User Edit Branch Form */}
                  <div className="mt-2.5">
                    {editingMsgId === msg.id ? (
                      <div className="space-y-2">
                        <textarea
                          aria-label="Edit message prompt"
                          rows={3}
                          value={editingMsgContent}
                          onChange={(e) => setEditingMsgContent(e.target.value)}
                          className="w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-accent)] bg-[var(--nexus-surface-1)] p-2.5 text-sm text-[var(--nexus-text)] focus-visible:outline-none"
                        />
                        <div className="flex justify-end gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingMsgId(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={streaming || !editingMsgContent.trim()}
                            onClick={() => void handleSaveEditBranch(msg.id)}
                          >
                            Save &amp; Branch
                          </Button>
                        </div>
                      </div>
                    ) : msg.content ? (
                      <MarkdownRenderer content={msg.content} />
                    ) : (
                      <p className="text-xs italic text-[var(--nexus-muted-text)]">
                        {msg.failureReason ?? "No textual output was produced before termination."}
                      </p>
                    )}
                  </div>

                  {/* Message Footer: Metadata & Actions */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-2 text-[11px] text-[var(--nexus-muted-text)]">
                    <div className="flex flex-wrap items-center gap-2">
                      {!isUser && msg.latencyMs !== null ? (
                        <span className="font-[family-name:var(--font-geist-mono)]">
                          {msg.latencyMs}ms
                        </span>
                      ) : null}
                      {!isUser && tokenUsage ? (
                        <span className="font-[family-name:var(--font-geist-mono)]">
                          {tokenUsage.promptTokens !== null && tokenUsage.promptTokens !== undefined
                            ? `${tokenUsage.promptTokens}p / ${tokenUsage.completionTokens ?? "?"}c tok`
                            : "Tokens not reported"}
                          {" · "}
                          {tokenUsage.costStatus === "known" && tokenUsage.estimatedCostUsd
                            ? `$${tokenUsage.estimatedCostUsd}`
                            : "Cost unknown"}
                        </span>
                      ) : null}
                      {!isUser && msg.routeReason ? (
                        <span className="max-w-xs truncate" title={msg.routeReason}>
                          Route: {msg.routeReason}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1">
                      {msg.content ? (
                        <button
                          type="button"
                          onClick={() => void handleCopyMessage(msg)}
                          aria-label="Copy message"
                          className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)]"
                        >
                          {copiedMsgId === msg.id ? (
                            <>
                              <Check className="h-3 w-3 text-[var(--nexus-success)]" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              Copy
                            </>
                          )}
                        </button>
                      ) : null}
                      {isUser ? (
                        <button
                          type="button"
                          disabled={streaming}
                          onClick={() => {
                            setEditingMsgId(msg.id);
                            setEditingMsgContent(msg.content);
                          }}
                          aria-label="Edit and branch prompt"
                          className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)] disabled:opacity-40"
                        >
                          <Pencil className="h-3 w-3" />
                          Edit
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={streaming}
                            onClick={() => void handleRegenerate(msg.id)}
                            aria-label="Regenerate response"
                            className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)] disabled:opacity-40"
                          >
                            <RefreshCw className="h-3 w-3" />
                            Regenerate
                          </button>
                          {isLastAssistant && msg.content ? (
                            <button
                              type="button"
                              disabled={streaming}
                              onClick={() => void handleContinue()}
                              aria-label="Continue response"
                              className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)] disabled:opacity-40"
                            >
                              <ArrowRight className="h-3 w-3" />
                              Continue
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}

            {/* Live Streaming Assistant Draft */}
            {streaming ? (
              <article
                aria-label="Streaming assistant response"
                aria-live="polite"
                className="rounded-[var(--nexus-radius-lg)] border border-[var(--nexus-intelligence)]/60 bg-[var(--nexus-surface-1)] p-3.5 sm:p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nexus-border)]/70 pb-2 text-xs">
                  <div className="flex items-center gap-2">
                    <Badge tone="intelligence">NEXUS · Streaming</Badge>
                    {streamMeta ? (
                      <span className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-text)]">
                        {streamMeta.providerKey}:{streamMeta.externalModelId}
                      </span>
                    ) : (
                      <span className="text-[11px] text-[var(--nexus-muted-text)]">
                        Resolving route &amp; waiting for first token...
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleStopStreaming}
                    className="h-7 px-2.5 text-xs text-[var(--nexus-error)]"
                  >
                    <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                    Stop
                  </Button>
                </div>

                {streamToolTraces.length > 0 ? (
                  <div className="mt-2 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 py-1.5 text-[11px] text-[var(--nexus-muted-text)]">
                    Inert tool-call delta received (not executed in Phase 2):{" "}
                    <span className="font-[family-name:var(--font-geist-mono)] text-[var(--nexus-text)]">
                      {streamToolTraces.map((t) => t.name || `tool#${t.index}`).join(", ")}
                    </span>
                  </div>
                ) : null}

                <div className="mt-3">
                  {streamBuffer ? (
                    <MarkdownRenderer content={streamBuffer} />
                  ) : (
                    <TheThread status="active" label="Connecting to provider gateway..." />
                  )}
                </div>

                {streamUsage ? (
                  <div className="mt-2 font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
                    {streamUsage.promptTokens ?? "?"}p / {streamUsage.completionTokens ?? "?"}c tok ·{" "}
                    {streamUsage.costStatus === "known" && streamUsage.estimatedCostUsd
                      ? `$${streamUsage.estimatedCostUsd}`
                      : "Cost unknown"}
                  </div>
                ) : null}
              </article>
            ) : null}

            <div ref={timelineEndRef} />
          </div>
        )}
      </div>

      {/* Distinct Error / Idempotency / Rate-Limit Banner */}
      {alertBanner ? (
        <div
          role="alert"
          className={cn(
            "mx-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--nexus-radius-md)] border px-3 py-2 text-xs sm:mx-5",
            alertBanner.tone === "error"
              ? "border-[var(--nexus-error)]/50 bg-[var(--nexus-error)]/10 text-[var(--nexus-error)]"
              : alertBanner.tone === "warning"
                ? "border-[var(--nexus-warning)]/50 bg-[var(--nexus-warning)]/10 text-[var(--nexus-warning)]"
                : "border-[var(--nexus-intelligence)]/50 bg-[var(--nexus-intelligence)]/10 text-[var(--nexus-text)]"
          )}
        >
          <div className="flex items-start gap-2">
            {alertBanner.tone === "error" ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <div>
              <span className="font-[family-name:var(--font-geist-mono)] font-semibold">
                {alertBanner.code}
              </span>
              <span className="ml-2">{alertBanner.message}</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {alertBanner.recoverableFailedPayload ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() =>
                  void executeStreamTurn({
                    ...alertBanner.recoverableFailedPayload!,
                    allowFailedKeyRecovery: true,
                  })
                }
                className="h-7 text-xs"
              >
                Recover &amp; Retry
              </Button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss alert"
              onClick={() => setAlertBanner(null)}
              className="rounded p-1 hover:bg-black/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Composer */}
      {canUseIntelligence ? (
        <form
          onSubmit={(e) => void handleSendSubmit(e)}
          className="border-t border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] p-3 sm:px-5 sm:py-3.5"
        >
          {/* Staged Attachments & Upload Progress */}
          {(stagedAttachments.length > 0 || uploadProgress !== null || uploadError) && (
            <div className="mx-auto mb-2.5 max-w-3xl space-y-2">
              {uploadProgress !== null ? (
                <div className="space-y-1 text-xs">
                  <div className="flex justify-between text-[var(--nexus-muted-text)]">
                    <span>Uploading attachment...</span>
                    <span>{uploadProgress}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-[var(--nexus-surface-2)]">
                    <div
                      className="h-full bg-[var(--nexus-intelligence)] transition-all"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {uploadError ? (
                <div
                  role="alert"
                  className="rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-2.5 py-1.5 text-xs text-[var(--nexus-error)]"
                >
                  {uploadError}
                </div>
              ) : null}

              {hasStagedImage && routerMode === "manual" && !manualModelSupportsVision ? (
                <div className="rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-warning)]/40 bg-[var(--nexus-warning)]/10 px-2.5 py-1.5 text-xs text-[var(--nexus-warning)]">
                  Selected model has unverified image-input capability. Switch to Vision/Auto or choose a model with verified vision support before sending images.
                </div>
              ) : null}

              {stagedAttachments.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {stagedAttachments.map((att) => (
                    <div
                      key={att.id}
                      className="flex items-center gap-2 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 py-1.5 text-xs"
                    >
                      {IMAGE_MIME_TYPES.has(att.mimeType) ? (
                        <img
                          src={intelligenceApi.getAttachmentDownloadUrl(
                            workspaceId,
                            att.conversationId,
                            att.id
                          )}
                          alt={att.filename}
                          className="h-7 w-7 rounded object-cover"
                        />
                      ) : (
                        <FileText className="h-4 w-4 text-[var(--nexus-intelligence)]" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <div className="max-w-[140px] truncate font-medium text-[var(--nexus-text)]">
                          {att.filename}
                        </div>
                        <div className="text-[10px] text-[var(--nexus-muted-text)]">
                          {att.mimeType} · {formatByteSize(att.byteSize)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRemoveStagedAttachment(att.conversationId, att.id)}
                        aria-label={`Remove ${att.filename}`}
                        className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-error)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              aria-label="Upload attachment file"
              accept=".txt,.md,.json,.csv,.png,.jpg,.jpeg,.webp"
              onChange={(e) => void handleFileUpload(e)}
              className="hidden"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={streaming || uploadProgress !== null}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach file"
              title="Attach txt, md, json, csv, png, jpg, or webp (max 5 MB)"
              className="h-10 shrink-0 px-3"
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </Button>

            <div className="min-w-0 flex-1">
              <label htmlFor="intel-composer-input" className="sr-only">
                Prompt message
              </label>
              <textarea
                id="intel-composer-input"
                rows={2}
                value={prompt}
                disabled={streaming}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSendSubmit();
                  }
                }}
                placeholder="Ask NEXUS Intelligence... (Enter to send, Shift+Enter for newline)"
                className="max-h-40 min-h-[42px] w-full resize-y rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/60 px-3 py-2 text-sm text-[var(--nexus-text)] placeholder:text-[var(--nexus-muted-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)] disabled:opacity-60"
              />
            </div>

            {streaming ? (
              <Button
                type="button"
                variant="secondary"
                onClick={handleStopStreaming}
                className="h-10 shrink-0 px-3 text-[var(--nexus-error)]"
              >
                <Square className="h-4 w-4 fill-current" aria-hidden="true" />
                Stop
              </Button>
            ) : (
              <Button
                type="submit"
                disabled={
                  (!prompt.trim() && stagedAttachmentIds.length === 0) || uploadProgress !== null
                }
                aria-label="Send message"
                className="h-10 shrink-0 px-4"
              >
                <Send className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">Send</span>
              </Button>
            )}
          </div>
        </form>
      ) : null}
    </div>
  );
}
