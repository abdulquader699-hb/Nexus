import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { WebSocket, RawData } from "ws";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  companionDevices,
  projectLocalBindings,
  securityAuditEvents,
  terminalSessions,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import { computeCanonicalArgsSha256 } from "@nexus/execution-policy";
import { hashDeletedEntityId } from "@nexus/security";
import type { CompanionExecutionMode, WorkspaceRole } from "@nexus/shared-types";

/**
 * Companion tunnel protocol version.
 *
 * v2 (Stage 3.2 Increment 1) adds filesystem write/patch task operations, the
 * interactive PTY session lifecycle, and the asynchronous `pty_output` / `pty_exit`
 * event frames the API fans out to Development Studio browser sessions.
 * See docs/DECISIONS.md (D-034).
 */
const COMPANION_PROTOCOL_VERSION = 2;
const CHALLENGE_TTL_MS = 30_000;
const SESSION_TTL_MS = 15 * 60_000;

interface ActiveSocketSession {
  deviceId: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  publicKeyPem: string;
  socket: WebSocket;
  connectedAt: Date;
  lastHeartbeatAt: Date;
  expiresAtMs: number;
}

interface PendingRpcCall {
  requestId: string;
  deviceId: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingChallenge {
  deviceId: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  nonce: string;
  publicKeyPem: string;
  expiresAtMs: number;
}

export class CompanionHubError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly preDispatch: boolean;

  constructor(statusCode: number, code: string, message: string, preDispatch = false) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.preDispatch = preDispatch;
  }
}

export type CompanionRpcOperation =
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

/**
 * Asynchronous Companion -> API event frames (protocol v2).
 * These are emitted outside the request/response envelope and relayed to the
 * Development Studio browser WebSocket that owns the interactive session.
 */
export type CompanionDeviceEvent =
  | { type: "pty_output"; sessionId: string; data: string }
  | { type: "pty_exit"; sessionId: string; exitCode: number | null }
  | { type: "device_offline"; reason: string; revoked: boolean };

export type CompanionDeviceEventHandler = (event: CompanionDeviceEvent) => void;

function canonicalizeRpcEnvelopeForSignature(envelope: Record<string, unknown>): string {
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

/**
 * Control-plane WebSocket hub holding outbound Ed25519-authenticated Companion connections.
 */
export class CompanionHub {
  private readonly db: NexusDatabase;
  private readonly apiPrivateKey: KeyObject;
  private readonly apiPublicKeyPem: string;
  private readonly sessionsByDeviceId = new Map<string, ActiveSocketSession>();
  private readonly pendingRpcById = new Map<string, PendingRpcCall>();
  private readonly deviceEventHandlers = new Map<string, Set<CompanionDeviceEventHandler>>();

  constructor(db: NexusDatabase) {
    this.db = db;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    this.apiPrivateKey = privateKey;
    this.apiPublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  isDeviceConnected(deviceId: string): boolean {
    const sess = this.sessionsByDeviceId.get(deviceId);
    if (!sess) return false;
    return sess.socket.readyState === sess.socket.OPEN && sess.expiresAtMs > Date.now();
  }

  /**
   * Registers a listener for asynchronous Companion device events (PTY output/exit).
   * Returns an unsubscribe function so callers can release the listener on disconnect.
   */
  subscribeToDeviceEvents(
    deviceId: string,
    handler: CompanionDeviceEventHandler
  ): () => void {
    const existing = this.deviceEventHandlers.get(deviceId) ?? new Set<CompanionDeviceEventHandler>();
    existing.add(handler);
    this.deviceEventHandlers.set(deviceId, existing);
    return () => {
      const current = this.deviceEventHandlers.get(deviceId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.deviceEventHandlers.delete(deviceId);
      }
    };
  }

  private emitDeviceEvent(deviceId: string, event: CompanionDeviceEvent): void {
    const handlers = this.deviceEventHandlers.get(deviceId);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(event);
      } catch {
        // A broken consumer must never break the Companion tunnel.
      }
    }
  }

  private async markDeviceTerminalSessionsTerminated(
    workspaceId: string,
    userId: string,
    deviceId: string
  ): Promise<void> {
    await withWorkspaceScope(
      this.db,
      { workspaceId, userId, requireActiveWorkspace: false },
      async ({ tx }) => {
        await tx
          .update(terminalSessions)
          .set({ status: "terminated", endedAt: new Date() })
          .where(
            and(
              eq(terminalSessions.workspaceId, workspaceId),
              eq(terminalSessions.userId, userId),
              eq(terminalSessions.deviceId, deviceId),
              inArray(terminalSessions.status, ["starting", "active"])
            )
          );
      }
    ).catch(() => undefined);
  }

  async attachSocket(socket: WebSocket): Promise<void> {
    let pendingChallenge: PendingChallenge | null = null;
    let activeSession: ActiveSocketSession | null = null;

    const cleanupConnection = () => {
      if (activeSession && this.sessionsByDeviceId.get(activeSession.deviceId)?.sessionId === activeSession.sessionId) {
        const closedSession = activeSession;
        this.sessionsByDeviceId.delete(closedSession.deviceId);
        this.rejectPendingForDevice(
          closedSession.deviceId,
          new CompanionHubError(503, "COMPANION_DISCONNECTED", "Companion connection closed before completion.")
        );
        this.emitDeviceEvent(closedSession.deviceId, {
          type: "device_offline",
          reason: "Companion workstation disconnected.",
          revoked: false,
        });
        void this.markDeviceTerminalSessionsTerminated(
          closedSession.workspaceId,
          closedSession.userId,
          closedSession.deviceId
        );
      }
      activeSession = null;
      pendingChallenge = null;
    };

    socket.on("close", cleanupConnection);
    socket.on("error", cleanupConnection);

    socket.on("message", (raw: RawData) => {
      void (async () => {
        const text =
          typeof raw === "string"
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Buffer.concat(raw as Buffer[]).toString("utf8");

        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(text) as Record<string, unknown>;
        } catch {
          socket.close(1003, "Invalid JSON frame");
          return;
        }

        const frameType = frame.type;

        if (!activeSession) {
          if (frameType === "hello") {
            const protocolVersion = Number(frame.protocolVersion);
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId : "";
            const workspaceId = typeof frame.workspaceId === "string" ? frame.workspaceId : "";
            if (
              protocolVersion !== COMPANION_PROTOCOL_VERSION ||
              !/^[0-9a-f-]{36}$/i.test(deviceId) ||
              !/^[0-9a-f-]{36}$/i.test(workspaceId)
            ) {
              socket.close(1002, "Malformed hello frame");
              return;
            }

            const deviceRow = await this.db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT set_config('app.companion_auth_device_id', ${deviceId}, true), set_config('app.current_workspace_id', ${workspaceId}, true)`
              );
              const [found] = await tx
                .select({
                  id: companionDevices.id,
                  workspaceId: companionDevices.workspaceId,
                  userId: companionDevices.userId,
                  publicKeyPem: companionDevices.publicKeyPem,
                  status: companionDevices.status,
                })
                .from(companionDevices)
                .where(
                  and(
                    eq(companionDevices.id, deviceId),
                    eq(companionDevices.workspaceId, workspaceId)
                  )
                )
                .limit(1);
              return found;
            });

            if (!deviceRow || deviceRow.status !== "active") {
              socket.send(
                JSON.stringify({
                  type: "device_revoked",
                  reason: deviceRow ? "Device has been revoked." : "Unknown or unauthorized device.",
                })
              );
              socket.close(4003, "Device revoked or unknown");
              return;
            }

            const nonce = randomBytes(32).toString("base64url");
            const sessionId = randomUUID();
            const expiresAtMs = Date.now() + CHALLENGE_TTL_MS;
            pendingChallenge = {
              deviceId: deviceRow.id,
              workspaceId: deviceRow.workspaceId,
              userId: deviceRow.userId,
              sessionId,
              nonce,
              publicKeyPem: deviceRow.publicKeyPem,
              expiresAtMs,
            };

            socket.send(
              JSON.stringify({
                type: "auth_challenge",
                protocolVersion: COMPANION_PROTOCOL_VERSION,
                nonce,
                sessionId,
                expiresAt: new Date(expiresAtMs).toISOString(),
              })
            );
            return;
          }

          if (frameType === "auth_response" && pendingChallenge) {
            if (
              Date.now() > pendingChallenge.expiresAtMs ||
              frame.sessionId !== pendingChallenge.sessionId ||
              typeof frame.signatureBase64 !== "string"
            ) {
              socket.close(4001, "Challenge expired or session mismatch");
              return;
            }

            const message = Buffer.from(
              `nexus:companion:auth:v1:${pendingChallenge.nonce}:${pendingChallenge.deviceId}:${pendingChallenge.workspaceId}:${pendingChallenge.sessionId}`,
              "utf8"
            );

            let sigOk: boolean;
            try {
              sigOk = verify(
                null,
                message,
                createPublicKey(pendingChallenge.publicKeyPem),
                Buffer.from(frame.signatureBase64, "base64")
              );
            } catch {
              sigOk = false;
            }

            if (!sigOk) {
              socket.close(4001, "Invalid Ed25519 challenge signature");
              return;
            }

            const targetChallenge = pendingChallenge;
            pendingChallenge = null;

            // Verify device was not revoked concurrently and update last_seen_at
            const activeRow = await this.db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT set_config('app.companion_auth_device_id', ${targetChallenge.deviceId}, true), set_config('app.current_workspace_id', ${targetChallenge.workspaceId}, true)`
              );
              const [updated] = await tx
                .update(companionDevices)
                .set({ lastSeenAt: new Date() })
                .where(
                  and(
                    eq(companionDevices.id, targetChallenge.deviceId),
                    eq(companionDevices.workspaceId, targetChallenge.workspaceId),
                    eq(companionDevices.status, "active")
                  )
                )
                .returning({ id: companionDevices.id });
              return updated;
            });

            if (!activeRow) {
              socket.send(JSON.stringify({ type: "device_revoked", reason: "Device revoked." }));
              socket.close(4003, "Device revoked");
              return;
            }

            // Close any superseded socket for the same deviceId cleanly
            const previous = this.sessionsByDeviceId.get(targetChallenge.deviceId);
            if (previous && previous.socket !== socket) {
              try {
                previous.socket.close(4000, "Superseded by newer Companion session");
              } catch {
                // ignore
              }
            }

            const sessionExpiresAtMs = Date.now() + SESSION_TTL_MS;
            activeSession = {
              deviceId: targetChallenge.deviceId,
              workspaceId: targetChallenge.workspaceId,
              userId: targetChallenge.userId,
              sessionId: targetChallenge.sessionId,
              publicKeyPem: targetChallenge.publicKeyPem,
              socket,
              connectedAt: new Date(),
              lastHeartbeatAt: new Date(),
              expiresAtMs: sessionExpiresAtMs,
            };
            this.sessionsByDeviceId.set(targetChallenge.deviceId, activeSession);

            socket.send(
              JSON.stringify({
                type: "auth_ok",
                protocolVersion: COMPANION_PROTOCOL_VERSION,
                sessionId: targetChallenge.sessionId,
                expiresAt: new Date(sessionExpiresAtMs).toISOString(),
                apiPublicKeyPem: this.apiPublicKeyPem,
              })
            );
            return;
          }

          socket.close(4001, "Expected Ed25519 authentication handshake");
          return;
        }

        // Authenticated Companion session frame handling
        if (frameType === "heartbeat") {
          activeSession.lastHeartbeatAt = new Date();
          activeSession.expiresAtMs = Date.now() + SESSION_TTL_MS;
          const devId = activeSession.deviceId;
          const wsId = activeSession.workspaceId;
          const usrId = activeSession.userId;
          await withWorkspaceScope(
            this.db,
            { workspaceId: wsId, userId: usrId, requireActiveWorkspace: false },
            async ({ tx }) => {
              await tx
                .update(companionDevices)
                .set({ lastSeenAt: new Date() })
                .where(
                  and(
                    eq(companionDevices.id, devId),
                    eq(companionDevices.workspaceId, wsId),
                    eq(companionDevices.userId, usrId)
                  )
                );
            }
          ).catch(() => undefined);

          socket.send(JSON.stringify({ type: "heartbeat_ack", timestamp: new Date().toISOString() }));
          return;
        }

        if (frameType === "grant_revoked") {
          const projectId = typeof frame.projectId === "string" ? frame.projectId : "";
          const wsId = activeSession.workspaceId;
          const usrId = activeSession.userId;
          const devId = activeSession.deviceId;
          if (/^[0-9a-f-]{36}$/i.test(projectId)) {
            await withWorkspaceScope(
              this.db,
              { workspaceId: wsId, userId: usrId, requireActiveWorkspace: false },
              async ({ tx }) => {
                await tx
                  .update(projectLocalBindings)
                  .set({ isActive: false, revokedAt: new Date(), updatedAt: new Date() })
                  .where(
                    and(
                      eq(projectLocalBindings.workspaceId, wsId),
                      eq(projectLocalBindings.projectId, projectId),
                      eq(projectLocalBindings.userId, usrId),
                      eq(projectLocalBindings.deviceId, devId)
                    )
                  );
                await tx.insert(securityAuditEvents).values({
                  workspaceId: wsId,
                  actorUserId: usrId,
                  actorUserIdHash: hashDeletedEntityId("user", usrId),
                  action: "companion.local_grant_revoked",
                  resourceType: "project_local_binding",
                  resourceId: projectId,
                  metadata: { deviceId: devId, source: "companion_local_notification" },
                });
              }
            ).catch(() => undefined);
          }
          return;
        }

        if (frameType === "rpc_response") {
          const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
          const pending = this.pendingRpcById.get(requestId);
          if (!pending || pending.deviceId !== activeSession.deviceId) {
            return;
          }
          this.pendingRpcById.delete(requestId);
          clearTimeout(pending.timer);

          if (frame.ok === true) {
            pending.resolve(frame.result);
          } else {
            const errCode = typeof frame.errorCode === "string" ? frame.errorCode : "COMPANION_REJECTED";
            const errMsg =
              typeof frame.errorMessage === "string" ? frame.errorMessage : "Companion rejected request.";
            const statusCode =
              errCode.includes("GRANT") || errCode.includes("DENIED") || errCode.includes("IMMUTABLE")
                ? 403
                : 409;
            pending.reject(new CompanionHubError(statusCode, errCode, errMsg));
          }
          return;
        }

        // Protocol v2: asynchronous interactive terminal events relayed to Development Studio.
        if (frameType === "pty_output" || frameType === "pty_exit") {
          const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : "";
          if (!/^[0-9a-f-]{36}$/i.test(sessionId)) {
            return;
          }
          if (frameType === "pty_output") {
            const data = typeof frame.data === "string" ? frame.data : "";
            if (data.length === 0) return;
            this.emitDeviceEvent(activeSession.deviceId, { type: "pty_output", sessionId, data });
            return;
          }
          const exitCode =
            typeof frame.exitCode === "number" && Number.isInteger(frame.exitCode)
              ? frame.exitCode
              : null;
          this.emitDeviceEvent(activeSession.deviceId, { type: "pty_exit", sessionId, exitCode });
        }
      })();
    });
  }

  private rejectPendingForDevice(deviceId: string, err: Error): void {
    for (const [reqId, pending] of this.pendingRpcById.entries()) {
      if (pending.deviceId === deviceId) {
        clearTimeout(pending.timer);
        this.pendingRpcById.delete(reqId);
        pending.reject(err);
      }
    }
  }

  revokeAndDisconnectDevice(deviceId: string, reason = "Device revoked"): boolean {
    const sess = this.sessionsByDeviceId.get(deviceId);
    this.rejectPendingForDevice(
      deviceId,
      new CompanionHubError(403, "COMPANION_DEVICE_REVOKED", reason)
    );
    if (!sess) {
      return false;
    }
    this.sessionsByDeviceId.delete(deviceId);
    this.emitDeviceEvent(deviceId, {
      type: "device_offline",
      reason,
      revoked: true,
    });
    void this.markDeviceTerminalSessionsTerminated(sess.workspaceId, sess.userId, deviceId);
    try {
      if (sess.socket.readyState === sess.socket.OPEN) {
        sess.socket.send(JSON.stringify({ type: "device_revoked", reason }));
      }
      sess.socket.close(4003, reason);
    } catch {
      // ignore close failure
    }
    return true;
  }

  disconnectUserDevicesInWorkspace(workspaceId: string, userId: string): number {
    let closed = 0;
    for (const sess of [...this.sessionsByDeviceId.values()]) {
      if (sess.workspaceId === workspaceId && sess.userId === userId) {
        if (this.revokeAndDisconnectDevice(sess.deviceId, "Workspace membership removed")) {
          closed += 1;
        }
      }
    }
    return closed;
  }

  /**
   * Aborts active RPCs and closes live sockets when a member is demoted to viewer
   * without erasing local pairing identity (WS close 4008, non-4003).
   * In-flight RPCs reject cleanly with VIEWER_EXECUTION_FORBIDDEN so durable approvals
   * record `ambiguous_disconnect` rather than false cancellation.
   */
  suspendUserDevicesInWorkspace(
    workspaceId: string,
    userId: string,
    reason = "Workspace role demoted to viewer."
  ): number {
    let closed = 0;
    for (const sess of [...this.sessionsByDeviceId.values()]) {
      if (sess.workspaceId === workspaceId && sess.userId === userId) {
        this.rejectPendingForDevice(
          sess.deviceId,
          new CompanionHubError(403, "VIEWER_EXECUTION_FORBIDDEN", reason)
        );
        this.sessionsByDeviceId.delete(sess.deviceId);
        this.emitDeviceEvent(sess.deviceId, {
          type: "device_offline",
          reason,
          revoked: false,
        });
        void this.markDeviceTerminalSessionsTerminated(sess.workspaceId, sess.userId, sess.deviceId);
        try {
          sess.socket.close(4008, reason);
        } catch {
          // ignore close failure
        }
        closed += 1;
      }
    }
    return closed;
  }

  async dispatchRpc<T = unknown>(params: {
    deviceId: string;
    workspaceId: string;
    projectId: string;
    actorUserId: string;
    actorRole: WorkspaceRole;
    executionMode: CompanionExecutionMode;
    toolKey: string;
    operation: CompanionRpcOperation;
    approval?: {
      id: string;
      toolKey: string;
      riskTier: "T0" | "T1" | "T2" | "T3";
      argsSha256: string;
      status: "pending" | "approved" | "executing" | "consumed" | "denied" | "expired";
      expiresAt: string;
    } | null;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const sess = this.sessionsByDeviceId.get(params.deviceId);
    if (!sess || sess.socket.readyState !== sess.socket.OPEN || sess.expiresAtMs <= Date.now()) {
      throw new CompanionHubError(
        503,
        "COMPANION_OFFLINE",
        "Target Companion workstation is not currently connected.",
        true
      );
    }
    if (sess.workspaceId !== params.workspaceId || sess.userId !== params.actorUserId) {
      throw new CompanionHubError(
        403,
        "COMPANION_DEVICE_FORBIDDEN",
        "Paired Companion device does not belong to the requesting user/workspace.",
        true
      );
    }

    const requestId = randomUUID();
    const nonce = randomBytes(24).toString("base64url");
    const timeoutMs = Math.max(1_000, Math.min(params.timeoutMs ?? 30_000, 615_000));
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + timeoutMs);
    const argsSha256 = computeCanonicalArgsSha256(params.toolKey, params.operation);

    const unsignedEnvelope = {
      type: "rpc_request" as const,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId,
      sessionId: sess.sessionId,
      nonce,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      executionMode: params.executionMode,
      toolKey: params.toolKey,
      argsSha256,
      operation: params.operation,
      approval: params.approval ?? null,
    };

    const signatureBase64 = sign(
      null,
      Buffer.from(canonicalizeRpcEnvelopeForSignature(unsignedEnvelope), "utf8"),
      this.apiPrivateKey
    ).toString("base64");

    return new Promise<T>((resolvePromise, rejectPromise) => {
      if (params.signal?.aborted) {
        rejectPromise(
          new CompanionHubError(499, "REQUEST_CANCELLED", "Request aborted prior to dispatch.", true)
        );
        return;
      }

      const timer = setTimeout(() => {
        this.pendingRpcById.delete(requestId);
        if (sess.socket.readyState === sess.socket.OPEN) {
          sess.socket.send(JSON.stringify({ type: "cancel_request", requestId }));
        }
        rejectPromise(new CompanionHubError(504, "COMPANION_TIMEOUT", "Companion RPC timed out."));
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        this.pendingRpcById.delete(requestId);
        if (sess.socket.readyState === sess.socket.OPEN) {
          sess.socket.send(JSON.stringify({ type: "cancel_request", requestId }));
        }
        rejectPromise(new CompanionHubError(499, "REQUEST_CANCELLED", "Cancelled by user/caller."));
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingRpcById.set(requestId, {
        requestId,
        deviceId: params.deviceId,
        timer,
        resolve: (val) => {
          params.signal?.removeEventListener("abort", onAbort);
          resolvePromise(val as T);
        },
        reject: (err) => {
          params.signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
      });

      try {
        sess.socket.send(JSON.stringify({ ...unsignedEnvelope, signatureBase64 }));
      } catch {
        clearTimeout(timer);
        this.pendingRpcById.delete(requestId);
        params.signal?.removeEventListener("abort", onAbort);
        rejectPromise(
          new CompanionHubError(
            503,
            "COMPANION_OFFLINE",
            "Failed to send task to Companion workstation socket.",
            true
          )
        );
      }
    });
  }

  closeAll(): void {
    for (const sess of [...this.sessionsByDeviceId.values()]) {
      try {
        sess.socket.close(1001, "API server shutting down");
      } catch {
        // ignore
      }
    }
    this.sessionsByDeviceId.clear();
    for (const pending of this.pendingRpcById.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CompanionHubError(503, "API_SHUTDOWN", "Server shutting down."));
    }
    this.pendingRpcById.clear();
  }
}
