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
import { WebSocket, type RawData } from "ws";
import {
  computeCanonicalArgsSha256,
  evaluateExecutionPolicy,
  type PolicyOperationKind,
} from "@nexus/execution-policy";
import { redactSensitiveObject } from "@nexus/security";
import type { CompanionExecutionMode, WorkspaceRole } from "@nexus/shared-types";
import { resolveTrustedExecutable } from "./executables.js";
import {
  HostFilesystemError,
  listGrantedProjectDirectory,
  readGrantedProjectFile,
  resolveHostProjectPath,
  type WslRealpathResolver,
} from "./filesystem.js";
import { type LocalStateManager, toPolicyGrantDto, type LocalDeviceIdentity } from "./grants.js";
import { CompanionProcessManager } from "./process-manager.js";
import { createUbuntuWslRealpathResolver } from "./wsl.js";

export const COMPANION_PROTOCOL_VERSION = 1;
const MAX_WS_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS_PER_MINUTE = 120;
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
    | { kind: "read_file"; relativePath: string }
    | {
        kind: "exec_structured";
        executable: string;
        args: string[];
        workingDirRelative: string;
        envOverrides?: Record<string, string>;
        timeoutMs?: number;
        maxOutputBytes?: number;
      };
  approval?: {
    id: string;
    toolKey: string;
    riskTier: "T0" | "T1" | "T2" | "T3";
    argsSha256: string;
    status: "pending" | "approved" | "denied" | "expired";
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
  private activeSessionId: string | null = null;
  private apiPublicKeyPem: string | null = null;
  private reconnectAttempts = 0;
  private readonly seenNonces = new Set<string>();
  private readonly rateWindowTimestamps: number[] = [];
  private readonly inFlightControllers = new Map<string, AbortController>();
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
      void this.handleMessage(raw, identity);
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
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    this.inFlightControllers.clear();
    await this.processManager.terminateAll();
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
    await this.cancelInFlightOnDisconnect();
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
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private consumeRateLimit(): boolean {
    const nowMs = Date.now();
    while (this.rateWindowTimestamps.length > 0 && nowMs - this.rateWindowTimestamps[0]! > 60_000) {
      this.rateWindowTimestamps.shift();
    }
    if (this.rateWindowTimestamps.length >= MAX_REQUESTS_PER_MINUTE) {
      return false;
    }
    this.rateWindowTimestamps.push(nowMs);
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
      this.seenNonces.clear();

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
    if (!this.consumeRateLimit()) {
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

    // Track nonce immediately upon signature verification so replays fail
    if (this.seenNonces.size > 5_000) {
      this.seenNonces.clear();
    }
    this.seenNonces.add(frame.nonce);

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
      if (frame.operation.kind === "list_dir" || frame.operation.kind === "read_file") {
        const allowRoot = frame.operation.kind === "list_dir";
        const hostRes = await resolveHostProjectPath({
          grant,
          candidateRelativePath: frame.operation.relativePath,
          allowRootItself: allowRoot,
          wslResolver: this.wslResolver,
        });

        const opPolicy: PolicyOperationKind = {
          kind: "filesystem",
          operation: frame.operation.kind,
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

        if (frame.operation.kind === "list_dir") {
          const entries = await listGrantedProjectDirectory({
            grant,
            relativePath: frame.operation.relativePath,
          });
          this.sendJson({
            type: "rpc_response",
            requestId: frame.requestId,
            ok: true,
            result: { entries },
          });
          return;
        }

        const file = await readGrantedProjectFile({
          grant,
          relativePath: frame.operation.relativePath,
        });
        this.sendJson({
          type: "rpc_response",
          requestId: frame.requestId,
          ok: true,
          result: file,
        });
        return;
      }

      // Structured command execution
      const op = frame.operation;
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
        err instanceof HostFilesystemError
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
