import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import os from "node:os";
import path from "node:path";
import { WebSocket, type RawData } from "ws";
import {
  computeCanonicalArgsSha256,
  evaluateExecutionPolicy,
  platformForExecutionMode,
  validateProjectRelativePath,
  type PolicyOperationKind,
} from "@nexus/execution-policy";
import { redactSensitiveObject } from "@nexus/security";
import type { CompanionExecutionMode, WorkspaceRole } from "@nexus/shared-types";
import { resolveTrustedExecutable } from "./executables.js";
import {
  HostFilesystemError,
  applyGrantedProjectPatch,
  createGrantedProjectPath,
  deleteGrantedProjectPath,
  listGrantedProjectDirectory,
  readGrantedProjectFile,
  renameGrantedProjectPath,
  resolveHostProjectPath,
  searchGrantedProjectFiles,
  statGrantedProjectPath,
  writeGrantedProjectFile,
  type WslRealpathResolver,
} from "./filesystem.js";
import {
  CompanionGitError,
  commitGitChanges,
  compareGitCheckpoint,
  createGitCheckpoint,
  discardGitPaths,
  getGitDiff,
  getGitLog,
  getGitStatus,
  listGitBranches,
  restoreGitCheckpoint,
  stageGitPaths,
  switchGitBranch,
  unstageGitPaths,
} from "./git.js";
import { type LocalStateManager, toPolicyGrantDto, type LocalDeviceIdentity } from "./grants.js";
import { CompanionProcessManager } from "./process-manager.js";
import { createUbuntuWslRealpathResolver } from "./wsl.js";

/**
 * Companion tunnel protocol version.
 *
 * v2 (Stage 3.2 Increment 1) adds filesystem write/patch task operations plus the
 * interactive PTY session lifecycle and the asynchronous `pty_output` / `pty_exit`
 * event frames. The bump is intentional and documented in docs/DECISIONS.md (D-034):
 * a v1 daemon must fail the version handshake instead of silently ignoring new tasks.
 */
export const COMPANION_PROTOCOL_VERSION = 2;
const MAX_WS_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS_PER_MINUTE = 120;
const MAX_INTERACTIVE_REQUESTS_PER_MINUTE = 3_000;
const ENVELOPE_MAX_CLOCK_SKEW_MS = 30_000;

export interface CompanionLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface SignedRpcTaskEnvelope {
  type: "rpc_request";
  protocolVersion: number;
  requestId: string;
  sessionId: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  workspaceId: string;
  projectId: string;
  actorUserId: string;
  actorRole: WorkspaceRole;
  executionMode: CompanionExecutionMode;
  toolKey: string;
  argsSha256: string;
  operation:
    | { kind: "list_dir"; relativePath: string }
    | { kind: "stat_file"; relativePath: string }
    | { kind: "read_file"; relativePath: string }
    | { kind: "write_file"; relativePath: string; content: string; expectedSha256?: string | null }
    | {
        kind: "apply_patch";
        relativePath: string;
        hunks: Array<{ find: string; replace: string }>;
        expectedSha256?: string | null;
      }
    | {
        kind: "create_path";
        entryKind: "file" | "directory";
        relativePath: string;
        content?: string;
      }
    | {
        kind: "rename_path";
        fromRelativePath: string;
        toRelativePath: string;
      }
    | {
        kind: "delete_path";
        relativePath: string;
        recursive?: boolean;
      }
    | {
        kind: "search_files";
        query: string;
        caseSensitive?: boolean;
        maxResults?: number;
      }
    | { kind: "git_status" }
    | {
        kind: "git_diff";
        relativePath: string;
        mode: "working" | "staged" | "commit" | "checkpoint";
        commitSha?: string;
      }
    | { kind: "git_log"; limit?: number }
    | { kind: "git_stage"; paths?: string[]; all?: boolean }
    | { kind: "git_unstage"; paths?: string[]; all?: boolean }
    | { kind: "git_commit"; message: string; authorName?: string; authorEmail?: string }
    | { kind: "git_branches" }
    | { kind: "git_switch"; branch: string; create?: boolean }
    | { kind: "git_discard"; paths: string[]; includeUntracked?: boolean }
    | {
        kind: "git_checkpoint_create";
        checkpointId: string;
        label: string;
        authorName?: string;
        authorEmail?: string;
      }
    | {
        kind: "git_checkpoint_compare";
        gitRef: string;
        commitSha: string;
        baseHeadSha: string;
      }
    | {
        kind: "git_checkpoint_restore";
        checkpointId: string;
        gitRef: string;
        commitSha: string;
        baseHeadSha: string;
        branchName: string;
        createSafetyCheckpoint: boolean;
        safetyCheckpointId: string;
        safetyLabel: string;
        authorName?: string;
        authorEmail?: string;
      }
    | {
        kind: "exec_structured";
        executable: string;
        args: string[];
        workingDirRelative: string;
        envOverrides?: Record<string, string>;
        timeoutMs?: number;
        maxOutputBytes?: number;
      }
    | {
        kind: "pty_open";
        sessionId: string;
        shellType: "powershell" | "wsl2_bash";
        cols: number;
        rows: number;
        workingDirRelative: string;
      }
    | { kind: "pty_write"; sessionId: string; data: string }
    | { kind: "pty_resize"; sessionId: string; cols: number; rows: number }
    | { kind: "pty_close"; sessionId: string };
  approval?: {
    id: string;
    toolKey: string;
    riskTier: "T0" | "T1" | "T2" | "T3";
    argsSha256: string;
    status: "pending" | "approved" | "executing" | "consumed" | "denied" | "expired";
    expiresAt: string;
  } | null;
  signatureBase64: string;
}

export type IncomingServerFrame =
  | {
      type: "auth_challenge";
      protocolVersion: number;
      nonce: string;
      sessionId: string;
      expiresAt: string;
    }
  | {
      type: "auth_ok";
      protocolVersion: number;
      sessionId: string;
      expiresAt: string;
      apiPublicKeyPem: string;
    }
  | {
      type: "heartbeat_ack";
      timestamp: string;
    }
  | {
      type: "cancel_request";
      requestId: string;
    }
  | {
      type: "device_revoked";
      reason: string;
    }
  | SignedRpcTaskEnvelope;

export function canonicalizeRpcEnvelopeForSignature(
  envelope: Omit<SignedRpcTaskEnvelope, "signatureBase64">
): string {
  return JSON.stringify({
    protocolVersion: envelope.protocolVersion,
    requestId: envelope.requestId,
    sessionId: envelope.sessionId,
    nonce: envelope.nonce,
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    workspaceId: envelope.workspaceId,
    projectId: envelope.projectId,
    actorUserId: envelope.actorUserId,
    actorRole: envelope.actorRole,
    executionMode: envelope.executionMode,
    toolKey: envelope.toolKey,
    argsSha256: envelope.argsSha256,
    operation: envelope.operation,
    approval: envelope.approval ?? null,
  });
}

export function computeEd25519Fingerprint(publicKeyPem: string): string {
  const spki = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  const digest = createHash("sha256").update(spki).digest("hex").slice(0, 16);
  return `ed25519:${digest}`;
}

/**
 * Cheap, allocation-free peek at an inbound frame's `type` discriminator.
 *
 * Used to route control frames (cancellation, revocation) around the ordered
 * inbound queue so they are never delayed by a long-running task.
 */
function peekFrameType(raw: RawData): string | null {
  try {
    const rawStr =
      typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8");
    const parsed = JSON.parse(rawStr) as { type?: unknown };
    return typeof parsed.type === "string" ? parsed.type : null;
  } catch {
    return null;
  }
}

export function validateApiTransportUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:" && isLoopback) {
    return parsed;
  }
  throw new Error("Companion requires HTTPS API URLs (plaintext HTTP permitted strictly on 127.0.0.1/localhost).");
}

function toWebSocketUrl(apiUrl: URL): string {
  const wsProto = apiUrl.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${apiUrl.host}/api/v1/companion/ws`;
}

function createRedactedLogger(): CompanionLogger {
  const emit = (level: "info" | "warn" | "error", obj: Record<string, unknown>, msg: string) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...redactSensitiveObject(obj),
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
  };
  return {
    info: (o, m) => emit("info", o, m),
    warn: (o, m) => emit("warn", o, m),
    error: (o, m) => emit("error", o, m),
  };
}

export interface CompanionDaemonOptions {
  stateManager: LocalStateManager;
  processManager?: CompanionProcessManager;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
  logger?: CompanionLogger;
  fetchFn?: typeof fetch;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export class CompanionDaemon {
  private readonly stateManager: LocalStateManager;
  readonly processManager: CompanionProcessManager;
  private readonly wslResolver: WslRealpathResolver;
  private readonly trustedOverrideMap?: Record<string, string>;
  private readonly logger: CompanionLogger;
  private readonly fetchFn: typeof fetch;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Serialises inbound tunnel frames so interactive input keeps its arrival order. */
  private inboundQueue: Promise<void> = Promise.resolve();
  private activeSessionId: string | null = null;
  private apiPublicKeyPem: string | null = null;
  private reconnectAttempts = 0;
  private readonly seenNonces = new Map<string, number>();
  private static readonly MAX_TRACKED_NONCES = 10_000;
  private readonly rateWindowTimestamps: number[] = [];
  private readonly interactiveRateWindowTimestamps: number[] = [];
  private readonly inFlightControllers = new Map<string, AbortController>();
  private activeCleanupPromise: Promise<void> | null = null;
  private connectionState: "disconnected" | "connecting" | "connected" | "revoked" = "disconnected";
  private lastConnectedEventResolvers: Array<() => void> = [];

  constructor(options: CompanionDaemonOptions) {
    this.stateManager = options.stateManager;
    this.processManager = options.processManager ?? new CompanionProcessManager();
    this.wslResolver = options.wslResolver ?? createUbuntuWslRealpathResolver();
    this.trustedOverrideMap = options.trustedOverrideMap;
    this.logger = options.logger ?? createRedactedLogger();
    this.fetchFn = options.fetchFn ?? fetch;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 500;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
  }

  get status(): "disconnected" | "connecting" | "connected" | "revoked" {
    return this.connectionState;
  }

  waitUntilConnected(timeoutMs = 10_000): Promise<void> {
    if (this.connectionState === "connected") {
      return Promise.resolve();
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        rejectPromise(new Error("Timed out waiting for Companion outbound WSS authentication."));
      }, timeoutMs);
      this.lastConnectedEventResolvers.push(() => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  /**
   * Pairs this local workstation via one-time pairingCode & Ed25519 key generation.
   * Local confirmation is always enforced before private keys are committed.
   */
  async exchangePairing(params: {
    apiBaseUrl: string;
    pairingCode: string;
    deviceName?: string;
    confirmLocalSas?: (sasCode: string, workspaceId: string) => Promise<boolean> | boolean;
  }): Promise<{
    pairingId: string;
    workspaceId: string;
    sasCode: string;
    identity: LocalDeviceIdentity;
  }> {
    const validatedUrl = validateApiTransportUrl(params.apiBaseUrl);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const keyFingerprint = computeEd25519Fingerprint(publicKeyPem);
    const deviceName = (params.deviceName?.trim() || os.hostname() || "nexus-workstation").slice(0, 80);
    const osPlatform: "win32" | "linux" | "darwin" =
      process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";

    const response = await this.fetchFn(new URL("/api/v1/companion/pairings/exchange", validatedUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-NEXUS-CSRF": "1",
      },
      body: JSON.stringify({
        pairingCode: params.pairingCode,
        publicKeyPem,
        deviceName,
        osPlatform,
        companionVersion: "0.1.0",
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`Pairing exchange rejected (${response.status}): ${errText}`);
    }

    const body = (await response.json()) as {
      pairingId: string;
      workspaceId: string;
      sasCode: string;
      suggestedDeviceId: string;
    };

    const localAccepted = params.confirmLocalSas
      ? await params.confirmLocalSas(body.sasCode, body.workspaceId)
      : true;
    if (!localAccepted) {
      throw new Error("Local workstation operator rejected pairing SAS confirmation.");
    }

    const identity: LocalDeviceIdentity = {
      deviceId: body.suggestedDeviceId,
      workspaceId: body.workspaceId,
      apiBaseUrl: validatedUrl.origin,
      deviceName,
      osPlatform,
      publicKeyPem,
      privateKeyPem,
      keyFingerprint,
      pairedAt: new Date().toISOString(),
    };

    await this.stateManager.saveDeviceIdentity(identity);
    this.logger.info(
      { workspaceId: body.workspaceId, deviceId: identity.deviceId, keyFingerprint },
      "Companion workstation identity saved to local protected store"
    );

    return {
      pairingId: body.pairingId,
      workspaceId: body.workspaceId,
      sasCode: body.sasCode,
      identity,
    };
  }

  /**
   * Local revocation: works 100% offline or online, terminates project child processes synchronously,
   * purges local grant, and notifies NEXUS API if tunnel is currently connected.
   */
  async revokeLocalProjectGrant(workspaceId: string, projectId: string): Promise<{
    revoked: boolean;
    terminatedProcesses: number;
  }> {
    const terminatedProcesses = await this.processManager.terminateProjectProcesses(workspaceId, projectId);
    const res = await this.stateManager.revokeLocalProjectGrant(workspaceId, projectId);

    if (res.revoked && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({
        type: "grant_revoked",
        workspaceId,
        projectId,
        revokedAt: res.revokedAt,
      });
      await this.stateManager.acknowledgeRevocationNotification(workspaceId, projectId);
    }

    return { revoked: res.revoked, terminatedProcesses };
  }

  async connect(overrideApiBaseUrl?: string): Promise<void> {
    this.stopped = false;
    const state = await this.stateManager.load();
    if (!state.device) {
      throw new Error("No paired Companion identity found. Run pairing first.");
    }

    const identity = state.device;
    const apiUrl = validateApiTransportUrl(overrideApiBaseUrl ?? identity.apiBaseUrl);
    const wsUrl = toWebSocketUrl(apiUrl);
    this.connectionState = "connecting";

    const socket = new WebSocket(wsUrl, {
      maxPayload: MAX_WS_MESSAGE_BYTES,
      rejectUnauthorized: true,
    });
    this.ws = socket;

    socket.on("open", () => {
      this.reconnectAttempts = 0;
      this.sendJson({
        type: "hello",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        deviceId: identity.deviceId,
        workspaceId: identity.workspaceId,
      });
    });

    socket.on("message", (raw: RawData) => {
      // Control frames bypass the ordered queue so that a cancellation is never
      // blocked behind a long-running task that it is meant to interrupt.
      const controlType = peekFrameType(raw);
      if (controlType === "cancel_request" || controlType === "device_revoked") {
        void this.handleMessage(raw, identity).catch((err: unknown) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Companion failed to process an inbound control frame"
          );
        });
        return;
      }

      // Inbound frames are processed strictly in arrival order. Interactive terminal
      // input is a byte stream: concurrent handling would interleave keystrokes and
      // corrupt the command line the human typed.
      this.inboundQueue = this.inboundQueue.then(() =>
        this.handleMessage(raw, identity).catch((err: unknown) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Companion failed to process an inbound tunnel frame"
          );
        })
      );
    });

    socket.on("close", (code: number) => {
      this.cleanupSocketState();
      void this.cancelInFlightOnDisconnect();
      if (code === 4003) {
        this.connectionState = "revoked";
        this.stopped = true;
        void this.stateManager.clearDeviceIdentity();
        this.logger.warn({ deviceId: identity.deviceId }, "Companion device revoked by API; terminated all local tasks");
        return;
      }
      this.connectionState = "disconnected";
      if (!this.stopped) {
        this.scheduleReconnect(overrideApiBaseUrl);
      }
    });

    socket.on("error", (err: Error) => {
      this.logger.warn({ err: err.message }, "Companion outbound WebSocket error");
    });
  }

  private scheduleReconnect(overrideApiBaseUrl?: string): void {
    if (this.stopped || this.reconnectTimer) return;
    const exp = Math.min(
      this.maxReconnectDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempts)
    );
    const jitter = Math.floor(Math.random() * 250);
    const delayMs = Math.min(this.maxReconnectDelayMs, exp + jitter);
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.connect(overrideApiBaseUrl).catch((err) => {
          this.logger.warn({ err: (err as Error).message }, "Companion reconnect attempt failed");
          this.scheduleReconnect(overrideApiBaseUrl);
        });
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async cancelInFlightOnDisconnect(): Promise<void> {
    if (this.activeCleanupPromise) {
      return this.activeCleanupPromise;
    }
    const run = (async () => {
      for (const controller of this.inFlightControllers.values()) {
        controller.abort();
      }
      this.inFlightControllers.clear();
      await this.processManager.terminateAll();
    })();
    this.activeCleanupPromise = run;
    try {
      await run;
    } finally {
      if (this.activeCleanupPromise === run) {
        this.activeCleanupPromise = null;
      }
    }
  }

  private cleanupSocketState(): void {
    this.activeSessionId = null;
    this.apiPublicKeyPem = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "Companion shutdown");
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.cleanupSocketState();
    this.connectionState = "disconnected";
    await this.cancelInFlightOnDisconnect();
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private consumeRateLimit(bucket: "task" | "interactive" = "task"): boolean {
    const nowMs = Date.now();
    const window =
      bucket === "interactive" ? this.interactiveRateWindowTimestamps : this.rateWindowTimestamps;
    const limit = bucket === "interactive" ? MAX_INTERACTIVE_REQUESTS_PER_MINUTE : MAX_REQUESTS_PER_MINUTE;
    while (window.length > 0 && nowMs - window[0]! > 60_000) {
      window.shift();
    }
    if (window.length >= limit) {
      return false;
    }
    window.push(nowMs);
    return true;
  }

  private async handleMessage(raw: RawData, identity: LocalDeviceIdentity): Promise<void> {
    const rawStr = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : Buffer.concat(raw as Buffer[]).toString("utf8");
    if (Buffer.byteLength(rawStr, "utf8") > MAX_WS_MESSAGE_BYTES) {
      this.ws?.close(1009, "Message exceeds size limit");
      return;
    }

    let frame: IncomingServerFrame;
    try {
      frame = JSON.parse(rawStr) as IncomingServerFrame;
    } catch {
      this.logger.warn({}, "Dropped malformed JSON frame on Companion tunnel");
      return;
    }

    if (frame.type === "auth_challenge") {
      if (frame.protocolVersion !== COMPANION_PROTOCOL_VERSION) {
        this.ws?.close(1002, "Unsupported protocol version");
        return;
      }
      const message = Buffer.from(
        `nexus:companion:auth:v1:${frame.nonce}:${identity.deviceId}:${identity.workspaceId}:${frame.sessionId}`,
        "utf8"
      );
      const signature = sign(null, message, createPrivateKey(identity.privateKeyPem)).toString("base64");
      this.activeSessionId = frame.sessionId;
      this.sendJson({
        type: "auth_response",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        sessionId: frame.sessionId,
        signatureBase64: signature,
      });
      return;
    }

    if (frame.type === "auth_ok") {
      if (frame.sessionId !== this.activeSessionId) {
        this.ws?.close(1002, "Session mismatch on auth_ok");
        return;
      }
      this.apiPublicKeyPem = frame.apiPublicKeyPem;
      this.connectionState = "connected";
      this.pruneExpiredNonces(Date.now());

      // Flush any offline local grant revocations cleanly
      const st = await this.stateManager.load();
      for (const pending of st.pendingRevocationNotifications) {
        this.sendJson({
          type: "grant_revoked",
          workspaceId: pending.workspaceId,
          projectId: pending.projectId,
          revokedAt: pending.revokedAt,
        });
        await this.stateManager.acknowledgeRevocationNotification(pending.workspaceId, pending.projectId);
      }

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.sendJson({ type: "heartbeat", timestamp: new Date().toISOString() });
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();

      const waiters = this.lastConnectedEventResolvers.splice(0);
      for (const resolveFn of waiters) resolveFn();
      return;
    }

    if (frame.type === "device_revoked") {
      this.connectionState = "revoked";
      this.stopped = true;
      await this.cancelInFlightOnDisconnect();
      await this.stateManager.clearDeviceIdentity();
      this.ws?.close(4003, "Device revoked");
      return;
    }

    if (frame.type === "cancel_request") {
      this.inFlightControllers.get(frame.requestId)?.abort();
      await this.processManager.cancelByRequestId(frame.requestId);
      return;
    }

    if (frame.type === "rpc_request") {
      await this.handleSignedRpcRequest(frame, identity);
    }
  }

  private pruneExpiredNonces(nowMs: number): void {
    for (const [nonce, expiresMs] of this.seenNonces.entries()) {
      if (expiresMs <= nowMs) {
        this.seenNonces.delete(nonce);
      }
    }
  }

  private sendRpcError(requestId: string, code: string, message: string): void {
    this.sendJson({
      type: "rpc_response",
      requestId,
      ok: false,
      errorCode: code,
      errorMessage: message,
    });
  }

  private async handleSignedRpcRequest(
    frame: SignedRpcTaskEnvelope,
    identity: LocalDeviceIdentity
  ): Promise<void> {
    const isInteractive = frame.operation.kind === "pty_write" || frame.operation.kind === "pty_resize";
    if (!this.consumeRateLimit(isInteractive ? "interactive" : "task")) {
      this.sendRpcError(frame.requestId, "COMPANION_RATE_LIMITED", "Rate limit exceeded.");
      return;
    }

    if (
      frame.protocolVersion !== COMPANION_PROTOCOL_VERSION ||
      !this.activeSessionId ||
      !this.apiPublicKeyPem ||
      frame.sessionId !== this.activeSessionId
    ) {
      this.sendRpcError(frame.requestId, "UNAUTHENTICATED_SESSION", "Active Companion session missing.");
      return;
    }

    const nowMs = Date.now();
    const issuedMs = Date.parse(frame.issuedAt);
    const expiresMs = Date.parse(frame.expiresAt);
    if (
      !Number.isFinite(issuedMs) ||
      !Number.isFinite(expiresMs) ||
      Math.abs(nowMs - issuedMs) > ENVELOPE_MAX_CLOCK_SKEW_MS ||
      nowMs > expiresMs
    ) {
      this.sendRpcError(frame.requestId, "ENVELOPE_EXPIRED", "Signed task envelope timestamp invalid or expired.");
      return;
    }

    this.pruneExpiredNonces(nowMs);
    if (this.seenNonces.has(frame.nonce)) {
      this.sendRpcError(frame.requestId, "ENVELOPE_REPLAY_DETECTED", "Replayed task nonce rejected.");
      return;
    }

    const { signatureBase64, ...unsignedEnvelope } = frame;
    const verified = verify(
      null,
      Buffer.from(canonicalizeRpcEnvelopeForSignature(unsignedEnvelope), "utf8"),
      createPublicKey(this.apiPublicKeyPem),
      Buffer.from(signatureBase64, "base64")
    );
    if (!verified) {
      this.sendRpcError(frame.requestId, "INVALID_ENVELOPE_SIGNATURE", "Task envelope signature invalid.");
      return;
    }

    // Track unexpired nonces with their exact expiry deadline; never evict active nonces.
    if (this.seenNonces.size >= CompanionDaemon.MAX_TRACKED_NONCES) {
      this.sendRpcError(
        frame.requestId,
        "COMPANION_RATE_LIMITED",
        "Active replay-protection nonce window capacity reached."
      );
      return;
    }
    this.seenNonces.set(frame.nonce, expiresMs);

    if (frame.workspaceId !== identity.workspaceId) {
      this.sendRpcError(frame.requestId, "WORKSPACE_MISMATCH", "Task workspace does not match paired device.");
      return;
    }

    // Recompute canonical args hash independently so signed metadata matches operation body
    const recomputedArgsHash = computeCanonicalArgsSha256(frame.toolKey, frame.operation);
    if (recomputedArgsHash !== frame.argsSha256) {
      this.sendRpcError(frame.requestId, "ARGS_HASH_MISMATCH", "Task payload hash mismatch.");
      return;
    }

    // Boundary 3: Load independent locally confirmed OS project grant
    const grant = await this.stateManager.getActiveGrant(
      frame.workspaceId,
      frame.projectId,
      frame.executionMode
    );
    const dtoGrant = toPolicyGrantDto(grant);
    if (!grant || !dtoGrant) {
      this.sendRpcError(
        frame.requestId,
        "COMPANION_GRANT_REQUIRED",
        "No active OS-confirmed local project grant exists for this project and execution mode."
      );
      return;
    }

    const controller = new AbortController();
    this.inFlightControllers.set(frame.requestId, controller);

    try {
      const op = frame.operation;

      if (
        op.kind === "list_dir" ||
        op.kind === "stat_file" ||
        op.kind === "read_file" ||
        op.kind === "write_file" ||
        op.kind === "apply_patch"
      ) {
        const allowRoot = op.kind === "list_dir" || op.kind === "stat_file";
        const hostRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: op.relativePath,
          allowRootItself: allowRoot,
          allowNonExistentLeaf: op.kind === "write_file",
          wslResolver: this.wslResolver,
        });

        const policyOpName = op.kind === "stat_file" ? "read_file" : op.kind;
        const opPolicy: PolicyOperationKind = {
          kind: "filesystem",
          operation: policyOpName,
          candidateRelativePath: hostRes.canonicalRelativePath,
          rootPath: grant.rootPathCanonical,
          resolvedHostRealRoot: hostRes.realRoot,
          resolvedHostRealTarget: hostRes.realTarget,
          allowRootItself: allowRoot,
        };

        // Boundary 2: Independent Companion-side @nexus/execution-policy check
        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: opPolicy,
          approval: frame.approval,
        });

        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }

        if (op.kind === "list_dir") {
          const entries = await listGrantedProjectDirectory({
            grant,
            relativePath: op.relativePath,
            wslResolver: this.wslResolver,
          });
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: { entries },
          });
          return;
        }

        if (op.kind === "stat_file") {
          const meta = await statGrantedProjectPath({
            grant,
            relativePath: op.relativePath,
            wslResolver: this.wslResolver,
          });
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: meta,
          });
          return;
        }

        if (op.kind === "read_file") {
          const file = await readGrantedProjectFile({
            grant,
            relativePath: op.relativePath,
            wslResolver: this.wslResolver,
          });
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: file,
          });
          return;
        }

        if (op.kind === "write_file") {
          const written = await writeGrantedProjectFile({
            grant,
            relativePath: op.relativePath,
            content: op.content,
            expectedSha256: op.expectedSha256 ?? null,
            wslResolver: this.wslResolver,
          });
          this.logger.info(
            {
              requestId: frame.requestId,
              projectId: frame.projectId,
              relativePath: written.relativePath,
              byteSize: written.byteSize,
            },
            "Companion project file written"
          );
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: written,
          });
          return;
        }

        const patched = await applyGrantedProjectPatch({
          grant,
          relativePath: op.relativePath,
          hunks: op.hunks,
          expectedSha256: op.expectedSha256 ?? null,
          wslResolver: this.wslResolver,
        });
        this.logger.info(
          {
            requestId: frame.requestId,
            projectId: frame.projectId,
            relativePath: patched.relativePath,
            appliedHunks: patched.appliedHunks,
          },
          "Companion project file patched"
        );
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: patched,
        });
        return;
      }

      if (op.kind === "create_path") {
        const platform = platformForExecutionMode(grant.executionMode);
        const relCheck = validateProjectRelativePath(op.relativePath, {
          allowRootItself: false,
          platform,
        });
        if (!relCheck.valid || !relCheck.canonicalRelativePath) {
          this.sendRpcError(frame.requestId, relCheck.code, relCheck.reason);
          return;
        }
        const segments = relCheck.canonicalRelativePath.split("/");
        let deepest = await resolveHostProjectPath({
          grant,
          candidateRelativePath: ".",
          allowRootItself: true,
          wslResolver: this.wslResolver,
        });
        let firstMissingIdx = segments.length;
        for (let i = 0; i < segments.length; i++) {
          const prefix = segments.slice(0, i + 1).join("/");
          try {
            deepest = await resolveHostProjectPath({
              grant,
              candidateRelativePath: prefix,
              allowRootItself: false,
              allowNonExistentLeaf: false,
              wslResolver: this.wslResolver,
            });
          } catch (err) {
            if (err instanceof HostFilesystemError && err.code === "TARGET_NOT_FOUND") {
              firstMissingIdx = i;
              break;
            }
            throw err;
          }
        }
        const remaining = segments.slice(firstMissingIdx);
        const targetSep = grant.executionMode === "windows_native" ? path.win32 : path.posix;
        const syntheticTarget =
          remaining.length > 0 ? targetSep.join(deepest.realTarget, ...remaining) : deepest.realTarget;

        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: {
            kind: "filesystem",
            operation: op.entryKind === "directory" ? "create_dir" : "write_file",
            candidateRelativePath: relCheck.canonicalRelativePath,
            rootPath: grant.rootPathCanonical,
            resolvedHostRealRoot: deepest.realRoot,
            resolvedHostRealTarget: syntheticTarget,
            allowRootItself: false,
          },
          approval: frame.approval,
        });
        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }
        const created = await createGrantedProjectPath({
          grant,
          kind: op.entryKind,
          relativePath: op.relativePath,
          content: op.content,
          wslResolver: this.wslResolver,
        });
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: created,
        });
        return;
      }

      if (op.kind === "rename_path") {
        const srcRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: op.fromRelativePath,
          allowRootItself: false,
          allowNonExistentLeaf: false,
          wslResolver: this.wslResolver,
        });
        const dstRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: op.toRelativePath,
          allowRootItself: false,
          allowNonExistentLeaf: true,
          wslResolver: this.wslResolver,
        });
        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: {
            kind: "filesystem",
            operation: "rename_path",
            candidateRelativePath: srcRes.canonicalRelativePath,
            rootPath: grant.rootPathCanonical,
            resolvedHostRealRoot: srcRes.realRoot,
            resolvedHostRealTarget: srcRes.realTarget,
            destinationRelativePath: dstRes.canonicalRelativePath,
            resolvedHostRealDestination: dstRes.realTarget,
            allowRootItself: false,
          },
          approval: frame.approval,
        });
        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }
        const renamed = await renameGrantedProjectPath({
          grant,
          fromRelativePath: op.fromRelativePath,
          toRelativePath: op.toRelativePath,
          wslResolver: this.wslResolver,
        });
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: renamed,
        });
        return;
      }

      if (op.kind === "delete_path") {
        const hostRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: op.relativePath,
          allowRootItself: false,
          allowNonExistentLeaf: false,
          wslResolver: this.wslResolver,
        });
        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: {
            kind: "filesystem",
            operation: "delete_file",
            candidateRelativePath: hostRes.canonicalRelativePath,
            rootPath: grant.rootPathCanonical,
            resolvedHostRealRoot: hostRes.realRoot,
            resolvedHostRealTarget: hostRes.realTarget,
            allowRootItself: false,
          },
          approval: frame.approval,
        });
        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }
        const deleted = await deleteGrantedProjectPath({
          grant,
          relativePath: op.relativePath,
          recursive: op.recursive,
          wslResolver: this.wslResolver,
        });
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: deleted,
        });
        return;
      }

      if (op.kind === "search_files") {
        const rootRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: ".",
          allowRootItself: true,
          wslResolver: this.wslResolver,
        });
        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: {
            kind: "filesystem",
            operation: "search",
            candidateRelativePath: ".",
            rootPath: grant.rootPathCanonical,
            resolvedHostRealRoot: rootRes.realRoot,
            resolvedHostRealTarget: rootRes.realTarget,
            allowRootItself: true,
          },
          approval: frame.approval,
        });
        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }
        const searchResult = await searchGrantedProjectFiles({
          grant,
          query: op.query,
          caseSensitive: op.caseSensitive,
          maxResults: op.maxResults,
          wslResolver: this.wslResolver,
        });
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: searchResult,
        });
        return;
      }

      if (
        op.kind === "git_status" ||
        op.kind === "git_diff" ||
        op.kind === "git_log" ||
        op.kind === "git_stage" ||
        op.kind === "git_unstage" ||
        op.kind === "git_commit" ||
        op.kind === "git_branches" ||
        op.kind === "git_switch" ||
        op.kind === "git_discard" ||
        op.kind === "git_checkpoint_create" ||
        op.kind === "git_checkpoint_compare" ||
        op.kind === "git_checkpoint_restore"
      ) {
        const gitSubcommandMap: Record<string, { sub: string; args: string[] }> = {
          git_status: { sub: "status", args: [] },
          git_diff: { sub: "diff", args: [op.kind === "git_diff" ? op.relativePath : "."] },
          git_log: { sub: "log", args: [] },
          git_stage: { sub: "add", args: ["--"] },
          git_unstage: { sub: "restore", args: ["--staged", "--"] },
          git_commit: { sub: "commit", args: ["-m", "msg"] },
          git_branches: { sub: "branch", args: ["--list"] },
          git_switch: { sub: "switch", args: [op.kind === "git_switch" ? op.branch : ""] },
          git_discard: { sub: "restore", args: ["--worktree", "--"] },
          git_checkpoint_create: { sub: "stash", args: ["create"] },
          git_checkpoint_compare: { sub: "diff", args: [] },
          git_checkpoint_restore: { sub: "reset", args: ["--hard"] },
        };
        const mapped = gitSubcommandMap[op.kind]!;
        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: {
            kind: "git_operation",
            subcommand: mapped.sub,
            args: mapped.args,
            rootPath: grant.rootPathCanonical,
          },
          approval: frame.approval,
        });
        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }

        let result: unknown;
        if (op.kind === "git_status") {
          result = await getGitStatus({
            grant,
            processManager: this.processManager,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_diff") {
          result = await getGitDiff({
            grant,
            processManager: this.processManager,
            relativePath: op.relativePath,
            mode: op.mode,
            commitSha: op.commitSha,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_log") {
          const entries = await getGitLog({
            grant,
            processManager: this.processManager,
            limit: op.limit,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
          result = { entries };
        } else if (op.kind === "git_stage") {
          result = await stageGitPaths({
            grant,
            processManager: this.processManager,
            paths: op.paths,
            all: op.all,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_unstage") {
          result = await unstageGitPaths({
            grant,
            processManager: this.processManager,
            paths: op.paths,
            all: op.all,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_commit") {
          result = await commitGitChanges({
            grant,
            processManager: this.processManager,
            message: op.message,
            authorName: op.authorName,
            authorEmail: op.authorEmail,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_branches") {
          const branches = await listGitBranches({
            grant,
            processManager: this.processManager,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
          result = { branches };
        } else if (op.kind === "git_switch") {
          result = await switchGitBranch({
            grant,
            processManager: this.processManager,
            branch: op.branch,
            create: op.create,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_discard") {
          result = await discardGitPaths({
            grant,
            processManager: this.processManager,
            paths: op.paths,
            includeUntracked: op.includeUntracked,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_checkpoint_create") {
          result = await createGitCheckpoint({
            grant,
            processManager: this.processManager,
            checkpointId: op.checkpointId,
            label: op.label,
            authorName: op.authorName,
            authorEmail: op.authorEmail,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_checkpoint_compare") {
          result = await compareGitCheckpoint({
            grant,
            processManager: this.processManager,
            gitRef: op.gitRef,
            commitSha: op.commitSha,
            baseHeadSha: op.baseHeadSha,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        } else if (op.kind === "git_checkpoint_restore") {
          result = await restoreGitCheckpoint({
            grant,
            processManager: this.processManager,
            gitRef: op.gitRef,
            commitSha: op.commitSha,
            baseHeadSha: op.baseHeadSha,
            branchName: op.branchName,
            createSafetyCheckpoint: op.createSafetyCheckpoint,
            safetyCheckpointId: op.safetyCheckpointId,
            safetyLabel: op.safetyLabel,
            authorName: op.authorName,
            authorEmail: op.authorEmail,
            wslResolver: this.wslResolver,
            trustedOverrideMap: this.trustedOverrideMap,
          });
        }

        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result,
        });
        return;
      }

      if (
        op.kind === "pty_open" ||
        op.kind === "pty_write" ||
        op.kind === "pty_resize" ||
        op.kind === "pty_close"
      ) {
        const expectedShellType =
          frame.executionMode === "windows_native" ? "powershell" : "wsl2_bash";

        if (op.kind === "pty_open") {
          if (op.shellType !== expectedShellType) {
            this.sendRpcError(
              frame.requestId,
              "PTY_SHELL_MODE_MISMATCH",
              "Interactive shell type must match the bound execution mode."
            );
            return;
          }
          if (!/^[0-9a-f-]{36}$/i.test(op.sessionId)) {
            this.sendRpcError(
              frame.requestId,
              "INVALID_PTY_SESSION_ID",
              "Interactive terminal session identifier is malformed."
            );
            return;
          }
          if (this.processManager.getPtySession(op.sessionId)) {
            this.sendRpcError(
              frame.requestId,
              "PTY_SESSION_EXISTS",
              "Interactive terminal session already exists."
            );
            return;
          }

          const hostCwd = await resolveHostProjectPath({
            grant,
            candidateRelativePath: op.workingDirRelative,
            allowRootItself: true,
            wslResolver: this.wslResolver,
          });

          const decision = evaluateExecutionPolicy({
            workspaceId: frame.workspaceId,
            projectId: frame.projectId,
            actorType: "human_user",
            actorRole: frame.actorRole,
            toolKey: frame.toolKey,
            argsSha256: frame.argsSha256,
            executionMode: frame.executionMode,
            companionGrant: dtoGrant,
            hostVerificationRequired: true,
            operation: { kind: "terminal_pty", sessionId: op.sessionId },
            approval: frame.approval,
          });

          if (decision.outcome !== "allow") {
            this.sendRpcError(frame.requestId, decision.code, decision.reason);
            return;
          }

          const startedAt = new Date().toISOString();
          this.processManager.openPtySession(
            {
              sessionId: op.sessionId,
              workspaceId: frame.workspaceId,
              projectId: frame.projectId,
              executionMode: frame.executionMode,
              shellType: op.shellType,
              cwdRealPath: hostCwd.realTarget,
              cols: op.cols,
              rows: op.rows,
            },
            {
              onData: (data: string) => {
                this.sendJson({ type: "pty_output", sessionId: op.sessionId, data });
              },
              onExit: (exitCode: number | null) => {
                this.sendJson({ type: "pty_exit", sessionId: op.sessionId, exitCode });
              },
            }
          );

          this.logger.info(
            {
              requestId: frame.requestId,
              projectId: frame.projectId,
              sessionId: op.sessionId,
              shellType: op.shellType,
            },
            "Companion interactive terminal session started"
          );

          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: {
              sessionId: op.sessionId,
              shellType: op.shellType,
              startedAt,
            },
          });
          return;
        }

        // pty_write / pty_resize / pty_close all target an existing interactive session.
        const session = this.processManager.getPtySession(op.sessionId);
        if (!session) {
          this.sendRpcError(
            frame.requestId,
            "PTY_SESSION_NOT_FOUND",
            "Interactive terminal session is not active on this workstation."
          );
          return;
        }
        if (
          session.workspaceId !== frame.workspaceId ||
          session.projectId !== frame.projectId
        ) {
          this.sendRpcError(
            frame.requestId,
            "PTY_SESSION_SCOPE_MISMATCH",
            "Interactive terminal session does not belong to this workspace/project."
          );
          return;
        }

        const decision = evaluateExecutionPolicy({
          workspaceId: frame.workspaceId,
          projectId: frame.projectId,
          actorType: "human_user",
          actorRole: frame.actorRole,
          toolKey: frame.toolKey,
          argsSha256: frame.argsSha256,
          executionMode: frame.executionMode,
          companionGrant: dtoGrant,
          hostVerificationRequired: true,
          operation: { kind: "terminal_pty", sessionId: op.sessionId },
          approval: frame.approval,
        });

        if (decision.outcome !== "allow") {
          this.sendRpcError(frame.requestId, decision.code, decision.reason);
          return;
        }

        if (op.kind === "pty_write") {
          session.write(op.data);
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: { sessionId: op.sessionId, written: true },
          });
          return;
        }

        if (op.kind === "pty_resize") {
          session.resize(op.cols, op.rows);
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: { sessionId: op.sessionId, resized: true },
          });
          return;
        }

        await this.processManager.closePtySession(op.sessionId);
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: { sessionId: op.sessionId, closed: true },
        });
        return;
      }

      // Structured command execution
      const hostCwd = await resolveHostProjectPath({
        grant,
        candidateRelativePath: op.workingDirRelative,
        allowRootItself: true,
        wslResolver: this.wslResolver,
      });

      const decision = evaluateExecutionPolicy({
        workspaceId: frame.workspaceId,
        projectId: frame.projectId,
        actorType: "human_user",
        actorRole: frame.actorRole,
        toolKey: frame.toolKey,
        argsSha256: frame.argsSha256,
        executionMode: frame.executionMode,
        companionGrant: dtoGrant,
        hostVerificationRequired: true,
        operation: {
          kind: "structured_command",
          rootPath: grant.rootPathCanonical,
          resolvedHostRealRoot: hostCwd.realRoot,
          resolvedHostRealCwd: hostCwd.realTarget,
          command: {
            executionMode: frame.executionMode,
            executable: op.executable,
            args: op.args,
            workingDirRelative: op.workingDirRelative,
            envOverrides: op.envOverrides,
            constraints: {
              shell: false,
              timeoutMs: op.timeoutMs,
              maxOutputBytes: op.maxOutputBytes,
              envAllowlist: op.envOverrides ? Object.keys(op.envOverrides) : [],
            },
          },
        },
        approval: frame.approval,
      });

      if (decision.outcome !== "allow") {
        this.sendRpcError(frame.requestId, decision.code, decision.reason);
        return;
      }

      const invocation = await resolveTrustedExecutable({
        executionMode: frame.executionMode,
        executable: op.executable,
        args: op.args,
        workingDirRelative: op.workingDirRelative,
        projectRootCanonical: grant.rootPathCanonical,
        envOverrides: op.envOverrides,
        constraints: {
          timeoutMs: op.timeoutMs,
          maxOutputBytes: op.maxOutputBytes,
          envAllowlist: op.envOverrides ? Object.keys(op.envOverrides) : [],
        },
        trustedOverrideMap: this.trustedOverrideMap,
      });

      const execResult = await this.processManager.runStructuredCommand({
        requestId: frame.requestId,
        workspaceId: frame.workspaceId,
        projectId: frame.projectId,
        cwdRealPath: hostCwd.realTarget,
        invocation,
        timeoutMs: op.timeoutMs ?? 120_000,
        maxOutputBytes: op.maxOutputBytes ?? 2 * 1024 * 1024,
        signal: controller.signal,
      });

      this.logger.info(
        {
          requestId: frame.requestId,
          projectId: frame.projectId,
          executable: invocation.resolvedExecutablePath,
          sha256: invocation.executableSha256,
          status: execResult.status,
        },
        "Companion structured command completed"
      );

      this.sendJson({
        type: "rpc_response",
        requestId: frame.requestId,
        ok: true,
        result: execResult,
      });
    } catch (err) {
      const code =
        err instanceof HostFilesystemError || err instanceof CompanionGitError
          ? err.code
          : typeof (err as { code?: string }).code === "string"
            ? (err as { code: string }).code
            : "COMPANION_EXEC_ERROR";
      const message = err instanceof Error ? err.message : "Companion operation failed.";
      this.sendRpcError(frame.requestId, code, message);
    } finally {
      this.inFlightControllers.delete(frame.requestId);
    }
  }
}

export function createPairingNonce(): string {
  return randomUUID();
}
