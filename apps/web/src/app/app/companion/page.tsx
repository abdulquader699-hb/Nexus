"use client";

import * as React from "react";
import type {
  CompanionDeviceSummaryDto,
  CompanionExecutionMode,
  CompanionPairingSummaryDto,
  ProjectLocalBindingSummaryDto,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input, TheThread } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";
import { ApiClientError } from "@/lib/api";
import { companionApi } from "@/lib/companion-api";

export default function CompanionPage() {
  const { user, activeWorkspace, projects, activeProject, selectProject } = useWorkspace();
  const [loading, setLoading] = React.useState(true);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [statusMsg, setStatusMsg] = React.useState<string | null>(null);

  const [pairings, setPairings] = React.useState<CompanionPairingSummaryDto[]>([]);
  const [devices, setDevices] = React.useState<CompanionDeviceSummaryDto[]>([]);
  const [bindings, setBindings] = React.useState<ProjectLocalBindingSummaryDto[]>([]);

  const [deviceNameHint, setDeviceNameHint] = React.useState("");
  const [createdPairingCode, setCreatedPairingCode] = React.useState<string | null>(null);
  const [sasInputs, setSasInputs] = React.useState<Record<string, string>>({});

  const [confirmRevokeDevice, setConfirmRevokeDevice] =
    React.useState<CompanionDeviceSummaryDto | null>(null);
  const [confirmRevokeBinding, setConfirmRevokeBinding] =
    React.useState<ProjectLocalBindingSummaryDto | null>(null);

  const [selectedDeviceId, setSelectedDeviceId] = React.useState("");
  const [executionMode, setExecutionMode] = React.useState<CompanionExecutionMode>("windows_native");
  const [rootPathHash, setRootPathHash] = React.useState("");
  const [displayRootLabel, setDisplayRootLabel] = React.useState("");
  const [verifySummary, setVerifySummary] = React.useState<string | null>(null);

  const isViewer = activeWorkspace?.role === "viewer";

  const refreshCompanion = React.useCallback(async () => {
    if (!activeWorkspace || isViewer) {
      setPairings([]);
      setDevices([]);
      setBindings([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const [pairRes, devRes] = await Promise.all([
        companionApi.listPairings(activeWorkspace.id),
        companionApi.listDevices(activeWorkspace.id),
      ]);
      setPairings(pairRes.items);
      setDevices(devRes.items);

      const firstActive = devRes.items.find((d) => d.status === "active");
      setSelectedDeviceId((prev) => prev || firstActive?.id || "");

      if (activeProject) {
        const bindRes = await companionApi.listBindings(activeWorkspace.id, activeProject.id);
        setBindings(bindRes.items);
      } else {
        setBindings([]);
      }
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to load Companion state.");
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, activeProject, isViewer]);

  React.useEffect(() => {
    void refreshCompanion();
  }, [refreshCompanion]);

  const handleInitiatePairing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || isViewer) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await companionApi.initiatePairing(
        activeWorkspace.id,
        deviceNameHint.trim() || undefined
      );
      setCreatedPairingCode(res.pairingCode);
      setDeviceNameHint("");
      setStatusMsg(
        `Pairing initiated. Run the CLI pairing command on your Windows workstation, then verify SAS code [${res.pairing.sasCode}].`
      );
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to initiate pairing.");
    }
  };

  const handleConfirmPairing = async (pairingId: string) => {
    if (!activeWorkspace) return;
    const sasCode = (sasInputs[pairingId] ?? "").trim();
    if (!sasCode) {
      setErrorMsg("Enter the 6-character SAS code shown on your workstation before confirming.");
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await companionApi.confirmPairing(activeWorkspace.id, pairingId, sasCode);
      setCreatedPairingCode(null);
      setStatusMsg(
        `Workstation '${res.device.deviceName}' paired (${res.device.keyFingerprint}). Local OS folder grants must still be approved directly on the workstation.`
      );
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to confirm SAS pairing.");
    }
  };

  const handleRevokeDevice = async () => {
    if (!activeWorkspace || !confirmRevokeDevice) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await companionApi.revokeDevice(activeWorkspace.id, confirmRevokeDevice.id);
      setStatusMsg(
        `Device '${confirmRevokeDevice.deviceName}' revoked and disconnected. Associated project bindings disabled.`
      );
      setConfirmRevokeDevice(null);
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to revoke device.");
    }
  };

  const handleSaveBinding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace || !activeProject || !selectedDeviceId) return;
    setErrorMsg(null);
    setStatusMsg(null);
    setVerifySummary(null);
    try {
      await companionApi.upsertBinding(activeWorkspace.id, activeProject.id, {
        deviceId: selectedDeviceId,
        executionMode,
        wslDistro: executionMode === "wsl2_ubuntu_2404" ? "Ubuntu-24.04" : null,
        rootPathHash: rootPathHash.trim(),
        displayRootLabel: displayRootLabel.trim(),
      });
      setStatusMsg(
        "Project binding metadata recorded. Ensure matching local OS grant is enabled on the workstation."
      );
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to save project binding.");
    }
  };

  const handleRevokeBinding = async () => {
    if (!activeWorkspace || !activeProject || !confirmRevokeBinding) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await companionApi.revokeBinding(
        activeWorkspace.id,
        activeProject.id,
        confirmRevokeBinding.id
      );
      setStatusMsg("API project binding revoked.");
      setConfirmRevokeBinding(null);
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Failed to revoke binding.");
    }
  };

  const handleVerifyLive = async (bindingId: string) => {
    if (!activeWorkspace || !activeProject) return;
    setErrorMsg(null);
    setVerifySummary(null);
    try {
      const res = await companionApi.verifyBinding(activeWorkspace.id, activeProject.id, bindingId);
      setVerifySummary(
        `Verified live against workstation grant (${res.entryCount} root entries inspected at ${new Date(res.verifiedAt).toLocaleTimeString()}).`
      );
      await refreshCompanion();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : "Live Companion probe failed.");
    }
  };

  const activeDevices = devices.filter((d) => d.status === "active");

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Local Workstation Companion</h1>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Outbound Ed25519 bridge connecting your Windows workstation (PowerShell default or opt-in
            Ubuntu 24.04 WSL2) without exposing inbound ports or bypassing local OS grants.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <TheThread
            status={activeDevices.some((d) => d.isConnected) ? "active" : "idle"}
            label={
              activeDevices.some((d) => d.isConnected)
                ? "Online outbound tunnel"
                : "No live Companion connected"
            }
          />
          <Button variant="secondary" size="sm" onClick={() => void refreshCompanion()}>
            Refresh
          </Button>
        </div>
      </div>

      {/* Distinct Trust Boundaries Disclosure (Req 13) */}
      <Card className="p-4 sm:p-5">
        <h2 className="text-sm font-semibold">Four Independent Trust & Authorization Layers</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs">
            <div className="font-medium text-[var(--nexus-text)]">1. NEXUS Account Auth</div>
            <div className="mt-1 text-[var(--nexus-muted-text)]">
              {user?.email ?? "Session"} · Role:{" "}
              <strong className="text-[var(--nexus-text)]">{activeWorkspace?.role ?? "—"}</strong>
            </div>
          </div>
          <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs">
            <div className="font-medium text-[var(--nexus-text)]">2. Ed25519 Device Identity</div>
            <div className="mt-1 text-[var(--nexus-muted-text)]">
              SAS-confirmed per-user workstation keys ({activeDevices.length} active)
            </div>
          </div>
          <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs">
            <div className="font-medium text-[var(--nexus-text)]">3. API Project Binding</div>
            <div className="mt-1 text-[var(--nexus-muted-text)]">
              Workspace-scoped execution mode ({bindings.filter((b) => b.isActive).length} active on
              project)
            </div>
          </div>
          <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs">
            <div className="font-medium text-[var(--nexus-text)]">4. Local OS Grant (DPAPI)</div>
            <div className="mt-1 text-[var(--nexus-muted-text)]">
              Confirmed locally via <code>nexus-companion grant</code> under{" "}
              <code>%LOCALAPPDATA%</code>; API cannot grant or expand folders
            </div>
          </div>
        </div>
      </Card>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/50 bg-[var(--nexus-error)]/10 px-4 py-3 text-sm text-[var(--nexus-error)]"
        >
          {errorMsg}
        </div>
      )}

      {statusMsg && (
        <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 py-3 text-sm text-[var(--nexus-text)]">
          {statusMsg}
        </div>
      )}

      {verifySummary && (
        <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-accent)]/50 bg-[var(--nexus-accent)]/10 px-4 py-3 text-sm text-[var(--nexus-text)]">
          {verifySummary}
        </div>
      )}

      {isViewer ? (
        <Card className="p-6">
          <Badge tone="neutral">Read-Only Viewer Role</Badge>
          <h2 className="mt-3 text-lg font-semibold">Workstation Pairing Unavailable for Viewers</h2>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Companion devices are private per developer workstation and require Member or higher
            workspace permissions.
          </p>
        </Card>
      ) : (
        <>
          {/* 1. Initiate Pairing & SAS Confirmation */}
          <Card className="space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">Pair a New Workstation</h2>
                <p className="text-xs text-[var(--nexus-muted-text)]">
                  Browser sessions never silently authorize workstations. Pairings expire in 5 minutes
                  and require Short Authentication String (SAS) confirmation.
                </p>
              </div>
              <Badge tone="development">Outbound Ed25519 WSS</Badge>
            </div>

            <form onSubmit={handleInitiatePairing} className="flex flex-wrap items-end gap-3">
              <div className="min-w-[220px] flex-1">
                <label className="mb-1 block text-xs font-medium text-[var(--nexus-muted-text)]">
                  Workstation Label (Optional)
                </label>
                <Input
                  value={deviceNameHint}
                  onChange={(e) => setDeviceNameHint(e.target.value)}
                  placeholder="e.g. Lenovo-LOQ-Win11"
                />
              </div>
              <Button type="submit">Generate Pairing Code</Button>
            </form>

            {createdPairingCode && (
              <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs">
                <div className="font-semibold text-[var(--nexus-text)]">
                  One-Time Pairing Token (shown once):
                </div>
                <pre className="mt-1 overflow-x-auto rounded bg-[var(--nexus-surface-1)] p-2 font-mono text-[11px] text-[var(--nexus-text)]">
                  {`pnpm --filter @nexus/companion start pair --code ${createdPairingCode}`}
                </pre>
              </div>
            )}

            {pairings.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--nexus-muted-text)]">
                  Recent Pairing Sessions
                </div>
                {pairings.slice(0, 5).map((p) => (
                  <div
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--nexus-text)]">
                          {p.deviceName ?? "Unpaired Workstation"}
                        </span>
                        <Badge tone={p.status === "confirmed" ? "intelligence" : "neutral"}>
                          {p.status}
                        </Badge>
                        {p.osPlatform && <span>{p.osPlatform}</span>}
                      </div>
                      <div className="text-[var(--nexus-muted-text)]">
                        SAS Code: <strong className="font-mono text-[var(--nexus-text)]">{p.sasCode}</strong>{" "}
                        {p.keyFingerprint ? `· Key: ${p.keyFingerprint}` : ""} · Expires:{" "}
                        {new Date(p.expiresAt).toLocaleTimeString()}
                      </div>
                    </div>

                    {p.status === "awaiting_confirm" && (
                      <div className="flex items-center gap-2">
                        <Input
                          aria-label={`SAS Confirmation for ${p.id}`}
                          value={sasInputs[p.id] ?? ""}
                          onChange={(e) =>
                            setSasInputs((prev) => ({ ...prev, [p.id]: e.target.value }))
                          }
                          placeholder="Enter SAS"
                          className="w-28 font-mono uppercase"
                        />
                        <Button size="sm" onClick={() => void handleConfirmPairing(p.id)}>
                          Confirm SAS
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* 2. Connected / Registered Devices */}
          <Card className="space-y-4 p-5">
            <h2 className="text-base font-semibold">Your Paired Workstations (Private to You)</h2>
            {loading ? (
              <p className="text-sm text-[var(--nexus-muted-text)]">Loading Companion devices...</p>
            ) : devices.length === 0 ? (
              <p className="text-sm text-[var(--nexus-muted-text)]">
                No workstation devices paired yet in this workspace.
              </p>
            ) : (
              <div className="space-y-2">
                {devices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-[var(--nexus-text)]">
                          {dev.deviceName}
                        </span>
                        <Badge
                          tone={
                            dev.status === "revoked"
                              ? "neutral"
                              : dev.isConnected
                                ? "intelligence"
                                : "development"
                          }
                        >
                          {dev.status === "revoked"
                            ? "Revoked"
                            : dev.isConnected
                              ? "Connected"
                              : "Offline"}
                        </Badge>
                        <span className="text-[var(--nexus-muted-text)]">{dev.osPlatform}</span>
                      </div>
                      <div className="font-mono text-[11px] text-[var(--nexus-muted-text)]">
                        {dev.keyFingerprint} · Last seen:{" "}
                        {dev.lastSeenAt ? new Date(dev.lastSeenAt).toLocaleString() : "Never"}
                      </div>
                    </div>

                    {dev.status === "active" && (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => setConfirmRevokeDevice(dev)}
                      >
                        Revoke Device
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* 3. Project-Local Bindings & Grant Verification */}
          <Card className="space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">Project-Local Bindings & OS Grants</h2>
                <p className="text-xs text-[var(--nexus-muted-text)]">
                  API bindings record execution preferences (`Windows Native PowerShell` default vs
                  opt-in `Ubuntu 24.04 WSL2`). Actual filesystem grants must also be registered directly
                  on the workstation via <code>nexus-companion grant</code>.
                </p>
              </div>
              {projects.length > 0 && (
                <select
                  aria-label="Active Project for Bindings"
                  value={activeProject?.id ?? ""}
                  onChange={(e) => selectProject(e.target.value)}
                  className="h-9 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 text-xs text-[var(--nexus-text)]"
                >
                  {projects.map((proj) => (
                    <option key={proj.id} value={proj.id}>
                      {proj.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {!activeProject ? (
              <p className="text-sm text-[var(--nexus-muted-text)]">
                Create or select a NEXUS project on the Home dashboard first to register local bindings.
              </p>
            ) : (
              <>
                <form onSubmit={handleSaveBinding} className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--nexus-muted-text)]">
                      Paired Workstation
                    </label>
                    <select
                      aria-label="Paired Workstation"
                      value={selectedDeviceId}
                      onChange={(e) => setSelectedDeviceId(e.target.value)}
                      className="h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 text-xs text-[var(--nexus-text)]"
                    >
                      <option value="">Select active device...</option>
                      {activeDevices.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.deviceName} ({d.osPlatform})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--nexus-muted-text)]">
                      Execution Mode
                    </label>
                    <select
                      aria-label="Execution Mode"
                      value={executionMode}
                      onChange={(e) => setExecutionMode(e.target.value as CompanionExecutionMode)}
                      className="h-9 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 text-xs text-[var(--nexus-text)]"
                    >
                      <option value="windows_native">Windows Native (PowerShell default)</option>
                      <option value="wsl2_ubuntu_2404">WSL2 (Ubuntu-24.04)</option>
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--nexus-muted-text)]">
                      Canonical Root SHA-256 (from CLI `grant`)
                    </label>
                    <Input
                      value={rootPathHash}
                      onChange={(e) => setRootPathHash(e.target.value)}
                      placeholder="64-character hex rootPathHash"
                      className="font-mono text-xs"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[var(--nexus-muted-text)]">
                      Display Folder Label
                    </label>
                    <Input
                      value={displayRootLabel}
                      onChange={(e) => setDisplayRootLabel(e.target.value)}
                      placeholder="e.g. Nexus Workspace"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <Button
                      type="submit"
                      disabled={!selectedDeviceId || rootPathHash.trim().length !== 64 || !displayRootLabel.trim()}
                    >
                      Save Project Binding
                    </Button>
                  </div>
                </form>

                {bindings.length === 0 ? (
                  <p className="text-xs text-[var(--nexus-muted-text)]">
                    No bindings saved yet for project &ldquo;{activeProject.name}&rdquo;.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {bindings.map((b) => (
                      <div
                        key={b.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 text-xs"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-[var(--nexus-text)]">
                              {b.displayRootLabel}
                            </span>
                            <Badge tone={b.isActive ? "development" : "neutral"}>
                              {b.isActive ? b.executionMode : "Revoked"}
                            </Badge>
                            {b.wslDistro && <span>{b.wslDistro}</span>}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--nexus-muted-text)]">
                            Hash: {b.rootPathHash.slice(0, 16)}... · Verified:{" "}
                            {b.lastVerifiedAt
                              ? new Date(b.lastVerifiedAt).toLocaleString()
                              : "Not verified live"}
                          </div>
                        </div>

                        {b.isActive && (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void handleVerifyLive(b.id)}
                            >
                              Verify Local Access
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => setConfirmRevokeBinding(b)}
                            >
                              Revoke Binding
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </Card>
        </>
      )}

      {/* Confirmation Dialogs */}
      {confirmRevokeDevice && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <Card className="w-full max-w-md space-y-4 p-5">
            <h3 className="text-base font-semibold">Revoke Companion Workstation?</h3>
            <p className="text-sm text-[var(--nexus-muted-text)]">
              Revoking <strong>{confirmRevokeDevice.deviceName}</strong> immediately closes any active
              outbound WSS tunnel, invalidates its Ed25519 registration, and terminates workstation child
              processes.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirmRevokeDevice(null)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void handleRevokeDevice()}>
                Confirm Revoke Device
              </Button>
            </div>
          </Card>
        </div>
      )}

      {confirmRevokeBinding && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <Card className="w-full max-w-md space-y-4 p-5">
            <h3 className="text-base font-semibold">Revoke Project Local Binding?</h3>
            <p className="text-sm text-[var(--nexus-muted-text)]">
              Disable API binding <strong>{confirmRevokeBinding.displayRootLabel}</strong>? Remember to
              also run <code>nexus-companion revoke</code> locally if you want to remove the OS grant
              offline.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirmRevokeBinding(null)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void handleRevokeBinding()}>
                Confirm Revoke Binding
              </Button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
