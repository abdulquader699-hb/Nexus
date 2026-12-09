"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  Bot,
  BookOpen,
  BrainCircuit,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Code2,
  Command,
  HelpCircle,
  Home,
  Laptop,
  Layers,
  LogOut,
  Menu,
  PanelRight,
  Palette,
  Plug,
  Search,
  Settings,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import { NEXUS_NAV_ITEMS, type NavItemDefinition } from "@nexus/shared-types";
import { Badge, Button, Input, TheThread, cn } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";

const NAV_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  home: Home,
  intelligence: BrainCircuit,
  development: Code2,
  design: Palette,
  animation: Sparkles,
  automation: Workflow,
  tasks: CheckSquare,
  agents: Bot,
  knowledge: BookOpen,
  library: Layers,
  integrations: Plug,
  analytics: Activity,
  settings: Settings,
  help: HelpCircle,
  companion: Laptop,
};

export function AppShell({ children }: { children: React.ReactNode }): React.ReactElement {
  const pathname = usePathname();
  const router = useRouter();
  const {
    loading,
    error,
    user,
    workspaces,
    activeWorkspace,
    projects,
    activeProject,
    settings,
    auditEvents,
    health,
    selectWorkspace,
    selectProject,
    updateSettings,
    signOut,
  } = useWorkspace();

  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const [contextPanelOpen, setContextPanelOpen] = React.useState(false);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [paletteQuery, setPaletteQuery] = React.useState("");

  React.useEffect(() => {
    if (settings) {
      setSidebarCollapsed(settings.sidebarCollapsed);
    }
  }, [settings]);

  React.useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
        setMobileNavOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const mainItems = React.useMemo(
    () => NEXUS_NAV_ITEMS.filter((i) => i.group === "main"),
    []
  );
  const bottomItems = React.useMemo(
    () => NEXUS_NAV_ITEMS.filter((i) => i.group === "bottom"),
    []
  );

  const filteredCommands = React.useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    const navMatches = NEXUS_NAV_ITEMS.filter(
      (item) => !q || item.label.toLowerCase().includes(q)
    ).map((item) => ({
      id: `nav-${item.id}`,
      label: item.label,
      meta: item.implemented ? "Available" : `Phase ${item.availableInPhase} · Not yet available`,
      action: () => {
        router.push(item.href);
        setPaletteOpen(false);
      },
    }));

    const projectMatches = projects
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .map((p) => ({
        id: `proj-${p.id}`,
        label: `Project: ${p.name}`,
        meta: p.status,
        action: () => {
          selectProject(p.id);
          router.push("/app");
          setPaletteOpen(false);
        },
      }));

    return [...navMatches, ...projectMatches];
  }, [paletteQuery, projects, router, selectProject]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--nexus-bg)] px-4">
        <div className="flex flex-col items-center gap-4">
          <TheThread status="active" label="Loading verified workspace..." />
        </div>
      </div>
    );
  }

  if (error || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--nexus-bg)] px-4">
        <div className="max-w-md rounded-[var(--nexus-radius-lg)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] p-6 text-center">
          <p className="text-sm text-[var(--nexus-error)]">
            {error ?? "Session could not be verified."}
          </p>
          <div className="mt-4 flex justify-center gap-3">
            <Button onClick={() => router.push("/login")}>Sign in</Button>
          </div>
        </div>
      </div>
    );
  }

  function renderNavItem(item: NavItemDefinition, compact: boolean) {
    const Icon = NAV_ICONS[item.id] ?? Layers;
    const isActive =
      item.href === "/app" ? pathname === "/app" : pathname.startsWith(item.href);

    return (
      <Link
        key={item.id}
        href={item.href}
        onClick={() => setMobileNavOpen(false)}
        title={compact ? item.label : undefined}
        className={cn(
          "group flex items-center justify-between rounded-[var(--nexus-radius-md)] px-2.5 py-2 text-sm transition-colors",
          "focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]",
          isActive
            ? "bg-[var(--nexus-surface-2)] text-[var(--nexus-text)] font-medium border border-[var(--nexus-border)]"
            : "text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-2)]/70 hover:text-[var(--nexus-text)] border border-transparent"
        )}
      >
        <span className="flex items-center gap-2.5 truncate">
          <Icon
            className={cn(
              "h-4 w-4 shrink-0",
              item.pillar === "intelligence" && "text-[var(--nexus-intelligence)]",
              item.pillar === "development" && "text-[var(--nexus-development)]",
              item.pillar === "automation" && "text-[var(--nexus-automation)]"
            )}
          />
          {!compact ? <span className="truncate">{item.label}</span> : null}
        </span>
        {!compact && !item.implemented ? (
          <span className="ml-2 shrink-0 rounded border border-[var(--nexus-border)] px-1.5 py-0.5 font-[family-name:var(--font-geist-mono)] text-[10px] text-[var(--nexus-muted-text)]">
            P{item.availableInPhase}
          </span>
        ) : null}
      </Link>
    );
  }

  return (
    <div className="flex min-h-screen bg-[var(--nexus-bg)] text-[var(--nexus-text)]">
      {/* Desktop Sidebar */}
      <aside
        aria-label="Primary navigation"
        className={cn(
          "hidden shrink-0 flex-col border-r border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] md:flex",
          "transition-[width] duration-[var(--nexus-motion-panel)] ease-[var(--nexus-ease)]",
          sidebarCollapsed ? "w-16" : "w-60"
        )}
      >
        <div className="flex h-14 items-center justify-between border-b border-[var(--nexus-border)] px-3">
          {!sidebarCollapsed ? (
            <Link
              href="/app"
              className="flex items-center gap-2 font-[family-name:var(--font-space-grotesk)] text-base font-semibold tracking-tight"
            >
              <span className="h-2.5 w-2.5 rounded-full bg-[var(--nexus-intelligence)]" />
              NEXUS
            </Link>
          ) : (
            <span className="mx-auto h-2.5 w-2.5 rounded-full bg-[var(--nexus-intelligence)]" />
          )}
          <button
            type="button"
            onClick={() => {
              const next = !sidebarCollapsed;
              setSidebarCollapsed(next);
              if (
                activeWorkspace &&
                (activeWorkspace.role === "owner" || activeWorkspace.role === "admin")
              ) {
                void updateSettings({ sidebarCollapsed: next }).catch(() => undefined);
              }
            }}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="rounded-[var(--nexus-radius-sm)] p-1 text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
          >
            {sidebarCollapsed ? (
              <ChevronRight className="h-4 w-4" />
            ) : (
              <ChevronLeft className="h-4 w-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto p-2">
          {mainItems.map((item) => renderNavItem(item, sidebarCollapsed))}
        </nav>

        <div className="space-y-1 border-t border-[var(--nexus-border)] p-2">
          {bottomItems.map((item) => renderNavItem(item, sidebarCollapsed))}
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen ? (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 flex w-64 flex-col border-r border-[var(--nexus-border)] bg-[var(--nexus-surface-1)]">
            <div className="flex h-14 items-center justify-between border-b border-[var(--nexus-border)] px-4">
              <span className="font-[family-name:var(--font-space-grotesk)] text-base font-semibold">
                NEXUS
              </span>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setMobileNavOpen(false)}
                className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 overflow-y-auto p-2">
              {mainItems.map((item) => renderNavItem(item, false))}
            </nav>
            <div className="space-y-1 border-t border-[var(--nexus-border)] p-2">
              {bottomItems.map((item) => renderNavItem(item, false))}
            </div>
          </aside>
        </div>
      ) : null}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-1)]/95 px-3 backdrop-blur-sm sm:px-5">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-[var(--nexus-radius-sm)] p-1.5 text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-2)] hover:text-[var(--nexus-text)] md:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>

            {/* Workspace Switcher */}
            <label htmlFor="ws-switcher" className="sr-only">
              Active Workspace
            </label>
            <select
              id="ws-switcher"
              value={activeWorkspace?.id ?? ""}
              onChange={(e) => void selectWorkspace(e.target.value)}
              className="h-9 max-w-[160px] truncate rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 text-xs font-medium text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)] sm:max-w-[210px]"
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.role})
                </option>
              ))}
            </select>

            {/* Project Switcher */}
            {projects.length > 0 ? (
              <>
                <label htmlFor="proj-switcher" className="sr-only">
                  Active Project
                </label>
                <select
                  id="proj-switcher"
                  value={activeProject?.id ?? ""}
                  onChange={(e) => selectProject(e.target.value || null)}
                  className="hidden h-9 max-w-[180px] truncate rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2.5 text-xs text-[var(--nexus-muted-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)] sm:block"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
              className="inline-flex h-9 items-center gap-2 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 text-xs text-[var(--nexus-muted-text)] transition hover:text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
            >
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Search or jump...</span>
              <kbd className="hidden rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-1.5 py-0.5 text-[10px] sm:inline">
                Ctrl+K
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setContextPanelOpen((v) => !v)}
              aria-label="Toggle context panel"
              aria-expanded={contextPanelOpen}
              className={cn(
                "inline-flex h-9 items-center gap-1.5 rounded-[var(--nexus-radius-md)] border px-2.5 text-xs transition",
                "focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]",
                contextPanelOpen
                  ? "border-[var(--nexus-accent)] bg-[var(--nexus-surface-2)] text-[var(--nexus-text)]"
                  : "border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              )}
            >
              <PanelRight className="h-4 w-4" aria-hidden="true" />
              <span className="hidden lg:inline">Context</span>
            </button>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => void signOut()}
              aria-label="Sign out"
              title={`Signed in as ${user.email}`}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">Sign out</span>
            </Button>
          </div>
        </header>

        {/* Workspace Body + Optional Context Panel */}
        <div className="flex min-h-0 flex-1">
          <main className="min-w-0 flex-1 p-4 sm:p-6">{children}</main>

          {contextPanelOpen ? (
            <aside
              aria-label="Workspace context panel"
              className="hidden w-80 shrink-0 border-l border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] p-4 lg:block"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Context</h2>
                <button
                  type="button"
                  onClick={() => setContextPanelOpen(false)}
                  aria-label="Close context panel"
                  className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 space-y-4 text-xs">
                <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3">
                  <div className="text-[var(--nexus-muted-text)]">Account</div>
                  <div className="mt-1 font-medium text-[var(--nexus-text)]">{user.name}</div>
                  <div className="text-[var(--nexus-muted-text)]">{user.email}</div>
                </div>

                <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3">
                  <div className="text-[var(--nexus-muted-text)]">Active Project</div>
                  <div className="mt-1 font-medium text-[var(--nexus-text)]">
                    {activeProject ? activeProject.name : "No project selected"}
                  </div>
                  {activeProject ? (
                    <div className="mt-1 font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
                      {activeProject.id}
                    </div>
                  ) : null}
                </div>

                <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 space-y-2">
                  <div className="text-[var(--nexus-muted-text)]">Connected Systems</div>
                  <div className="flex items-center justify-between">
                    <span>PostgreSQL</span>
                    <Badge tone={health?.database === "connected" ? "success" : "error"}>
                      {health?.database ?? "unknown"}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>AI Providers</span>
                    <Badge tone="success">Active</Badge>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Local Companion</span>
                    <Badge tone="neutral">Phase 3</Badge>
                  </div>
                </div>

                <div>
                  <div className="mb-2 text-[var(--nexus-muted-text)]">Recent Audit Events</div>
                  {auditEvents.length === 0 ? (
                    <p className="text-[var(--nexus-muted-text)]">No recorded events yet.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {auditEvents.slice(0, 6).map((ev) => (
                        <li
                          key={ev.id}
                          className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2.5 py-1.5"
                        >
                          <div className="font-medium text-[var(--nexus-text)]">{ev.action}</div>
                          <div className="text-[11px] text-[var(--nexus-muted-text)]">
                            {new Date(ev.createdAt).toLocaleString()}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </aside>
          ) : null}
        </div>
      </div>

      {/* Ctrl+K Command Palette Modal */}
      {paletteOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Command palette"
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-20"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-[var(--nexus-radius-lg)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-[var(--nexus-border)] px-3 py-2.5">
              <Command className="h-4 w-4 text-[var(--nexus-muted-text)]" aria-hidden="true" />
              <Input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="Jump to workspace module or project..."
                className="h-8 border-0 bg-transparent px-1 focus-visible:outline-none"
              />
              <button
                type="button"
                aria-label="Close command palette"
                onClick={() => setPaletteOpen(false)}
                className="rounded p-1 text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ul className="max-h-72 overflow-y-auto p-2">
              {filteredCommands.length === 0 ? (
                <li className="px-3 py-4 text-center text-xs text-[var(--nexus-muted-text)]">
                  No matching destinations.
                </li>
              ) : (
                filteredCommands.map((cmd) => (
                  <li key={cmd.id}>
                    <button
                      type="button"
                      onClick={cmd.action}
                      className="flex w-full items-center justify-between rounded-[var(--nexus-radius-sm)] px-3 py-2 text-left text-sm hover:bg-[var(--nexus-surface-2)] focus-visible:bg-[var(--nexus-surface-2)] focus-visible:outline-none"
                    >
                      <span>{cmd.label}</span>
                      <span className="text-xs text-[var(--nexus-muted-text)]">{cmd.meta}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
