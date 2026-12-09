import type {
  ApiErrorResponse,
  ProjectDto,
  WorkspaceDto,
  WorkspaceInvitationRole,
  WorkspaceInvitationSummaryDto,
  WorkspaceMemberSummaryDto,
  WorkspaceSettingsDto,
} from "@nexus/shared-types";

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const res = await fetch(path, {
    ...init,
    credentials: "include",
    headers: {
      ...(isMutation ? { "X-NEXUS-CSRF": "1" } : {}),
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let errCode = `HTTP_${res.status}`;
    let errMessage = `Request failed (${res.status})`;
    let errDetails: unknown;
    try {
      const parsed = (await res.json()) as Partial<ApiErrorResponse> & {
        message?: string;
        code?: string;
      };
      if (parsed.error?.message) {
        errCode = parsed.error.code ?? errCode;
        errMessage = parsed.error.message;
        errDetails = parsed.error.details;
      } else if (parsed.message) {
        errCode = parsed.code ?? errCode;
        errMessage = parsed.message;
      }
    } catch {
      // ignore non-JSON body
    }
    throw new ApiClientError(res.status, errCode, errMessage, errDetails);
  }

  return (await res.json()) as T;
}

export interface MeResponse {
  user: {
    id: string;
    name: string;
    email: string;
    isPlatformAdmin?: boolean;
  };
  workspaces: WorkspaceDto[];
}

export interface AuditEventDto {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  createdAt: string;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  version: string;
  database: "connected" | "unreachable";
  timestamp: string;
}

export const nexusApi = {
  health: () => apiFetch<HealthResponse>("/api/v1/health"),
  signIn: (payload: { email: string; password: string }) =>
    apiFetch<{ user: { id: string; name: string; email: string } }>(
      "/api/v1/auth/sign-in/email",
      { method: "POST", body: JSON.stringify(payload) }
    ),
  signUp: (payload: { name: string; email: string; password: string }) =>
    apiFetch<{ user: { id: string; name: string; email: string } }>(
      "/api/v1/auth/sign-up/email",
      { method: "POST", body: JSON.stringify(payload) }
    ),
  signOut: () =>
    apiFetch<{ success: boolean }>("/api/v1/auth/sign-out", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  me: () => apiFetch<MeResponse>("/api/v1/me"),
  createWorkspace: (name: string) =>
    apiFetch<{ workspace: WorkspaceDto }>("/api/v1/workspaces", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  listProjects: (workspaceId: string) =>
    apiFetch<{ items: ProjectDto[] }>(`/api/v1/workspaces/${workspaceId}/projects`),
  createProject: (workspaceId: string, payload: { name: string; description?: string }) =>
    apiFetch<{ project: ProjectDto }>(`/api/v1/workspaces/${workspaceId}/projects`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateProject: (
    workspaceId: string,
    projectId: string,
    payload: { name?: string; description?: string | null; status?: "active" | "paused" | "archived" }
  ) =>
    apiFetch<{ project: ProjectDto }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    ),
  deleteProject: (workspaceId: string, projectId: string) =>
    apiFetch<{ deleted: boolean }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}`,
      { method: "DELETE" }
    ),
  getSettings: (workspaceId: string) =>
    apiFetch<{ settings: WorkspaceSettingsDto }>(`/api/v1/workspaces/${workspaceId}/settings`),
  updateSettings: (
    workspaceId: string,
    payload: Partial<Omit<WorkspaceSettingsDto, "workspaceId" | "updatedAt">>
  ) =>
    apiFetch<{ settings: WorkspaceSettingsDto }>(`/api/v1/workspaces/${workspaceId}/settings`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  listAuditEvents: (workspaceId: string) =>
    apiFetch<{ items: AuditEventDto[] }>(`/api/v1/workspaces/${workspaceId}/audit-events`),

  // Priority 2: Workspace membership, invitations, and fail-closed platform admin probe
  listMembers: (workspaceId: string) =>
    apiFetch<{ items: WorkspaceMemberSummaryDto[] }>(
      `/api/v1/workspaces/${workspaceId}/members`
    ),
  listInvitations: (workspaceId: string) =>
    apiFetch<{ items: WorkspaceInvitationSummaryDto[] }>(
      `/api/v1/workspaces/${workspaceId}/invitations`
    ),
  createInvitation: (
    workspaceId: string,
    payload: { email: string; role: WorkspaceInvitationRole }
  ) =>
    apiFetch<{ invitation: WorkspaceInvitationSummaryDto; inviteToken: string }>(
      `/api/v1/workspaces/${workspaceId}/invitations`,
      { method: "POST", body: JSON.stringify(payload) }
    ),
  revokeInvitation: (workspaceId: string, invitationId: string) =>
    apiFetch<{ revoked: boolean }>(
      `/api/v1/workspaces/${workspaceId}/invitations/${invitationId}`,
      { method: "DELETE" }
    ),
  acceptInvitation: (token: string) =>
    apiFetch<{
      accepted: boolean;
      workspaceId: string;
      workspaceName: string;
      role: WorkspaceInvitationRole;
    }>("/api/v1/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  updateMember: (
    workspaceId: string,
    memberUserId: string,
    payload: { role?: WorkspaceInvitationRole; canUsePlatformCredentials?: boolean }
  ) =>
    apiFetch<{ member: WorkspaceMemberSummaryDto }>(
      `/api/v1/workspaces/${workspaceId}/members/${encodeURIComponent(memberUserId)}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    ),
  removeMember: (workspaceId: string, memberUserId: string) =>
    apiFetch<{
      removed: boolean;
      blobsEnqueued: number;
      personalCredentialsRemoved: number;
      privateConversationsRemoved: number;
    }>(
      `/api/v1/workspaces/${workspaceId}/members/${encodeURIComponent(memberUserId)}`,
      { method: "DELETE" }
    ),
  platformAdminStatus: () =>
    apiFetch<{ authorized: boolean; userId: string }>("/api/v1/platform/admin/status"),
};
