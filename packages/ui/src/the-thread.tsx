import * as React from "react";
import { cn } from "./cn.js";

export type ThreadStatus = "idle" | "active" | "verified" | "error";

export interface TheThreadProps {
  status?: ThreadStatus;
  label?: string;
  className?: string;
}

/**
 * "The Thread" — NEXUS's luminous line motif representing real work travelling from idea to verified result.
 * Strictly static when idle; animates only when real work is active (`status === "active"`).
 */
export function TheThread({
  status = "idle",
  label,
  className,
}: TheThreadProps): React.ReactElement {
  const strokeColor =
    status === "verified"
      ? "var(--nexus-success)"
      : status === "error"
        ? "var(--nexus-error)"
        : status === "active"
          ? "url(#nexus-thread-gradient)"
          : "var(--nexus-border)";

  return (
    <div
      className={cn("flex flex-wrap items-center gap-2.5", className)}
      role="status"
      aria-live="polite"
      aria-label={label ?? `Execution thread status: ${status}`}
      data-thread-status={status}
    >
      <svg
        viewBox="0 0 120 12"
        width="112"
        height="12"
        className="h-3 w-28 shrink-0 overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="nexus-thread-gradient" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="var(--nexus-intelligence)" />
            <stop offset="50%" stopColor="var(--nexus-development)" />
            <stop offset="100%" stopColor="var(--nexus-automation)" />
          </linearGradient>
        </defs>
        <path
          d="M 2 6 L 34 6 L 44 2 L 56 10 L 66 6 L 118 6"
          fill="none"
          stroke="var(--nexus-border)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M 2 6 L 34 6 L 44 2 L 56 10 L 66 6 L 118 6"
          fill="none"
          stroke={strokeColor}
          strokeWidth={status === "idle" ? "1.5" : "2"}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={status === "active" ? "28 16" : undefined}
          style={
            status === "active"
              ? { animation: "nexus-thread-travel 1.4s linear infinite" }
              : undefined
          }
        />
        <circle
          cx={status === "verified" ? 118 : status === "active" ? 66 : 2}
          cy={6}
          r={status === "idle" ? 2 : 3}
          fill={
            status === "verified"
              ? "var(--nexus-success)"
              : status === "error"
                ? "var(--nexus-error)"
                : status === "active"
                  ? "var(--nexus-development)"
                  : "var(--nexus-muted-text)"
          }
        />
      </svg>
      {label ? (
        <span className="text-xs text-[var(--nexus-muted-text)]">{label}</span>
      ) : null}
    </div>
  );
}
