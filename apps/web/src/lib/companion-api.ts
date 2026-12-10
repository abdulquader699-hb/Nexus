import type {
  CompanionDeviceSummaryDto,
  CompanionExecutionMode,
  CompanionPairingSummaryDto,
  ProjectLocalBindingSummaryDto,
} from "@nexus/shared-types";
import { apiFetch } from "./api";

export const companionApi = {
  listPairings: (workspaceId: string) =>
    apiFetch<{ items: CompanionPairingSummaryDto[] }>(
      `/api/v1/workspaces/${workspaceId}/companion/pairings`
    ),
  initiatePairing: (workspaceId: string, deviceNameHint?: string) =>
    apiFetch<{ pairing: CompanionPairingSummaryDto; pairingCode: string }>(
      `/api/v1/workspaces/${workspaceId}/companion/pairings`,
      {
        method: "POST",
        body: JSON.stringify(deviceNameHint ? { deviceNameHint } : {}),
      }
    ),
  confirmPairing: (workspaceId: string, pairingId: string, sasCode: string) =>
    apiFetch<{ device: CompanionDeviceSummaryDto }>(
      `/api/v1/workspaces/${workspaceId}/companion/pairings/${pairingId}/confirm`,
      {
        method: "POST",
        body: JSON.stringify({ sasCode }),
      }
    ),
  listDevices: (workspaceId: string) =>
    apiFetch<{ items: CompanionDeviceSummaryDto[] }>(
      `/api/v1/workspaces/${workspaceId}/companion/devices`
    ),
  revokeDevice: (workspaceId: string, deviceId: string) =>
    apiFetch<{ revoked: boolean; deviceId: string }>(
      `/api/v1/workspaces/${workspaceId}/companion/devices/${deviceId}`,
      { method: "DELETE" }
    ),
  listBindings: (workspaceId: string, projectId: string) =>
    apiFetch<{ items: ProjectLocalBindingSummaryDto[] }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}/local-bindings`
    ),
  upsertBinding: (
    workspaceId: string,
    projectId: string,
    payload: {
      deviceId: string;
      executionMode: CompanionExecutionMode;
      wslDistro?: "Ubuntu-24.04" | null;
      rootPathHash: string;
      displayRootLabel: string;
    }
  ) =>
    apiFetch<{ binding: ProjectLocalBindingSummaryDto }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}/local-bindings`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      }
    ),
  revokeBinding: (workspaceId: string, projectId: string, bindingId: string) =>
    apiFetch<{ revoked: boolean; bindingId: string }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}/local-bindings/${bindingId}`,
      { method: "DELETE" }
    ),
  verifyBinding: (workspaceId: string, projectId: string, bindingId: string) =>
    apiFetch<{ verified: boolean; entryCount: number; sampleNames: string[]; verifiedAt: string }>(
      `/api/v1/workspaces/${workspaceId}/projects/${projectId}/local-bindings/${bindingId}/verify`,
      {
        method: "POST",
        body: JSON.stringify({}),
      }
    ),
};
