"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import type {
  DevelopmentApprovalRequestDto,
  DevelopmentExecRequestDto,
  DevelopmentExecResultDto,
  DevelopmentFileEntryDto,
  DevelopmentFileStatDto,
  DevelopmentSearchMatchDto,
  DevelopmentStudioStatusDto,
  GitBranchInfoDto,
  GitCheckpointCompareResponseDto,
  GitCheckpointSummaryDto,
  GitDiffResponseDto,
  GitLogEntryDto,
  GitStatusResponseDto,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input, TheThread } from "@nexus/ui";
import { ApprovalPanel } from "@/components/development/approval-panel";
import { GitCheckpointsPanel } from "@/components/development/git-checkpoints-panel";
import {
  detectMonacoLanguage,
  disposeMonacoModel,
  disposeMonacoScopeModels,
} from "@/components/development/monaco-code-editor";
import type { XtermTerminalHandle } from "@/components/development/xterm-terminal";
import { useWorkspace } from "@/components/workspace-context";
import { ApiClientError } from "@/lib/api";
import { companionApi } from "@/lib/companion-api";
import { developmentApi, isApprovalRequired } from "@/lib/development-api";

const LazyXtermTerminal = dynamic(
  () => import("@/components/development/xterm-terminal").then((mod) => mod.XtermTerminal),
  {
    ssr: false,
    loading: () => (
      <div
        data-testid="development-terminal-output"
        className="flex h-64 w-full items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[#0d1117] text-xs text-[#9ca3af]"
      >
        Initializing interactive terminal…
      </div>
    ),
  }
);

const LazyMonacoCodeEditor = dynamic(
  () => import("@/components/development/monaco-code-editor").then((mod) => mod.MonacoCodeEditor),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[380px] w-full items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] text-xs text-[var(--nexus-muted-text)]">
        Loading local Monaco editor…
      </div>
    ),
  }
);

const LazyMonacoDiffViewer = dynamic(
  () => import("@/components/development/monaco-code-editor").then((mod) => mod.MonacoDiffViewer),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[380px] w-full items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] text-xs text-[var(--nexus-muted-text)]">
        Loading Monaco diff viewer…
      </div>
    ),
  }
);

function resolveDevelopmentWsUrl(wsPath: string, ticket: string): string {
  const configured = process.env.NEXT_PUBLIC_API_WS_ORIGIN?.trim();
  if (configured) {
    return `${configured.replace(/\/+$/, "")}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host =
    window.location.port === "3000" ? `${window.location.hostname}:4000` : window.location.host;
  return `${protocol}//${host}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
}

const ALLOWLISTED_EXECUTABLES = [
  "git",
  "pnpm",
  "npm",
  "npx",
  "node",
  "tsc",
  "eslint",
  "vitest",
  "playwright",
  "pytest",
  "python",
  "python3",
  "cargo",
  "go",
] as const;

const MAX_OPEN_TABS = 15;

interface EditorTabState {
  relativePath: string;
  content: string;
  originalContent: string;
  sha256: string;
  stat: DevelopmentFileStatDto | null;
  uneditableReason: string | null;
  conflictDiskContent: string | null;
  conflictDiskSha256: string | null;
  cursorLine: number;
  cursorColumn: number;
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return fallback;
}

export default function DevelopmentStudioPage() {
  const {
    activeWorkspace,
    projects,
    activeProject,
    selectProject,
    registerScopeSwitchGuard,
    settings,
  } = useWorkspace();

  const [status, setStatus] = React.useState<DevelopmentStudioStatusDto | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const [activityTab, setActivityTab] = React.useState<"files" | "search" | "git">("files");
  const [bottomTab, setBottomTab] = React.useState<"terminal" | "exec" | "approvals">("terminal");

  const [directories, setDirectories] = React.useState<Record<string, DevelopmentFileEntryDto[]>>({});
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  const [treeLoading, setTreeLoading] = React.useState(false);
  const [treeError, setTreeError] = React.useState<string | null>(null);

  // Filesystem lifecycle controls
  const [newPathInput, setNewPathInput] = React.useState("");
  const [newPathKind, setNewPathKind] = React.useState<"file" | "directory">("file");
  const [renameTarget, setRenameTarget] = React.useState<string | null>(null);
  const [renameDestInput, setRenameDestInput] = React.useState("");

  // Search
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchMatches, setSearchMatches] = React.useState<DevelopmentSearchMatchDto[]>([]);
  const [searchLoading, setSearchLoading] = React.useState(false);

  // Multi-tab Monaco editor state
  const [openTabs, setOpenTabs] = React.useState<EditorTabState[]>([]);
  const [activeTabPath, setActiveTabPath] = React.useState<string | null>(null);
  const [pendingClosePath, setPendingClosePath] = React.useState<string | null>(null);
  const [fileLoading, setFileLoading] = React.useState(false);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [patchFind, setPatchFind] = React.useState("");
  const [patchReplace, setPatchReplace] = React.useState("");

  // Git & checkpoints
  const [gitLoading, setGitLoading] = React.useState(false);
  const [gitStatus, setGitStatus] = React.useState<GitStatusResponseDto | null>(null);
  const [gitBranches, setGitBranches] = React.useState<GitBranchInfoDto[]>([]);
  const [gitLog, setGitLog] = React.useState<GitLogEntryDto[]>([]);
  const [checkpoints, setCheckpoints] = React.useState<GitCheckpointSummaryDto[]>([]);
  const [compareResult, setCompareResult] = React.useState<GitCheckpointCompareResponseDto | null>(null);
  const [activeDiff, setActiveDiff] = React.useState<GitDiffResponseDto | null>(null);

  // Approvals & replay retry map
  const [approvals, setApprovals] = React.useState<DevelopmentApprovalRequestDto[]>([]);
  const retryActionsRef = React.useRef<Map<string, (approvalId: string) => Promise<void>>>(new Map());
  const [retryReadyIds, setRetryReadyIds] = React.useState<Set<string>>(new Set());

  // Structured execution
  const [execExecutable, setExecExecutable] = React.useState<string>("git");
  const [execArgs, setExecArgs] = React.useState<string>("status\n--short");
  const [execWorkingDir, setExecWorkingDir] = React.useState<string>(".");
  const [execRunning, setExecRunning] = React.useState(false);
  const [execResult, setExecResult] = React.useState<DevelopmentExecResultDto | null>(null);
  const [execError, setExecError] = React.useState<string | null>(null);

  // Interactive terminal
  const [shellType, setShellType] = React.useState<"powershell" | "wsl2_bash">("powershell");
  const [terminalSessionId, setTerminalSessionId] = React.useState<string | null>(null);
  const [terminalState, setTerminalState] = React.useState<
    "idle" | "starting" | "connected" | "exited" | "error"
  >("idle");
  const [terminalError, setTerminalError] = React.useState<string | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const terminalHandleRef = React.useRef<XtermTerminalHandle | null>(null);
  const pendingOutputRef = React.useRef<string>("");
  const pendingInputRef = React.useRef<string>("");
  const inputFlushTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const terminalSessionIdRef = React.useRef<string | null>(null);
  const sessionOwnerRef = React.useRef<{
    workspaceId: string;
    projectId: string;
    sessionId: string;
  } | null>(null);

  const statusGenRef = React.useRef(0);
  const treeGenRef = React.useRef(0);
  const fileGenRef = React.useRef(0);
  const execGenRef = React.useRef(0);

  const workspaceId = activeWorkspace?.id ?? null;
  const projectId = activeProject?.id ?? null;
  const editorScopeKey = workspaceId && projectId ? `${workspaceId}:${projectId}` : undefined;
  const activeScopeRef = React.useRef<{ workspaceId: string | null; projectId: string | null }>({
    workspaceId,
    projectId,
  });
  activeScopeRef.current = { workspaceId, projectId };
  const prevEditorScopeRef = React.useRef<string | undefined>(undefined);
  const openTabsRef = React.useRef<EditorTabState[]>(openTabs);
  openTabsRef.current = openTabs;
  const hasDirtyTabs = React.useMemo(
    () => openTabs.some((t) => t.content !== t.originalContent),
    [openTabs]
  );
  const hasDirtyTabsRef = React.useRef(hasDirtyTabs);
  hasDirtyTabsRef.current = hasDirtyTabs;
  const isViewer = activeWorkspace?.role === "viewer";
  const themeMode: "dark" | "light" = settings?.theme === "light" ? "light" : "dark";

  React.useEffect(() => {
    registerScopeSwitchGuard(() => {
      if (!hasDirtyTabsRef.current) return true;
      return window.confirm(
        "You have unsaved changes in Development Studio. Discard unsaved edits and switch?"
      );
    });
    return () => registerScopeSwitchGuard(null);
  }, [registerScopeSwitchGuard]);

  React.useEffect(() => {
    if (!hasDirtyTabs) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasDirtyTabs]);

  React.useEffect(() => {
    if (bottomTab === "terminal") {
      const raf = requestAnimationFrame(() => {
        terminalHandleRef.current?.fit();
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [bottomTab]);

  React.useEffect(() => {
    terminalSessionIdRef.current = terminalSessionId;
  }, [terminalSessionId]);

  const activeTab = React.useMemo(
    () => openTabs.find((t) => t.relativePath === activeTabPath) ?? null,
    [openTabs, activeTabPath]
  );

  const gitFileMap = React.useMemo(() => {
    const map = new Map<string, string>();
    if (!gitStatus) return map;
    for (const e of gitStatus.staged) map.set(e.relativePath, "S");
    for (const e of gitStatus.unstaged) map.set(e.relativePath, "M");
    for (const e of gitStatus.untracked) map.set(e.relativePath, "U");
    return map;
  }, [gitStatus]);

  const pendingApprovalsCount = React.useMemo(
    () => approvals.filter((a) => a.status === "pending" || a.status === "approved").length,
    [approvals]
  );

  const closeTerminalSocket = React.useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    pendingInputRef.current = "";
    pendingOutputRef.current = "";
    if (inputFlushTimerRef.current) {
      clearTimeout(inputFlushTimerRef.current);
      inputFlushTimerRef.current = null;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, "Development Studio terminal closed");
      } catch {
        // already closing
      }
    }
  }, []);

  React.useEffect(() => {
    statusGenRef.current += 1;
    treeGenRef.current += 1;
    fileGenRef.current += 1;
    execGenRef.current += 1;

    const prevScope = prevEditorScopeRef.current;
    if (prevScope && prevScope !== editorScopeKey) {
      disposeMonacoScopeModels(prevScope);
    }
    prevEditorScopeRef.current = editorScopeKey;

    const prior = sessionOwnerRef.current;
    if (prior && (prior.workspaceId !== workspaceId || prior.projectId !== projectId)) {
      sessionOwnerRef.current = null;
      closeTerminalSocket();
      terminalHandleRef.current?.clear();
      setTerminalSessionId(null);
      setTerminalState("idle");
      setTerminalError(null);
      void developmentApi
        .closeTerminal(prior.workspaceId, prior.projectId, prior.sessionId)
        .catch(() => undefined);
    }

    setStatus(null);
    setStatusLoading(false);
    setStatusError(null);
    setNotice(null);
    setDirectories({});
    setExpanded(new Set());
    setTreeLoading(false);
    setTreeError(null);
    setOpenTabs([]);
    setActiveTabPath(null);
    setPendingClosePath(null);
    setFileLoading(false);
    setFileError(null);
    setPatchFind("");
    setPatchReplace("");
    setGitStatus(null);
    setGitBranches([]);
    setGitLog([]);
    setCheckpoints([]);
    setCompareResult(null);
    setActiveDiff(null);
    setApprovals([]);
    retryActionsRef.current.clear();
    setRetryReadyIds(new Set());
    setExecRunning(false);
    setExecResult(null);
    setExecError(null);
    setSearchMatches([]);
  }, [workspaceId, projectId, editorScopeKey, closeTerminalSocket]);

  React.useEffect(() => {
    return () => {
      if (prevEditorScopeRef.current) {
        disposeMonacoScopeModels(prevEditorScopeRef.current);
      }
    };
  }, []);

  const registerApprovalRetry = React.useCallback(
    (approval: DevelopmentApprovalRequestDto, retryFn: (id: string) => Promise<void>) => {
      retryActionsRef.current.set(approval.id, retryFn);
      setRetryReadyIds(new Set(retryActionsRef.current.keys()));
      setBottomTab("approvals");
      setApprovals((prev) => [approval, ...prev.filter((a) => a.id !== approval.id)]);
      setNotice(`Approval required (${approval.riskTier}): review in Approvals dock.`);
    },
    []
  );

  const loadApprovals = React.useCallback(async () => {
    if (!workspaceId || !projectId || isViewer) return;
    try {
      const res = await developmentApi.listApprovals(workspaceId, projectId);
      if (
        activeScopeRef.current.workspaceId === workspaceId &&
        activeScopeRef.current.projectId === projectId
      ) {
        setApprovals(res.items);
      }
    } catch {
      // ignore background approval refresh errors
    }
  }, [workspaceId, projectId, isViewer]);

  const loadGitState = React.useCallback(async () => {
    if (!workspaceId || !projectId || isViewer) return;
    setGitLoading(true);
    try {
      const [st, br, lg, ckpts] = await Promise.all([
        developmentApi.gitStatus(workspaceId, projectId),
        developmentApi.gitBranches(workspaceId, projectId).catch(() => ({ branches: [] })),
        developmentApi.gitLog(workspaceId, projectId, 20).catch(() => ({ entries: [] })),
        developmentApi.listCheckpoints(workspaceId, projectId).catch(() => ({ items: [] })),
      ]);
      if (
        activeScopeRef.current.workspaceId !== workspaceId ||
        activeScopeRef.current.projectId !== projectId
      ) {
        return;
      }
      setGitStatus(st);
      setGitBranches(br.branches);
      setGitLog(lg.entries);
      setCheckpoints(ckpts.items);
    } catch {
      // ignore non-fatal git refresh errors when offline
    } finally {
      setGitLoading(false);
    }
  }, [workspaceId, projectId, isViewer]);

  const refreshStatus = React.useCallback(
    async (options?: { silent?: boolean }) => {
      if (!workspaceId || !projectId || isViewer) {
        setStatus(null);
        setStatusError(null);
        return;
      }
      const gen = ++statusGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      if (!options?.silent) setStatusLoading(true);
      try {
        const bindingsRes = await companionApi.listBindings(reqWsId, reqProjId);
        if (
          gen !== statusGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        if (!bindingsRes.items.some((b) => b.isActive)) {
          setStatus(null);
          setStatusError(null);
          return;
        }

        const res = await developmentApi.status(reqWsId, reqProjId);
        if (
          gen !== statusGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setStatus(res);
        setShellType(res.executionMode === "wsl2_ubuntu_2404" ? "wsl2_bash" : "powershell");
        setStatusError(null);
      } catch (err) {
        if (
          gen !== statusGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setStatus(null);
        if (err instanceof ApiClientError && err.code === "NO_ACTIVE_PROJECT_BINDING") {
          setStatusError(null);
        } else {
          setStatusError(errorText(err, "Failed to load Development Studio status."));
        }
      } finally {
        if (gen === statusGenRef.current && !options?.silent) {
          setStatusLoading(false);
        }
      }
    },
    [workspaceId, projectId, isViewer]
  );

  React.useEffect(() => {
    if (isViewer) return;
    void refreshStatus();
    void loadApprovals();
  }, [refreshStatus, loadApprovals, isViewer]);

  React.useEffect(() => {
    if (isViewer) return;
    const timer = setInterval(() => {
      void refreshStatus({ silent: true });
    }, 10_000);
    return () => clearInterval(timer);
  }, [refreshStatus, isViewer]);

  const loadDirectory = React.useCallback(
    async (dirPath: string) => {
      if (!workspaceId || !projectId) return;
      const gen = treeGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      setTreeLoading(true);
      setTreeError(null);
      try {
        const res = await developmentApi.listTree(reqWsId, reqProjId, dirPath);
        if (
          gen !== treeGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setDirectories((prev) => ({ ...prev, [dirPath]: res.entries }));
        setExpanded((prev) => new Set(prev).add(dirPath));
      } catch (err) {
        if (
          gen !== treeGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setTreeError(errorText(err, "Failed to read directory listing."));
      } finally {
        if (gen === treeGenRef.current) setTreeLoading(false);
      }
    },
    [workspaceId, projectId]
  );

  React.useEffect(() => {
    if (
      status?.isConnected &&
      workspaceId &&
      projectId &&
      status.workspaceId === workspaceId &&
      status.projectId === projectId
    ) {
      void loadDirectory(".");
      void loadGitState();
    }
  }, [
    status?.isConnected,
    status?.deviceId,
    status?.workspaceId,
    status?.projectId,
    workspaceId,
    projectId,
    loadDirectory,
    loadGitState,
  ]);

  const toggleDirectory = React.useCallback(
    async (dirPath: string) => {
      if (expanded.has(dirPath)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
        return;
      }
      await loadDirectory(dirPath);
    },
    [expanded, loadDirectory]
  );

  const openProjectFile = React.useCallback(
    async (relativePath: string) => {
      if (!workspaceId || !projectId) return;
      setActiveDiff(null);
      const alreadyOpen = openTabs.find((t) => t.relativePath === relativePath);
      if (alreadyOpen) {
        setActiveTabPath(relativePath);
        return;
      }

      const gen = ++fileGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      setFileLoading(true);
      setFileError(null);
      setNotice(null);

      try {
        const statRes = await developmentApi.statFile(reqWsId, reqProjId, relativePath);
        if (
          gen !== fileGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }

        let newTab: EditorTabState;
        if (statRes.tooLargeForEditor || statRes.isBinary) {
          newTab = {
            relativePath: statRes.relativePath,
            content: "",
            originalContent: "",
            sha256: statRes.sha256 ?? "binary-or-large",
            stat: statRes,
            uneditableReason: statRes.tooLargeForEditor
              ? `File is ${(statRes.byteSize / (1024 * 1024)).toFixed(2)} MiB (exceeds 2 MiB editor cap).`
              : "Binary or non-UTF-8 file detected; editing disabled for safety.",
            conflictDiskContent: null,
            conflictDiskSha256: null,
            cursorLine: 1,
            cursorColumn: 1,
          };
        } else {
          const fileRes = await developmentApi.readFile(reqWsId, reqProjId, relativePath);
          if (
            gen !== fileGenRef.current ||
            activeScopeRef.current.workspaceId !== reqWsId ||
            activeScopeRef.current.projectId !== reqProjId
          ) {
            return;
          }
          newTab = {
            relativePath: fileRes.relativePath,
            content: fileRes.content,
            originalContent: fileRes.content,
            sha256: fileRes.sha256,
            stat: statRes,
            uneditableReason: null,
            conflictDiskContent: null,
            conflictDiskSha256: null,
            cursorLine: 1,
            cursorColumn: 1,
          };
        }

        disposeMonacoModel(editorScopeKey, newTab.relativePath);
        setOpenTabs((prev) => {
          const filtered = prev.filter((t) => t.relativePath !== newTab.relativePath);
          const trimmed =
            filtered.length >= MAX_OPEN_TABS
              ? filtered.filter((_, idx) => idx > 0 || filtered[0]!.content !== filtered[0]!.originalContent)
              : filtered;
          for (const evicted of filtered) {
            if (!trimmed.some((k) => k.relativePath === evicted.relativePath)) {
              disposeMonacoModel(editorScopeKey, evicted.relativePath);
            }
          }
          return [...trimmed, newTab];
        });
        setActiveTabPath(newTab.relativePath);
      } catch (err) {
        if (
          gen !== fileGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setFileError(errorText(err, "Failed to open file."));
      } finally {
        if (gen === fileGenRef.current) setFileLoading(false);
      }
    },
    [workspaceId, projectId, openTabs, editorScopeKey]
  );

  const saveTab = React.useCallback(
    async (targetPath: string, forceExpectedSha256?: string) => {
      if (!workspaceId || !projectId) return;
      const tab = openTabs.find((t) => t.relativePath === targetPath);
      if (!tab || tab.uneditableReason) return;

      setSaving(true);
      setFileError(null);
      setNotice(null);
      try {
        const res = await developmentApi.writeFile(workspaceId, projectId, {
          relativePath: tab.relativePath,
          content: tab.content,
          expectedSha256: forceExpectedSha256 ?? tab.sha256,
        });
        const nextStat = await developmentApi.statFile(workspaceId, projectId, tab.relativePath);
        setOpenTabs((prev) =>
          prev.map((t) =>
            t.relativePath === tab.relativePath
              ? {
                  ...t,
                  originalContent: tab.content,
                  sha256: res.sha256,
                  stat: nextStat,
                  conflictDiskContent: null,
                  conflictDiskSha256: null,
                }
              : t
          )
        );
        setNotice(`Saved ${res.relativePath} (${res.byteSize} bytes).`);
        void loadGitState();
      } catch (err) {
        if (err instanceof ApiClientError && err.code === "FILE_MODIFIED_CONFLICT") {
          try {
            const disk = await developmentApi.readFile(workspaceId, projectId, tab.relativePath);
            setOpenTabs((prev) =>
              prev.map((t) =>
                t.relativePath === tab.relativePath
                  ? {
                      ...t,
                      conflictDiskContent: disk.content,
                      conflictDiskSha256: disk.sha256,
                    }
                  : t
              )
            );
            setFileError(
              "409 FILE_MODIFIED_CONFLICT: Disk file changed outside NEXUS. Compare and choose Keep Mine or Reload Disk."
            );
            return;
          } catch {
            // fallback to generic error display
          }
        }
        setFileError(errorText(err, "Failed to save file."));
      } finally {
        setSaving(false);
      }
    },
    [workspaceId, projectId, openTabs, loadGitState]
  );

  const applyPatch = React.useCallback(async () => {
    if (!workspaceId || !projectId || !activeTab || !patchFind) return;
    if (activeTab.content !== activeTab.originalContent) {
      setFileError(
        "Save or discard unsaved editor changes in this file before applying a disk patch."
      );
      return;
    }
    setSaving(true);
    setFileError(null);
    setNotice(null);
    try {
      const res = await developmentApi.patchFile(workspaceId, projectId, {
        relativePath: activeTab.relativePath,
        hunks: [{ find: patchFind, replace: patchReplace }],
        expectedSha256: activeTab.sha256,
      });
      const refreshed = await developmentApi.readFile(workspaceId, projectId, activeTab.relativePath);
      const nextStat = await developmentApi.statFile(workspaceId, projectId, activeTab.relativePath);
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.relativePath === activeTab.relativePath
            ? {
                ...t,
                content: refreshed.content,
                originalContent: refreshed.content,
                sha256: refreshed.sha256,
                stat: nextStat,
                conflictDiskContent: null,
                conflictDiskSha256: null,
              }
            : t
        )
      );
      setPatchFind("");
      setPatchReplace("");
      setNotice(`Applied ${res.appliedHunks} patch hunk to ${res.relativePath}.`);
      void loadGitState();
    } catch (err) {
      setFileError(errorText(err, "Failed to apply patch."));
    } finally {
      setSaving(false);
    }
  }, [workspaceId, projectId, activeTab, patchFind, patchReplace, loadGitState]);

  const closeTab = React.useCallback(
    (targetPath: string, force = false) => {
      const tab = openTabs.find((t) => t.relativePath === targetPath);
      if (!tab) return;
      const dirty = tab.content !== tab.originalContent;
      if (dirty && !force) {
        setPendingClosePath(targetPath);
        return;
      }
      setPendingClosePath(null);
      disposeMonacoModel(editorScopeKey, targetPath);
      setOpenTabs((prev) => {
        const remaining = prev.filter((t) => t.relativePath !== targetPath);
        if (activeTabPath === targetPath) {
          setActiveTabPath(remaining[remaining.length - 1]?.relativePath ?? null);
        }
        return remaining;
      });
    },
    [openTabs, activeTabPath, editorScopeKey]
  );

  // Filesystem lifecycle handlers
  const handleCreatePath = React.useCallback(async () => {
    if (!workspaceId || !projectId || !newPathInput.trim()) return;
    setTreeError(null);
    setNotice(null);
    try {
      const created = await developmentApi.createPath(workspaceId, projectId, {
        kind: newPathKind,
        relativePath: newPathInput.trim(),
        ...(newPathKind === "file" ? { content: "" } : {}),
      });
      setNewPathInput("");
      await loadDirectory(".");
      if (created.kind === "file") {
        await openProjectFile(created.relativePath);
      }
      setNotice(`Created ${created.kind} ${created.relativePath}.`);
      void loadGitState();
    } catch (err) {
      setTreeError(errorText(err, "Failed to create path."));
    }
  }, [workspaceId, projectId, newPathInput, newPathKind, loadDirectory, openProjectFile, loadGitState]);

  const handleRenamePath = React.useCallback(async () => {
    if (!workspaceId || !projectId || !renameTarget || !renameDestInput.trim()) return;
    setTreeError(null);
    setNotice(null);
    try {
      const renamed = await developmentApi.renamePath(workspaceId, projectId, {
        fromRelativePath: renameTarget,
        toRelativePath: renameDestInput.trim(),
      });
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.relativePath === renamed.fromRelativePath
            ? {
                ...t,
                relativePath: renamed.toRelativePath,
                stat: t.stat ? { ...t.stat, relativePath: renamed.toRelativePath } : null,
              }
            : t
        )
      );
      if (activeTabPath === renamed.fromRelativePath) {
        setActiveTabPath(renamed.toRelativePath);
      }
      setRenameTarget(null);
      setRenameDestInput("");
      await loadDirectory(".");
      void loadGitState();
      setNotice(`Renamed ${renamed.fromRelativePath} → ${renamed.toRelativePath}.`);
    } catch (err) {
      setTreeError(errorText(err, "Failed to rename path."));
    }
  }, [workspaceId, projectId, renameTarget, renameDestInput, activeTabPath, loadDirectory, loadGitState]);

  const executeDeletePath = React.useCallback(
    async (relativePath: string, recursive: boolean, approvalId?: string) => {
      if (!workspaceId || !projectId) return;
      const res = await developmentApi.deletePath(workspaceId, projectId, {
        relativePath,
        recursive,
        approvalId,
      });
      if (isApprovalRequired(res)) {
        registerApprovalRetry(res.approval, (id) => executeDeletePath(relativePath, recursive, id));
        return;
      }
      closeTab(res.deletedRelativePath, true);
      await loadDirectory(".");
      void loadGitState();
      void loadApprovals();
      setNotice(`Deleted ${res.deletedRelativePath} (${res.deletedCount} item(s)).`);
    },
    [workspaceId, projectId, registerApprovalRetry, closeTab, loadDirectory, loadGitState, loadApprovals]
  );

  // Bounded project search
  const handleSearch = React.useCallback(async () => {
    if (!workspaceId || !projectId || !searchQuery.trim()) return;
    setSearchLoading(true);
    try {
      const res = await developmentApi.searchFiles(workspaceId, projectId, searchQuery.trim());
      setSearchMatches(res.matches);
    } catch (err) {
      setTreeError(errorText(err, "Search failed."));
    } finally {
      setSearchLoading(false);
    }
  }, [workspaceId, projectId, searchQuery]);

  // Structured command runner
  const runCommand = React.useCallback(
    async (overrideApprovalId?: string) => {
      if (!workspaceId || !projectId) return;
      const gen = ++execGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      setExecRunning(true);
      setExecError(null);
      if (!overrideApprovalId) setExecResult(null);
      try {
        const args = execArgs
          .split("\n")
          .map((a) => a.trim())
          .filter((a) => a.length > 0);
        const payload: DevelopmentExecRequestDto = {
          executable: execExecutable,
          args,
          workingDirRelative: execWorkingDir || ".",
          envOverrides: {},
          constraints: {
            timeoutMs: 120_000,
            maxOutputBytes: 2 * 1024 * 1024,
            shell: false,
            envAllowlist: [],
          },
          ...(overrideApprovalId ? { approvalId: overrideApprovalId } : {}),
        };
        const res = await developmentApi.exec(reqWsId, reqProjId, payload);
        if (
          gen !== execGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        if (isApprovalRequired(res)) {
          registerApprovalRetry(res.approval, (id) => runCommand(id));
          return;
        }
        setExecResult(res);
        void loadApprovals();
        void loadGitState();
      } catch (err) {
        if (
          gen !== execGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setExecError(errorText(err, "Structured command execution was rejected."));
      } finally {
        if (gen === execGenRef.current) setExecRunning(false);
      }
    },
    [
      workspaceId,
      projectId,
      execExecutable,
      execArgs,
      execWorkingDir,
      registerApprovalRetry,
      loadApprovals,
      loadGitState,
    ]
  );

  // Git actions & checkpoint handlers
  const handleDiscard = React.useCallback(
    async (paths: string[], includeUntracked: boolean, approvalId?: string) => {
      if (!workspaceId || !projectId) return;
      try {
        const res = await developmentApi.gitDiscard(workspaceId, projectId, {
          paths,
          includeUntracked,
          approvalId,
        });
        if (isApprovalRequired(res)) {
          registerApprovalRetry(res.approval, (id) => handleDiscard(paths, includeUntracked, id));
          return;
        }
        setNotice(`Discarded working changes on ${res.discardedCount} path(s).`);
        await loadGitState();
        await loadApprovals();
      } catch (err) {
        setStatusError(errorText(err, "Git discard failed."));
      }
    },
    [workspaceId, projectId, registerApprovalRetry, loadGitState, loadApprovals]
  );

  const handleRestoreCheckpoint = React.useCallback(
    async (checkpointId: string, approvalId?: string) => {
      if (!workspaceId || !projectId) return;
      if (
        !approvalId &&
        hasDirtyTabsRef.current &&
        typeof window !== "undefined" &&
        !window.confirm(
          "You have unsaved editor changes that are not included in checkpoints. Discard unsaved edits and restore checkpoint?"
        )
      ) {
        return;
      }
      try {
        const res = await developmentApi.restoreCheckpoint(workspaceId, projectId, checkpointId, {
          createSafetyCheckpoint: true,
          approvalId,
        });
        if (isApprovalRequired(res)) {
          registerApprovalRetry(res.approval, (id) => handleRestoreCheckpoint(checkpointId, id));
          return;
        }
        setNotice(
          `Checkpoint restored cleanly${
            res.safetyCheckpoint ? ` (safety backup: ${res.safetyCheckpoint.label})` : ""
          }.`
        );
        if (editorScopeKey) {
          disposeMonacoScopeModels(editorScopeKey);
        }
        setOpenTabs([]);
        setActiveTabPath(null);
        setCompareResult(null);
        await loadDirectory(".");
        await loadGitState();
        await loadApprovals();
      } catch (err) {
        setStatusError(errorText(err, "Checkpoint restoration failed."));
      }
    },
    [
      workspaceId,
      projectId,
      editorScopeKey,
      registerApprovalRetry,
      loadDirectory,
      loadGitState,
      loadApprovals,
    ]
  );

  const handleApprovalDecision = React.useCallback(
    async (approvalId: string, decision: "approve" | "deny") => {
      if (!workspaceId || !projectId) return;
      try {
        const res = await developmentApi.decideApproval(workspaceId, projectId, approvalId, {
          decision,
        });
        setApprovals((prev) => prev.map((a) => (a.id === approvalId ? res.approval : a)));
        if (decision === "approve") {
          const retryFn = retryActionsRef.current.get(approvalId);
          if (retryFn) {
            await retryFn(approvalId);
            retryActionsRef.current.delete(approvalId);
            setRetryReadyIds(new Set(retryActionsRef.current.keys()));
          }
        } else {
          retryActionsRef.current.delete(approvalId);
          setRetryReadyIds(new Set(retryActionsRef.current.keys()));
          setNotice("Approval request denied.");
        }
        await loadApprovals();
      } catch (err) {
        setStatusError(errorText(err, "Approval decision failed."));
        await loadApprovals();
      }
    },
    [workspaceId, projectId, loadApprovals]
  );

  // Terminal handlers
  const appendTerminalOutput = React.useCallback((chunk: string) => {
    const handle = terminalHandleRef.current;
    if (handle) {
      handle.write(chunk);
      return;
    }
    pendingOutputRef.current += chunk;
  }, []);

  const handleTerminalReady = React.useCallback((handle: XtermTerminalHandle | null) => {
    terminalHandleRef.current = handle;
    if (handle && pendingOutputRef.current) {
      handle.write(pendingOutputRef.current);
      pendingOutputRef.current = "";
    }
  }, []);

  const startTerminal = React.useCallback(async () => {
    if (!workspaceId || !projectId || !status) return;
    const targetWsId = workspaceId;
    const targetProjId = projectId;
    setTerminalState("starting");
    setTerminalError(null);
    pendingOutputRef.current = "";
    terminalHandleRef.current?.clear();
    closeTerminalSocket();
    const prior = sessionOwnerRef.current;
    if (prior) {
      sessionOwnerRef.current = null;
      void developmentApi
        .closeTerminal(prior.workspaceId, prior.projectId, prior.sessionId)
        .catch(() => undefined);
    }

    try {
      const dims = terminalHandleRef.current?.fit();
      const cols = Math.max(20, Math.min(dims?.cols ?? 100, 400));
      const rows = Math.max(5, Math.min(dims?.rows ?? 24, 160));
      const session = await developmentApi.createTerminal(targetWsId, targetProjId, {
        shellType,
        cols,
        rows,
      });
      if (
        activeScopeRef.current.workspaceId !== targetWsId ||
        activeScopeRef.current.projectId !== targetProjId
      ) {
        void developmentApi
          .closeTerminal(targetWsId, targetProjId, session.sessionId)
          .catch(() => undefined);
        return;
      }
      sessionOwnerRef.current = {
        workspaceId: targetWsId,
        projectId: targetProjId,
        sessionId: session.sessionId,
      };
      setTerminalSessionId(session.sessionId);

      const ticket = await developmentApi.issueWsTicket(targetWsId, targetProjId);
      if (
        activeScopeRef.current.workspaceId !== targetWsId ||
        activeScopeRef.current.projectId !== targetProjId ||
        sessionOwnerRef.current?.sessionId !== session.sessionId
      ) {
        return;
      }
      const ws = new WebSocket(resolveDevelopmentWsUrl(ticket.wsPath, ticket.ticket));
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        setTerminalState("connected");
        const nextDims = terminalHandleRef.current?.fit();
        if (nextDims && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "pty_resize",
              sessionId: session.sessionId,
              cols: Math.max(20, Math.min(nextDims.cols, 400)),
              rows: Math.max(5, Math.min(nextDims.rows, 160)),
            })
          );
        }
        terminalHandleRef.current?.focus();
      };
      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        setTerminalState("error");
        setTerminalError("Terminal WebSocket connection failed.");
      };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        setTerminalState((prev) => (prev === "exited" || prev === "error" ? prev : "idle"));
      };
      ws.onmessage = (message: MessageEvent<string>) => {
        if (wsRef.current !== ws) return;
        let event: { type?: string; data?: string; message?: string };
        try {
          event = JSON.parse(message.data) as typeof event;
        } catch {
          return;
        }
        if (event.type === "pty_output" && typeof event.data === "string") {
          appendTerminalOutput(event.data);
          return;
        }
        if (event.type === "pty_exit") {
          sessionOwnerRef.current = null;
          setTerminalSessionId(null);
          setTerminalState("exited");
          appendTerminalOutput("\r\n[process exited]\r\n");
          return;
        }
        if (event.type === "error") {
          setTerminalError(event.message ?? "Terminal error.");
        }
      };
    } catch (err) {
      if (
        activeScopeRef.current.workspaceId === targetWsId &&
        activeScopeRef.current.projectId === targetProjId
      ) {
        setTerminalState("error");
        setTerminalError(errorText(err, "Failed to start the interactive terminal."));
      }
    }
  }, [workspaceId, projectId, status, shellType, closeTerminalSocket, appendTerminalOutput]);

  const stopTerminal = React.useCallback(async () => {
    const owner = sessionOwnerRef.current;
    const fallbackSessionId = terminalSessionId;
    sessionOwnerRef.current = null;
    closeTerminalSocket();
    setTerminalSessionId(null);
    setTerminalState("idle");
    if (owner) {
      await developmentApi
        .closeTerminal(owner.workspaceId, owner.projectId, owner.sessionId)
        .catch(() => undefined);
    } else if (fallbackSessionId && workspaceId && projectId) {
      await developmentApi
        .closeTerminal(workspaceId, projectId, fallbackSessionId)
        .catch(() => undefined);
    }
  }, [terminalSessionId, workspaceId, projectId, closeTerminalSocket]);

  React.useEffect(() => {
    return () => {
      const owner = sessionOwnerRef.current;
      sessionOwnerRef.current = null;
      closeTerminalSocket();
      if (owner) {
        void developmentApi
          .closeTerminal(owner.workspaceId, owner.projectId, owner.sessionId)
          .catch(() => undefined);
      }
    };
  }, [closeTerminalSocket]);

  const sendTerminalInput = React.useCallback(
    (data: string) => {
      const ws = wsRef.current;
      const sessionId = terminalSessionId;
      if (!ws || !sessionId || ws.readyState !== WebSocket.OPEN) return;
      pendingInputRef.current += data;
      if (inputFlushTimerRef.current) return;
      inputFlushTimerRef.current = setTimeout(() => {
        inputFlushTimerRef.current = null;
        const buffered = pendingInputRef.current;
        pendingInputRef.current = "";
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN || !buffered) return;
        if (terminalSessionIdRef.current !== sessionId) return;
        activeWs.send(JSON.stringify({ type: "pty_input", sessionId, data: buffered }));
      }, 16);
    },
    [terminalSessionId]
  );

  const sendTerminalResize = React.useCallback(
    (cols: number, rows: number) => {
      const ws = wsRef.current;
      const sessionId = terminalSessionId;
      if (!ws || !sessionId || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: "pty_resize",
          sessionId,
          cols: Math.max(20, Math.min(cols, 400)),
          rows: Math.max(5, Math.min(rows, 160)),
        })
      );
    },
    [terminalSessionId]
  );

  const renderDirectory = (dirPath: string, depth: number): React.ReactNode => {
    const entries = directories[dirPath];
    if (!entries) return null;
    return entries.map((entry) => {
      const gitMarker = gitFileMap.get(entry.relativePath);
      return (
        <React.Fragment key={entry.relativePath}>
          <div style={{ paddingLeft: depth * 12 }} className="flex items-center gap-1 pr-1">
            {entry.kind === "directory" ? (
              <button
                type="button"
                aria-label={`Toggle directory ${entry.name}`}
                aria-expanded={expanded.has(entry.relativePath)}
                onClick={() => void toggleDirectory(entry.relativePath)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-[var(--nexus-text)] hover:bg-[var(--nexus-surface-2)]"
              >
                <span aria-hidden="true" className="text-[var(--nexus-muted-text)]">
                  {expanded.has(entry.relativePath) ? "▾" : "▸"}
                </span>
                <span className="truncate">{entry.name}</span>
              </button>
            ) : (
              <button
                type="button"
                aria-label={`Open file ${entry.name}`}
                onClick={() => void openProjectFile(entry.relativePath)}
                className={`flex min-w-0 flex-1 items-center justify-between gap-1 rounded px-1.5 py-1 text-left text-xs hover:bg-[var(--nexus-surface-2)] ${
                  activeTabPath === entry.relativePath
                    ? "text-[var(--nexus-development)]"
                    : "text-[var(--nexus-text)]"
                }`}
              >
                <span className="truncate">• {entry.name}</span>
                {gitMarker && (
                  <span className="shrink-0 font-mono text-[10px] text-amber-400">{gitMarker}</span>
                )}
              </button>
            )}
            <button
              type="button"
              aria-label={`Rename ${entry.relativePath}`}
              onClick={() => {
                setRenameTarget(entry.relativePath);
                setRenameDestInput(entry.relativePath);
              }}
              className="rounded px-1 text-[10px] text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-2)]"
              title="Rename / Move"
            >
              ✎
            </button>
            <button
              type="button"
              aria-label={`Delete ${entry.relativePath}`}
              onClick={() =>
                void executeDeletePath(entry.relativePath, entry.kind === "directory")
              }
              className="rounded px-1 text-[10px] text-[var(--nexus-error)] hover:bg-[var(--nexus-surface-2)]"
              title="Delete (T2 approval)"
            >
              ×
            </button>
          </div>
          {entry.kind === "directory" &&
            expanded.has(entry.relativePath) &&
            renderDirectory(entry.relativePath, depth + 1)}
        </React.Fragment>
      );
    });
  };

  if (!activeWorkspace || !activeProject) {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <Card className="p-6 sm:p-8">
          <h1 className="text-2xl font-semibold tracking-tight">Development Studio</h1>
          <p className="mt-2 text-sm text-[var(--nexus-muted-text)]">
            Select a workspace and a project on the Home dashboard to open the workstation
            development plane.
          </p>
        </Card>
      </div>
    );
  }

  const activeDirty =
    activeTab !== null && activeTab.content !== activeTab.originalContent;

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      {/* Studio Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Development Studio</h1>
          <p className="mt-0.5 text-sm text-[var(--nexus-muted-text)]">
            Monaco IDE, hardened Git &amp; non-destructive checkpoints, T2 approvals, and workstation PTY.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <TheThread
            status={status?.isConnected ? "active" : "idle"}
            label={status?.isConnected ? "Companion connected" : "Companion offline"}
          />
          {projects.length > 0 && (
            <select
              aria-label="Active Project"
              value={projectId ?? ""}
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
          <Button variant="secondary" size="sm" onClick={() => void refreshStatus()}>
            Refresh
          </Button>
        </div>
      </div>

      {statusError && (
        <div
          role="alert"
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/50 bg-[var(--nexus-error)]/10 px-4 py-2.5 text-sm text-[var(--nexus-error)]"
        >
          {statusError}
        </div>
      )}

      {notice && (
        <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 py-2.5 text-sm text-[var(--nexus-text)]">
          {notice}
        </div>
      )}

      {isViewer ? (
        <Card className="p-6">
          <Badge tone="neutral">Read-Only Viewer Role</Badge>
          <h2 className="mt-3 text-lg font-semibold">Development Studio Requires Member Access</h2>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Workstation access in Development Studio — including file browsing, Git, checkpoints,
            approvals, command execution, and interactive terminals — requires a Member or higher role.
          </p>
        </Card>
      ) : (
        <>
          <Card className="flex flex-wrap items-center gap-3 p-3.5 text-xs">
            <span className="font-medium text-[var(--nexus-text)]">Workstation binding</span>
            {statusLoading ? (
              <span className="text-[var(--nexus-muted-text)]">Checking…</span>
            ) : status ? (
              <>
                <Badge tone={status.isConnected ? "success" : "warning"}>
                  {status.isConnected ? "Connected" : "Offline"}
                </Badge>
                <span className="min-w-0 break-all text-[var(--nexus-muted-text)]">
                  {status.deviceName} · {status.executionMode} · {status.displayRootLabel}
                </span>
              </>
            ) : (
              <span className="text-[var(--nexus-muted-text)]">
                No active project-local Companion binding for this project.
              </span>
            )}
          </Card>

          <div className="grid min-w-0 gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
            {/* Activity Rail + Explorer / Search / Git Sidebar */}
            <Card className="flex min-w-0 flex-col p-3 lg:min-h-[540px]">
              <div className="mb-3 flex gap-1 border-b border-[var(--nexus-border)] pb-2 text-xs">
                {(
                  [
                    { id: "files", label: "Explorer" },
                    { id: "search", label: "Search" },
                    { id: "git", label: "Git & Checkpoints" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActivityTab(item.id)}
                    className={`rounded px-2 py-1 font-medium transition ${
                      activityTab === item.id
                        ? "bg-[var(--nexus-surface-2)] text-[var(--nexus-development)]"
                        : "text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {activityTab === "files" && (
                <div className="flex min-h-0 flex-1 flex-col gap-2">
                  <div className="flex items-center justify-between gap-1">
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-[var(--nexus-muted-text)]">
                      Files
                    </h2>
                    {status?.isConnected && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void loadDirectory(".")}
                        aria-label="Refresh explorer"
                      >
                        Reload
                      </Button>
                    )}
                  </div>

                  {status?.isConnected && (
                    <div className="flex gap-1">
                      <select
                        aria-label="New item kind"
                        value={newPathKind}
                        onChange={(e) => setNewPathKind(e.target.value as "file" | "directory")}
                        className="h-8 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-1.5 text-xs"
                      >
                        <option value="file">File</option>
                        <option value="directory">Dir</option>
                      </select>
                      <Input
                        aria-label="New file or folder path"
                        value={newPathInput}
                        onChange={(e) => setNewPathInput(e.target.value)}
                        placeholder="src/new.ts"
                        className="h-8 min-w-0 flex-1 text-xs"
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!newPathInput.trim()}
                        onClick={() => void handleCreatePath()}
                      >
                        +
                      </Button>
                    </div>
                  )}

                  {renameTarget && (
                    <div className="space-y-1.5 rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-2 text-xs">
                      <div className="truncate font-mono text-[10px]">Rename {renameTarget}</div>
                      <Input
                        aria-label="New path destination"
                        value={renameDestInput}
                        onChange={(e) => setRenameDestInput(e.target.value)}
                        className="h-8 text-xs"
                      />
                      <div className="flex gap-1">
                        <Button size="sm" onClick={() => void handleRenamePath()}>
                          Move
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setRenameTarget(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}

                  {treeError && (
                    <p role="alert" className="text-xs text-[var(--nexus-error)]">
                      {treeError}
                    </p>
                  )}

                  {!status?.isConnected ? (
                    <p className="text-xs text-[var(--nexus-muted-text)]">
                      The Companion workstation is offline.
                    </p>
                  ) : treeLoading && !directories["."] ? (
                    <p className="text-xs text-[var(--nexus-muted-text)]">Loading project files…</p>
                  ) : (directories["."]?.length ?? 0) === 0 ? (
                    <p className="text-xs text-[var(--nexus-muted-text)]">
                      The granted project folder is empty.
                    </p>
                  ) : (
                    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="development-tree">
                      {renderDirectory(".", 0)}
                    </div>
                  )}
                </div>
              )}

              {activityTab === "search" && (
                <div className="flex min-h-0 flex-1 flex-col gap-2 text-xs">
                  <div className="flex gap-1.5">
                    <Input
                      aria-label="Search files"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Find in project…"
                      className="h-8 min-w-0 flex-1 text-xs"
                    />
                    <Button
                      size="sm"
                      disabled={searchLoading || !searchQuery.trim() || !status?.isConnected}
                      onClick={() => void handleSearch()}
                    >
                      Go
                    </Button>
                  </div>
                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                    {searchMatches.map((m, idx) => (
                      <button
                        key={`${m.relativePath}:${m.lineNumber}:${idx}`}
                        type="button"
                        onClick={() => void openProjectFile(m.relativePath)}
                        className="block w-full rounded px-1.5 py-1 text-left hover:bg-[var(--nexus-surface-2)]"
                      >
                        <div className="truncate font-mono text-[11px] text-[var(--nexus-development)]">
                          {m.relativePath}:{m.lineNumber}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--nexus-muted-text)]">
                          {m.lineText}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {activityTab === "git" && (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <GitCheckpointsPanel
                    connected={Boolean(status?.isConnected)}
                    loading={gitLoading}
                    status={gitStatus}
                    branches={gitBranches}
                    logEntries={gitLog}
                    checkpoints={checkpoints}
                    compareResult={compareResult}
                    onRefresh={() => void loadGitState()}
                    onOpenDiff={async (diffPath, mode, commitSha) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const diff = await developmentApi.gitDiff(
                          workspaceId,
                          projectId,
                          diffPath,
                          mode,
                          commitSha
                        );
                        setActiveDiff(diff);
                      } catch (err) {
                        setFileError(errorText(err, "Failed to load diff."));
                      }
                    }}
                    onStage={async (paths, all) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        await developmentApi.gitStage(workspaceId, projectId, {
                          paths,
                          all: Boolean(all),
                        });
                        await loadGitState();
                      } catch (err) {
                        setStatusError(errorText(err, "Failed to stage paths."));
                      }
                    }}
                    onUnstage={async (paths, all) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        await developmentApi.gitUnstage(workspaceId, projectId, {
                          paths,
                          all: Boolean(all),
                        });
                        await loadGitState();
                      } catch (err) {
                        setStatusError(errorText(err, "Failed to unstage paths."));
                      }
                    }}
                    onCommit={async (message) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const res = await developmentApi.gitCommit(workspaceId, projectId, {
                          message,
                        });
                        setNotice(`Committed ${res.sha.slice(0, 7)} on ${res.branch}.`);
                        await loadGitState();
                      } catch (err) {
                        setStatusError(errorText(err, "Git commit failed."));
                      }
                    }}
                    onSwitchBranch={async (branch, create) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const res = await developmentApi.gitSwitch(workspaceId, projectId, {
                          branch,
                          create,
                        });
                        setNotice(`Switched to branch ${res.branch}.`);
                        await loadDirectory(".");
                        await loadGitState();
                      } catch (err) {
                        setStatusError(errorText(err, "Branch switch rejected."));
                      }
                    }}
                    onDiscard={(paths, includeUntracked) => handleDiscard(paths, includeUntracked)}
                    onCreateCheckpoint={async (label, note) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const res = await developmentApi.createCheckpoint(workspaceId, projectId, {
                          label,
                          note,
                        });
                        setNotice(`Saved checkpoint '${res.checkpoint.label}'.`);
                        await loadGitState();
                      } catch (err) {
                        setStatusError(errorText(err, "Failed to create checkpoint."));
                      }
                    }}
                    onCompareCheckpoint={async (checkpointId) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const res = await developmentApi.compareCheckpoint(
                          workspaceId,
                          projectId,
                          checkpointId
                        );
                        setCompareResult(res);
                      } catch (err) {
                        setStatusError(errorText(err, "Failed to compare checkpoint."));
                      }
                    }}
                    onRestoreCheckpoint={(checkpointId) => handleRestoreCheckpoint(checkpointId)}
                  />
                </div>
              )}
            </Card>

            {/* Right Main Column: Monaco Multi-Tab Editor + Bottom Collapsible Workbench */}
            <div className="min-w-0 space-y-4">
              <Card className="min-w-0 p-4">
                {/* Multi-File Tabs */}
                {openTabs.length > 0 && !activeDiff && (
                  <div
                    role="tablist"
                    aria-label="Open editor tabs"
                    className="mb-3 flex flex-wrap gap-1 border-b border-[var(--nexus-border)] pb-2"
                  >
                    {openTabs.map((tab) => {
                      const dirty = tab.content !== tab.originalContent;
                      const isActive = tab.relativePath === activeTabPath;
                      const hasConflict = tab.conflictDiskContent !== null;
                      return (
                        <div
                          key={tab.relativePath}
                          className={`flex items-center gap-1.5 rounded-[var(--nexus-radius-md)] border px-2.5 py-1 text-xs ${
                            isActive
                              ? "border-[var(--nexus-development)] bg-[var(--nexus-surface-2)] text-[var(--nexus-text)]"
                              : "border-[var(--nexus-border)] text-[var(--nexus-muted-text)]"
                          }`}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            onClick={() => {
                              setActiveDiff(null);
                              setActiveTabPath(tab.relativePath);
                            }}
                            className="max-w-[180px] truncate font-mono"
                          >
                            {tab.relativePath.split("/").pop()}
                            {dirty ? " •" : ""}
                            {hasConflict ? " !" : ""}
                          </button>
                          <button
                            type="button"
                            aria-label={`Close tab ${tab.relativePath}`}
                            onClick={() => closeTab(tab.relativePath)}
                            className="text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {pendingClosePath && (
                  <div
                    role="alert"
                    className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
                  >
                    <span>
                      Close <span className="font-mono">{pendingClosePath}</span> with unsaved changes?
                    </span>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => closeTab(pendingClosePath, true)}>
                        Discard & Close
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setPendingClosePath(null)}
                      >
                        Keep Open
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-semibold">
                      {activeDiff
                        ? `Diff: ${activeDiff.relativePath} (${activeDiff.originalLabel} vs ${activeDiff.modifiedLabel})`
                        : activeTab
                          ? activeTab.relativePath
                          : "Editor"}
                    </h2>
                    {activeTab && !activeDiff && (
                      <p
                        className="break-all font-mono text-[11px] text-[var(--nexus-muted-text)]"
                        data-testid="development-file-meta"
                      >
                        {activeTab.stat ? `${activeTab.stat.byteSize} bytes` : "loaded"} ·{" "}
                        {detectMonacoLanguage(activeTab.relativePath)} · Ln {activeTab.cursorLine}, Col{" "}
                        {activeTab.cursorColumn} · sha256:{activeTab.sha256.slice(0, 12)}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {activeDiff && (
                      <Button variant="secondary" size="sm" onClick={() => setActiveDiff(null)}>
                        Close Diff
                      </Button>
                    )}
                    {activeTab && !activeDiff && !activeTab.uneditableReason && (
                      <>
                        {activeDirty && <Badge tone="warning">Unsaved changes</Badge>}
                        <Button
                          size="sm"
                          disabled={saving || !activeDirty}
                          onClick={() => void saveTab(activeTab.relativePath)}
                        >
                          {saving ? "Saving…" : "Save"}
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {fileError && (
                  <p role="alert" className="pb-2 text-xs text-[var(--nexus-error)]">
                    {fileError}
                  </p>
                )}

                {activeDiff ? (
                  activeDiff.isBinary ? (
                    <p className="text-xs text-[var(--nexus-muted-text)]">
                      Binary file diff cannot be displayed in the text viewer.
                    </p>
                  ) : (
                    <LazyMonacoDiffViewer
                      path={activeDiff.relativePath}
                      original={activeDiff.originalContent}
                      modified={activeDiff.modifiedContent}
                      theme={themeMode}
                    />
                  )
                ) : !activeTab ? (
                  <p className="text-xs text-[var(--nexus-muted-text)]">
                    {fileLoading
                      ? "Loading file…"
                      : "Select a file from Explorer, Search, or Git Changes to inspect and edit in Monaco."}
                  </p>
                ) : activeTab.uneditableReason ? (
                  <div className="rounded border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-4 text-xs">
                    <Badge tone="warning">Read-Only Guard</Badge>
                    <p className="mt-2 text-[var(--nexus-text)]">{activeTab.uneditableReason}</p>
                  </div>
                ) : activeTab.conflictDiskContent !== null && activeTab.conflictDiskSha256 ? (
                  <div className="space-y-3" data-testid="file-conflict-resolver">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-3 py-2 text-xs">
                      <span>Left: Current Disk Version · Right: Your Unsaved Buffer</span>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          onClick={() =>
                            void saveTab(activeTab.relativePath, activeTab.conflictDiskSha256!)
                          }
                        >
                          Keep Mine & Overwrite
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            disposeMonacoModel(editorScopeKey, activeTab.relativePath);
                            setOpenTabs((prev) =>
                              prev.map((t) =>
                                t.relativePath === activeTab.relativePath
                                  ? {
                                      ...t,
                                      content: activeTab.conflictDiskContent!,
                                      originalContent: activeTab.conflictDiskContent!,
                                      sha256: activeTab.conflictDiskSha256!,
                                      conflictDiskContent: null,
                                      conflictDiskSha256: null,
                                    }
                                  : t
                              )
                            );
                            setFileError(null);
                            setNotice("Reloaded latest file version from disk.");
                          }}
                        >
                          Reload Disk Version
                        </Button>
                      </div>
                    </div>
                    <LazyMonacoDiffViewer
                      path={activeTab.relativePath}
                      original={activeTab.conflictDiskContent}
                      modified={activeTab.content}
                      theme={themeMode}
                    />
                  </div>
                ) : (
                  <>
                    <LazyMonacoCodeEditor
                      scopeKey={editorScopeKey}
                      path={activeTab.relativePath}
                      value={activeTab.content}
                      theme={themeMode}
                      onChange={(nextVal) =>
                        setOpenTabs((prev) =>
                          prev.map((t) =>
                            t.relativePath === activeTab.relativePath
                              ? { ...t, content: nextVal }
                              : t
                          )
                        )
                      }
                      onSave={() => {
                        if (activeTab.content !== activeTab.originalContent) {
                          void saveTab(activeTab.relativePath);
                        }
                      }}
                      onCursorChange={(cursorLine, cursorColumn) =>
                        setOpenTabs((prev) =>
                          prev.map((t) =>
                            t.relativePath === activeTab.relativePath
                              ? { ...t, cursorLine, cursorColumn }
                              : t
                          )
                        )
                      }
                    />

                    <div className="mt-3 grid min-w-0 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                      <Input
                        aria-label="Patch find text"
                        value={patchFind}
                        onChange={(e) => setPatchFind(e.target.value)}
                        placeholder="Exact text to replace"
                        className="min-w-0 font-mono text-xs"
                      />
                      <Input
                        aria-label="Patch replacement text"
                        value={patchReplace}
                        onChange={(e) => setPatchReplace(e.target.value)}
                        placeholder="Replacement text"
                        className="min-w-0 font-mono text-xs"
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!patchFind || saving}
                        onClick={() => void applyPatch()}
                      >
                        Apply Patch
                      </Button>
                    </div>
                  </>
                )}
              </Card>

              {/* Collapsible Bottom Workbench Dock: Terminal | Run Command | Approvals */}
              <Card className="min-w-0 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nexus-border)] pb-2 text-xs">
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setBottomTab("terminal")}
                      className={`rounded px-2.5 py-1 font-medium ${
                        bottomTab === "terminal"
                          ? "bg-[var(--nexus-surface-2)] text-[var(--nexus-development)]"
                          : "text-[var(--nexus-muted-text)]"
                      }`}
                    >
                      Terminal
                    </button>
                    <button
                      type="button"
                      onClick={() => setBottomTab("exec")}
                      className={`rounded px-2.5 py-1 font-medium ${
                        bottomTab === "exec"
                          ? "bg-[var(--nexus-surface-2)] text-[var(--nexus-development)]"
                          : "text-[var(--nexus-muted-text)]"
                      }`}
                    >
                      Run Command
                    </button>
                    <button
                      type="button"
                      onClick={() => setBottomTab("approvals")}
                      className={`rounded px-2.5 py-1 font-medium ${
                        bottomTab === "approvals"
                          ? "bg-[var(--nexus-surface-2)] text-[var(--nexus-development)]"
                          : "text-[var(--nexus-muted-text)]"
                      }`}
                    >
                      Approvals ({pendingApprovalsCount})
                    </button>
                  </div>
                  <Badge tone="development">shell: false · T0–T3 policy</Badge>
                </div>

                <div
                  className={bottomTab === "terminal" ? "space-y-3" : "hidden"}
                  aria-hidden={bottomTab !== "terminal"}
                >
                  <div className="space-y-3">
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <select
                          aria-label="Terminal shell"
                          value={shellType}
                          disabled={terminalState === "connected" || terminalState === "starting"}
                          onChange={(e) => setShellType(e.target.value as "powershell" | "wsl2_bash")}
                          className="h-8 max-w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs text-[var(--nexus-text)]"
                        >
                          <option
                            value="powershell"
                            disabled={status?.executionMode === "wsl2_ubuntu_2404"}
                          >
                            PowerShell (Windows)
                          </option>
                          <option
                            value="wsl2_bash"
                            disabled={status?.executionMode !== "wsl2_ubuntu_2404"}
                          >
                            WSL2 Bash (Ubuntu 24.04)
                          </option>
                        </select>
                        <Badge
                          tone={
                            terminalState === "connected"
                              ? "success"
                              : terminalState === "error"
                                ? "error"
                                : terminalState === "exited"
                                  ? "warning"
                                  : "neutral"
                          }
                        >
                          {terminalState}
                        </Badge>
                        {terminalState === "idle" ||
                        terminalState === "exited" ||
                        terminalState === "error" ? (
                          <Button
                            size="sm"
                            disabled={!status?.canOpenTerminal || !status?.isConnected}
                            onClick={() => void startTerminal()}
                          >
                            Start Terminal
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void stopTerminal()}
                          >
                            Stop Terminal
                          </Button>
                        )}
                      </div>
                    </div>

                    {terminalError && (
                      <p role="alert" className="text-xs text-[var(--nexus-error)]">
                        {terminalError}
                      </p>
                    )}

                    <div data-testid="development-terminal-output" className="min-w-0">
                      <LazyXtermTerminal
                        active={terminalState === "connected"}
                        onData={sendTerminalInput}
                        onResize={sendTerminalResize}
                        onReady={handleTerminalReady}
                      />
                    </div>
                  </div>
                </div>

                {bottomTab === "exec" && (
                  <div className="space-y-3">
                    {execError && (
                      <p role="alert" className="text-xs text-[var(--nexus-error)]">
                        {execError}
                      </p>
                    )}
                    <div className="grid min-w-0 gap-2 sm:grid-cols-[180px_minmax(0,1fr)_140px_auto]">
                      <select
                        aria-label="Executable"
                        value={execExecutable}
                        onChange={(e) => setExecExecutable(e.target.value)}
                        className="h-9 min-w-0 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 text-xs text-[var(--nexus-text)]"
                      >
                        {ALLOWLISTED_EXECUTABLES.map((exe) => (
                          <option key={exe} value={exe}>
                            {exe}
                          </option>
                        ))}
                      </select>
                      <label className="sr-only" htmlFor="development-exec-args">
                        Arguments (one per line)
                      </label>
                      <textarea
                        id="development-exec-args"
                        aria-label="Arguments (one per line)"
                        value={execArgs}
                        onChange={(e) => setExecArgs(e.target.value)}
                        placeholder={"status\n--short\n(one argument per line)"}
                        spellCheck={false}
                        className="min-h-9 w-full resize-y rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 py-2 font-mono text-xs text-[var(--nexus-text)]"
                      />
                      <Input
                        aria-label="Working directory (project relative)"
                        value={execWorkingDir}
                        onChange={(e) => setExecWorkingDir(e.target.value)}
                        placeholder="."
                        className="min-w-0 font-mono text-xs"
                      />
                      <Button
                        size="sm"
                        disabled={execRunning || !status?.canExecute}
                        onClick={() => void runCommand()}
                      >
                        {execRunning ? "Running…" : "Run"}
                      </Button>
                    </div>
                    {execResult && (
                      <pre
                        data-testid="development-exec-output"
                        className="max-h-56 overflow-auto rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 font-mono text-[11px] text-[var(--nexus-text)]"
                      >
                        {`exit=${execResult.exitCode ?? "null"} status=${execResult.status} duration=${execResult.durationMs}ms\n${
                          execResult.stdout || ""
                        }${execResult.stderr ? `\n[stderr]\n${execResult.stderr}` : ""}`}
                      </pre>
                    )}
                  </div>
                )}

                {bottomTab === "approvals" && (
                  <ApprovalPanel
                    approvals={approvals}
                    retryReadyIds={retryReadyIds}
                    onDecide={handleApprovalDecision}
                    onExecuteApproved={async (approval) => {
                      if (!workspaceId || !projectId) return;
                      try {
                        const retryFn = retryActionsRef.current.get(approval.id);
                        if (retryFn) {
                          await retryFn(approval.id);
                          retryActionsRef.current.delete(approval.id);
                          setRetryReadyIds(new Set(retryActionsRef.current.keys()));
                        } else {
                          const res = await developmentApi.executeApproved(
                            workspaceId,
                            projectId,
                            approval.id
                          );
                          setNotice(res.message);
                          if (approval.actionKind === "git_checkpoint_restore" && editorScopeKey) {
                            disposeMonacoScopeModels(editorScopeKey);
                            setOpenTabs([]);
                            setActiveTabPath(null);
                            setCompareResult(null);
                          }
                          await loadDirectory(".");
                          await loadGitState();
                        }
                      } catch (err) {
                        setStatusError(errorText(err, "Failed to execute approved action."));
                      } finally {
                        await loadApprovals();
                      }
                    }}
                  />
                )}
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
