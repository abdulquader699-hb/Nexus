"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, Compass, HelpCircle, ShieldAlert, XCircle } from "lucide-react";
import type {
  CapabilityEvidenceDto,
  GlobalModelCatalogDto,
  RouterMode,
  TaskCategory,
} from "@nexus/shared-types";
import { Badge, Button, cn } from "@nexus/ui";
import type {
  RouteResolutionSelection,
  RouteRuleDto,
  WorkspaceModelWithGovernance,
  WorkspaceProviderStatus,
} from "@/lib/intelligence-api";

export const ROUTER_MODE_OPTIONS: ReadonlyArray<{
  value: RouterMode;
  label: string;
  description: string;
}> = [
  { value: "auto", label: "Auto", description: "Workspace route policy & eligible verified models" },
  { value: "manual", label: "Manual", description: "Strict selection of chosen workspace model" },
  { value: "best_reasoning", label: "Best Reasoning", description: "Prioritize verified reasoning models" },
  { value: "coding", label: "Coding", description: "Prioritize tools, structured output & context" },
  { value: "fast", label: "Fast", description: "Prioritize lowest measured verification latency" },
  { value: "vision", label: "Vision", description: "Require verified image-input support" },
  { value: "local_only", label: "Local Only", description: "Use enabled local runtimes only" },
  { value: "cost_optimised", label: "Cost Optimised", description: "Prioritize lowest verified tariff metadata" },
];

export const TASK_CATEGORY_OPTIONS: ReadonlyArray<{ value: TaskCategory; label: string }> = [
  { value: "general", label: "General" },
  { value: "website_building", label: "Website / UI" },
  { value: "planning_review", label: "Planning & Review" },
  { value: "debugging", label: "Debugging & Code" },
  { value: "vision", label: "Vision Analysis" },
  { value: "fast_classification", label: "Fast Triage" },
];

function CapabilityPill({ ev }: { ev: CapabilityEvidenceDto }): React.ReactElement {
  const Icon =
    ev.state === "supported"
      ? CheckCircle2
      : ev.state === "unsupported"
        ? XCircle
        : HelpCircle;
  const tone =
    ev.state === "supported" ? "success" : ev.state === "unsupported" ? "error" : "neutral";
  return (
    <Badge
      tone={tone}
      title={`${ev.capability}: ${ev.state} (${ev.verificationMethod}) — ${ev.evidenceSummary}`}
      className="text-[10px]"
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{ev.capability.replace("_", " ")}</span>
      <span className="opacity-75">
        {ev.state === "supported" ? "verified" : ev.state === "unsupported" ? "no" : "unverified"}
      </span>
    </Badge>
  );
}

export function ModelAndRoutingControls({
  models,
  platformModels = [],
  providerStatuses,
  routes,
  routerMode,
  taskCategory,
  selectedModelId,
  selectedPlatformCatalogModelId = null,
  resolvedRoute,
  resolvingRoute,
  routeResolveError,
  disabled,
  onChangeRouterMode,
  onChangeTaskCategory,
  onChangeModelSelection,
  onPreviewRoute,
}: {
  models: WorkspaceModelWithGovernance[];
  platformModels?: GlobalModelCatalogDto[];
  providerStatuses: WorkspaceProviderStatus[];
  routes: RouteRuleDto[];
  routerMode: RouterMode;
  taskCategory: TaskCategory;
  selectedModelId: string | null;
  selectedPlatformCatalogModelId?: string | null;
  resolvedRoute: RouteResolutionSelection | null;
  resolvingRoute: boolean;
  routeResolveError: string | null;
  disabled?: boolean;
  onChangeRouterMode: (mode: RouterMode) => void;
  onChangeTaskCategory: (cat: TaskCategory) => void;
  onChangeModelSelection: (selection: {
    selectedModelId: string | null;
    platformCatalogModelId: string | null;
  }) => void;
  onPreviewRoute: () => void;
}): React.ReactElement {
  const activeRouteRule = routes.find((r) => r.taskCategory === taskCategory) ?? null;
  const selectedModel = models.find((m) => m.id === selectedModelId) ?? null;
  const selectedPlatformModel =
    platformModels.find((m) => m.id === selectedPlatformCatalogModelId) ?? null;
  const statusByProvider = new Map(providerStatuses.map((s) => [s.providerKey, s]));
  const selectedProviderStatus = selectedModel
    ? statusByProvider.get(selectedModel.providerKey)
    : undefined;
  const totalAvailableModels = models.length + platformModels.length;
  const currentSelectValue = selectedPlatformCatalogModelId
    ? `platform:${selectedPlatformCatalogModelId}`
    : (selectedModelId ?? "");

  return (
    <div className="space-y-2.5 border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-3 py-2.5 sm:px-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5">
          <label
            htmlFor="intel-router-mode"
            className="text-[11px] font-medium uppercase tracking-wider text-[var(--nexus-muted-text)]"
          >
            Route
          </label>
          <select
            id="intel-router-mode"
            aria-label="Routing mode"
            value={routerMode}
            disabled={disabled}
            onChange={(e) => onChangeRouterMode(e.target.value as RouterMode)}
            className="h-8 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs font-medium text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
          >
            {ROUTER_MODE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <label
            htmlFor="intel-task-category"
            className="text-[11px] font-medium uppercase tracking-wider text-[var(--nexus-muted-text)]"
          >
            Task
          </label>
          <select
            id="intel-task-category"
            aria-label="Task category"
            value={taskCategory}
            disabled={disabled}
            onChange={(e) => onChangeTaskCategory(e.target.value as TaskCategory)}
            className="h-8 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2 text-xs text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
          >
            {TASK_CATEGORY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex min-w-0 basis-full items-center gap-1.5 sm:basis-auto sm:flex-1 sm:max-w-sm">
          <label htmlFor="intel-model-select" className="sr-only">
            Workspace model
          </label>
          <select
            id="intel-model-select"
            aria-label="Workspace model"
            value={currentSelectValue}
            disabled={disabled || totalAvailableModels === 0}
            onChange={(e) => {
              const raw = e.target.value;
              if (!raw) {
                onChangeModelSelection({ selectedModelId: null, platformCatalogModelId: null });
              } else if (raw.startsWith("platform:")) {
                onChangeModelSelection({
                  selectedModelId: null,
                  platformCatalogModelId: raw.slice("platform:".length),
                });
              } else {
                onChangeModelSelection({ selectedModelId: raw, platformCatalogModelId: null });
              }
            }}
            className={cn(
              "h-8 w-full min-w-0 truncate rounded-[var(--nexus-radius-sm)] border bg-[var(--nexus-surface-1)] px-2 text-xs text-[var(--nexus-text)]",
              "focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]",
              routerMode === "manual"
                ? "border-[var(--nexus-intelligence)]"
                : "border-[var(--nexus-border)]"
            )}
          >
            <option value="">
              {routerMode === "manual"
                ? "Select explicit model..."
                : totalAvailableModels === 0
                  ? "No synced workspace or platform models"
                  : "Gateway auto-selects from verified models"}
            </option>
            {models.length > 0 ? (
              <optgroup label="Workspace & Personal Models">
                {models.map((m) => {
                  const isPreferred = activeRouteRule?.preferredModelId === m.id;
                  return (
                    <option key={m.id} value={m.id}>
                      {`${m.providerKey} · ${m.displayName} [${m.availabilityState}]${isPreferred ? " ★ Preferred" : ""}`}
                    </option>
                  );
                })}
              </optgroup>
            ) : null}
            {platformModels.length > 0 ? (
              <optgroup label="Platform-Managed Models (D-024 Quota Enforced)">
                {platformModels.map((pm) => (
                  <option key={`platform:${pm.id}`} value={`platform:${pm.id}`}>
                    {`${pm.providerKey} · ${pm.displayName} [Platform]`}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </div>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || resolvingRoute || totalAvailableModels === 0}
          onClick={onPreviewRoute}
          className="h-8 px-2.5 text-xs"
        >
          <Compass className="h-3.5 w-3.5" aria-hidden="true" />
          {resolvingRoute ? "Resolving..." : "Resolve Route"}
        </Button>
      </div>

      {/* Selected or resolved model capability telemetry */}
      {selectedModel ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge tone="intelligence">{selectedModel.providerKey}</Badge>
          <Badge
            tone={
              selectedModel.availabilityState === "verified"
                ? "success"
                : selectedModel.availabilityState === "unverified"
                  ? "warning"
                  : "error"
            }
          >
            {selectedModel.availabilityState}
          </Badge>
          {activeRouteRule?.preferredModelId === selectedModel.id ? (
            <Badge tone="development">Preferred for {taskCategory}</Badge>
          ) : null}
          <span className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
            ctx:{" "}
            {selectedModel.contextWindow !== null
              ? `${selectedModel.contextWindow.toLocaleString()} tok`
              : "Unverified"}
          </span>
          {selectedProviderStatus ? (
            <Badge
              tone={
                selectedProviderStatus.activeCooldownCount > 0
                  ? "warning"
                  : selectedProviderStatus.enabledCredentialsCount > 0
                    ? "success"
                    : "error"
              }
            >
              {selectedProviderStatus.activeCooldownCount > 0
                ? `${selectedProviderStatus.activeCooldownCount} cooldown`
                : selectedProviderStatus.enabledCredentialsCount > 0
                  ? "Connected"
                  : "Disabled"}
            </Badge>
          ) : null}
          {selectedModel.providerKey === "test_adapter" ? (
            <Badge tone="warning">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Test Fixture Only (Not Real AI)
            </Badge>
          ) : null}
          {selectedModel.billingClassification === "free_trial" ? (
            <Badge tone="warning" title={selectedModel.termsEvidenceSource ?? "Trial evaluation terms"}>
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              Free Trial / Non-Production
            </Badge>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            {selectedModel.capabilities.map((ev) => (
              <CapabilityPill key={ev.capability} ev={ev} />
            ))}
          </div>
        </div>
      ) : selectedPlatformModel ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge tone="intelligence">{selectedPlatformModel.providerKey}</Badge>
          <Badge tone="development">Platform-Managed (D-024)</Badge>
          <Badge tone="success">Streaming verified</Badge>
          <span className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
            ctx:{" "}
            {selectedPlatformModel.contextWindow !== null
              ? `${selectedPlatformModel.contextWindow.toLocaleString()} tok`
              : "Unverified"}
          </span>
        </div>
      ) : null}

      {resolvedRoute && !routeResolveError ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/60 px-2.5 py-1.5 text-[11px] text-[var(--nexus-muted-text)]">
          <strong className="text-[var(--nexus-text)]">Gateway route:</strong>
          <span className="font-[family-name:var(--font-geist-mono)] text-[var(--nexus-text)]">
            {resolvedRoute.providerKey}:{resolvedRoute.externalModelId}
          </span>
          <span>({resolvedRoute.routeReason})</span>
          {resolvedRoute.candidatesExcluded > 0 ? (
            <span>· {resolvedRoute.candidatesExcluded} excluded by capability/policy/cooldown</span>
          ) : null}
        </div>
      ) : null}

      {routeResolveError ? (
        <div
          role="status"
          className="rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-warning)]/40 bg-[var(--nexus-warning)]/10 px-2.5 py-1.5 text-xs text-[var(--nexus-warning)]"
        >
          Route pre-check: {routeResolveError}
        </div>
      ) : null}
    </div>
  );
}
