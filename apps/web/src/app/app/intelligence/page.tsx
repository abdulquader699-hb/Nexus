"use client";

import * as React from "react";
import { Activity, KeyRound, MessageSquare } from "lucide-react";
import type {
  ConversationDto,
  GlobalModelCatalogDto,
  ProviderCredentialSummaryDto,
} from "@nexus/shared-types";
import { TheThread, cn } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";
import { ChatWorkspace } from "@/components/intelligence/chat-workspace";
import { ConversationSidebar } from "@/components/intelligence/conversation-sidebar";
import { ProvidersAndModelsPanel } from "@/components/intelligence/providers-models-panel";
import { UsagePanel } from "@/components/intelligence/usage-panel";
import { ApiClientError } from "@/lib/api";
import {
  intelligenceApi,
  type AttachmentMetadataDto,
  type ConversationMessageDto,
  type ProviderDescriptor,
  type RouteRuleDto,
  type UsageSummaryResponse,
  type WorkspaceAiLimitsDto,
  type WorkspaceModelWithGovernance,
  type WorkspacePlatformStatus,
  type WorkspaceProviderStatus,
} from "@/lib/intelligence-api";

type IntelligenceTab = "workspace" | "providers" | "usage";

export default function IntelligenceStudioPage(): React.ReactElement {
  const { user, activeWorkspace, activeProject } = useWorkspace();

  const [activeTab, setActiveTab] = React.useState<IntelligenceTab>("workspace");
  const [threadState, setThreadState] = React.useState<{
    status: "idle" | "active" | "verified" | "error";
    label: string;
  }>({ status: "idle", label: "Intelligence ready" });

  const [providers, setProviders] = React.useState<ProviderDescriptor[]>([]);
  const [catalog, setCatalog] = React.useState<GlobalModelCatalogDto[]>([]);
  const [credentials, setCredentials] = React.useState<ProviderCredentialSummaryDto[]>([]);
  const [platformManagedAvailable, setPlatformManagedAvailable] = React.useState(false);
  const [providerStatuses, setProviderStatuses] = React.useState<WorkspaceProviderStatus[]>([]);
  const [models, setModels] = React.useState<WorkspaceModelWithGovernance[]>([]);
  const [platformModels, setPlatformModels] = React.useState<GlobalModelCatalogDto[]>([]);
  const [platformStatus, setPlatformStatus] = React.useState<WorkspacePlatformStatus | null>(null);
  const [routes, setRoutes] = React.useState<RouteRuleDto[]>([]);
  const [limits, setLimits] = React.useState<WorkspaceAiLimitsDto | null>(null);

  const [conversations, setConversations] = React.useState<ConversationDto[]>([]);
  const [loadingConversations, setLoadingConversations] = React.useState(false);
  const [activeConversationId, setActiveConversationId] = React.useState<string | null>(null);
  const [activeConversation, setActiveConversation] = React.useState<ConversationDto | null>(null);
  const [activeBranchMessages, setActiveBranchMessages] = React.useState<ConversationMessageDto[]>([]);
  const [allMessages, setAllMessages] = React.useState<ConversationMessageDto[]>([]);
  const [convAttachments, setConvAttachments] = React.useState<AttachmentMetadataDto[]>([]);
  const [mobileSidebarOpen, setMobileSidebarOpen] = React.useState(false);

  const [usage, setUsage] = React.useState<UsageSummaryResponse | null>(null);
  const [loadingUsage, setLoadingUsage] = React.useState(false);
  const [usageError, setUsageError] = React.useState<string | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const canUseMemberFeatures = activeWorkspace ? activeWorkspace.role !== "viewer" : false;

  const loadConversationDetail = React.useCallback(
    async (wsId: string, convId: string) => {
      const [detail, attRes] = await Promise.all([
        intelligenceApi.getConversation(wsId, convId),
        intelligenceApi.listAttachments(wsId, convId),
      ]);
      setActiveConversation(detail.conversation);
      setActiveBranchMessages(detail.activeBranchMessages);
      setAllMessages(detail.allMessages);
      setConvAttachments(attRes.items);
    },
    []
  );

  const loadUsageData = React.useCallback(async (wsId: string) => {
    setLoadingUsage(true);
    setUsageError(null);
    try {
      const res = await intelligenceApi.getUsage(wsId, 50);
      setUsage(res);
    } catch (err) {
      setUsageError(err instanceof ApiClientError ? err.message : "Failed to load usage.");
    } finally {
      setLoadingUsage(false);
    }
  }, []);

  const catalogLoadedRef = React.useRef(false);

  const refreshProvidersAndModels = React.useCallback(
    async (scope: "credentials" | "models" | "routes" | "limits" | "all" = "all") => {
      if (!activeWorkspace || !canUseMemberFeatures) return;
      const wsId = activeWorkspace.id;

      if (scope === "credentials") {
        const [credRes, wsProvRes] = await Promise.all([
          intelligenceApi.listCredentials(wsId),
          intelligenceApi.listWorkspaceProviders(wsId),
        ]);
        setCredentials(credRes.items);
        setPlatformManagedAvailable(credRes.platformManagedAvailable);
        setProviderStatuses(wsProvRes.items);
        return;
      }

      if (scope === "models") {
        const [wsProvRes, modRes] = await Promise.all([
          intelligenceApi.listWorkspaceProviders(wsId),
          intelligenceApi.listWorkspaceModels(wsId),
        ]);
        setProviderStatuses(wsProvRes.items);
        setModels(modRes.items);
        setPlatformModels(modRes.platformModels ?? []);
        setPlatformStatus(modRes.platformStatus ?? null);
        return;
      }

      if (scope === "routes") {
        const routeRes = await intelligenceApi.listRoutes(wsId);
        setRoutes(routeRes.items);
        return;
      }

      if (scope === "limits") {
        const limitsRes = await intelligenceApi.getAiLimits(wsId);
        setLimits(limitsRes.limits);
        return;
      }

      const [credRes, wsProvRes, modRes, routeRes, limitsRes] = await Promise.all([
        intelligenceApi.listCredentials(wsId),
        intelligenceApi.listWorkspaceProviders(wsId),
        intelligenceApi.listWorkspaceModels(wsId),
        intelligenceApi.listRoutes(wsId),
        intelligenceApi.getAiLimits(wsId),
      ]);
      setCredentials(credRes.items);
      setPlatformManagedAvailable(credRes.platformManagedAvailable);
      setProviderStatuses(wsProvRes.items);
      setModels(modRes.items);
      setPlatformModels(modRes.platformModels ?? []);
      setPlatformStatus(modRes.platformStatus ?? null);
      setRoutes(routeRes.items);
      setLimits(limitsRes.limits);
    },
    [activeWorkspace, canUseMemberFeatures]
  );

  const loadWorkspaceIntelligence = React.useCallback(async () => {
    if (!activeWorkspace) return;
    const wsId = activeWorkspace.id;
    setLoadError(null);

    try {
      // Static descriptors and curated catalog load once per session unless empty
      if (!catalogLoadedRef.current) {
        const [provRes, catRes] = await Promise.all([
          intelligenceApi.listProviders(),
          intelligenceApi.listCatalogModels(),
        ]);
        setProviders(provRes.items);
        setCatalog(catRes.items);
        catalogLoadedRef.current = true;
      }

      if (!canUseMemberFeatures) {
        setCredentials([]);
        setProviderStatuses([]);
        setModels([]);
        setPlatformModels([]);
        setPlatformStatus(null);
        setRoutes([]);
        setLimits(null);
        setConversations([]);
        setActiveConversationId(null);
        setActiveConversation(null);
        setActiveBranchMessages([]);
        setAllMessages([]);
        setConvAttachments([]);
        return;
      }

      setLoadingConversations(true);
      try {
        const [credRes, wsProvRes, modRes, routeRes, limitsRes, convRes] =
          await Promise.all([
            intelligenceApi.listCredentials(wsId),
            intelligenceApi.listWorkspaceProviders(wsId),
            intelligenceApi.listWorkspaceModels(wsId),
            intelligenceApi.listRoutes(wsId),
            intelligenceApi.getAiLimits(wsId),
            intelligenceApi.listConversations(wsId),
          ]);

        setCredentials(credRes.items);
        setPlatformManagedAvailable(credRes.platformManagedAvailable);
        setProviderStatuses(wsProvRes.items);
        setModels(modRes.items);
        setPlatformModels(modRes.platformModels ?? []);
        setPlatformStatus(modRes.platformStatus ?? null);
        setRoutes(routeRes.items);
        setLimits(limitsRes.limits);
        setConversations(convRes.items);

        const firstConvId = convRes.items[0]?.id ?? null;
        setActiveConversationId(firstConvId);
        if (firstConvId) {
          await loadConversationDetail(wsId, firstConvId);
        } else {
          setActiveConversation(null);
          setActiveBranchMessages([]);
          setAllMessages([]);
          setConvAttachments([]);
        }
      } finally {
        setLoadingConversations(false);
      }
    } catch (err) {
      const message =
        err instanceof ApiClientError ? err.message : "Unable to load Intelligence workspace data.";
      setLoadError(message);
      setThreadState({ status: "error", label: "Intelligence load failed" });
    }
  }, [activeWorkspace, canUseMemberFeatures, loadConversationDetail]);

  React.useEffect(() => {
    void loadWorkspaceIntelligence();
  }, [loadWorkspaceIntelligence]);

  React.useEffect(() => {
    if (!canUseMemberFeatures && activeTab === "usage") {
      setActiveTab("workspace");
    }
  }, [canUseMemberFeatures, activeTab]);

  async function handleSelectConversation(convId: string) {
    if (!activeWorkspace) return;
    setActiveConversationId(convId);
    await loadConversationDetail(activeWorkspace.id, convId);
  }

  async function handleCreateConversation(opts?: { isTemporary?: boolean; folderName?: string }) {
    if (!activeWorkspace || !canUseMemberFeatures) {
      throw new Error("Insufficient permissions to create conversation.");
    }
    const created = await intelligenceApi.createConversation(activeWorkspace.id, {
      title: "New conversation",
      projectId: activeProject?.id,
      isTemporary: opts?.isTemporary ?? false,
      folderName: opts?.folderName,
      routerMode: "auto",
    });
    setConversations((prev) => [created.conversation, ...prev]);
    setActiveConversationId(created.conversation.id);
    setActiveConversation(created.conversation);
    setActiveBranchMessages([]);
    setAllMessages([]);
    setConvAttachments([]);
    return created.conversation;
  }

  async function handleEnsureConversation(): Promise<ConversationDto> {
    if (activeConversation) return activeConversation;
    return handleCreateConversation();
  }

  async function handleRenameConversation(
    convId: string,
    title: string,
    folderName: string | null
  ) {
    if (!activeWorkspace) return;
    const res = await intelligenceApi.updateConversation(activeWorkspace.id, convId, {
      title,
      folderName,
    });
    setConversations((prev) => prev.map((c) => (c.id === convId ? res.conversation : c)));
    if (activeConversationId === convId) {
      setActiveConversation(res.conversation);
    }
  }

  async function handleTogglePinConversation(convId: string, isPinned: boolean) {
    if (!activeWorkspace) return;
    const res = await intelligenceApi.updateConversation(activeWorkspace.id, convId, {
      isPinned,
    });
    setConversations((prev) =>
      prev
        .map((c) => (c.id === convId ? res.conversation : c))
        .sort((a, b) => Number(b.isPinned) - Number(a.isPinned))
    );
    if (activeConversationId === convId) {
      setActiveConversation(res.conversation);
    }
  }

  async function handleDeleteConversation(convId: string) {
    if (!activeWorkspace) return;
    await intelligenceApi.deleteConversation(activeWorkspace.id, convId);
    const nextList = conversations.filter((c) => c.id !== convId);
    setConversations(nextList);
    if (activeConversationId === convId) {
      const nextId = nextList[0]?.id ?? null;
      setActiveConversationId(nextId);
      if (nextId) {
        await loadConversationDetail(activeWorkspace.id, nextId);
      } else {
        setActiveConversation(null);
        setActiveBranchMessages([]);
        setAllMessages([]);
        setConvAttachments([]);
      }
    }
  }

  async function handleEndConversationSession(convId: string) {
    if (!activeWorkspace) return;
    await intelligenceApi.endConversationSession(activeWorkspace.id, convId);
    const nextList = conversations.filter((c) => c.id !== convId);
    setConversations(nextList);
    if (activeConversationId === convId) {
      const nextId = nextList[0]?.id ?? null;
      setActiveConversationId(nextId);
      if (nextId) {
        await loadConversationDetail(activeWorkspace.id, nextId);
      } else {
        setActiveConversation(null);
        setActiveBranchMessages([]);
        setAllMessages([]);
        setConvAttachments([]);
      }
    }
    setThreadState({ status: "verified", label: "Temporary session ended" });
  }

  async function handleRefreshConversation(convId: string) {
    if (!activeWorkspace) return;
    const [detail, attRes] = await Promise.all([
      intelligenceApi.getConversation(activeWorkspace.id, convId),
      intelligenceApi.listAttachments(activeWorkspace.id, convId),
    ]);
    setActiveConversation(detail.conversation);
    setActiveBranchMessages(detail.activeBranchMessages);
    setAllMessages(detail.allMessages);
    setConvAttachments(attRes.items);
    setConversations((prev) =>
      prev.some((c) => c.id === convId)
        ? prev.map((c) => (c.id === convId ? detail.conversation : c))
        : [detail.conversation, ...prev]
    );
  }

  if (!activeWorkspace || !user) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <TheThread status="active" label="Loading workspace context..." />
      </div>
    );
  }

  return (
    <div className="-m-4 flex min-h-[calc(100vh-3.5rem)] min-w-0 flex-col overflow-x-hidden sm:-m-6">
      {/* Top Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5 sm:gap-3">
          <h1 className="shrink-0 text-base font-semibold sm:text-lg">Intelligence Studio</h1>
          <div
            role="tablist"
            aria-label="Intelligence views"
            className="flex max-w-full flex-wrap items-center gap-1 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "workspace"}
              onClick={() => setActiveTab("workspace")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-[var(--nexus-radius-sm)] px-2.5 py-1 text-xs font-medium transition",
                activeTab === "workspace"
                  ? "bg-[var(--nexus-surface-1)] text-[var(--nexus-text)] shadow-sm"
                  : "text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              )}
            >
              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              Workspace
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "providers"}
              onClick={() => setActiveTab("providers")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-[var(--nexus-radius-sm)] px-2.5 py-1 text-xs font-medium transition",
                activeTab === "providers"
                  ? "bg-[var(--nexus-surface-1)] text-[var(--nexus-text)] shadow-sm"
                  : "text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              )}
            >
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Providers &amp; Models</span>
            </button>
            {canUseMemberFeatures ? (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "usage"}
                onClick={() => {
                  setActiveTab("usage");
                  void loadUsageData(activeWorkspace.id);
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-[var(--nexus-radius-sm)] px-2.5 py-1 text-xs font-medium transition",
                  activeTab === "usage"
                    ? "bg-[var(--nexus-surface-1)] text-[var(--nexus-text)] shadow-sm"
                    : "text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                )}
              >
                <Activity className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Usage</span>
              </button>
            ) : null}
          </div>
        </div>

        <TheThread status={threadState.status} label={threadState.label} />
      </div>

      {/* Main Content */}
      {loadError ? (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-4 py-2.5 text-xs text-[var(--nexus-error)] sm:mx-6"
        >
          {loadError}
        </div>
      ) : null}
      {activeTab === "workspace" ? (
        <div className="flex min-h-0 min-w-0 flex-1 overflow-x-hidden">
          <ConversationSidebar
            conversations={conversations}
            activeConversationId={activeConversationId}
            loading={loadingConversations}
            canCreate={canUseMemberFeatures}
            mobileOpen={mobileSidebarOpen}
            onCloseMobile={() => setMobileSidebarOpen(false)}
            onSelectConversation={(id) => void handleSelectConversation(id)}
            onCreateConversation={(opts) => void handleCreateConversation(opts)}
            onRenameConversation={handleRenameConversation}
            onTogglePinConversation={handleTogglePinConversation}
            onDeleteConversation={handleDeleteConversation}
          />
          <ChatWorkspace
            workspaceId={activeWorkspace.id}
            activeProjectName={activeProject?.name ?? null}
            conversation={activeConversation}
            activeBranchMessages={activeBranchMessages}
            allMessages={allMessages}
            attachments={convAttachments}
            models={models}
            platformModels={platformModels}
            providerStatuses={providerStatuses}
            routes={routes}
            canUseIntelligence={canUseMemberFeatures}
            onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
            onEnsureConversation={handleEnsureConversation}
            onRefreshConversation={handleRefreshConversation}
            onEndSession={handleEndConversationSession}
            onSwitchToProvidersTab={() => setActiveTab("providers")}
            onThreadStatusChange={(status, label) => setThreadState({ status, label })}
          />
        </div>
      ) : activeTab === "providers" ? (
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
          <ProvidersAndModelsPanel
            workspaceId={activeWorkspace.id}
            userId={user.id}
            userRole={activeWorkspace.role}
            providers={providers}
            catalog={catalog}
            credentials={credentials}
            platformManagedAvailable={platformManagedAvailable}
            platformModels={platformModels}
            platformStatus={platformStatus}
            models={models}
            routes={routes}
            limits={limits}
            onReloadAll={refreshProvidersAndModels}
            onThreadStatusChange={(status, label) => setThreadState({ status, label })}
          />
        </div>
      ) : (
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
          <UsagePanel
            usage={usage}
            loading={loadingUsage}
            error={usageError}
            onRefresh={() => void loadUsageData(activeWorkspace.id)}
          />
        </div>
      )}
    </div>
  );
}
