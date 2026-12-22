"use client";

import * as React from "react";
import type {
  GitBranchInfoDto,
  GitCheckpointCompareResponseDto,
  GitCheckpointSummaryDto,
  GitDiffMode,
  GitLogEntryDto,
  GitStatusResponseDto,
} from "@nexus/shared-types";
import { Badge, Button, Input } from "@nexus/ui";

export interface GitCheckpointsPanelProps {
  connected: boolean;
  loading: boolean;
  status: GitStatusResponseDto | null;
  branches: GitBranchInfoDto[];
  logEntries: GitLogEntryDto[];
  checkpoints: GitCheckpointSummaryDto[];
  compareResult: GitCheckpointCompareResponseDto | null;
  onRefresh: () => void;
  onOpenDiff: (path: string, mode: GitDiffMode, commitSha?: string) => void;
  onStage: (paths?: string[], all?: boolean) => void;
  onUnstage: (paths?: string[], all?: boolean) => void;
  onCommit: (message: string) => Promise<void>;
  onSwitchBranch: (branch: string, create: boolean) => Promise<void>;
  onDiscard: (paths: string[], includeUntracked: boolean) => Promise<void>;
  onCreateCheckpoint: (label: string, note?: string) => Promise<void>;
  onCompareCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
}

export function GitCheckpointsPanel({
  connected,
  loading,
  status,
  branches,
  logEntries,
  checkpoints,
  compareResult,
  onRefresh,
  onOpenDiff,
  onStage,
  onUnstage,
  onCommit,
  onSwitchBranch,
  onDiscard,
  onCreateCheckpoint,
  onCompareCheckpoint,
  onRestoreCheckpoint,
}: GitCheckpointsPanelProps): React.ReactElement {
  const [commitMsg, setCommitMsg] = React.useState("");
  const [newBranchName, setNewBranchName] = React.useState("");
  const [checkpointLabel, setCheckpointLabel] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  if (!connected) {
    return (
      <p className="text-xs text-[var(--nexus-muted-text)]">
        Companion offline. Connect workstation to inspect Git status and checkpoints.
      </p>
    );
  }

  if (loading && !status) {
    return <p className="text-xs text-[var(--nexus-muted-text)]">Inspecting Git repository…</p>;
  }

  if (!status?.isGitRepo) {
    return (
      <div className="space-y-2 text-xs text-[var(--nexus-muted-text)]">
        <p>The bound project folder is not a Git repository.</p>
        <Button variant="secondary" size="sm" onClick={onRefresh}>
          Re-check
        </Button>
      </div>
    );
  }

  const handleCommit = async () => {
    const trimmed = commitMsg.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onCommit(trimmed);
      setCommitMsg("");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBranch = async () => {
    const trimmed = newBranchName.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onSwitchBranch(trimmed, true);
      setNewBranchName("");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    const trimmed = checkpointLabel.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onCreateCheckpoint(trimmed);
      setCheckpointLabel("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-xs" data-testid="development-git-panel">
      {/* Repository & Branch Header */}
      <div className="space-y-2 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Badge tone="development">{status.isDetached ? "detached" : status.branch ?? "HEAD"}</Badge>
            {status.headSha && (
              <span className="font-mono text-[10px] text-[var(--nexus-muted-text)]">
                {status.headSha.slice(0, 7)}
              </span>
            )}
          </div>
          <Button variant="secondary" size="sm" onClick={onRefresh}>
            Sync
          </Button>
        </div>

        {branches.length > 0 && (
          <div className="space-y-1.5">
            <select
              aria-label="Git branch selector"
              value={status.branch ?? ""}
              disabled={busy}
              onChange={(e) => {
                if (e.target.value && e.target.value !== status.branch) {
                  void onSwitchBranch(e.target.value, false);
                }
              }}
              className="h-8 w-full rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-2 text-xs text-[var(--nexus-text)]"
            >
              {branches.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
            <div className="flex gap-1.5">
              <Input
                aria-label="New branch name"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="new-branch-name"
                className="h-8 min-w-0 flex-1 text-xs"
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !newBranchName.trim()}
                onClick={() => void handleCreateBranch()}
              >
                Create
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Commit Box */}
      <div className="space-y-1.5">
        <Input
          aria-label="Commit message"
          value={commitMsg}
          onChange={(e) => setCommitMsg(e.target.value)}
          placeholder="Commit message…"
          className="h-8 text-xs"
        />
        <Button
          size="sm"
          className="w-full"
          disabled={busy || !commitMsg.trim() || status.staged.length === 0}
          onClick={() => void handleCommit()}
        >
          Commit Staged ({status.staged.length})
        </Button>
      </div>

      {/* Staged Changes */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-[var(--nexus-text)]">
            Staged ({status.staged.length})
          </span>
          {status.staged.length > 0 && (
            <button
              type="button"
              onClick={() => onUnstage(undefined, true)}
              className="text-[11px] text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
            >
              Unstage all
            </button>
          )}
        </div>
        {status.staged.map((entry) => (
          <div
            key={`staged:${entry.relativePath}`}
            className="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-[var(--nexus-surface-2)]"
          >
            <button
              type="button"
              onClick={() => onOpenDiff(entry.relativePath, "staged")}
              className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-[var(--nexus-text)]"
              title={entry.relativePath}
            >
              <span className="mr-1.5 text-emerald-400">{entry.indexStatus}</span>
              {entry.relativePath}
            </button>
            <button
              type="button"
              aria-label={`Unstage ${entry.relativePath}`}
              onClick={() => onUnstage([entry.relativePath], false)}
              className="rounded px-1 text-[11px] text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-1)]"
            >
              −
            </button>
          </div>
        ))}
      </div>

      {/* Unstaged Changes */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-[var(--nexus-text)]">
            Changes ({status.unstaged.length + status.untracked.length})
          </span>
          {status.unstaged.length + status.untracked.length > 0 && (
            <button
              type="button"
              onClick={() => onStage(undefined, true)}
              className="text-[11px] text-[var(--nexus-muted-text)] hover:text-[var(--nexus-text)]"
            >
              Stage all
            </button>
          )}
        </div>
        {status.unstaged.map((entry) => (
          <div
            key={`unstaged:${entry.relativePath}`}
            className="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-[var(--nexus-surface-2)]"
          >
            <button
              type="button"
              onClick={() => onOpenDiff(entry.relativePath, "working")}
              className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-[var(--nexus-text)]"
              title={entry.relativePath}
            >
              <span className="mr-1.5 text-amber-400">{entry.workTreeStatus}</span>
              {entry.relativePath}
            </button>
            <button
              type="button"
              aria-label={`Stage ${entry.relativePath}`}
              onClick={() => onStage([entry.relativePath], false)}
              className="rounded px-1 text-[11px] text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-1)]"
            >
              +
            </button>
            <button
              type="button"
              aria-label={`Discard ${entry.relativePath}`}
              onClick={() => void onDiscard([entry.relativePath], false)}
              className="rounded px-1 text-[11px] text-[var(--nexus-error)] hover:bg-[var(--nexus-surface-1)]"
              title="Discard changes (T2 approval)"
            >
              ↺
            </button>
          </div>
        ))}
        {status.untracked.map((entry) => (
          <div
            key={`untracked:${entry.relativePath}`}
            className="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-[var(--nexus-surface-2)]"
          >
            <button
              type="button"
              onClick={() => onOpenDiff(entry.relativePath, "working")}
              className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-[var(--nexus-muted-text)]"
              title={entry.relativePath}
            >
              <span className="mr-1.5 text-sky-400">U</span>
              {entry.relativePath}
            </button>
            <button
              type="button"
              aria-label={`Stage ${entry.relativePath}`}
              onClick={() => onStage([entry.relativePath], false)}
              className="rounded px-1 text-[11px] text-[var(--nexus-muted-text)] hover:bg-[var(--nexus-surface-1)]"
            >
              +
            </button>
          </div>
        ))}
      </div>

      {/* Non-Destructive Checkpoints */}
      <div className="space-y-2 border-t border-[var(--nexus-border)] pt-3">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-[var(--nexus-text)]">
            Checkpoints ({checkpoints.length})
          </span>
        </div>
        <div className="flex gap-1.5">
          <Input
            aria-label="Checkpoint label"
            value={checkpointLabel}
            onChange={(e) => setCheckpointLabel(e.target.value)}
            placeholder="Before refactor…"
            className="h-8 min-w-0 flex-1 text-xs"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || !checkpointLabel.trim()}
            onClick={() => void handleCreateCheckpoint()}
          >
            Save
          </Button>
        </div>

        <div className="max-h-48 space-y-1.5 overflow-y-auto" data-testid="git-checkpoints-list">
          {checkpoints.map((ckpt) => (
            <div
              key={ckpt.id}
              className="space-y-1 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-2"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="truncate font-medium text-[var(--nexus-text)]">{ckpt.label}</span>
                <Badge tone={ckpt.checkpointKind === "pre_restore_auto" ? "warning" : "neutral"}>
                  {ckpt.checkpointKind === "pre_restore_auto" ? "safety" : ckpt.status}
                </Badge>
              </div>
              <div className="text-[10px] font-mono text-[var(--nexus-muted-text)]">
                {ckpt.branchName} · {ckpt.commitSha.slice(0, 7)} · untracked:{ckpt.untrackedFileCount}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => void onCompareCheckpoint(ckpt.id)}
                  className="rounded border border-[var(--nexus-border)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--nexus-surface-1)]"
                >
                  Compare
                </button>
                <button
                  type="button"
                  onClick={() => void onRestoreCheckpoint(ckpt.id)}
                  className="rounded border border-[var(--nexus-border)] px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-[var(--nexus-surface-1)]"
                >
                  Restore
                </button>
              </div>
            </div>
          ))}
        </div>

        {compareResult && (
          <div
            data-testid="checkpoint-compare-summary"
            className="space-y-1 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] p-2 text-[11px]"
          >
            <div className="font-semibold text-[var(--nexus-text)]">
              Compare: {compareResult.checkpoint.label}
            </div>
            <div className="text-[var(--nexus-muted-text)]">
              {compareResult.files.length} changed · {compareResult.conflictingFiles.length} conflicting ·{" "}
              {compareResult.newlyCreatedFiles.length} post-checkpoint untracked
            </div>
            {compareResult.files.slice(0, 6).map((f) => (
              <button
                key={f.relativePath}
                type="button"
                onClick={() =>
                  onOpenDiff(f.relativePath, "checkpoint", compareResult.checkpoint.commitSha)
                }
                className="block w-full truncate text-left font-mono text-[10px] text-[var(--nexus-development)] hover:underline"
              >
                [{f.changeKind}] {f.relativePath}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Recent Commit History */}
      {logEntries.length > 0 && (
        <div className="space-y-1 border-t border-[var(--nexus-border)] pt-3">
          <span className="font-semibold text-[var(--nexus-text)]">Recent Commits</span>
          <div className="max-h-36 space-y-1 overflow-y-auto">
            {logEntries.slice(0, 10).map((c) => (
              <div key={c.sha} className="truncate font-mono text-[10px] text-[var(--nexus-muted-text)]">
                <span className="text-[var(--nexus-text)]">{c.shortSha}</span> {c.subject}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
