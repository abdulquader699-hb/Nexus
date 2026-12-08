import * as React from "react";
import { cn } from "./cn.js";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  hasError?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, hasError, ...props }, ref) => (
    <input
      ref={ref}
      aria-invalid={hasError || undefined}
      className={cn(
        "h-10 w-full rounded-[var(--nexus-radius-md)] border bg-[var(--nexus-surface-1)] px-3 text-sm text-[var(--nexus-text)]",
        "placeholder:text-[var(--nexus-muted-text)]/80",
        "transition-colors duration-[var(--nexus-motion-hover)] ease-[var(--nexus-ease)]",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--nexus-accent)]",
        "disabled:cursor-not-allowed disabled:opacity-50",
        hasError
          ? "border-[var(--nexus-error)]"
          : "border-[var(--nexus-border)] hover:border-[var(--nexus-muted-text)]/60",
        className
      )}
      {...props}
    />
  )
);
Input.displayName = "Input";

export function Card({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.ReactElement {
  return (
    <div
      className={cn(
        "rounded-[var(--nexus-radius-lg)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)]",
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export type BadgeTone = "neutral" | "intelligence" | "development" | "automation" | "success" | "warning" | "error";

const badgeTones: Record<BadgeTone, string> = {
  neutral: "border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] text-[var(--nexus-muted-text)]",
  intelligence: "border-[var(--nexus-intelligence)]/40 bg-[var(--nexus-intelligence)]/12 text-[var(--nexus-intelligence)]",
  development: "border-[var(--nexus-development)]/40 bg-[var(--nexus-development)]/12 text-[var(--nexus-development)]",
  automation: "border-[var(--nexus-automation)]/40 bg-[var(--nexus-automation)]/12 text-[var(--nexus-automation)]",
  success: "border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/12 text-[var(--nexus-success)]",
  warning: "border-[var(--nexus-warning)]/40 bg-[var(--nexus-warning)]/12 text-[var(--nexus-warning)]",
  error: "border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/12 text-[var(--nexus-error)]",
};

export function Badge({
  tone = "neutral",
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }): React.ReactElement {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        badgeTones[tone],
        className
      )}
      {...props}
    >
      {children}
    </span>
  );
}
