import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket, RawData } from "ws";
import { and, eq, inArray } from "drizzle-orm";
import { terminalSessions, withWorkspaceScope, type NexusDatabase } from "@nexus/db";
import {
  DevelopmentWsClientEventSchema,
  type DevelopmentWsServerEvent,
  type WorkspaceRole,
} from "@nexus/shared-types";
import { type CompanionHub } from "./companion-hub.js";
import { type DevelopmentWsTicketStore } from "./development-ws-tickets.js";

/** Application close codes (4000-4999 range reserved for application use). */
const WS_CLOSE_UNAUTHORIZED = 4401;
const WS_CLOSE_COMPANION_OFFLINE = 4403;
const WS_CLOSE_FORBIDDEN = 4403;
const WS_CLOSE_BAD_REQUEST = 4400;
const WS_CLOSE_INTERNAL_ERROR = 4500;

/** Registry of live Development Studio WebSocket sessions for instant revocation on role demotion/removal. */
export class DevelopmentWsSessionRegistry {
  private readonly handlersByScope = new Map<string, Set<(reason: string) => void>>();

  private key(workspaceId: string, userId: string): string {
    return `${workspaceId}:${userId}`;
  }

  register(workspaceId: string, userId: string, revoke: (reason: string) => void): () => void {
    const k = this.key(workspaceId, userId);
    let set = this.handlersByScope.get(k);
    if (!set) {
      set = new Set();
      this.handlersByScope.set(k, set);
    }
    set.add(revoke);
    return () => {
      const current = this.handlersByScope.get(k);
      if (!current) return;
      current.delete(revoke);
      if (current.size === 0) {
        this.handlersByScope.delete(k);
      }
    };
  }

  revokeForWorkspaceUser(workspaceId: string, userId: string, reason: string): number {
    const set = this.handlersByScope.get(this.key(workspaceId, userId));
    if (!set) return 0;
    let count = 0;
    for (const handler of [...set]) {
      count += 1;
      try {
        handler(reason);
      } catch {
        // Ignore broken handlers while closing revoked connections.
      }
    }
    return count;
  }
}

/** Maximum frames buffered while the connection is still being authorized. */
const MAX_PENDING_FRAMES = 64;

interface TerminalSessionRow {
  id: string;
  deviceId: string;
  projectId: string;
  status: string;
}

/**
 * Development Studio browser WebSocket.
 *
 * The socket is authorized by a single-use, 30 second ticket that was itself issued
 * through the CSRF-protected REST plane. It only relays interactive PTY traffic for
 * terminal sessions owned by the authenticated user, project and Companion device.
 */
/** Terminates all active/starting PTY sessions owned by a user inside a workspace (e.g. role demotion). */
export async function terminateUserTerminalSessionsInWorkspace(props: {
  db: NexusDatabase;
  hub: CompanionHub;
  workspaceId: string;
  userId: string;
}): Promise<number> {
  const { db, hub, workspaceId, userId } = props;
  const rows = await withWorkspaceScope(
    db,
    { workspaceId, userId, minimumRole: "viewer", requireActiveWorkspace: false },
    async ({ tx }) =>
      tx
        .update(terminalSessions)
        .set({ status: "terminated", endedAt: new Date() })
        .where(
          and(
            eq(terminalSessions.workspaceId, workspaceId),
            eq(terminalSessions.userId, userId),
            inArray(terminalSessions.status, ["starting", "active"])
          )
        )
        .returning({
          id: terminalSessions.id,
          projectId: terminalSessions.projectId,
          deviceId: terminalSessions.deviceId,
          shellType: terminalSessions.shellType,
        })
  ).catch(() => []);

  for (const row of rows) {
    await hub
      .dispatchRpc({
        deviceId: row.deviceId,
        workspaceId,
        projectId: row.projectId,
        actorUserId: userId,
        actorRole: "member",
        executionMode: row.shellType === "wsl2_bash" ? "wsl2_ubuntu_2404" : "windows_native",
        toolKey: "terminal.pty",
        operation: { kind: "pty_close", sessionId: row.id },
        timeoutMs: 10_000,
      })
      .catch(() => undefined);
  }
  return rows.length;
}

export function registerDevelopmentWebSocket(
  app: FastifyInstance,
  props: {
    db: NexusDatabase;
    hub: CompanionHub;
    wsTickets: DevelopmentWsTicketStore;
    wsSessions?: DevelopmentWsSessionRegistry;
    allowedOrigins: ReadonlySet<string>;
  }
): void {
  const { db, hub, wsTickets, wsSessions, allowedOrigins } = props;

  app.get("/api/v1/development/ws", { websocket: true }, (socket: WebSocket, request: FastifyRequest) => {
    void handleConnection(socket, request);
  });

  async function handleConnection(socket: WebSocket, request: FastifyRequest): Promise<void> {
    // Frames the browser sends immediately after the handshake must not be lost, so the
    // listener is attached synchronously (before the first await) and buffered until the
    // ticket has been validated and the owned session set has been loaded.
    const pendingFrames: RawData[] = [];
    let authorized = false;
    let closed = false;
    let cleanup: (() => void) | null = null;

    /**
     * Frames are processed strictly in arrival order. Interactive terminal input is a
     * byte stream: dispatching concurrently would interleave keystrokes and corrupt the
     * command line the human typed.
     */
    let frameQueue: Promise<void> = Promise.resolve();
    const enqueueFrame = (raw: RawData): void => {
      frameQueue = frameQueue
        .then(() => processFrame(raw))
        .catch((err: unknown) => {
          request.log.error(
            { err: err instanceof Error ? err.message : String(err) },
            "Development Studio WebSocket failed to process a client frame"
          );
        });
    };

    socket.on("message", (raw: RawData) => {
      if (!authorized) {
        if (pendingFrames.length >= MAX_PENDING_FRAMES) {
          socket.close(WS_CLOSE_BAD_REQUEST, "Too many frames before authorization");
          return;
        }
        pendingFrames.push(raw);
        return;
      }
      if (closed) return;
      enqueueFrame(raw);
    });

    // The close handler is attached synchronously so that a disconnect during the
    // authorization handshake still runs the (idempotent) cleanup path.
    const onClosed = (): void => {
      closed = true;
      pendingFrames.length = 0;
      cleanup?.();
      cleanup = null;
    };
    socket.on("close", onClosed);
    socket.on("error", onClosed);

    const originHeader = request.headers.origin;
    let parsedOrigin: string | null = null;
    if (typeof originHeader === "string" && originHeader.trim().length > 0) {
      try {
        const candidate = new URL(originHeader).origin;
        parsedOrigin = candidate === "null" ? null : candidate;
      } catch {
        parsedOrigin = null;
      }
    }
    if (!parsedOrigin || !allowedOrigins.has(parsedOrigin)) {
      socket.close(WS_CLOSE_BAD_REQUEST, "Cross-origin or missing-origin WebSocket rejected");
      return;
    }

    const query = request.query as { ticket?: unknown } | undefined;
    const rawTicket = typeof query?.ticket === "string" ? query.ticket : "";
    const consumed = rawTicket ? wsTickets.consume(rawTicket) : null;
    if (!consumed) {
      socket.close(WS_CLOSE_UNAUTHORIZED, "Invalid or expired WebSocket ticket");
      return;
    }
    const context = consumed;

    if (!hub.isDeviceConnected(context.deviceId)) {
      socket.close(WS_CLOSE_COMPANION_OFFLINE, "Companion workstation is offline");
      return;
    }

    const ownedSessions = new Map<string, TerminalSessionRow>();

    /**
     * Loads the terminal sessions owned by this user/project/device pair.
     * Database failures are surfaced (never silently converted into an empty allow-list)
     * so that authorization can fail closed with an explicit error instead of a
     * misleading "session not found".
     */
    const loadOwnedSessions = async (): Promise<WorkspaceRole> => {
      return withWorkspaceScope(
        db,
        { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "member" },
        async ({ tx, role }) => {
          const rows = await tx
            .select({
              id: terminalSessions.id,
              deviceId: terminalSessions.deviceId,
              projectId: terminalSessions.projectId,
              status: terminalSessions.status,
            })
            .from(terminalSessions)
            .where(
              and(
                eq(terminalSessions.workspaceId, context.workspaceId),
                eq(terminalSessions.projectId, context.projectId),
                eq(terminalSessions.userId, context.userId),
                eq(terminalSessions.deviceId, context.deviceId),
                inArray(terminalSessions.status, ["starting", "active"])
              )
            );

          for (const row of rows) {
            ownedSessions.set(row.id, row);
          }
          return role;
        }
      );
    };

    try {
      await loadOwnedSessions();
    } catch (err) {
      const statusCode =
        typeof err === "object" && err !== null && "statusCode" in err
          ? Number((err as { statusCode?: unknown }).statusCode)
          : 500;
      if (statusCode === 403) {
        socket.close(WS_CLOSE_FORBIDDEN, "Workspace role does not permit terminal execution");
        return;
      }
      request.log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Development Studio WebSocket could not load owned terminal sessions"
      );
      socket.close(WS_CLOSE_INTERNAL_ERROR, "Failed to authorize terminal sessions");
      return;
    }
    if (closed) return;

    const verifyLiveMemberRole = async (): Promise<WorkspaceRole | null> => {
      try {
        return await withWorkspaceScope(
          db,
          { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "member" },
          async ({ role }) => role
        );
      } catch {
        return null;
      }
    };

    const sendEvent = (event: DevelopmentWsServerEvent): void => {
      if (socket.readyState !== socket.OPEN) return;
      try {
        socket.send(JSON.stringify(event));
      } catch {
        // Socket closed mid-write.
      }
    };

    const unsubscribe = hub.subscribeToDeviceEvents(context.deviceId, (event) => {
      if (event.type === "device_offline") {
        const affectedSessionIds = [...ownedSessions.keys()];
        ownedSessions.clear();
        sendEvent({
          type: "error",
          code: event.revoked ? "COMPANION_DEVICE_REVOKED" : "COMPANION_OFFLINE",
          message: event.reason,
        });
        for (const sessionId of affectedSessionIds) {
          sendEvent({ type: "pty_exit", sessionId, exitCode: null });
        }
        if (affectedSessionIds.length > 0) {
          void withWorkspaceScope(
            db,
            { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "viewer" },
            async ({ tx }) => {
              await tx
                .update(terminalSessions)
                .set({ status: "terminated", endedAt: new Date() })
                .where(
                  and(
                    inArray(terminalSessions.id, affectedSessionIds),
                    inArray(terminalSessions.status, ["starting", "active"])
                  )
                );
            }
          ).catch(() => undefined);
        }
        try {
          socket.close(WS_CLOSE_COMPANION_OFFLINE, event.reason);
        } catch {
          // ignore close failure
        }
        return;
      }

      if (!ownedSessions.has(event.sessionId)) return;
      if (event.type === "pty_output") {
        sendEvent({ type: "pty_output", sessionId: event.sessionId, data: event.data });
        return;
      }
      sendEvent({ type: "pty_exit", sessionId: event.sessionId, exitCode: event.exitCode });
      ownedSessions.delete(event.sessionId);
      void withWorkspaceScope(
        db,
        { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx
            .update(terminalSessions)
            .set({ status: "closed", exitCode: event.exitCode, endedAt: new Date() })
            .where(
              and(
                eq(terminalSessions.id, event.sessionId),
                inArray(terminalSessions.status, ["starting", "active"])
              )
            );
        }
      ).catch(() => undefined);
    });

    const isAuthorizedSession = async (sessionId: string): Promise<boolean> => {
      if (ownedSessions.has(sessionId)) return true;
      try {
        await loadOwnedSessions();
      } catch {
        // Fail closed: an unavailable authorization store never grants access.
        return false;
      }
      return ownedSessions.has(sessionId);
    };

    const dispatchPty = async (
      operation:
        | { kind: "pty_write"; sessionId: string; data: string }
        | { kind: "pty_resize"; sessionId: string; cols: number; rows: number }
        | { kind: "pty_close"; sessionId: string },
      actorRole: WorkspaceRole
    ): Promise<void> => {
      await hub.dispatchRpc({
        deviceId: context.deviceId,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        actorUserId: context.userId,
        actorRole,
        executionMode: context.executionMode,
        toolKey: "terminal.pty",
        operation,
        timeoutMs: 15_000,
      });
    };

    const revokeConnectionForRoleChange = (reason: string): void => {
      if (closed) return;
      closed = true;
      sendEvent({
        type: "error",
        code: "VIEWER_EXECUTION_FORBIDDEN",
        message: reason,
      });
      cleanup?.();
      cleanup = null;
      try {
        socket.close(WS_CLOSE_FORBIDDEN, reason);
      } catch {
        // ignore close failure
      }
    };

    const unregisterSession =
      wsSessions?.register(context.workspaceId, context.userId, revokeConnectionForRoleChange) ??
      (() => undefined);

    async function processFrame(raw: RawData): Promise<void> {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw as ArrayBuffer).toString("utf8");

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        sendEvent({ type: "error", code: "MALFORMED_WS_FRAME", message: "Frame is not valid JSON." });
        return;
      }

      const parsed = DevelopmentWsClientEventSchema.safeParse(parsedJson);
      if (!parsed.success) {
        sendEvent({
          type: "error",
          code: "INVALID_WS_FRAME",
          message: "Frame does not match the Development Studio event contract.",
        });
        return;
      }

      const event = parsed.data;
      if (event.type === "heartbeat") {
        sendEvent({ type: "heartbeat", timestamp: new Date().toISOString() });
        return;
      }

      const liveRole = await verifyLiveMemberRole();
      if (!liveRole) {
        revokeConnectionForRoleChange(
          "Workspace role no longer permits interactive workstation terminal execution."
        );
        return;
      }

      if (event.type === "pty_close") {
        if (!(await isAuthorizedSession(event.sessionId))) {
          sendEvent({
            type: "error",
            code: "TERMINAL_SESSION_FORBIDDEN",
            message: "Terminal session does not belong to this user/project/device.",
          });
          return;
        }
        try {
          await dispatchPty({ kind: "pty_close", sessionId: event.sessionId }, liveRole);
          ownedSessions.delete(event.sessionId);
          await withWorkspaceScope(
            db,
            { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "viewer" },
            async ({ tx }) => {
              await tx
                .update(terminalSessions)
                .set({ status: "closed", endedAt: new Date() })
                .where(
                  and(
                    eq(terminalSessions.id, event.sessionId),
                    inArray(terminalSessions.status, ["starting", "active"])
                  )
                );
            }
          ).catch(() => undefined);
        } catch (err) {
          sendEvent({
            type: "error",
            code: "TERMINAL_CLOSE_FAILED",
            message: err instanceof Error ? err.message : "Failed to close terminal session.",
          });
        }
        return;
      }

      if (!(await isAuthorizedSession(event.sessionId))) {
        sendEvent({
          type: "error",
          code: "TERMINAL_SESSION_FORBIDDEN",
          message: "Terminal session does not belong to this user/project/device.",
        });
        return;
      }

      try {
        if (event.type === "pty_input") {
          await dispatchPty(
            {
              kind: "pty_write",
              sessionId: event.sessionId,
              data: event.data,
            },
            liveRole
          );
        } else {
          await dispatchPty(
            {
              kind: "pty_resize",
              sessionId: event.sessionId,
              cols: event.cols,
              rows: event.rows,
            },
            liveRole
          );
        }
      } catch (err) {
        sendEvent({
          type: "error",
          code: "TERMINAL_DISPATCH_FAILED",
          message: err instanceof Error ? err.message : "Failed to relay terminal input.",
        });
      }
    }

    cleanup = () => {
      unregisterSession();
      unsubscribe();
      const activeSessionIds = [...ownedSessions.keys()];
      ownedSessions.clear();
      if (activeSessionIds.length === 0) return;

      // Reliable lifecycle cleanup: terminate every host shell this socket owned and
      // mark the persisted sessions terminated so no orphaned PTY survives the browser.
      const cleanupRole: WorkspaceRole = context.role === "viewer" ? "member" : context.role;
      void (async () => {
        for (const sessionId of activeSessionIds) {
          await Promise.allSettled([
            withWorkspaceScope(
              db,
              { workspaceId: context.workspaceId, userId: context.userId, minimumRole: "viewer" },
              async ({ tx }) => {
                await tx
                  .update(terminalSessions)
                  .set({ status: "terminated", endedAt: new Date() })
                  .where(
                    and(
                      eq(terminalSessions.id, sessionId),
                      inArray(terminalSessions.status, ["starting", "active"])
                    )
                  );
              }
            ),
            dispatchPty({ kind: "pty_close", sessionId }, cleanupRole),
          ]);
        }
      })();
    };

    authorized = true;
    const buffered = pendingFrames.splice(0, pendingFrames.length);
    for (const raw of buffered) {
      enqueueFrame(raw);
    }
    await frameQueue;

    sendEvent({ type: "heartbeat", timestamp: new Date().toISOString() });
  }
}
