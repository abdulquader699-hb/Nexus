"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { resolveAccessibleButtonText } from "@nexus/design-tokens";
import type { ProjectDto, WorkspaceDto, WorkspaceSettingsDto } from "@nexus/shared-types";
import { ApiClientError, nexusApi, type AuditEventDto, type HealthResponse } from "@/lib/api";

interface WorkspaceContextValue {
  loading: boolean;
  error: string | null;
  user: { id: string; name: string; email: string; isPlatformAdmin?: boolean } | null;
  workspaces: WorkspaceDto[];
  activeWorkspace: WorkspaceDto | null;
  projects: ProjectDto[];
  activeProject: ProjectDto | null;
  settings: WorkspaceSettingsDto | null;
  auditEvents: AuditEventDto[];
  health: HealthResponse | null;
  selectWorkspace: (workspaceId: string) => Promise<void>;
  selectProject: (projectId: string | null) => void;
  registerScopeSwitchGuard: (guard: (() => boolean) | null) => void;
  refreshWorkspaceData: () => Promise<void>;
  updateSettings: (
    patch: Partial<Omit<WorkspaceSettingsDto, "workspaceId" | "updatedAt">>
  ) => Promise<void>;
  signOut: () => Promise<void>;
}

const WorkspaceContext = React.createContext<WorkspaceContextValue | null>(null);

const ACTIVE_WS_KEY = "nexus:active-workspace-id";
const ACTIVE_PROJ_KEY = "nexus:active-project-id";

function applySettingsToDocument(settings: WorkspaceSettingsDto | null): void {
  if (typeof document === "undefined" || !settings) return;
  const root = document.documentElement;
  root.setAttribute("data-theme", settings.theme);
  root.setAttribute("data-reduced-motion", settings.reducedMotion ? "true" : "false");
  root.setAttribute("data-density", settings.density);
  root.style.setProperty("--nexus-accent", settings.accentColor);
  try {
    const fg = resolveAccessibleButtonText(settings.accentColor).textColor;
    root.style.setProperty("--nexus-accent-fg", fg);
  } catch {
    // ignore invalid hex
  }
}

export function WorkspaceProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const router = useRouter();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [user, setUser] = React.useState<{ id: string; name: string; email: string } | null>(null);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceDto[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = React.useState<string | null>(null);
  const [projects, setProjects] = React.useState<ProjectDto[]>([]);
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(null);
  const [settings, setSettings] = React.useState<WorkspaceSettingsDto | null>(null);
  const [auditEvents, setAuditEvents] = React.useState<AuditEventDto[]>([]);
  const [health, setHealth] = React.useState<HealthResponse | null>(null);
  const scopeSwitchGuardRef = React.useRef<(() => boolean) | null>(null);

  const registerScopeSwitchGuard = React.useCallback((guard: (() => boolean) | null) => {
    scopeSwitchGuardRef.current = guard;
  }, []);

  const loadWorkspaceDetails = React.useCallback(async (workspaceId: string, role?: string) => {
    const auditPromise =
      role === "viewer"
        ? Promise.resolve({ items: [] as AuditEventDto[] })
        : nexusApi.listAuditEvents(workspaceId).catch((err: unknown) => {
            if (err instanceof ApiClientError && err.status === 403) {
              return { items: [] as AuditEventDto[] };
            }
            throw err;
          });

    const [projRes, setRes, auditRes] = await Promise.all([
      nexusApi.listProjects(workspaceId),
      nexusApi.getSettings(workspaceId),
      auditPromise,
    ]);
    setProjects(projRes.items);
    setSettings(setRes.settings);
    setAuditEvents(auditRes.items);
    applySettingsToDocument(setRes.settings);

    const savedProj =
      typeof window !== "undefined" ? window.localStorage.getItem(ACTIVE_PROJ_KEY) : null;
    if (savedProj && projRes.items.some((p) => p.id === savedProj)) {
      setActiveProjectId(savedProj);
    } else {
      setActiveProjectId(projRes.items[0]?.id ?? null);
    }
  }, []);

  const bootstrap = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, healthRes] = await Promise.all([
        nexusApi.me(),
        nexusApi.health().catch(() => null),
      ]);
      setUser(meRes.user);
      setWorkspaces(meRes.workspaces);
      setHealth(healthRes);

      const savedWs =
        typeof window !== "undefined" ? window.localStorage.getItem(ACTIVE_WS_KEY) : null;
      const targetWs =
        meRes.workspaces.find((w) => w.id === savedWs) ?? meRes.workspaces[0] ?? null;

      if (targetWs) {
        setActiveWorkspaceId(targetWs.id);
        await loadWorkspaceDetails(targetWs.id, targetWs.role);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace("/login");
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load workspace.");
    } finally {
      setLoading(false);
    }
  }, [loadWorkspaceDetails, router]);

  React.useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const selectWorkspace = React.useCallback(
    async (workspaceId: string) => {
      if (
        workspaceId !== activeWorkspaceId &&
        scopeSwitchGuardRef.current &&
        !scopeSwitchGuardRef.current()
      ) {
        return;
      }
      setError(null);
      setActiveWorkspaceId(workspaceId);
      setProjects([]);
      setActiveProjectId(null);
      if (typeof window !== "undefined") {
        window.localStorage.setItem(ACTIVE_WS_KEY, workspaceId);
      }
      const matched = workspaces.find((w) => w.id === workspaceId);
      try {
        await loadWorkspaceDetails(workspaceId, matched?.role);
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 401) {
          router.replace("/login");
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load workspace.");
      }
    },
    [activeWorkspaceId, loadWorkspaceDetails, router, workspaces]
  );

  const selectProject = React.useCallback(
    (projectId: string | null) => {
      if (
        projectId !== activeProjectId &&
        scopeSwitchGuardRef.current &&
        !scopeSwitchGuardRef.current()
      ) {
        return;
      }
      setActiveProjectId(projectId);
      if (typeof window !== "undefined") {
        if (projectId) {
          window.localStorage.setItem(ACTIVE_PROJ_KEY, projectId);
        } else {
          window.localStorage.removeItem(ACTIVE_PROJ_KEY);
        }
      }
    },
    [activeProjectId]
  );

  const refreshWorkspaceData = React.useCallback(async () => {
    const meRes = await nexusApi.me();
    setWorkspaces(meRes.workspaces);
    if (activeWorkspaceId) {
      const matched = meRes.workspaces.find((w) => w.id === activeWorkspaceId);
      await loadWorkspaceDetails(activeWorkspaceId, matched?.role);
    }
  }, [activeWorkspaceId, loadWorkspaceDetails]);

  const updateSettings = React.useCallback(
    async (patch: Partial<Omit<WorkspaceSettingsDto, "workspaceId" | "updatedAt">>) => {
      if (!activeWorkspaceId) return;
      const res = await nexusApi.updateSettings(activeWorkspaceId, patch);
      setSettings(res.settings);
      applySettingsToDocument(res.settings);
    },
    [activeWorkspaceId]
  );

  const signOut = React.useCallback(async () => {
    await nexusApi.signOut();
    router.push("/login");
  }, [router]);

  const activeWorkspace = React.useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId]
  );

  const activeProject = React.useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  return (
    <WorkspaceContext.Provider
      value={{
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
        registerScopeSwitchGuard,
        refreshWorkspaceData,
        updateSettings,
        signOut,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = React.useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error("useWorkspace must be used inside WorkspaceProvider");
  }
  return ctx;
}
