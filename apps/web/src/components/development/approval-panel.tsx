"use client";

import * as React from "react";
import type { DevelopmentApprovalRequestDto } from "@nexus/shared-types";
import { Badge, Button } from "@nexus/ui";

export interface ApprovalPanelProps {
  approvals: DevelopmentApprovalRequestDto[];
  retryReadyIds: Set<string>;
  onDecide: (approvalId: string, decision: "approve" | "deny") => Promise<void>;
  onExecuteApproved: (approval: DevelopmentApprovalRequestDto) => Promise<void>;
}

export function ApprovalPanel({
  approvals,
  retryReadyIds,
  onDecide,
  onExecuteApproved,
}: ApprovalPanelProps): React.ReactElement {
  const [busyId, setBusyId] = React.useState<string | null>(null);

  if (approvals.length === 0) {
    return (
      <p className="text-xs text-[var(--nexus-muted-text)]" data-testid="development-approvals-empty">
        No pending or historical T2/T3 workstation approvals for this project.
      </p>
    );
  }

  return (
    <div className="space-y-2 text-xs" data-testid="development-approvals-list">
      {approvals.map((item) => {
        const isPending = item.status === "pending";
        const isApproved = item.status === "approved";
        const canExecuteRetry = isApproved && (item.canReplay || retryReadyIds.has(item.id));
        const tone =
          item.status === "consumed" && item.executionOutcome === "succeeded"
            ? "success"
            : item.status === "denied" ||
                item.status === "expired" ||
                item.executionOutcome === "failed" ||
                item.executionOutcome === "ambiguous_disconnect"
              ? "error"
              : "warning";

        return (
          <div
            key={item.id}
            data-testid={`approval-item-${item.id}`}
            className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] p-2.5"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="development">{item.riskTier}</Badge>
                <Badge tone={tone}>
                  {item.status}
                  {item.status === "consumed" ? ` (${item.executionOutcome})` : ""}
                </Badge>
                <span className="font-mono text-[11px] font-medium text-[var(--nexus-text)]">
                  {item.actionKind}
                </span>
              </div>
              <p className="break-words text-[var(--nexus-text)]">{item.summary}</p>
              <p className="break-all font-mono text-[10px] text-[var(--nexus-muted-text)]">
                target: {item.targetLabel} · digest:{item.payloadSha256.slice(0, 12)}
              </p>
              {item.executionError && (
                <p className="text-[11px] text-[var(--nexus-error)]">{item.executionError}</p>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {isPending && (
                <>
                  <Button
                    size="sm"
                    disabled={busyId === item.id}
                    onClick={async () => {
                      setBusyId(item.id);
                      try {
                        await onDecide(item.id, "approve");
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    Approve & Run
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busyId === item.id}
                    onClick={async () => {
                      setBusyId(item.id);
                      try {
                        await onDecide(item.id, "deny");
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    Deny
                  </Button>
                </>
              )}
              {canExecuteRetry && (
                <Button
                  size="sm"
                  disabled={busyId === item.id}
                  onClick={async () => {
                    setBusyId(item.id);
                    try {
                      await onExecuteApproved(item);
                    } finally {
                      setBusyId(null);
                    }
                  }}
                >
                  Execute Approved
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
