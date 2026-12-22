import type {
  CreateDevelopmentPathDto,
  CreateGitCheckpointRequestDto,
  DeleteDevelopmentPathDto,
  DevelopmentApprovalRequestDto,
  DevelopmentApprovalRequiredResponseDto,
  DevelopmentExecRequestDto,
  DevelopmentExecResultDto,
  DevelopmentFileContentDto,
  DevelopmentFileStatDto,
  DevelopmentFileTreeDto,
  DevelopmentSearchResponseDto,
  DevelopmentStudioStatusDto,
  DevelopmentTerminalSessionDto,
  GitBranchInfoDto,
  GitCheckpointCompareResponseDto,
  GitCheckpointSummaryDto,
  GitCommitRequestDto,
  GitDiffMode,
  GitDiffResponseDto,
  GitDiscardRequestDto,
  GitLogEntryDto,
  GitStageRequestDto,
  GitStatusResponseDto,
  GitSwitchBranchRequestDto,
  IssueWsTicketResponseDto,
  RenameDevelopmentPathDto,
  RestoreGitCheckpointRequestDto,
} from "@nexus/shared-types";
import { apiFetch } from "./api";

function base(workspaceId: string, projectId: string): string {
  return `/api/v1/workspaces/${workspaceId}/projects/${projectId}/development`;
}

export type ApprovalGated<T> = T | DevelopmentApprovalRequiredResponseDto;

export function isApprovalRequired<T>(
  value: ApprovalGated<T>
): value is DevelopmentApprovalRequiredResponseDto {
  return (
    typeof value === "object" &&
    value !== null &&
    "approvalRequired" in value &&
    (value as { approvalRequired?: unknown }).approvalRequired === true
  );
}

export const developmentApi = {
  status: (workspaceId: string, projectId: string) =>
    apiFetch<DevelopmentStudioStatusDto>(`${base(workspaceId, projectId)}/status`),

  listTree: (workspaceId: string, projectId: string, path: string) =>
    apiFetch<DevelopmentFileTreeDto>(
      `${base(workspaceId, projectId)}/tree?path=${encodeURIComponent(path)}`
    ),

  readFile: (workspaceId: string, projectId: string, path: string) =>
    apiFetch<DevelopmentFileContentDto>(
      `${base(workspaceId, projectId)}/file?path=${encodeURIComponent(path)}`
    ),

  statFile: (workspaceId: string, projectId: string, path: string) =>
    apiFetch<DevelopmentFileStatDto>(
      `${base(workspaceId, projectId)}/file/stat?path=${encodeURIComponent(path)}`
    ),

  writeFile: (
    workspaceId: string,
    projectId: string,
    payload: { relativePath: string; content: string; expectedSha256?: string }
  ) =>
    apiFetch<{
      relativePath: string;
      byteSize: number;
      sha256: string;
      created: boolean;
    }>(`${base(workspaceId, projectId)}/file`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  patchFile: (
    workspaceId: string,
    projectId: string,
    payload: {
      relativePath: string;
      hunks: Array<{ find: string; replace: string }>;
      expectedSha256?: string;
    }
  ) =>
    apiFetch<{
      relativePath: string;
      byteSize: number;
      sha256: string;
      appliedHunks: number;
    }>(`${base(workspaceId, projectId)}/file/patch`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createPath: (workspaceId: string, projectId: string, payload: CreateDevelopmentPathDto) =>
    apiFetch<{ relativePath: string; kind: "file" | "directory"; byteSize: number; sha256?: string }>(
      `${base(workspaceId, projectId)}/paths`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  renamePath: (workspaceId: string, projectId: string, payload: RenameDevelopmentPathDto) =>
    apiFetch<{ fromRelativePath: string; toRelativePath: string }>(
      `${base(workspaceId, projectId)}/paths/rename`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  deletePath: (workspaceId: string, projectId: string, payload: DeleteDevelopmentPathDto) =>
    apiFetch<ApprovalGated<{ deletedRelativePath: string; deletedCount: number }>>(
      `${base(workspaceId, projectId)}/paths`,
      {
        method: "DELETE",
        body: JSON.stringify(payload),
      }
    ),

  searchFiles: (
    workspaceId: string,
    projectId: string,
    query: string,
    options?: { caseSensitive?: boolean; maxResults?: number }
  ) => {
    const qs = new URLSearchParams({
      query,
      ...(options?.caseSensitive ? { caseSensitive: "true" } : {}),
      ...(options?.maxResults ? { maxResults: String(options.maxResults) } : {}),
    });
    return apiFetch<DevelopmentSearchResponseDto>(`${base(workspaceId, projectId)}/search?${qs.toString()}`);
  },

  exec: (workspaceId: string, projectId: string, payload: DevelopmentExecRequestDto) =>
    apiFetch<ApprovalGated<DevelopmentExecResultDto>>(`${base(workspaceId, projectId)}/exec`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createTerminal: (
    workspaceId: string,
    projectId: string,
    payload: { shellType?: "powershell" | "wsl2_bash"; cols?: number; rows?: number }
  ) =>
    apiFetch<DevelopmentTerminalSessionDto>(`${base(workspaceId, projectId)}/terminals`, {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    }),

  closeTerminal: (workspaceId: string, projectId: string, sessionId: string) =>
    apiFetch<{ closed: boolean; sessionId: string }>(
      `${base(workspaceId, projectId)}/terminals/${sessionId}`,
      { method: "DELETE" }
    ),

  issueWsTicket: (workspaceId: string, projectId: string) =>
    apiFetch<IssueWsTicketResponseDto>("/api/v1/development/ws-ticket", {
      method: "POST",
      body: JSON.stringify({ workspaceId, projectId }),
    }),

  // Git & Checkpoints
  gitStatus: (workspaceId: string, projectId: string) =>
    apiFetch<GitStatusResponseDto>(`${base(workspaceId, projectId)}/git/status`),

  gitDiff: (
    workspaceId: string,
    projectId: string,
    path: string,
    mode: GitDiffMode = "working",
    commitSha?: string
  ) => {
    const qs = new URLSearchParams({ path, mode, ...(commitSha ? { commitSha } : {}) });
    return apiFetch<GitDiffResponseDto>(`${base(workspaceId, projectId)}/git/diff?${qs.toString()}`);
  },

  gitLog: (workspaceId: string, projectId: string, limit = 25) =>
    apiFetch<{ entries: GitLogEntryDto[] }>(
      `${base(workspaceId, projectId)}/git/log?limit=${limit}`
    ),

  gitStage: (workspaceId: string, projectId: string, payload: GitStageRequestDto) =>
    apiFetch<{ stagedAll: boolean; pathCount: number }>(`${base(workspaceId, projectId)}/git/stage`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  gitUnstage: (workspaceId: string, projectId: string, payload: GitStageRequestDto) =>
    apiFetch<{ unstagedAll: boolean; pathCount: number }>(
      `${base(workspaceId, projectId)}/git/unstage`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  gitCommit: (workspaceId: string, projectId: string, payload: GitCommitRequestDto) =>
    apiFetch<{ sha: string; branch: string }>(`${base(workspaceId, projectId)}/git/commit`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  gitBranches: (workspaceId: string, projectId: string) =>
    apiFetch<{ branches: GitBranchInfoDto[] }>(`${base(workspaceId, projectId)}/git/branches`),

  gitSwitch: (workspaceId: string, projectId: string, payload: GitSwitchBranchRequestDto) =>
    apiFetch<{ branch: string; headSha: string }>(`${base(workspaceId, projectId)}/git/switch`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  gitDiscard: (workspaceId: string, projectId: string, payload: GitDiscardRequestDto) =>
    apiFetch<ApprovalGated<{ discardedCount: number }>>(
      `${base(workspaceId, projectId)}/git/discard`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  listCheckpoints: (workspaceId: string, projectId: string) =>
    apiFetch<{ items: GitCheckpointSummaryDto[] }>(
      `${base(workspaceId, projectId)}/git/checkpoints`
    ),

  createCheckpoint: (
    workspaceId: string,
    projectId: string,
    payload: CreateGitCheckpointRequestDto
  ) =>
    apiFetch<{ checkpoint: GitCheckpointSummaryDto }>(
      `${base(workspaceId, projectId)}/git/checkpoints`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  compareCheckpoint: (workspaceId: string, projectId: string, checkpointId: string) =>
    apiFetch<GitCheckpointCompareResponseDto>(
      `${base(workspaceId, projectId)}/git/checkpoints/${checkpointId}/compare`
    ),

  restoreCheckpoint: (
    workspaceId: string,
    projectId: string,
    checkpointId: string,
    payload: RestoreGitCheckpointRequestDto
  ) =>
    apiFetch<
      ApprovalGated<{
        restored: boolean;
        restoredHeadSha: string;
        safetyCheckpoint: GitCheckpointSummaryDto | null;
        removedNewlyCreatedCount: number;
      }>
    >(`${base(workspaceId, projectId)}/git/checkpoints/${checkpointId}/restore`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Durable Approvals
  listApprovals: (workspaceId: string, projectId: string) =>
    apiFetch<{ items: DevelopmentApprovalRequestDto[] }>(
      `${base(workspaceId, projectId)}/approvals`
    ),

  decideApproval: (
    workspaceId: string,
    projectId: string,
    approvalId: string,
    payload: { decision: "approve" | "deny"; reason?: string }
  ) =>
    apiFetch<{ approval: DevelopmentApprovalRequestDto }>(
      `${base(workspaceId, projectId)}/approvals/${approvalId}/decision`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  executeApproved: (workspaceId: string, projectId: string, approvalId: string) =>
    apiFetch<{ executed: true; approvalId: string; actionKind: string; message: string }>(
      `${base(workspaceId, projectId)}/approvals/${approvalId}/execute`,
      {
        method: "POST",
        body: JSON.stringify({}),
      }
    ),
};
