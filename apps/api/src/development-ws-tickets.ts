import { randomBytes } from "node:crypto";
import type { CompanionExecutionMode, WorkspaceRole } from "@nexus/shared-types";

const DEFAULT_TICKET_TTL_MS = 30_000;
const DEFAULT_MAX_TICKETS = 10_000;

export class DevelopmentWsTicketCapacityError extends Error {
  readonly code = "WS_TICKET_CAPACITY_EXCEEDED";
  readonly statusCode = 429;

  constructor(message = "Development WebSocket ticket capacity reached; retry shortly.") {
    super(message);
    this.name = "DevelopmentWsTicketCapacityError";
  }
}

export interface DevelopmentWsTicketContext {
  userId: string;
  workspaceId: string;
  projectId: string;
  deviceId: string;
  executionMode: CompanionExecutionMode;
  role: WorkspaceRole;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface IssuedDevelopmentWsTicket {
  ticket: string;
  expiresAt: string;
}

/**
 * Single-use, short-lived tickets that authorize exactly one Development Studio
 * WebSocket connection. Tickets are bound to the issuing user, workspace, project and
 * Companion device, so a stolen ticket can never be replayed against another scope.
 */
export class DevelopmentWsTicketStore {
  private readonly tickets = new Map<string, DevelopmentWsTicketContext>();
  private readonly ttlMs: number;
  private readonly maxTickets: number;

  constructor(options?: { ttlMs?: number; maxTickets?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_TICKET_TTL_MS;
    this.maxTickets = Math.max(1, options?.maxTickets ?? DEFAULT_MAX_TICKETS);
  }

  get size(): number {
    return this.tickets.size;
  }

  issue(context: {
    userId: string;
    workspaceId: string;
    projectId: string;
    deviceId: string;
    executionMode: CompanionExecutionMode;
    role: WorkspaceRole;
  }): IssuedDevelopmentWsTicket {
    this.sweep();
    if (this.tickets.size >= this.maxTickets) {
      throw new DevelopmentWsTicketCapacityError();
    }
    const ticket = randomBytes(32).toString("base64url");
    const issuedAtMs = Date.now();
    const expiresAtMs = issuedAtMs + this.ttlMs;
    this.tickets.set(ticket, {
      ...context,
      issuedAtMs,
      expiresAtMs,
    });
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Consumes a ticket exactly once. Expired or unknown tickets are rejected. */
  consume(ticket: string): DevelopmentWsTicketContext | null {
    this.sweep();
    const found = this.tickets.get(ticket);
    if (!found) return null;
    this.tickets.delete(ticket);
    if (found.expiresAtMs <= Date.now()) return null;
    return found;
  }

  /** Revokes all unconsumed tickets owned by a user inside a workspace (e.g. role demotion/removal). */
  revokeForWorkspaceUser(workspaceId: string, userId: string): number {
    let removed = 0;
    for (const [ticket, context] of this.tickets.entries()) {
      if (context.workspaceId === workspaceId && context.userId === userId) {
        this.tickets.delete(ticket);
        removed += 1;
      }
    }
    return removed;
  }

  /** Removes expired tickets. Called opportunistically on issue/consume. */
  sweep(): void {
    const nowMs = Date.now();
    for (const [ticket, context] of this.tickets.entries()) {
      if (context.expiresAtMs <= nowMs) {
        this.tickets.delete(ticket);
      }
    }
  }
}
