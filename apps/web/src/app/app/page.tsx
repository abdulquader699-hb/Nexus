"use client";

import * as React from "react";
import Link from "next/link";
import { FolderPlus, Plus, Trash2 } from "lucide-react";
import { Badge, Button, Card, Input, TheThread } from "@nexus/ui";
import { ApiClientError, nexusApi } from "@/lib/api";
import { useWorkspace } from "@/components/workspace-context";

export default function DashboardPage() {
  const {
    user,
    activeWorkspace,
    projects,
    activeProject,
    health,
    auditEvents,
    selectProject,
    selectWorkspace,
    refreshWorkspaceData,
  } = useWorkspace();

  const [newProjectName, setNewProjectName] = React.useState("");
  const [newProjectDesc, setNewProjectDesc] = React.useState("");
  const [projectState, setProjectState] = React.useState<"idle" | "loading" | "error">("idle");
  const [projectError, setProjectError] = React.useState<string | null>(null);

  const [newWsName, setNewWsName] = React.useState("");
  const [wsState, setWsState] = React.useState<"idle" | "loading" | "error">("idle");
  const [wsError, setWsError] = React.useState<string | null>(null);

  const isViewer = activeWorkspace?.role === "viewer";

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    if (!activeWorkspace) return;
    setProjectError(null);
    setProjectState("loading");
    try {
      const res = await nexusApi.createProject(activeWorkspace.id, {
        name: newProjectName.trim(),
        description: newProjectDesc.trim() || undefined,
      });
      setNewProjectName("");
      setNewProjectDesc("");
      setProjectState("idle");
      await refreshWorkspaceData();
      selectProject(res.project.id);
    } catch (err) {
      setProjectState("error");
      setProjectError(err instanceof ApiClientError ? err.message : "Failed to create project.");
    }
  }

  async function handleStatusChange(
    projectId: string,
    status: "active" | "paused" | "archived"
  ) {
    if (!activeWorkspace) return;
    await nexusApi.updateProject(activeWorkspace.id, projectId, { status });
    await refreshWorkspaceData();
  }

  async function handleDeleteProject(projectId: string) {
    if (!activeWorkspace) return;
    await nexusApi.deleteProject(activeWorkspace.id, projectId);
    await refreshWorkspaceData();
  }

  async function handleCreateWorkspace(e: React.FormEvent) {
    e.preventDefault();
    setWsError(null);
    setWsState("loading");
    try {
      const res = await nexusApi.createWorkspace(newWsName.trim());
      setNewWsName("");
      setWsState("idle");
      await refreshWorkspaceData();
      await selectWorkspace(res.workspace.id);
    } catch (err) {
      setWsState("error");
      setWsError(err instanceof ApiClientError ? err.message : "Failed to create workspace.");
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Control Centre Header */}
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--nexus-border)] pb-5 sm:flex-row sm:items-center">
        <div>
          <p className="text-xs uppercase tracking-wider text-[var(--nexus-muted-text)]">
            {activeWorkspace?.name ?? "Workspace"}
          </p>
          <h1 className="mt-1 text-2xl font-semibold sm:text-3xl">
            Welcome back, {user?.name}
          </h1>
        </div>
        <TheThread
          status={health?.database === "connected" ? "verified" : "error"}
          label={
            health?.database === "connected"
              ? "PostgreSQL + Better Auth verified"
              : "Database check degraded"
          }
        />
      </div>

      {/* Honest System Status Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-xs text-[var(--nexus-muted-text)]">Projects in Workspace</div>
          <div className="mt-1.5 text-2xl font-semibold">{projects.length}</div>
          <div className="mt-1 text-xs text-[var(--nexus-muted-text)]">
            {activeProject ? `Active: ${activeProject.name}` : "Create your first project below"}
          </div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-[var(--nexus-muted-text)]">AI Providers</div>
          <div className="mt-2">
            <Badge tone="success">Active · Intelligence Studio</Badge>
          </div>
          <div className="mt-2 text-xs text-[var(--nexus-muted-text)]">
            Provider gateway, encrypted vault &amp; multi-provider routing active.
          </div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-[var(--nexus-muted-text)]">Windows Local Companion</div>
          <div className="mt-2">
            <Badge tone="development">Phase 3 · Not connected</Badge>
          </div>
          <div className="mt-2 text-xs text-[var(--nexus-muted-text)]">
            Local pairing and terminals activate in Phase 3.
          </div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-[var(--nexus-muted-text)]">Automation & Agents</div>
          <div className="mt-2">
            <Badge tone="automation">Phase 9–10 · Scheduled</Badge>
          </div>
          <div className="mt-2 text-xs text-[var(--nexus-muted-text)]">
            No background workflows running.
          </div>
        </Card>
      </div>

      {/* Main Grid: Projects + Create Workspace / Audit */}
      <div className="grid gap-6 lg:grid-cols-3">
        {/* Projects Column */}
        <div className="space-y-4 lg:col-span-2">
          {isViewer ? (
            <Card className="p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold">Read-Only Workspace Access</h2>
                <Badge tone="neutral">Viewer</Badge>
              </div>
              <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
                Your role in {activeWorkspace?.name} is read-only. You can inspect projects and
                switch active context; member permissions are required to create or modify
                projects.
              </p>
            </Card>
          ) : (
            <Card className="p-5">
              <h2 className="text-base font-semibold">Create Project</h2>
              <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
                Every project shares one ID across future Intelligence, Development, Design, and
                Automation workspaces.
              </p>
              <form onSubmit={handleCreateProject} className="mt-4 grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="new-project-name" className="sr-only">
                    Project name
                  </label>
                  <Input
                    id="new-project-name"
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    placeholder="Project name (e.g. Portfolio Site)"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="new-project-desc" className="sr-only">
                    Description
                  </label>
                  <Input
                    id="new-project-desc"
                    value={newProjectDesc}
                    onChange={(e) => setNewProjectDesc(e.target.value)}
                    placeholder="Optional short description"
                  />
                </div>
                {projectError ? (
                  <div className="sm:col-span-2 text-xs text-[var(--nexus-error)]">
                    {projectError}
                  </div>
                ) : null}
                <div className="sm:col-span-2">
                  <Button type="submit" state={projectState} size="sm">
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    Create project
                  </Button>
                </div>
              </form>
            </Card>
          )}

          <Card className="p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Workspace Projects</h2>
              <span className="text-xs text-[var(--nexus-muted-text)]">
                Scoped to {activeWorkspace?.name}
              </span>
            </div>

            {projects.length === 0 ? (
              <p className="mt-4 text-sm text-[var(--nexus-muted-text)]">
                No projects yet. Create one above to establish a project context.
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-[var(--nexus-border)]">
                {projects.map((project) => (
                  <li
                    key={project.id}
                    className="flex flex-col justify-between gap-3 py-3 sm:flex-row sm:items-center"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => selectProject(project.id)}
                          className="truncate text-left text-sm font-medium text-[var(--nexus-text)] hover:text-[var(--nexus-accent)]"
                        >
                          {project.name}
                        </button>
                        {activeProject?.id === project.id ? (
                          <Badge tone="development">Selected</Badge>
                        ) : null}
                      </div>
                      {project.description ? (
                        <p className="mt-0.5 truncate text-xs text-[var(--nexus-muted-text)]">
                          {project.description}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-2">
                      {isViewer ? (
                        <Badge tone="neutral">{project.status}</Badge>
                      ) : (
                        <>
                          <label htmlFor={`status-${project.id}`} className="sr-only">
                            Project status
                          </label>
                          <select
                            id={`status-${project.id}`}
                            value={project.status}
                            onChange={(e) =>
                              void handleStatusChange(
                                project.id,
                                e.target.value as "active" | "paused" | "archived"
                              )
                            }
                            className="h-8 rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs text-[var(--nexus-text)]"
                          >
                            <option value="active">active</option>
                            <option value="paused">paused</option>
                            <option value="archived">archived</option>
                          </select>

                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete ${project.name}`}
                            onClick={() => void handleDeleteProject(project.id)}
                          >
                            <Trash2 className="h-4 w-4 text-[var(--nexus-error)]" />
                          </Button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        {/* Right Column: New Workspace + Recent Audit */}
        <div className="space-y-4">
          <Card className="p-5">
            <h2 className="text-base font-semibold">New Workspace</h2>
            <p className="mt-1 text-xs text-[var(--nexus-muted-text)]">
              Separate tenant boundary for distinct teams or clients.
            </p>
            <form onSubmit={handleCreateWorkspace} className="mt-3 space-y-3">
              <label htmlFor="new-ws-name" className="sr-only">
                Workspace name
              </label>
              <Input
                id="new-ws-name"
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                placeholder="e.g. Client Studio"
                required
              />
              {wsError ? (
                <p className="text-xs text-[var(--nexus-error)]">{wsError}</p>
              ) : null}
              <Button type="submit" variant="secondary" size="sm" state={wsState}>
                <FolderPlus className="h-4 w-4" aria-hidden="true" />
                Create workspace
              </Button>
            </form>
          </Card>

          <Card className="p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Recent Activity</h2>
              <Link
                href="/app/settings"
                className="text-xs text-[var(--nexus-accent)] hover:underline"
              >
                Settings
              </Link>
            </div>
            {auditEvents.length === 0 ? (
              <p className="mt-3 text-xs text-[var(--nexus-muted-text)]">
                {isViewer
                  ? "Audit history requires member permissions."
                  : "No events recorded."}
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {auditEvents.slice(0, 6).map((ev) => (
                  <li
                    key={ev.id}
                    className="rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 py-2 text-xs"
                  >
                    <div className="font-medium text-[var(--nexus-text)]">{ev.action}</div>
                    <div className="mt-0.5 text-[11px] text-[var(--nexus-muted-text)]">
                      {ev.resourceType} · {new Date(ev.createdAt).toLocaleString()}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
