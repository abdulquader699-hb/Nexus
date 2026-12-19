import type {
  DevelopmentExecRequestDto,
  DevelopmentExecResultDto,
  DevelopmentFileContentDto,
  DevelopmentFileStatDto,
  DevelopmentFileTreeDto,
  DevelopmentStudioStatusDto,
  DevelopmentTerminalSessionDto,
  IssueWsTicketResponseDto,
} from "@nexus/shared-types";
import { apiFetch } from "./api";

function base(workspaceId: string, projectId: string): string {
  return `/api/v1/workspaces/${workspaceId}/projects/${projectId}/development`;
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

  exec: (workspaceId: string, projectId: string, payload: DevelopmentExecRequestDto) =>
    apiFetch<DevelopmentExecResultDto>(`${base(workspaceId, projectId)}/exec`, {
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
};
