import * as React from "react";
import { Check, Loader2, AlertCircle } from "lucide-react";
import { cn } from "./cn.js";

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";
export type ButtonState = "idle" | "loading" | "success" | "error";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  state?: ButtonState;
}

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--nexus-accent)] text-[var(--nexus-accent-fg)] border border-transparent hover:brightness-110 active:scale-[0.98]",
  secondary:
    "bg-[var(--nexus-surface-2)] text-[var(--nexus-text)] border border-[var(--nexus-border)] hover:border-[var(--nexus-accent)]/60 active:scale-[0.98]",
  outline:
    "bg-transparent text-[var(--nexus-text)] border border-[var(--nexus-border)] hover:bg-[var(--nexus-surface-2)] active:scale-[0.98]",
  ghost:
    "bg-transparent text-[var(--nexus-muted-text)] border border-transparent hover:text-[var(--nexus-text)] hover:bg-[var(--nexus-surface-2)] active:scale-[0.98]",
  danger:
    "bg-[var(--nexus-error)] text-[#11151C] border border-transparent hover:brightness-110 active:scale-[0.98]",
};

const sizeClasses: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-xs rounded-[var(--nexus-radius-sm)] gap-1.5",
  md: "h-10 px-4 text-sm rounded-[var(--nexus-radius-md)] gap-2",
  lg: "h-11 px-5 text-base rounded-[var(--nexus-radius-md)] gap-2",
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = "primary",
      size = "md",
      state = "idle",
      disabled,
      children,
      type = "button",
      ...props
    },
    ref
  ) => {
    const isBusy = state === "loading";
    const isDisabled = Boolean(disabled || isBusy);

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={isBusy || undefined}
        className={cn(
          "inline-flex items-center justify-center font-medium select-none",
          "transition-[transform,background-color,border-color,filter,opacity]",
          "duration-[var(--nexus-motion-press)] ease-[var(--nexus-ease)]",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--nexus-accent)]",
          "disabled:opacity-50 disabled:pointer-events-none",
          variantClasses[variant],
          sizeClasses[size],
          state === "error" && "ring-1 ring-[var(--nexus-error)]",
          state === "success" && "ring-1 ring-[var(--nexus-success)]",
          className
        )}
        {...props}
      >
        {state === "loading" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {state === "success" && <Check className="h-4 w-4" aria-hidden="true" />}
        {state === "error" && <AlertCircle className="h-4 w-4" aria-hidden="true" />}
        {children}
      </button>
    );
  }
);
Button.displayName = "Button";
