import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathStrictlyContained, platformForExecutionMode } from "@nexus/execution-policy";
import type { CompanionExecutionMode, CompanionLocalGrantDto } from "@nexus/shared-types";
import type { DpapiProtectedStore } from "./dpapi.js";
import { realpathNativeSync } from "./filesystem.js";

export interface LocalDeviceIdentity {
  deviceId: string;
  workspaceId: string;
  apiBaseUrl: string;
  deviceName: string;
  osPlatform: "win32" | "linux" | "darwin";
  publicKeyPem: string;
  privateKeyPem: string;
  keyFingerprint: string;
  pairedAt: string;
}

export interface PersistedLocalProjectGrant {
  workspaceId: string;
  projectId: string;
  deviceId: string;
  executionMode: CompanionExecutionMode;
  wslDistro: "Ubuntu-24.04" | null;
  rootPathCanonical: string;
  rootPathHash: string;
  grantedLocally: true;
  isActive: boolean;
  grantedAt: string;
  revokedAt: string | null;
}

export interface CompanionPersistedState {
  version: 1;
  device: LocalDeviceIdentity | null;
  grants: PersistedLocalProjectGrant[];
  pendingRevocationNotifications: Array<{
    workspaceId: string;
    projectId: string;
    revokedAt: string;
  }>;
}

export class CompanionGrantError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "CompanionGrantError";
    this.code = code;
  }
}

export function hashCanonicalRootPath(canonicalPath: string, mode: CompanionExecutionMode): string {
  const normalized =
    mode === "windows_native" ? canonicalPath.trim().toLowerCase() : canonicalPath.trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function emptyState(): CompanionPersistedState {
  return {
    version: 1,
    device: null,
    grants: [],
    pendingRevocationNotifications: [],
  };
}

/**
 * Manages Boundary 3 (workstation-local OS grants & Ed25519 private device identity)
 * inside DPAPI-protected storage. External API messages can never create or widen grants.
 */
export class LocalStateManager {
  private readonly store: DpapiProtectedStore;
  private readonly filename: string;

  constructor(store: DpapiProtectedStore, filename = "companion-state.dat") {
    this.store = store;
    this.filename = filename;
  }

  async load(): Promise<CompanionPersistedState> {
    const loaded = await this.store.readJson<CompanionPersistedState>(this.filename);
    if (!loaded) {
      return emptyState();
    }
    if (loaded.version !== 1 || !Array.isArray(loaded.grants)) {
      throw new CompanionGrantError("Local grant state format is invalid.", "CORRUPTED_LOCAL_STORE");
    }
    return {
      version: 1,
      device: loaded.device ?? null,
      grants: loaded.grants,
      pendingRevocationNotifications: Array.isArray(loaded.pendingRevocationNotifications)
        ? loaded.pendingRevocationNotifications
        : [],
    };
  }

  async saveDeviceIdentity(identity: LocalDeviceIdentity): Promise<void> {
    const state = await this.load();
    state.device = identity;
    await this.store.writeJson(state, this.filename);
  }

  async clearDeviceIdentity(): Promise<void> {
    const state = await this.load();
    state.device = null;
    await this.store.writeJson(state, this.filename);
  }

  /**
   * Explicitly confirms and persists a local project root grant from the local machine ONLY.
   */
  async grantLocalProject(params: {
    workspaceId: string;
    projectId: string;
    executionMode: CompanionExecutionMode;
    localRootPath: string;
    wslDistro?: "Ubuntu-24.04" | null;
    /** Pre-resolved canonical Linux path when granting a WSL2 Ubuntu 24.04 directory from Windows. */
    verifiedWslCanonicalRoot?: string;
  }): Promise<PersistedLocalProjectGrant> {
    const state = await this.load();
    if (!state.device) {
      throw new CompanionGrantError(
        "Pair this workstation with NEXUS before granting local project folders.",
        "DEVICE_NOT_PAIRED"
      );
    }
    if (state.device.workspaceId !== params.workspaceId) {
      throw new CompanionGrantError(
        "Paired device belongs to a different workspace.",
        "DEVICE_WORKSPACE_MISMATCH"
      );
    }

    let canonicalRoot: string;
    if (params.executionMode === "windows_native") {
      const resolvedInput = path.win32.resolve(params.localRootPath);
      const stat = await fs.lstat(resolvedInput);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new CompanionGrantError(
          "Granted project root must be an actual non-symlink local directory.",
          "INVALID_GRANT_DIRECTORY"
        );
      }
      canonicalRoot = realpathNativeSync(resolvedInput);
      if (canonicalRoot.startsWith("\\\\")) {
        throw new CompanionGrantError(
          "UNC network paths cannot be registered as local Windows Companion roots.",
          "UNC_GRANT_FORBIDDEN"
        );
      }
      // Never allow granting drive roots (C:\) or OS/user profile top directories accidentally
      const parsed = path.win32.parse(canonicalRoot);
      if (canonicalRoot.toLowerCase() === parsed.root.toLowerCase()) {
        throw new CompanionGrantError(
          "Granting an entire filesystem root drive is forbidden.",
          "ROOT_DRIVE_GRANT_FORBIDDEN"
        );
      }
    } else {
      const wslRoot = (params.verifiedWslCanonicalRoot ?? params.localRootPath).trim();
      if (!wslRoot.startsWith("/") || wslRoot === "/" || wslRoot.includes("\0")) {
        throw new CompanionGrantError(
          "WSL2 project grant requires a non-root canonical POSIX path (e.g. /home/user/repo).",
          "INVALID_WSL_GRANT_ROOT"
        );
      }
      canonicalRoot = path.posix.resolve(wslRoot);
      if (canonicalRoot === "/" || canonicalRoot === "/home" || canonicalRoot === "/mnt") {
        throw new CompanionGrantError("Granting broad WSL root mounts is forbidden.", "ROOT_GRANT_FORBIDDEN");
      }
    }

    // Also block granting the companion's own encrypted config dir (expanding 8.3 paths / symlinks cleanly)
    let companionHomeReal = path.resolve(this.store.baseDir);
    try {
      companionHomeReal = realpathNativeSync(this.store.baseDir);
    } catch {
      // dir may not exist yet before first write
    }
    const platform = platformForExecutionMode(params.executionMode);
    if (
      isPathStrictlyContained(companionHomeReal, canonicalRoot, platform, { allowRootItself: true }) ||
      isPathStrictlyContained(canonicalRoot, companionHomeReal, platform, { allowRootItself: true })
    ) {
      throw new CompanionGrantError(
        "Granting Companion's own protected storage directory or parent containing it is forbidden.",
        "COMPANION_HOME_GRANT_FORBIDDEN"
      );
    }

    const nowIso = new Date().toISOString();
    const record: PersistedLocalProjectGrant = {
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      deviceId: state.device.deviceId,
      executionMode: params.executionMode,
      wslDistro: params.executionMode === "wsl2_ubuntu_2404" ? (params.wslDistro ?? "Ubuntu-24.04") : null,
      rootPathCanonical: canonicalRoot,
      rootPathHash: hashCanonicalRootPath(canonicalRoot, params.executionMode),
      grantedLocally: true,
      isActive: true,
      grantedAt: nowIso,
      revokedAt: null,
    };

    state.grants = state.grants.filter(
      (g) => !(g.workspaceId === params.workspaceId && g.projectId === params.projectId)
    );
    state.grants.push(record);
    state.pendingRevocationNotifications = state.pendingRevocationNotifications.filter(
      (n) => !(n.workspaceId === params.workspaceId && n.projectId === params.projectId)
    );
    await this.store.writeJson(state, this.filename);
    return record;
  }

  async getActiveGrant(
    workspaceId: string,
    projectId: string,
    executionMode?: CompanionExecutionMode
  ): Promise<PersistedLocalProjectGrant | null> {
    const state = await this.load();
    const found = state.grants.find(
      (g) => g.workspaceId === workspaceId && g.projectId === projectId && g.isActive
    );
    if (!found) {
      return null;
    }
    if (executionMode && found.executionMode !== executionMode) {
      return null;
    }
    return found;
  }

  async revokeLocalProjectGrant(workspaceId: string, projectId: string): Promise<{
    revoked: boolean;
    revokedAt: string;
  }> {
    const state = await this.load();
    const revokedAt = new Date().toISOString();
    let changed = false;

    state.grants = state.grants.map((g) => {
      if (g.workspaceId === workspaceId && g.projectId === projectId && g.isActive) {
        changed = true;
        return {
          ...g,
          isActive: false,
          revokedAt,
        };
      }
      return g;
    });

    if (changed) {
      state.pendingRevocationNotifications.push({ workspaceId, projectId, revokedAt });
    }
    await this.store.writeJson(state, this.filename);
    return { revoked: changed, revokedAt };
  }

  async acknowledgeRevocationNotification(workspaceId: string, projectId: string): Promise<void> {
    const state = await this.load();
    state.pendingRevocationNotifications = state.pendingRevocationNotifications.filter(
      (n) => !(n.workspaceId === workspaceId && n.projectId === projectId)
    );
    await this.store.writeJson(state, this.filename);
  }
}

export function toPolicyGrantDto(grant: PersistedLocalProjectGrant | null): CompanionLocalGrantDto | null {
  if (!grant) return null;
  return {
    workspaceId: grant.workspaceId,
    projectId: grant.projectId,
    deviceId: grant.deviceId,
    executionMode: grant.executionMode,
    rootPathHash: grant.rootPathHash,
    grantedLocally: grant.grantedLocally,
    isActive: grant.isActive,
    grantedAt: grant.grantedAt,
  };
}
