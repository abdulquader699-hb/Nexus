"use client";

import * as React from "react";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Lock,
  Pencil,
  Power,
  RefreshCw,
  Server,
  Shield,
  Trash2,
  Users,
} from "lucide-react";
import type {
  BillingClassification,
  CredentialSharingScope,
  DataRetentionPolicy,
  GlobalModelCatalogDto,
  ModelAvailability,
  ProviderCredentialSummaryDto,
  ProviderKey,
  RouterMode,
  TaskCategory,
  WorkspaceRole,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input, cn } from "@nexus/ui";
import { ApiClientError } from "@/lib/api";
import {
  intelligenceApi,
  type CredentialTestResult,
  type ProviderDescriptor,
  type RouteRuleDto,
  type WorkspaceAiLimitsDto,
  type WorkspaceModelWithGovernance,
  type WorkspacePlatformStatus,
} from "@/lib/intelligence-api";
import { ROUTER_MODE_OPTIONS, TASK_CATEGORY_OPTIONS } from "./model-selector";

export function ProvidersAndModelsPanel({
  workspaceId,
  userId,
  userRole,
  providers,
  catalog,
  credentials,
  platformManagedAvailable,
  platformModels = [],
  platformStatus = null,
  models,
  routes,
  limits,
  onReloadAll,
  onThreadStatusChange,
}: {
  workspaceId: string;
  userId: string;
  userRole: WorkspaceRole;
  providers: ProviderDescriptor[];
  catalog: GlobalModelCatalogDto[];
  credentials: ProviderCredentialSummaryDto[];
  platformManagedAvailable: boolean;
  platformModels?: GlobalModelCatalogDto[];
  platformStatus?: WorkspacePlatformStatus | null;
  models: WorkspaceModelWithGovernance[];
  routes: RouteRuleDto[];
  limits: WorkspaceAiLimitsDto | null;
  onReloadAll: (scope?: "credentials" | "models" | "routes" | "limits" | "all") => Promise<void>;
  onThreadStatusChange: (status: "idle" | "active" | "verified" | "error", label: string) => void;
}): React.ReactElement {
  const isAdminOrOwner = userRole === "owner" || userRole === "admin";
  const canUseMemberFeatures = userRole !== "viewer";

  const [confirmDeleteCredId, setConfirmDeleteCredId] = React.useState<string | null>(null);

  const [includeTestAdapter, setIncludeTestAdapter] = React.useState(false);
  const [editingCredId, setEditingCredId] = React.useState<string | null>(null);
  const [providerKey, setProviderKey] = React.useState<ProviderKey>("nvidia");
  const [nickname, setNickname] = React.useState("");
  const [sharingScope, setSharingScope] = React.useState<CredentialSharingScope>(
    isAdminOrOwner ? "workspace" : "personal"
  );
  const [baseUrl, setBaseUrl] = React.useState("");
  const [secret, setSecret] = React.useState("");
  const [billingClassification, setBillingClassification] =
    React.useState<BillingClassification>("unknown");
  const [dataRetentionPolicy, setDataRetentionPolicy] =
    React.useState<DataRetentionPolicy>("unknown");

  const [formBusy, setFormBusy] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [busyCredId, setBusyCredId] = React.useState<string | null>(null);
  const [testResultsByCred, setTestResultsByCred] = React.useState<
    Record<string, CredentialTestResult>
  >({});
  const [busyModelId, setBusyModelId] = React.useState<string | null>(null);

  // Route policy form state
  const [routeCategory, setRouteCategory] = React.useState<TaskCategory>("general");
  const activeRule = routes.find((r) => r.taskCategory === routeCategory) ?? null;
  const [routeModeDraft, setRouteModeDraft] = React.useState<RouterMode>(
    activeRule?.routerMode ?? "auto"
  );
  const [preferredModelDraft, setPreferredModelDraft] = React.useState<string>(
    activeRule?.preferredModelId ?? ""
  );
  const [fallbackDraft, setFallbackDraft] = React.useState<string[]>(
    activeRule?.fallbackModelIds ?? []
  );
  const [fallbackCandidateToAdd, setFallbackCandidateToAdd] = React.useState<string>("");
  const [savingRoute, setSavingRoute] = React.useState(false);

  // Workspace limits draft
  const [rpmUserDraft, setRpmUserDraft] = React.useState<string>(
    String(limits?.requestsPerUserPerMinute ?? 30)
  );
  const [rpmWsDraft, setRpmWsDraft] = React.useState<string>(
    String(limits?.requestsPerWorkspacePerMinute ?? 120)
  );
  const [maxStreamsWsDraft, setMaxStreamsWsDraft] = React.useState<string>(
    String(limits?.maxConcurrentStreamsPerWorkspace ?? 5)
  );
  const [allowFreeTrialDraft, setAllowFreeTrialDraft] = React.useState<boolean>(
    limits?.allowFreeTrialProviders ?? true
  );
  const [savingLimits, setSavingLimits] = React.useState(false);

  React.useEffect(() => {
    setRouteModeDraft(activeRule?.routerMode ?? "auto");
    setPreferredModelDraft(activeRule?.preferredModelId ?? "");
    setFallbackDraft(activeRule?.fallbackModelIds ?? []);
    setFallbackCandidateToAdd("");
  }, [
    routeCategory,
    activeRule?.routerMode,
    activeRule?.preferredModelId,
    activeRule?.fallbackModelIds,
  ]);

  React.useEffect(() => {
    if (limits) {
      setRpmUserDraft(String(limits.requestsPerUserPerMinute));
      setRpmWsDraft(String(limits.requestsPerWorkspacePerMinute));
      setMaxStreamsWsDraft(String(limits.maxConcurrentStreamsPerWorkspace));
      setAllowFreeTrialDraft(limits.allowFreeTrialProviders);
    }
  }, [limits]);

  const selectableProviders = React.useMemo(
    () =>
      providers.filter(
        (p) => p.providerKey !== "test_adapter" || includeTestAdapter || providerKey === "test_adapter"
      ),
    [providers, includeTestAdapter, providerKey]
  );

  function resetForm() {
    setEditingCredId(null);
    setProviderKey("nvidia");
    setNickname("");
    setSharingScope(isAdminOrOwner ? "workspace" : "personal");
    setBaseUrl("");
    setSecret("");
    setBillingClassification("unknown");
    setDataRetentionPolicy("unknown");
  }

  function startEditCredential(cred: ProviderCredentialSummaryDto) {
    setEditingCredId(cred.id);
    if (cred.providerKey === "test_adapter") setIncludeTestAdapter(true);
    setProviderKey(cred.providerKey);
    setNickname(cred.nickname);
    setSharingScope(cred.sharingScope ?? "workspace");
    setBaseUrl(cred.baseUrl ?? "");
    setSecret(""); // Never prefill or retrieve plaintext secret
    setBillingClassification(cred.billingClassification);
    setDataRetentionPolicy(cred.dataRetentionPolicy);
    setErrorMessage(null);
    setStatusMessage(null);
  }

  async function handleSaveCredential(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    setFormBusy(true);
    onThreadStatusChange("active", editingCredId ? "Updating credential..." : "Encrypting credential...");

    try {
      if (editingCredId) {
        await intelligenceApi.updateCredential(workspaceId, editingCredId, {
          nickname: nickname.trim(),
          sharingScope,
          baseUrl: baseUrl.trim() ? baseUrl.trim() : null,
          ...(secret.trim() ? { secret: secret.trim() } : {}),
          billingClassification,
          dataRetentionPolicy,
        });
        setStatusMessage("Credential updated and encrypted at rest.");
      } else {
        await intelligenceApi.createCredential(workspaceId, {
          providerKey,
          nickname: nickname.trim(),
          sharingScope,
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(secret.trim() ? { secret: secret.trim() } : {}),
          billingClassification,
          dataRetentionPolicy,
        });
        setStatusMessage("Credential encrypted with AES-256-GCM and stored server-side.");
      }
      setSecret(""); // Scrub from memory promptly
      resetForm();
      await onReloadAll("credentials");
      onThreadStatusChange("verified", "Credential saved");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to save credential.");
      onThreadStatusChange("error", "Credential save error");
    } finally {
      setFormBusy(false);
    }
  }

  async function handleTestCredential(credId: string) {
    setBusyCredId(credId);
    setErrorMessage(null);
    onThreadStatusChange("active", "Testing provider connection...");
    try {
      const res = await intelligenceApi.testCredential(workspaceId, credId);
      setTestResultsByCred((prev) => ({ ...prev, [credId]: res }));
      await onReloadAll("credentials");
      onThreadStatusChange(res.ok ? "verified" : "error", res.ok ? "Connection verified" : "Connection failed");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Connection test failed.");
      onThreadStatusChange("error", "Connection test failed");
    } finally {
      setBusyCredId(null);
    }
  }

  async function handleSyncModels(credId: string) {
    setBusyCredId(credId);
    setErrorMessage(null);
    setStatusMessage(null);
    onThreadStatusChange("active", "Syncing provider models...");
    try {
      const res = await intelligenceApi.syncModels(workspaceId, credId);
      await onReloadAll("models");
      setStatusMessage(`Synchronized ${res.syncedCount} model(s). Unprobed capabilities remain marked unknown.`);
      onThreadStatusChange("verified", `Synced ${res.syncedCount} model(s)`);
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Model sync failed.");
      onThreadStatusChange("error", "Model sync failed");
    } finally {
      setBusyCredId(null);
    }
  }

  async function handleToggleEnabled(cred: ProviderCredentialSummaryDto) {
    setBusyCredId(cred.id);
    setErrorMessage(null);
    try {
      await intelligenceApi.updateCredential(workspaceId, cred.id, {
        isEnabled: !cred.isEnabled,
      });
      await onReloadAll("credentials");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to toggle credential.");
    } finally {
      setBusyCredId(null);
    }
  }

  async function handleDeleteCredential(credId: string) {
    setBusyCredId(credId);
    setErrorMessage(null);
    try {
      await intelligenceApi.deleteCredential(workspaceId, credId);
      if (editingCredId === credId) resetForm();
      await onReloadAll("credentials");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to delete credential.");
    } finally {
      setBusyCredId(null);
    }
  }

  async function handleProbeModel(modelId: string) {
    setBusyModelId(modelId);
    setErrorMessage(null);
    onThreadStatusChange("active", "Probing model capabilities...");
    try {
      await intelligenceApi.probeModel(workspaceId, modelId);
      await onReloadAll("models");
      onThreadStatusChange("verified", "Capabilities probed");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Capability probe failed.");
      onThreadStatusChange("error", "Probe failed");
    } finally {
      setBusyModelId(null);
    }
  }

  async function handleAvailabilityChange(modelId: string, state: ModelAvailability) {
    setBusyModelId(modelId);
    setErrorMessage(null);
    try {
      await intelligenceApi.setModelAvailability(workspaceId, modelId, state);
      await onReloadAll("models");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to update model state.");
    } finally {
      setBusyModelId(null);
    }
  }

  async function handleSaveRoutePolicy(e: React.FormEvent) {
    e.preventDefault();
    setSavingRoute(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await intelligenceApi.saveRoute(workspaceId, routeCategory, {
        routerMode: routeModeDraft,
        preferredModelId: preferredModelDraft || null,
        fallbackModelIds: fallbackDraft.filter((id) => id !== preferredModelDraft),
      });
      await onReloadAll("routes");
      setStatusMessage(`Saved routing policy and ${fallbackDraft.length} fallback(s) for ${routeCategory}.`);
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to save route.");
    } finally {
      setSavingRoute(false);
    }
  }

  async function handleSaveLimits(e: React.FormEvent) {
    e.preventDefault();
    setSavingLimits(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await intelligenceApi.updateAiLimits(workspaceId, {
        requestsPerUserPerMinute: Number.parseInt(rpmUserDraft, 10) || 30,
        requestsPerWorkspacePerMinute: Number.parseInt(rpmWsDraft, 10) || 120,
        maxConcurrentStreamsPerWorkspace: Number.parseInt(maxStreamsWsDraft, 10) || 5,
        allowFreeTrialProviders: allowFreeTrialDraft,
      });
      await onReloadAll("limits");
      setStatusMessage("Updated workspace AI rate & stream limits.");
    } catch (err) {
      setErrorMessage(err instanceof ApiClientError ? err.message : "Failed to save AI limits.");
    } finally {
      setSavingLimits(false);
    }
  }

  const credById = React.useMemo(
    () => new Map(credentials.map((c) => [c.id, c])),
    [credentials]
  );

  const canManageModel = React.useCallback(
    (m: WorkspaceModelWithGovernance) => {
      const cred = credById.get(m.credentialId);
      if (cred?.sharingScope === "personal") {
        return cred.createdByUserId === userId;
      }
      return isAdminOrOwner;
    },
    [credById, isAdminOrOwner, userId]
  );

  const canManageAnyModel = React.useMemo(
    () => isAdminOrOwner || models.some((m) => canManageModel(m)),
    [canManageModel, isAdminOrOwner, models]
  );

  const workspaceSharedModels = React.useMemo(
    () => models.filter((m) => credById.get(m.credentialId)?.sharingScope === "workspace"),
    [credById, models]
  );

  if (!canUseMemberFeatures) {
    return (
      <div className="mx-auto max-w-4xl space-y-6 p-4 sm:p-6">
        <Card className="p-6">
          <h2 className="text-base font-semibold">Provider Credentials &amp; Model Vault</h2>
          <p className="mt-2 text-xs text-[var(--nexus-muted-text)]">
            Your role is <strong className="text-[var(--nexus-text)]">viewer</strong>. Viewing or
            managing workspace/personal provider credentials requires at least{" "}
            <strong className="text-[var(--nexus-text)]">member</strong> role.
          </p>
        </Card>
      </div>
    );
  }

  const personalCredentials = credentials.filter((c) => (c.sharingScope ?? "workspace") === "personal");
  const workspaceCredentials = credentials.filter((c) => (c.sharingScope ?? "workspace") === "workspace");

  function renderCredentialCard(cred: ProviderCredentialSummaryDto) {
    const isPersonal = (cred.sharingScope ?? "workspace") === "personal";
    const canManageThis = isPersonal ? cred.createdByUserId === userId : isAdminOrOwner;
    const testResult = testResultsByCred[cred.id];
    const credModels = models.filter((m) => m.credentialId === cred.id);

    return (
      <Card key={cred.id} className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-[var(--nexus-text)]">{cred.nickname}</h3>
              <Badge tone="intelligence">{cred.providerKey}</Badge>
              <Badge tone={isPersonal ? "neutral" : "development"}>
                {isPersonal ? (
                  <>
                    <Lock className="h-3 w-3" aria-hidden="true" />
                    Personal (Private)
                  </>
                ) : (
                  <>
                    <Users className="h-3 w-3" aria-hidden="true" />
                    Workspace-Shared
                  </>
                )}
              </Badge>
              <Badge tone={cred.isEnabled ? "success" : "error"}>
                {cred.isEnabled ? "Enabled" : "Disabled"}
              </Badge>
              {cred.providerKey === "test_adapter" ? (
                <Badge tone="warning">Test Fixture Only</Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
              <span>Key: {cred.keyFingerprint}</span>
              <span>v{cred.keyVersion}</span>
              <span>Billing: {cred.billingClassification}</span>
              <span>Retention: {cred.dataRetentionPolicy}</span>
              {cred.baseUrl ? <span className="truncate max-w-xs">Endpoint: {cred.baseUrl}</span> : null}
            </div>

            {cred.lastErrorMessage ? (
              <p className="text-xs text-[var(--nexus-error)]">
                Last error ({cred.lastErrorCode ?? "error"}): {cred.lastErrorMessage}
              </p>
            ) : cred.lastSuccessAt ? (
              <p className="text-xs text-[var(--nexus-success)]">
                Verified {new Date(cred.lastSuccessAt).toLocaleString()}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canManageThis ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busyCredId === cred.id}
                  onClick={() => void handleTestCredential(cred.id)}
                  className="h-8 text-xs"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Test
                </Button>
                {isAdminOrOwner ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={busyCredId === cred.id || !cred.isEnabled}
                    onClick={() => void handleSyncModels(cred.id)}
                    className="h-8 text-xs"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    Sync Models
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busyCredId === cred.id}
                  onClick={() => void handleToggleEnabled(cred)}
                  aria-label={cred.isEnabled ? `Disable ${cred.nickname}` : `Enable ${cred.nickname}`}
                  className="h-8 text-xs"
                >
                  <Power className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => startEditCredential(cred)}
                  aria-label={`Edit ${cred.nickname}`}
                  className="h-8 text-xs"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                {confirmDeleteCredId === cred.id ? (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={busyCredId === cred.id}
                      onClick={() => {
                        setConfirmDeleteCredId(null);
                        void handleDeleteCredential(cred.id);
                      }}
                      className="h-7 px-2 text-xs"
                    >
                      Confirm Delete
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirmDeleteCredId(null)}
                      className="h-7 px-2 text-xs"
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busyCredId === cred.id}
                    onClick={() => setConfirmDeleteCredId(cred.id)}
                    aria-label={`Delete ${cred.nickname}`}
                    className="h-8 text-xs text-[var(--nexus-error)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                )}
              </>
            ) : (
              <span className="text-[11px] text-[var(--nexus-muted-text)]">Admin-managed</span>
            )}
          </div>
        </div>

        {testResult ? (
          <div
            className={cn(
              "mt-3 rounded-[var(--nexus-radius-sm)] border px-3 py-2 text-xs",
              testResult.ok
                ? "border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/10 text-[var(--nexus-success)]"
                : "border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 text-[var(--nexus-error)]"
            )}
          >
            {testResult.ok
              ? `Connection OK (${testResult.latencyMs}ms) · Discovered ${testResult.discoveredCount} model(s): ${testResult.sampleModels.join(", ")}`
              : `Connection failed (${testResult.errorCode ?? "error"}): ${testResult.errorMessage ?? "Unknown error"}`}
          </div>
        ) : null}

        {credModels.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5 border-t border-[var(--nexus-border)]/70 pt-2.5">
            <span className="text-[11px] text-[var(--nexus-muted-text)]">
              Models ({credModels.length}):
            </span>
            {credModels.slice(0, 8).map((m) => (
              <Badge key={m.id} tone="neutral" className="text-[10px]">
                {m.externalModelId}
              </Badge>
            ))}
            {credModels.length > 8 ? (
              <span className="text-[11px] text-[var(--nexus-muted-text)]">
                +{credModels.length - 8} more
              </span>
            ) : null}
          </div>
        ) : null}
      </Card>
    );
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-6xl space-y-6 p-4 sm:p-6">
      {/* Credential Tier Distinction Banner */}
      <div className="grid min-w-0 gap-3 md:grid-cols-3">
        <Card className="p-4">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Server className="h-4 w-4 text-[var(--nexus-development)]" aria-hidden="true" />
            Platform-Managed Credentials
          </div>
          <p className="mt-1.5 text-xs text-[var(--nexus-muted-text)]">
            {platformStatus
              ? platformStatus.allowPlatformCredentials
                ? platformStatus.workspaceOptOut
                  ? "Enabled globally for this workspace, but opted out by workspace admin."
                  : platformStatus.isSuspended
                    ? "Platform allocation temporarily suspended (quota reached)."
                    : `Authorized (${platformModels.length} eligible model(s) ready under Settings -> Platform Policy).`
                : "Disabled by default (D-024 opt-in required by platform administrator)."
              : platformManagedAvailable
                ? "Server-managed platform keys are configured strictly inside backend environment storage and require D-024 workspace authorization."
                : "Not configured on this server. Connect your personal or workspace API keys below."}
          </p>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Lock className="h-4 w-4 text-[var(--nexus-intelligence)]" aria-hidden="true" />
            Personal Connections
          </div>
          <p className="mt-1.5 text-xs text-[var(--nexus-muted-text)]">
            Private to your account via PostgreSQL row-level security. Workspace admins cannot view, test, edit, or use your personal keys.
          </p>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Shield className="h-4 w-4 text-[var(--nexus-success)]" aria-hidden="true" />
            Workspace-Shared Connections
          </div>
          <p className="mt-1.5 text-xs text-[var(--nexus-muted-text)]">
            Shared with authorized workspace members for chat and routing. Created and rotated strictly by workspace owners and admins.
          </p>
        </Card>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-4 py-2.5 text-xs text-[var(--nexus-error)]"
        >
          {errorMessage}
        </div>
      ) : null}
      {statusMessage ? (
        <div
          role="status"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/10 px-4 py-2.5 text-xs text-[var(--nexus-success)]"
        >
          {statusMessage}
        </div>
      ) : null}

      {/* Add / Edit Write-Only Credential Vault Form */}
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">
              {editingCredId ? "Edit Provider Credential" : "Connect Provider Credential"}
            </h2>
            <p className="text-xs text-[var(--nexus-muted-text)]">
              Secrets are write-only, encrypted server-side with AES-256-GCM + AAD, and never stored in browser storage.
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--nexus-muted-text)]">
            <input
              type="checkbox"
              checked={includeTestAdapter}
              onChange={(e) => setIncludeTestAdapter(e.target.checked)}
              className="rounded border-[var(--nexus-border)]"
            />
            Show deterministic test adapter
          </label>
        </div>

        <form onSubmit={(e) => void handleSaveCredential(e)} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label htmlFor="cred-provider" className="block text-xs font-medium">
              Provider
            </label>
            <select
              id="cred-provider"
              value={providerKey}
              disabled={Boolean(editingCredId)}
              onChange={(e) => setProviderKey(e.target.value as ProviderKey)}
              className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 text-xs text-[var(--nexus-text)] disabled:opacity-60"
            >
              {selectableProviders.map((p) => (
                <option key={p.providerKey} value={p.providerKey}>
                  {p.displayName}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="cred-nickname" className="block text-xs font-medium">
              Connection nickname
            </label>
            <Input
              id="cred-nickname"
              required
              minLength={2}
              placeholder="e.g. NVIDIA Trial Key"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              className="mt-1 h-9 text-xs"
            />
          </div>

          <div>
            <label htmlFor="cred-scope" className="block text-xs font-medium">
              Visibility &amp; sharing scope
            </label>
            <select
              id="cred-scope"
              value={sharingScope}
              onChange={(e) => setSharingScope(e.target.value as CredentialSharingScope)}
              className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 text-xs text-[var(--nexus-text)]"
            >
              <option value="personal">Personal (Private to me)</option>
              {isAdminOrOwner ? (
                <option value="workspace">Workspace-shared (Owner/Admin managed)</option>
              ) : null}
            </select>
          </div>

          <div>
            <label htmlFor="cred-secret" className="block text-xs font-medium">
              API Key / Secret (write-only)
            </label>
            <Input
              id="cred-secret"
              type="password"
              autoComplete="new-password"
              required={!editingCredId && providerKey !== "ollama"}
              placeholder={
                editingCredId
                  ? "Leave blank to preserve existing key"
                  : providerKey === "ollama"
                    ? "Optional for local Ollama"
                    : "Enter provider secret..."
              }
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              className="mt-1 h-9 text-xs"
            />
          </div>

          <div>
            <label htmlFor="cred-baseurl" className="block text-xs font-medium">
              Custom Base URL {providerKey === "ollama" || providerKey === "openai_compat" ? "" : "(optional)"}
            </label>
            <Input
              id="cred-baseurl"
              type="url"
              placeholder={
                providerKey === "ollama"
                  ? "http://127.0.0.1:11434"
                  : "https://api.example.com/v1"
              }
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="mt-1 h-9 text-xs"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="cred-billing" className="block text-xs font-medium">
                Billing tier
              </label>
              <select
                id="cred-billing"
                value={billingClassification}
                onChange={(e) => setBillingClassification(e.target.value as BillingClassification)}
                className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs text-[var(--nexus-text)]"
              >
                <option value="unknown">Unknown</option>
                <option value="free_trial">Free Trial</option>
                <option value="free_tier">Free Tier</option>
                <option value="paid">Paid</option>
                <option value="local_self_hosted">Local Self-Hosted</option>
              </select>
            </div>
            <div>
              <label htmlFor="cred-retention" className="block text-xs font-medium">
                Data retention
              </label>
              <select
                id="cred-retention"
                value={dataRetentionPolicy}
                onChange={(e) => setDataRetentionPolicy(e.target.value as DataRetentionPolicy)}
                className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs text-[var(--nexus-text)]"
              >
                <option value="unknown">Unknown</option>
                <option value="zero_data_retention">Zero Retention</option>
                <option value="no_training">No Training</option>
                <option value="may_retain_for_improvement">May Retain / Train</option>
                <option value="local_private">Local Private</option>
              </select>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 sm:col-span-2 lg:col-span-3">
            {editingCredId ? (
              <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                Cancel edit
              </Button>
            ) : null}
            <Button type="submit" size="sm" disabled={formBusy}>
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              {formBusy ? "Encrypting..." : editingCredId ? "Update credential" : "Save credential"}
            </Button>
          </div>
        </form>
      </Card>

      {/* Personal & Workspace Credentials Lists */}
      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <h3 className="text-sm font-semibold">
            Personal Connections ({personalCredentials.length})
          </h3>
          {personalCredentials.length === 0 ? (
            <Card className="min-w-0 overflow-hidden p-4 text-xs text-[var(--nexus-muted-text)]">
              No personal credentials saved yet. Add one above with &ldquo;Personal (Private to me)&rdquo;.
            </Card>
          ) : (
            personalCredentials.map(renderCredentialCard)
          )}
        </div>

        <div className="min-w-0 space-y-3">
          <h3 className="text-sm font-semibold">
            Workspace-Shared Connections ({workspaceCredentials.length})
          </h3>
          {workspaceCredentials.length === 0 ? (
            <Card className="p-4 text-xs text-[var(--nexus-muted-text)]">
              No workspace-shared credentials configured yet.
            </Card>
          ) : (
            workspaceCredentials.map(renderCredentialCard)
          )}
        </div>
      </div>

      {/* Synchronized Workspace Models & Verification Matrix */}
      <Card className="min-w-0 overflow-hidden p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Workspace Models &amp; Capability Verification</h2>
            <p className="text-xs text-[var(--nexus-muted-text)]">
              Unknown capabilities remain visibly unverified until explicitly probed. Context limits reflect verified API metadata only.
            </p>
          </div>
          <Badge tone="neutral">{models.length} workspace model(s)</Badge>
        </div>

        {models.length === 0 ? (
          <p className="mt-4 text-xs text-[var(--nexus-muted-text)]">
            Sync models from any enabled credential above to populate the workspace model registry.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--nexus-border)] text-[var(--nexus-muted-text)]">
                  <th className="py-2 pr-3 font-medium">Model</th>
                  <th className="py-2 pr-3 font-medium">Connection</th>
                  <th className="py-2 pr-3 font-medium">Availability</th>
                  <th className="py-2 pr-3 font-medium">Context &amp; Pricing</th>
                  <th className="py-2 pr-3 font-medium">Capabilities</th>
                  {canManageAnyModel ? <th className="py-2 text-right font-medium">Verify</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--nexus-border)]/70">
                {models.map((m) => {
                  const canEditModel = canManageModel(m);
                  return (
                  <tr key={m.id}>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="font-medium text-[var(--nexus-text)]">{m.displayName}</div>
                      <div className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
                        {m.providerKey}:{m.externalModelId}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top text-[var(--nexus-muted-text)]">
                      <div>{m.credentialNickname}</div>
                      <div className="text-[10px]">
                        {m.billingClassification} · {m.dataRetentionPolicy}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      {canEditModel ? (
                        <select
                          aria-label={`Availability for ${m.externalModelId}`}
                          value={m.availabilityState}
                          disabled={busyModelId === m.id}
                          onChange={(e) =>
                            void handleAvailabilityChange(m.id, e.target.value as ModelAvailability)
                          }
                          className="h-7 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-1.5 text-xs"
                        >
                          <option value="verified">verified</option>
                          <option value="unverified">unverified</option>
                          <option value="deprecated">deprecated</option>
                          <option value="retired">retired</option>
                        </select>
                      ) : (
                        <Badge tone={m.availabilityState === "verified" ? "success" : "neutral"}>
                          {m.availabilityState}
                        </Badge>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 align-top font-[family-name:var(--font-geist-mono)] text-[11px]">
                      <div>
                        {m.contextWindow !== null ? `${m.contextWindow.toLocaleString()} tok` : "Unverified"}
                      </div>
                      <div className="text-[10px] text-[var(--nexus-muted-text)]">
                        {(() => {
                          const p = m.pricingMetadata as
                            | {
                                promptPerMillionUsd?: number;
                                completionPerMillionUsd?: number;
                                verifiedFree?: boolean;
                              }
                            | null;
                          if (!p) return "Pricing unknown";
                          if (p.verifiedFree) return "Free (verified)";
                          if (
                            typeof p.promptPerMillionUsd === "number" &&
                            typeof p.completionPerMillionUsd === "number"
                          ) {
                            return `$${p.promptPerMillionUsd.toFixed(2)}/$${p.completionPerMillionUsd.toFixed(2)} per 1M`;
                          }
                          return "Pricing unknown";
                        })()}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <div className="flex flex-wrap gap-1">
                        {m.capabilities.map((ev) => (
                          <Badge
                            key={ev.capability}
                            tone={
                              ev.state === "supported"
                                ? "success"
                                : ev.state === "unsupported"
                                  ? "error"
                                  : "neutral"
                            }
                            title={`${ev.verificationMethod}: ${ev.evidenceSummary}`}
                            className="text-[10px]"
                          >
                            {ev.capability}: {ev.state}
                            {ev.measuredLatencyMs !== null ? ` (${ev.measuredLatencyMs}ms)` : ""}
                          </Badge>
                        ))}
                      </div>
                    </td>
                    {canManageAnyModel ? (
                      <td className="py-2.5 text-right align-top">
                        {canEditModel ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={busyModelId === m.id}
                            onClick={() => void handleProbeModel(m.id)}
                            className="h-7 px-2 text-xs"
                          >
                            <FlaskConical className="h-3 w-3" aria-hidden="true" />
                            Probe
                          </Button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Workspace Routing Policy & Quotas */}
      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <Card className="min-w-0 overflow-hidden p-5">
          <h3 className="text-sm font-semibold">Workspace Routing Policy</h3>
          <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
            Configure backend-enforced default routing mode and preferred model per task category.
          </p>
          <form onSubmit={(e) => void handleSaveRoutePolicy(e)} className="mt-4 space-y-3 text-xs">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="route-task-cat" className="block font-medium">
                  Task category
                </label>
                <select
                  id="route-task-cat"
                  value={routeCategory}
                  onChange={(e) => setRouteCategory(e.target.value as TaskCategory)}
                  className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs"
                >
                  {TASK_CATEGORY_OPTIONS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="route-mode-val" className="block font-medium">
                  Default router mode
                </label>
                <select
                  id="route-mode-val"
                  value={routeModeDraft}
                  disabled={!isAdminOrOwner}
                  onChange={(e) => setRouteModeDraft(e.target.value as RouterMode)}
                  className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs disabled:opacity-60"
                >
                  {ROUTER_MODE_OPTIONS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label htmlFor="route-pref-model" className="block font-medium">
                Preferred workspace model
              </label>
              <select
                id="route-pref-model"
                value={preferredModelDraft}
                disabled={!isAdminOrOwner}
                onChange={(e) => setPreferredModelDraft(e.target.value)}
                className="mt-1 h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs disabled:opacity-60"
              >
                <option value="">None (gateway selects best eligible)</option>
                {workspaceSharedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.providerKey} · {m.displayName}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-2 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/50 p-3">
              <div className="flex items-center justify-between">
                <span className="font-medium">Ordered Fallback Chain ({fallbackDraft.length})</span>
                <span className="text-[10px] text-[var(--nexus-muted-text)]">Pre-first-token safe failover</span>
              </div>
              {fallbackDraft.length === 0 ? (
                <p className="text-[11px] text-[var(--nexus-muted-text)]">
                  No explicit fallbacks configured. Gateway falls back across eligible shared models.
                </p>
              ) : (
                <ul className="space-y-1">
                  {fallbackDraft.map((fbId, idx) => {
                    const m = workspaceSharedModels.find((item) => item.id === fbId);
                    return (
                      <li
                        key={fbId}
                        className="flex items-center justify-between gap-2 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2 py-1"
                      >
                        <span className="truncate">
                          {idx + 1}. {m ? `${m.providerKey} · ${m.displayName}` : fbId}
                        </span>
                        {isAdminOrOwner ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label="Move fallback up"
                              disabled={idx === 0}
                              onClick={() => {
                                const next = [...fallbackDraft];
                                const tmp = next[idx - 1]!;
                                next[idx - 1] = next[idx]!;
                                next[idx] = tmp;
                                setFallbackDraft(next);
                              }}
                              className="rounded p-0.5 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)] disabled:opacity-40"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label="Move fallback down"
                              disabled={idx === fallbackDraft.length - 1}
                              onClick={() => {
                                const next = [...fallbackDraft];
                                const tmp = next[idx + 1]!;
                                next[idx + 1] = next[idx]!;
                                next[idx] = tmp;
                                setFallbackDraft(next);
                              }}
                              className="rounded p-0.5 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)] disabled:opacity-40"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label="Remove fallback"
                              onClick={() =>
                                setFallbackDraft((prev) => prev.filter((id) => id !== fbId))
                              }
                              className="rounded p-0.5 text-[var(--nexus-error)]"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
              {isAdminOrOwner ? (
                <div className="flex items-center gap-2 pt-1">
                  <select
                    aria-label="Add fallback workspace model"
                    value={fallbackCandidateToAdd}
                    onChange={(e) => setFallbackCandidateToAdd(e.target.value)}
                    className="h-8 flex-1 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2 text-xs"
                  >
                    <option value="">Select model to append as fallback...</option>
                    {workspaceSharedModels
                      .filter((m) => m.id !== preferredModelDraft && !fallbackDraft.includes(m.id))
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.providerKey} · {m.displayName}
                        </option>
                      ))}
                  </select>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={!fallbackCandidateToAdd}
                    onClick={() => {
                      if (!fallbackCandidateToAdd) return;
                      setFallbackDraft((prev) => [...prev, fallbackCandidateToAdd]);
                      setFallbackCandidateToAdd("");
                    }}
                    className="h-8 px-2.5 text-xs"
                  >
                    Add
                  </Button>
                </div>
              ) : null}
            </div>

            {isAdminOrOwner ? (
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={savingRoute}>
                  {savingRoute ? "Saving..." : "Save route policy"}
                </Button>
              </div>
            ) : null}
          </form>
        </Card>

        <Card className="p-5">
          <h3 className="text-sm font-semibold">Workspace AI Rate &amp; Concurrency Limits</h3>
          <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
            Enforced atomically in PostgreSQL &amp; Fastify rate limiting.
          </p>
          <form onSubmit={(e) => void handleSaveLimits(e)} className="mt-4 space-y-3 text-xs">
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="limit-rpm-usr" className="block font-medium">
                  User RPM
                </label>
                <Input
                  id="limit-rpm-usr"
                  type="number"
                  min={1}
                  max={1000}
                  disabled={!isAdminOrOwner}
                  value={rpmUserDraft}
                  onChange={(e) => setRpmUserDraft(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>
              <div>
                <label htmlFor="limit-rpm-ws" className="block font-medium">
                  Workspace RPM
                </label>
                <Input
                  id="limit-rpm-ws"
                  type="number"
                  min={1}
                  max={5000}
                  disabled={!isAdminOrOwner}
                  value={rpmWsDraft}
                  onChange={(e) => setRpmWsDraft(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>
              <div>
                <label htmlFor="limit-streams-ws" className="block font-medium">
                  Max streams
                </label>
                <Input
                  id="limit-streams-ws"
                  type="number"
                  min={1}
                  max={100}
                  disabled={!isAdminOrOwner}
                  value={maxStreamsWsDraft}
                  onChange={(e) => setMaxStreamsWsDraft(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>
            </div>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                disabled={!isAdminOrOwner}
                checked={allowFreeTrialDraft}
                onChange={(e) => setAllowFreeTrialDraft(e.target.checked)}
              />
              <span>Allow free-trial provider credentials in workspace routing</span>
            </label>

            {isAdminOrOwner ? (
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={savingLimits}>
                  {savingLimits ? "Saving..." : "Save AI limits"}
                </Button>
              </div>
            ) : null}
          </form>
        </Card>
      </div>

      {/* Curated Read-Only Reference Catalog */}
      <Card className="min-w-0 overflow-hidden p-5">
        <h3 className="text-sm font-semibold">Global Curated Reference Catalogue (Read-Only)</h3>
        <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
          Governance &amp; licensing reference metadata maintained globally; workspace models must still be synced and capability-probed per credential.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--nexus-border)] text-[var(--nexus-muted-text)]">
                <th className="py-2 pr-3 font-medium">Provider / Model</th>
                <th className="py-2 pr-3 font-medium">License &amp; Commercial Use</th>
                <th className="py-2 pr-3 font-medium">Hosting &amp; Retention</th>
                <th className="py-2 font-medium">Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--nexus-border)]/70">
              {catalog.map((c) => (
                <tr key={c.id}>
                  <td className="py-2 pr-3 font-medium">
                    {c.providerKey} · {c.displayName}
                  </td>
                  <td className="py-2 pr-3">
                    {c.modelLicenseType} ·{" "}
                    {c.commercialUseAllowed === true
                      ? "Commercial allowed"
                      : c.commercialUseAllowed === false
                        ? "Non-commercial"
                        : "Check terms"}
                  </td>
                  <td className="py-2 pr-3">
                    {c.inferenceHosting} · {c.defaultRetentionPolicy}
                  </td>
                  <td className="py-2 text-[var(--nexus-muted-text)]">
                    {c.termsEvidenceSource ?? "Curated entry"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
