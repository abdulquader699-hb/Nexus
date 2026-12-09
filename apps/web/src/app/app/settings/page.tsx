"use client";

import * as React from "react";
import { ACCENT_PRESETS } from "@nexus/design-tokens";
import type {
  ProviderKey,
  WorkspaceInvitationRole,
  WorkspaceInvitationSummaryDto,
  WorkspaceMemberSummaryDto,
  WorkspacePlatformPolicyDto,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";
import { ApiClientError, nexusApi } from "@/lib/api";
import {
  intelligenceApi,
  type PlatformAdminWorkspaceEntry,
} from "@/lib/intelligence-api";

export default function SettingsPage() {
  const { user, activeWorkspace, settings, updateSettings, refreshWorkspaceData } = useWorkspace();
  const [saveState, setSaveState] = React.useState<"idle" | "loading" | "success" | "error">("idle");
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  // Membership & invitations state
  const [members, setMembers] = React.useState<WorkspaceMemberSummaryDto[]>([]);
  const [invitations, setInvitations] = React.useState<WorkspaceInvitationSummaryDto[]>([]);
  const [inviteEmail, setInviteEmail] = React.useState("");
  const [inviteRole, setInviteRole] = React.useState<WorkspaceInvitationRole>("member");
  const [createdInviteToken, setCreatedInviteToken] = React.useState<string | null>(null);
  const [acceptTokenInput, setAcceptTokenInput] = React.useState("");
  const [confirmRemoveUserId, setConfirmRemoveUserId] = React.useState<string | null>(null);
  const [memberStatusMsg, setMemberStatusMsg] = React.useState<string | null>(null);
  const [memberErrorMsg, setMemberErrorMsg] = React.useState<string | null>(null);

  // D-024 Workspace Platform Policy state
  const [platformPolicy, setPlatformPolicy] = React.useState<WorkspacePlatformPolicyDto | null>(null);
  const [configuredProviders, setConfiguredProviders] = React.useState<ProviderKey[]>([]);
  const [platformPolicyMsg, setPlatformPolicyMsg] = React.useState<string | null>(null);

  // Fail-closed Platform Admin Console state (only populated when server returns 200)
  const [isPlatformAdmin, setIsPlatformAdmin] = React.useState(false);
  const [adminWorkspaces, setAdminWorkspaces] = React.useState<PlatformAdminWorkspaceEntry[]>([]);
  const [adminDailyLimitDraft, setAdminDailyLimitDraft] = React.useState<Record<string, string>>({});
  const [adminStatusMsg, setAdminStatusMsg] = React.useState<string | null>(null);

  const loadGovernance = React.useCallback(async () => {
    if (!activeWorkspace) return;
    try {
      const [memRes, polRes] = await Promise.all([
        nexusApi.listMembers(activeWorkspace.id),
        intelligenceApi.getWorkspacePlatformPolicy(activeWorkspace.id),
      ]);
      setMembers(memRes.items);
      setPlatformPolicy(polRes.policy);
      setConfiguredProviders(polRes.configuredProviders);

      if (activeWorkspace.role === "owner" || activeWorkspace.role === "admin") {
        const invRes = await nexusApi.listInvitations(activeWorkspace.id);
        setInvitations(invRes.items);
      } else {
        setInvitations([]);
      }
    } catch {
      // Keep UI functional even if a secondary card fetch fails
    }

    if (user?.isPlatformAdmin) {
      try {
        const adminStatus = await nexusApi.platformAdminStatus();
        if (adminStatus.authorized) {
          setIsPlatformAdmin(true);
          const wsList = await intelligenceApi.adminListWorkspaces();
          setAdminWorkspaces(wsList.items);
          const drafts: Record<string, string> = {};
          for (const item of wsList.items) {
            drafts[item.workspaceId] = String(item.policy.dailyRequestLimit);
          }
          setAdminDailyLimitDraft(drafts);
        }
      } catch {
        setIsPlatformAdmin(false);
      }
    } else {
      setIsPlatformAdmin(false);
    }
  }, [activeWorkspace, user?.isPlatformAdmin]);

  React.useEffect(() => {
    void loadGovernance();
  }, [loadGovernance]);

  if (!settings || !activeWorkspace) {
    return (
      <div className="mx-auto max-w-3xl text-sm text-[var(--nexus-muted-text)]">
        Loading workspace settings...
      </div>
    );
  }

  const canEditSettings =
    activeWorkspace.role === "owner" || activeWorkspace.role === "admin";

  async function applyPatch(
    patch: Parameters<typeof updateSettings>[0]
  ) {
    if (!canEditSettings) return;
    setErrorMsg(null);
    setSaveState("loading");
    try {
      await updateSettings(patch);
      setSaveState("success");
      setTimeout(() => setSaveState("idle"), 1500);
    } catch (err) {
      setSaveState("error");
      setErrorMsg(err instanceof Error ? err.message : "Failed to save settings.");
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="flex items-center justify-between border-b border-[var(--nexus-border)] pb-4">
        <div>
          <h1 className="text-2xl font-semibold">Workspace Settings</h1>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Persisted in PostgreSQL for {activeWorkspace.name}.
          </p>
        </div>
        {saveState === "success" ? <Badge tone="success">Saved</Badge> : null}
      </div>

      {!canEditSettings ? (
        <div
          role="status"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 py-3 text-xs text-[var(--nexus-muted-text)]"
        >
          Workspace settings are read-only for your current role ({activeWorkspace.role}).
          Owner or administrator permissions are required to update workspace appearance.
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-4 py-3 text-sm text-[var(--nexus-error)]"
        >
          {errorMsg}
        </div>
      ) : null}

      <Card className="space-y-6 p-6">
        {/* Theme Mode */}
        <div>
          <h2 className="text-sm font-semibold">Theme</h2>
          <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
            All theme pairs are verified against WCAG AA contrast.
          </p>
          <div className="mt-3 flex gap-3">
            {(["dark", "light"] as const).map((mode) => (
              <Button
                key={mode}
                variant={settings.theme === mode ? "primary" : "secondary"}
                size="sm"
                disabled={!canEditSettings}
                onClick={() => {
                  const matchingPreset = ACCENT_PRESETS.find(
                    (p) => p.dark === settings.accentColor || p.light === settings.accentColor
                  );
                  void applyPatch({
                    theme: mode,
                    accentColor: matchingPreset
                      ? matchingPreset[mode]
                      : mode === "dark"
                        ? "#8B9CF7"
                        : "#4355C7",
                  });
                }}
              >
                {mode === "dark" ? "Dark" : "Light"}
              </Button>
            ))}
          </div>
        </div>

        {/* Accent Color */}
        <div className="border-t border-[var(--nexus-border)] pt-5">
          <h2 className="text-sm font-semibold">Accent Color</h2>
          <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
            Accessible presets calibrated for {settings.theme} mode.
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            {ACCENT_PRESETS.map((preset) => {
              const color = preset[settings.theme];
              const active = settings.accentColor.toLowerCase() === color.toLowerCase();
              return (
                <button
                  key={preset.id}
                  type="button"
                  disabled={!canEditSettings}
                  onClick={() => void applyPatch({ accentColor: color })}
                  className={`flex items-center gap-2 rounded-[var(--nexus-radius-md)] border px-3 py-2 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
                    active
                      ? "border-[var(--nexus-accent)] bg-[var(--nexus-surface-2)] text-[var(--nexus-text)]"
                      : "border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                  }`}
                >
                  <span
                    className="h-3.5 w-3.5 rounded-full"
                    style={{ backgroundColor: color }}
                    aria-hidden="true"
                  />
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Density & Sidebar */}
        <div className="grid gap-6 border-t border-[var(--nexus-border)] pt-5 sm:grid-cols-2">
          <div>
            <h2 className="text-sm font-semibold">Interface Density</h2>
            <div className="mt-3 flex gap-2">
              {(["comfortable", "compact"] as const).map((density) => (
                <Button
                  key={density}
                  variant={settings.density === density ? "primary" : "secondary"}
                  size="sm"
                  disabled={!canEditSettings}
                  onClick={() => void applyPatch({ density })}
                >
                  {density === "comfortable" ? "Comfortable" : "Compact"}
                </Button>
              ))}
            </div>
          </div>

          <div>
            <h2 className="text-sm font-semibold">Default Sidebar State</h2>
            <div className="mt-3 flex gap-2">
              <Button
                variant={!settings.sidebarCollapsed ? "primary" : "secondary"}
                size="sm"
                disabled={!canEditSettings}
                onClick={() => void applyPatch({ sidebarCollapsed: false })}
              >
                Expanded
              </Button>
              <Button
                variant={settings.sidebarCollapsed ? "primary" : "secondary"}
                size="sm"
                disabled={!canEditSettings}
                onClick={() => void applyPatch({ sidebarCollapsed: true })}
              >
                Collapsed
              </Button>
            </div>
          </div>
        </div>

        {/* Motion */}
        <div className="grid gap-6 border-t border-[var(--nexus-border)] pt-5 sm:grid-cols-2">
          <div>
            <h2 className="text-sm font-semibold">Animation Intensity</h2>
            <div className="mt-3 flex flex-wrap gap-2">
              {(["full", "subtle", "none"] as const).map((intensity) => (
                <Button
                  key={intensity}
                  variant={settings.animationIntensity === intensity ? "primary" : "secondary"}
                  size="sm"
                  disabled={!canEditSettings}
                  onClick={() => void applyPatch({ animationIntensity: intensity })}
                >
                  {intensity}
                </Button>
              ))}
            </div>
          </div>

          <div>
            <h2 className="text-sm font-semibold">Reduced Motion</h2>
            <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
              Overrides animations across the application shell.
            </p>
            <div className="mt-3">
              <Button
                variant={settings.reducedMotion ? "primary" : "secondary"}
                size="sm"
                disabled={!canEditSettings}
                onClick={() => void applyPatch({ reducedMotion: !settings.reducedMotion })}
              >
                {settings.reducedMotion ? "Reduced motion: On" : "Reduced motion: Off"}
              </Button>
            </div>
          </div>
        </div>
      </Card>

      <Card className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Workspace Members &amp; Invitations</h2>
            <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
              Manage workspace collaborators, roles, and personal-data-safe member removal.
            </p>
          </div>
          <Badge tone="neutral">{members.length} member(s)</Badge>
        </div>

        {memberErrorMsg ? (
          <div role="alert" className="rounded border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-3 py-2 text-xs text-[var(--nexus-error)]">
            {memberErrorMsg}
          </div>
        ) : null}
        {memberStatusMsg ? (
          <div role="status" className="rounded border border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/10 px-3 py-2 text-xs text-[var(--nexus-success)]">
            {memberStatusMsg}
          </div>
        ) : null}
        {createdInviteToken ? (
          <div className="rounded border border-[var(--nexus-intelligence)]/50 bg-[var(--nexus-intelligence)]/10 p-3 text-xs space-y-1">
            <div className="font-semibold text-[var(--nexus-text)]">
              Single-Use Invitation Token (shown once — copy now):
            </div>
            <code className="block break-all rounded bg-[var(--nexus-surface-2)] px-2 py-1 font-[family-name:var(--font-geist-mono)] text-[11px]">
              {createdInviteToken}
            </code>
          </div>
        ) : null}

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--nexus-border)] text-[var(--nexus-muted-text)]">
                <th className="py-2 pr-3 font-medium">Member</th>
                <th className="py-2 pr-3 font-medium">Role</th>
                <th className="py-2 pr-3 font-medium">Platform Quota Access</th>
                {canEditSettings ? <th className="py-2 text-right font-medium">Actions</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--nexus-border)]/70">
              {members.map((m) => (
                <tr key={m.id}>
                  <td className="py-2 pr-3">
                    <div className="font-medium text-[var(--nexus-text)]">
                      {m.name} {m.userId === user?.id ? "(You)" : ""}
                    </div>
                    <div className="text-[var(--nexus-muted-text)]">{m.email}</div>
                  </td>
                  <td className="py-2 pr-3">
                    {canEditSettings && m.role !== "owner" && m.userId !== user?.id ? (
                      <select
                        aria-label={`Role for ${m.email}`}
                        value={m.role}
                        onChange={(e) => {
                          const nextRole = e.target.value as WorkspaceInvitationRole;
                          void (async () => {
                            setMemberErrorMsg(null);
                            try {
                              await nexusApi.updateMember(activeWorkspace.id, m.userId, { role: nextRole });
                              await loadGovernance();
                              setMemberStatusMsg(`Updated role for ${m.email} to ${nextRole}.`);
                            } catch (err) {
                              setMemberErrorMsg(
                                err instanceof ApiClientError ? err.message : "Failed to update role."
                              );
                            }
                          })();
                        }}
                        className="h-7 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs"
                      >
                        <option value="viewer">viewer</option>
                        <option value="member">member</option>
                        {activeWorkspace.role === "owner" ? <option value="admin">admin</option> : null}
                      </select>
                    ) : (
                      <Badge tone={m.role === "owner" ? "intelligence" : "neutral"}>{m.role}</Badge>
                    )}
                  </td>
                  <td className="py-2 pr-3">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={!canEditSettings}
                      onClick={() => {
                        void (async () => {
                          setMemberErrorMsg(null);
                          try {
                            await nexusApi.updateMember(activeWorkspace.id, m.userId, {
                              canUsePlatformCredentials: !m.canUsePlatformCredentials,
                            });
                            await loadGovernance();
                          } catch (err) {
                            setMemberErrorMsg(
                              err instanceof ApiClientError ? err.message : "Failed to update permission."
                            );
                          }
                        })();
                      }}
                      className="h-7 px-2 text-xs"
                    >
                      {m.canUsePlatformCredentials ? "Permitted" : "Blocked"}
                    </Button>
                  </td>
                  {canEditSettings ? (
                    <td className="py-2 text-right">
                      {m.role !== "owner" && m.userId !== user?.id ? (
                        confirmRemoveUserId === m.userId ? (
                          <span className="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="danger"
                              onClick={() => {
                                void (async () => {
                                  setMemberErrorMsg(null);
                                  setConfirmRemoveUserId(null);
                                  try {
                                    await nexusApi.removeMember(activeWorkspace.id, m.userId);
                                    await loadGovernance();
                                    setMemberStatusMsg(`Removed ${m.email} and cleaned their workspace-scoped personal artifacts.`);
                                  } catch (err) {
                                    setMemberErrorMsg(
                                      err instanceof ApiClientError ? err.message : "Failed to remove member."
                                    );
                                  }
                                })();
                              }}
                              className="h-7 px-2 text-xs"
                            >
                              Confirm Remove
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => setConfirmRemoveUserId(null)}
                              className="h-7 px-2 text-xs"
                            >
                              Cancel
                            </Button>
                          </span>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setConfirmRemoveUserId(m.userId)}
                            className="h-7 px-2 text-xs text-[var(--nexus-error)]"
                          >
                            Remove
                          </Button>
                        )
                      ) : (
                        <span className="text-[11px] text-[var(--nexus-muted-text)]">—</span>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {canEditSettings ? (
          <div className="space-y-3 border-t border-[var(--nexus-border)] pt-4">
            <h3 className="text-sm font-semibold">Invite Member</h3>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void (async () => {
                  setMemberErrorMsg(null);
                  setMemberStatusMsg(null);
                  setCreatedInviteToken(null);
                  try {
                    const res = await nexusApi.createInvitation(activeWorkspace.id, {
                      email: inviteEmail.trim(),
                      role: inviteRole,
                    });
                    setCreatedInviteToken(res.inviteToken);
                    setInviteEmail("");
                    await loadGovernance();
                    setMemberStatusMsg(`Invitation created for ${res.invitation.email}.`);
                  } catch (err) {
                    setMemberErrorMsg(
                      err instanceof ApiClientError ? err.message : "Failed to create invitation."
                    );
                  }
                })();
              }}
              className="flex flex-wrap items-end gap-2 text-xs"
            >
              <div className="min-w-[200px] flex-1">
                <label htmlFor="invite-email" className="block font-medium">
                  Email address
                </label>
                <Input
                  id="invite-email"
                  type="email"
                  required
                  placeholder="teammate@example.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>
              <div>
                <label htmlFor="invite-role" className="block font-medium">
                  Role
                </label>
                <select
                  id="invite-role"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as WorkspaceInvitationRole)}
                  className="mt-1 h-9 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs"
                >
                  <option value="viewer">viewer</option>
                  <option value="member">member</option>
                  {activeWorkspace.role === "owner" ? <option value="admin">admin</option> : null}
                </select>
              </div>
              <Button type="submit" size="sm" className="h-9">
                Send Invitation
              </Button>
            </form>

            {invitations.length > 0 ? (
              <div className="space-y-1.5 pt-2 text-xs">
                <div className="font-medium text-[var(--nexus-muted-text)]">Recent Invitations</div>
                {invitations.slice(0, 6).map((inv) => {
                  const status = inv.acceptedAt
                    ? "Accepted"
                    : inv.revokedAt
                      ? "Revoked"
                      : new Date(inv.expiresAt).getTime() <= Date.now()
                        ? "Expired"
                        : "Pending";
                  return (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/50 px-3 py-1.5"
                    >
                      <span>
                        <strong>{inv.email}</strong> · {inv.role} · {status}
                      </span>
                      {status === "Pending" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void (async () => {
                              try {
                                await nexusApi.revokeInvitation(activeWorkspace.id, inv.id);
                                await loadGovernance();
                              } catch (err) {
                                setMemberErrorMsg(
                                  err instanceof ApiClientError ? err.message : "Revoke failed."
                                );
                              }
                            })();
                          }}
                          className="h-7 px-2 text-xs text-[var(--nexus-error)]"
                        >
                          Revoke
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-2 border-t border-[var(--nexus-border)] pt-4">
          <h3 className="text-sm font-semibold">Accept Workspace Invitation</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void (async () => {
                setMemberErrorMsg(null);
                setMemberStatusMsg(null);
                try {
                  const res = await nexusApi.acceptInvitation(acceptTokenInput.trim());
                  setAcceptTokenInput("");
                  await refreshWorkspaceData();
                  await loadGovernance();
                  setMemberStatusMsg(
                    `Joined "${res.workspaceName}" as ${res.role}. Switch workspaces in the top bar.`
                  );
                } catch (err) {
                  setMemberErrorMsg(
                    err instanceof ApiClientError ? err.message : "Failed to accept invitation."
                  );
                }
              })();
            }}
            className="flex flex-wrap items-center gap-2 text-xs"
          >
            <Input
              aria-label="Invitation token"
              required
              minLength={16}
              placeholder="Paste single-use invitation token..."
              value={acceptTokenInput}
              onChange={(e) => setAcceptTokenInput(e.target.value)}
              className="h-9 min-w-[220px] flex-1 font-[family-name:var(--font-geist-mono)] text-xs"
            />
            <Button type="submit" size="sm" variant="secondary" className="h-9">
              Join Workspace
            </Button>
          </form>
        </div>
      </Card>

      {/* D-024 Platform-Managed Credential Governance */}
      <Card className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Platform-Managed Credential Policy (D-024)</h2>
            <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
              Disabled by default for every workspace. Only platform administrators may enable allocation or set quotas.
            </p>
          </div>
          <Badge
            tone={
              platformPolicy?.isSuspended
                ? "error"
                : platformPolicy?.allowPlatformCredentials && !platformPolicy.workspaceOptOut
                  ? "success"
                  : "neutral"
            }
          >
            {platformPolicy?.isSuspended
              ? "Suspended"
              : platformPolicy?.allowPlatformCredentials
                ? platformPolicy.workspaceOptOut
                  ? "Workspace Opted Out"
                  : "Enabled"
                : "Disabled (Default)"}
          </Badge>
        </div>

        {platformPolicyMsg ? (
          <div role="status" className="rounded border border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/10 px-3 py-2 text-xs text-[var(--nexus-success)]">
            {platformPolicyMsg}
          </div>
        ) : null}

        {platformPolicy ? (
          <div className="grid gap-3 text-xs sm:grid-cols-2">
            <div className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/50 p-3 space-y-1">
              <div>
                <strong>Daily Requests:</strong> {platformPolicy.usageSummary?.dailyRequestsUsed ?? 0} /{" "}
                {platformPolicy.dailyRequestLimit}
              </div>
              <div>
                <strong>Monthly Requests:</strong> {platformPolicy.usageSummary?.monthlyRequestsUsed ?? 0} /{" "}
                {platformPolicy.monthlyRequestLimit}
              </div>
              <div>
                <strong>Per-User Daily Limit:</strong>{" "}
                {platformPolicy.usageSummary?.userDailyRequestsUsed ?? 0} /{" "}
                {platformPolicy.perUserDailyRequestLimit}
              </div>
            </div>
            <div className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/50 p-3 space-y-2">
              <div>
                <strong>Server Configured Providers:</strong>{" "}
                {configuredProviders.length > 0 ? configuredProviders.join(", ") : "None"}
              </div>
              {platformPolicy.isSuspended && platformPolicy.suspensionReason ? (
                <div className="text-[var(--nexus-error)]">{platformPolicy.suspensionReason}</div>
              ) : null}
              {canEditSettings ? (
                <Button
                  type="button"
                  size="sm"
                  variant={platformPolicy.workspaceOptOut ? "primary" : "secondary"}
                  onClick={() => {
                    void (async () => {
                      try {
                        const updated = await intelligenceApi.updateWorkspacePlatformOptOut(
                          activeWorkspace.id,
                          !platformPolicy.workspaceOptOut
                        );
                        setPlatformPolicy(updated.policy);
                        setPlatformPolicyMsg(
                          updated.policy.workspaceOptOut
                            ? "Workspace opted out of platform-managed credentials."
                            : "Workspace opt-out cleared."
                        );
                      } catch (err) {
                        setErrorMsg(
                          err instanceof ApiClientError ? err.message : "Failed to update opt-out."
                        );
                      }
                    })();
                  }}
                >
                  {platformPolicy.workspaceOptOut
                    ? "Remove Workspace Opt-Out"
                    : "Opt Out of Platform Credentials"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Card>

      {/* Fail-Closed Platform Administrator Allocation Console */}
      {isPlatformAdmin ? (
        <Card className="p-5 space-y-3 border-[var(--nexus-intelligence)]/40">
          <div>
            <h2 className="text-base font-semibold">Platform Administrator Console (D-024 / P25-Q1)</h2>
            <p className="mt-0.5 text-xs text-[var(--nexus-muted-text)]">
              Authorized via database role and server allowlist. Grant or suspend workspace platform-credential allocations without exposing keys.
            </p>
          </div>
          {adminStatusMsg ? (
            <div role="status" className="rounded border border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/10 px-3 py-2 text-xs text-[var(--nexus-success)]">
              {adminStatusMsg}
            </div>
          ) : null}
          <div className="space-y-2 text-xs">
            {adminWorkspaces.map((ws) => (
              <div
                key={ws.workspaceId}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)]/50 p-3"
              >
                <div>
                  <div className="font-medium text-[var(--nexus-text)]">
                    {ws.name} ({ws.lifecycleState})
                  </div>
                  <div className="text-[11px] text-[var(--nexus-muted-text)]">
                    Allowed: {String(ws.policy.allowPlatformCredentials)} · Suspended:{" "}
                    {String(ws.policy.isSuspended)} · Used: {ws.policy.usageSummary?.dailyRequestsUsed ?? 0}/
                    {ws.policy.dailyRequestLimit} today
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label={`Daily limit for ${ws.name}`}
                    type="number"
                    min={1}
                    max={100000}
                    value={adminDailyLimitDraft[ws.workspaceId] ?? "50"}
                    onChange={(e) =>
                      setAdminDailyLimitDraft((prev) => ({
                        ...prev,
                        [ws.workspaceId]: e.target.value,
                      }))
                    }
                    className="h-8 w-20 text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant={ws.policy.allowPlatformCredentials ? "secondary" : "primary"}
                    onClick={() => {
                      void (async () => {
                        await intelligenceApi.adminUpdateWorkspacePlatformPolicy(ws.workspaceId, {
                          allowPlatformCredentials: !ws.policy.allowPlatformCredentials,
                          dailyRequestLimit:
                            Number.parseInt(adminDailyLimitDraft[ws.workspaceId] ?? "50", 10) || 50,
                        });
                        setAdminStatusMsg(`Updated platform grant for ${ws.name}.`);
                        await loadGovernance();
                      })();
                    }}
                    className="h-8 text-xs"
                  >
                    {ws.policy.allowPlatformCredentials ? "Revoke Access" : "Grant Access"}
                  </Button>
                  {ws.policy.isSuspended ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        void (async () => {
                          await intelligenceApi.adminUnsuspendWorkspacePlatformPolicy(ws.workspaceId);
                          setAdminStatusMsg(`Unsuspended ${ws.name}.`);
                          await loadGovernance();
                        })();
                      }}
                      className="h-8 text-xs"
                    >
                      Unsuspend
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Card className="p-5">
        <h2 className="text-sm font-semibold">AI Infrastructure &amp; Local Companion</h2>
        <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
          Intelligence Gateway, encrypted provider key vault, and Ollama adapter are active in
          Intelligence Studio. Windows Local Companion pairing and development environments open in
          Phase 3.
        </p>
      </Card>
    </div>
  );
}
