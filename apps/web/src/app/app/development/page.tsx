"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import type {
  DevelopmentExecRequestDto,
  DevelopmentExecResultDto,
  DevelopmentFileEntryDto,
  DevelopmentFileStatDto,
  DevelopmentStudioStatusDto,
} from "@nexus/shared-types";
import { Badge, Button, Card, Input, TheThread } from "@nexus/ui";
import { useWorkspace } from "@/components/workspace-context";
import type { XtermTerminalHandle } from "@/components/development/xterm-terminal";
import { ApiClientError } from "@/lib/api";
import { companionApi } from "@/lib/companion-api";
import { developmentApi } from "@/lib/development-api";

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

function resolveDevelopmentWsUrl(wsPath: string, ticket: string): string {
  const configured = process.env.NEXT_PUBLIC_API_WS_ORIGIN?.trim();
  if (configured) {
    return `${configured.replace(/\/+$/, "")}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host =
    window.location.port === "3000"
      ? `${window.location.hostname}:4000`
      : window.location.host;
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

interface OpenFileState {
  relativePath: string;
  content: string;
  originalContent: string;
  sha256: string;
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return fallback;
}

export default function DevelopmentStudioPage() {
  const { activeWorkspace, projects, activeProject, selectProject } = useWorkspace();

  const [status, setStatus] = React.useState<DevelopmentStudioStatusDto | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const [directories, setDirectories] = React.useState<Record<string, DevelopmentFileEntryDto[]>>({});
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  const [treeLoading, setTreeLoading] = React.useState(false);
  const [treeError, setTreeError] = React.useState<string | null>(null);

  const [openFile, setOpenFile] = React.useState<OpenFileState | null>(null);
  const [openFileStat, setOpenFileStat] = React.useState<DevelopmentFileStatDto | null>(null);
  const [fileLoading, setFileLoading] = React.useState(false);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const [patchFind, setPatchFind] = React.useState("");
  const [patchReplace, setPatchReplace] = React.useState("");

  const [execExecutable, setExecExecutable] = React.useState<string>("git");
  const [execArgs, setExecArgs] = React.useState<string>("status\n--short");
  const [execWorkingDir, setExecWorkingDir] = React.useState<string>(".");
  const [execRunning, setExecRunning] = React.useState(false);
  const [execResult, setExecResult] = React.useState<DevelopmentExecResultDto | null>(null);
  const [execError, setExecError] = React.useState<string | null>(null);

  const [shellType, setShellType] = React.useState<"powershell" | "wsl2_bash">("powershell");
  const [terminalSessionId, setTerminalSessionId] = React.useState<string | null>(null);
  const [terminalState, setTerminalState] = React.useState<
    "idle" | "starting" | "connected" | "exited" | "error"
  >("idle");
  const [terminalError, setTerminalError] = React.useState<string | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const terminalHandleRef = React.useRef<XtermTerminalHandle | null>(null);
  const pendingOutputRef = React.useRef<string>("");
  /**
   * Keystrokes are buffered for a microtask window and flushed as a single ordered
   * write. The PTY is a byte stream, so batching consecutive keys is equivalent to
   * writing them one by one while avoiding one API round trip per character.
   */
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
  const activeScopeRef = React.useRef<{ workspaceId: string | null; projectId: string | null }>({
    workspaceId,
    projectId,
  });
  activeScopeRef.current = { workspaceId, projectId };
  const isViewer = activeWorkspace?.role === "viewer";

  React.useEffect(() => {
    terminalSessionIdRef.current = terminalSessionId;
  }, [terminalSessionId]);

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
    // Switching workspace or project must run BEFORE refresh effects so generation
    // counters advance first and stale terminal/file/exec state resets cleanly.
    statusGenRef.current += 1;
    treeGenRef.current += 1;
    fileGenRef.current += 1;
    execGenRef.current += 1;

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
    setOpenFile(null);
    setOpenFileStat(null);
    setFileLoading(false);
    setFileError(null);
    setPatchFind("");
    setPatchReplace("");
    setExecRunning(false);
    setExecResult(null);
    setExecError(null);
  }, [workspaceId, projectId, closeTerminalSocket]);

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
      if (!options?.silent) {
        setStatusLoading(true);
      }
      try {
        // Check local bindings (200 OK even when empty) before probing /status to avoid
        // noisy browser 404 console errors when viewing or polling an unbound project.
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
        // A missing project-local binding is an expected setup state, not a failure:
        // it is surfaced through the empty-state panel instead of an error banner.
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
  }, [refreshStatus, isViewer]);

  // The Companion tunnel can connect or drop at any time, so the workspace binding
  // snapshot is polled to keep the connection state honest without a manual refresh.
  React.useEffect(() => {
    if (isViewer) return;
    const timer = setInterval(() => {
      void refreshStatus({ silent: true });
    }, 10_000);
    return () => clearInterval(timer);
  }, [refreshStatus, isViewer]);

  const loadDirectory = React.useCallback(
    async (path: string) => {
      if (!workspaceId || !projectId) return;
      const gen = treeGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      setTreeLoading(true);
      setTreeError(null);
      try {
        const res = await developmentApi.listTree(reqWsId, reqProjId, path);
        if (
          gen !== treeGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setDirectories((prev) => ({ ...prev, [path]: res.entries }));
      } catch (err) {
        if (
          gen !== treeGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setTreeError(errorText(err, "Failed to list the project directory."));
      } finally {
        if (gen === treeGenRef.current) {
          setTreeLoading(false);
        }
      }
    },
    [workspaceId, projectId]
  );

  React.useEffect(() => {
    if (
      !status?.isConnected ||
      isViewer ||
      status.workspaceId !== workspaceId ||
      status.projectId !== projectId
    ) {
      return;
    }
    setDirectories({});
    setExpanded(new Set());
    void loadDirectory(".");
  }, [status?.isConnected, status?.workspaceId, status?.projectId, workspaceId, projectId, loadDirectory, isViewer]);

  const toggleDirectory = React.useCallback(
    async (path: string) => {
      const isOpen = expanded.has(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (isOpen) next.delete(path);
        else next.add(path);
        return next;
      });
      if (!isOpen && !directories[path]) {
        await loadDirectory(path);
      }
    },
    [expanded, directories, loadDirectory]
  );

  const openProjectFile = React.useCallback(
    async (relativePath: string) => {
      if (!workspaceId || !projectId) return;
      const gen = ++fileGenRef.current;
      const reqWsId = workspaceId;
      const reqProjId = projectId;
      setFileLoading(true);
      setFileError(null);
      setNotice(null);
      try {
        const [res, statRes] = await Promise.all([
          developmentApi.readFile(reqWsId, reqProjId, relativePath),
          developmentApi.statFile(reqWsId, reqProjId, relativePath).catch(() => null),
        ]);
        if (
          gen !== fileGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setOpenFile({
          relativePath: res.relativePath,
          content: res.content,
          originalContent: res.content,
          sha256: res.sha256,
        });
        setOpenFileStat(statRes);
      } catch (err) {
        if (
          gen !== fileGenRef.current ||
          activeScopeRef.current.workspaceId !== reqWsId ||
          activeScopeRef.current.projectId !== reqProjId
        ) {
          return;
        }
        setFileError(errorText(err, "Failed to read the project file."));
      } finally {
        if (gen === fileGenRef.current) {
          setFileLoading(false);
        }
      }
    },
    [workspaceId, projectId]
  );

  const saveProjectFile = React.useCallback(async () => {
    if (!workspaceId || !projectId || !openFile) return;
    setSaving(true);
    setFileError(null);
    setNotice(null);
    try {
      const res = await developmentApi.writeFile(workspaceId, projectId, {
        relativePath: openFile.relativePath,
        content: openFile.content,
        expectedSha256: openFile.sha256,
      });
      setOpenFile((prev) =>
        prev
          ? { ...prev, content: prev.content, originalContent: prev.content, sha256: res.sha256 }
          : prev
      );
      setNotice(`Saved ${res.relativePath} (${res.byteSize} bytes).`);
      await loadDirectory(".");
    } catch (err) {
      setFileError(errorText(err, "Failed to save the project file."));
    } finally {
      setSaving(false);
    }
  }, [workspaceId, projectId, openFile, loadDirectory]);

  const applyPatch = React.useCallback(async () => {
    if (!workspaceId || !projectId || !openFile) return;
    if (!patchFind) {
      setFileError("Enter the exact text to replace before applying a patch.");
      return;
    }
    setFileError(null);
    setNotice(null);
    try {
      const res = await developmentApi.patchFile(workspaceId, projectId, {
        relativePath: openFile.relativePath,
        hunks: [{ find: patchFind, replace: patchReplace }],
        expectedSha256: openFile.sha256,
      });
      const refreshed = await developmentApi.readFile(workspaceId, projectId, openFile.relativePath);
      setOpenFile({
        relativePath: refreshed.relativePath,
        content: refreshed.content,
        originalContent: refreshed.content,
        sha256: refreshed.sha256,
      });
      setPatchFind("");
      setPatchReplace("");
      setNotice(`Applied ${res.appliedHunks} patch hunk(s) to ${res.relativePath}.`);
    } catch (err) {
      setFileError(errorText(err, "Failed to apply the patch."));
    }
  }, [workspaceId, projectId, openFile, patchFind, patchReplace]);

  const runCommand = React.useCallback(async () => {
    if (!workspaceId || !projectId) return;
    const gen = ++execGenRef.current;
    const reqWsId = workspaceId;
    const reqProjId = projectId;
    setExecRunning(true);
    setExecError(null);
    setExecResult(null);
    try {
      const args = execArgs
        .split("\n")
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      const res = await developmentApi.exec(reqWsId, reqProjId, {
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
      } satisfies DevelopmentExecRequestDto);
      if (
        gen !== execGenRef.current ||
        activeScopeRef.current.workspaceId !== reqWsId ||
        activeScopeRef.current.projectId !== reqProjId
      ) {
        return;
      }
      setExecResult(res);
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
      if (gen === execGenRef.current) {
        setExecRunning(false);
      }
    }
  }, [workspaceId, projectId, execExecutable, execArgs, execWorkingDir]);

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
      void developmentApi.closeTerminal(prior.workspaceId, prior.projectId, prior.sessionId).catch(() => undefined);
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
        void developmentApi.closeTerminal(targetWsId, targetProjId, session.sessionId).catch(() => undefined);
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
      const url = resolveDevelopmentWsUrl(ticket.wsPath, ticket.ticket);

      const ws = new WebSocket(url);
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
        let event: { type?: string; data?: string; sessionId?: string; message?: string };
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
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
        if (!buffered) return;
        // The session may have been replaced while the buffer was pending; stale
        // keystrokes must never be replayed into a different shell.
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

  const renderDirectory = (path: string, depth: number): React.ReactNode => {
    const entries = directories[path];
    if (!entries) return null;
    return entries.map((entry) => (
      <React.Fragment key={entry.relativePath}>
        <div style={{ paddingLeft: depth * 14 }}>
          {entry.kind === "directory" ? (
            <button
              type="button"
              aria-label={`Toggle directory ${entry.name}`}
              aria-expanded={expanded.has(entry.relativePath)}
              onClick={() => void toggleDirectory(entry.relativePath)}
              className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-[var(--nexus-text)] hover:bg-[var(--nexus-surface-2)]"
            >
              <span aria-hidden="true" className="text-[var(--nexus-muted-text)]">
                {expanded.has(entry.relativePath) ? "▾" : "▸"}
              </span>
              <span>{entry.name}</span>
            </button>
          ) : (
            <button
              type="button"
              aria-label={`Open file ${entry.name}`}
              onClick={() => void openProjectFile(entry.relativePath)}
              className={`flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs hover:bg-[var(--nexus-surface-2)] ${
                openFile?.relativePath === entry.relativePath
                  ? "text-[var(--nexus-development)]"
                  : "text-[var(--nexus-text)]"
              }`}
            >
              <span aria-hidden="true" className="text-[var(--nexus-muted-text)]">
                •
              </span>
              <span>{entry.name}</span>
            </button>
          )}
        </div>
        {entry.kind === "directory" &&
          expanded.has(entry.relativePath) &&
          renderDirectory(entry.relativePath, depth + 1)}
      </React.Fragment>
    ));
  };

  const isDirty = openFile !== null && openFile.content !== openFile.originalContent;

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

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Development Studio</h1>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Explore, edit and run code on your paired workstation through the local Companion —
            no inbound ports, no implicit local grants.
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
          className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/50 bg-[var(--nexus-error)]/10 px-4 py-3 text-sm text-[var(--nexus-error)]"
        >
          {statusError}
        </div>
      )}

      {notice && (
        <div className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 py-3 text-sm text-[var(--nexus-text)]">
          {notice}
        </div>
      )}

      {isViewer ? (
        <Card className="p-6">
          <Badge tone="neutral">Read-Only Viewer Role</Badge>
          <h2 className="mt-3 text-lg font-semibold">Development Studio Requires Member Access</h2>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Workstation access in Development Studio — including file browsing, file metadata,
            command execution, and interactive terminals — requires a Member or higher workspace role.
          </p>
        </Card>
      ) : (
        <>
          <Card className="flex flex-wrap items-center gap-3 p-4 text-xs">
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
                <span className="text-[var(--nexus-muted-text)]">
                  {status.lastVerifiedAt
                    ? `Last verified ${new Date(status.lastVerifiedAt).toLocaleString()}`
                    : "Not verified live yet"}
                </span>
              </>
            ) : (
              <span className="text-[var(--nexus-muted-text)]">
                No active project-local Companion binding for this project.
              </span>
            )}
          </Card>

          <div className="grid min-w-0 gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
            {/* File explorer */}
            <Card className="flex min-w-0 flex-col p-3 lg:min-h-[420px]">
              <div className="flex items-center justify-between pb-2">
                <h2 className="text-sm font-semibold">Explorer</h2>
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

              {treeError && (
                <p role="alert" className="pb-2 text-xs text-[var(--nexus-error)]">
                  {treeError}
                </p>
              )}

              {!status?.isConnected ? (
                <p className="text-xs text-[var(--nexus-muted-text)]">
                  The Companion workstation is offline. Start the Companion tunnel to browse the
                  granted project folder.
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
            </Card>

            <div className="min-w-0 space-y-4">
              {/* File viewer / minimal editor */}
              <Card className="min-w-0 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-semibold">
                      {openFile ? openFile.relativePath : "File Viewer"}
                    </h2>
                    {openFile && (
                      <p className="break-all text-[11px] font-mono text-[var(--nexus-muted-text)]" data-testid="development-file-meta">
                        {openFileStat ? `${openFileStat.byteSize} bytes · ${new Date(openFileStat.modifiedAt).toLocaleString()}` : "loaded"} · sha256:{openFile.sha256.slice(0, 12)}
                      </p>
                    )}
                  </div>
                  {openFile && (
                    <div className="flex items-center gap-2">
                      {isDirty && <Badge tone="warning">Unsaved changes</Badge>}
                      <Button size="sm" disabled={saving || !isDirty} onClick={() => void saveProjectFile()}>
                        {saving ? "Saving…" : "Save"}
                      </Button>
                    </div>
                  )}
                </div>

                {fileError && (
                  <p role="alert" className="pb-2 text-xs text-[var(--nexus-error)]">
                    {fileError}
                  </p>
                )}

                {!openFile ? (
                  <p className="text-xs text-[var(--nexus-muted-text)]">
                    {fileLoading
                      ? "Loading file…"
                      : "Select a file in the explorer to view and edit its contents."}
                  </p>
                ) : (
                  <>
                    <textarea
                      aria-label="File contents"
                      value={openFile.content}
                      onChange={(e) =>
                        setOpenFile((prev) => (prev ? { ...prev, content: e.target.value } : prev))
                      }
                      spellCheck={false}
                      className="h-64 w-full resize-y rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 font-mono text-xs text-[var(--nexus-text)]"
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
                        disabled={!patchFind}
                        onClick={() => void applyPatch()}
                      >
                        Apply Patch
                      </Button>
                    </div>
                  </>
                )}
              </Card>

              {/* Structured execution */}
              <Card className="min-w-0 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <h2 className="text-sm font-semibold">Run Command</h2>
                  <Badge tone="development">shell: false · argv only</Badge>
                </div>

                {execError && (
                  <p role="alert" className="pb-2 text-xs text-[var(--nexus-error)]">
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
                  <Button size="sm" disabled={execRunning || !status?.canExecute} onClick={() => void runCommand()}>
                    {execRunning ? "Running…" : "Run"}
                  </Button>
                </div>

                {execResult && (
                  <pre
                    data-testid="development-exec-output"
                    className="mt-3 max-h-56 overflow-auto rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-3 font-mono text-[11px] text-[var(--nexus-text)]"
                  >
                    {`exit=${execResult.exitCode ?? "null"} status=${execResult.status} duration=${execResult.durationMs}ms\n${
                      execResult.stdout || ""
                    }${execResult.stderr ? `\n[stderr]\n${execResult.stderr}` : ""}`}
                  </pre>
                )}
              </Card>

              {/* Interactive terminal (@xterm/xterm) */}
              <Card className="min-w-0 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                  <h2 className="text-sm font-semibold">Terminal</h2>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <select
                      aria-label="Terminal shell"
                      value={shellType}
                      disabled={terminalState === "connected" || terminalState === "starting"}
                      onChange={(e) => setShellType(e.target.value as "powershell" | "wsl2_bash")}
                      className="h-8 max-w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-2 text-xs text-[var(--nexus-text)]"
                    >
                      <option value="powershell" disabled={status?.executionMode === "wsl2_ubuntu_2404"}>
                        PowerShell (Windows)
                      </option>
                      <option value="wsl2_bash" disabled={status?.executionMode !== "wsl2_ubuntu_2404"}>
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
                    {terminalState === "idle" || terminalState === "exited" || terminalState === "error" ? (
                      <Button
                        size="sm"
                        className="scroll-mt-20"
                        disabled={!status?.canOpenTerminal || !status?.isConnected}
                        onClick={() => void startTerminal()}
                      >
                        Start Terminal
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" className="scroll-mt-20" onClick={() => void stopTerminal()}>
                        Stop Terminal
                      </Button>
                    )}
                  </div>
                </div>

                {terminalError && (
                  <p role="alert" className="pb-2 text-xs text-[var(--nexus-error)]">
                    {terminalError}
                  </p>
                )}

                <LazyXtermTerminal
                  active={terminalState === "connected"}
                  onReady={handleTerminalReady}
                  onData={sendTerminalInput}
                  onResize={sendTerminalResize}
                />
                <p className="mt-2 text-xs text-[var(--nexus-muted-text)]">
                  {terminalState === "connected"
                    ? "Terminal connected via single-use ticket — click inside the terminal and type."
                    : "Start a terminal session to launch a contained interactive workstation shell."}
                </p>
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
