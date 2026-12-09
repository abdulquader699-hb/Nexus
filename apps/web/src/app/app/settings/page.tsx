"use client";

import * as React from "react";
import { ACCENT_PRESETS } from "@nexus/design-tokens";
import { Badge, Button, Card } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";

export default function SettingsPage() {
  const { activeWorkspace, settings, updateSettings } = useWorkspace();
  const [saveState, setSaveState] = React.useState<"idle" | "loading" | "success" | "error">("idle");
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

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

      <Card className="p-5">
        <h2 className="text-sm font-semibold">AI Infrastructure & Local Companion</h2>
        <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
          Provider key vault (NVIDIA NIM, Gemini, Ollama) opens in Phase 2. Windows Local Companion
          pairing opens in Phase 3.
        </p>
      </Card>
    </div>
  );
}
