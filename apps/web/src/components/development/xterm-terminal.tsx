"use client";

import * as React from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

export interface XtermTerminalHandle {
  write: (data: string) => void;
  clear: () => void;
  focus: () => void;
  fit: () => { cols: number; rows: number } | null;
}

export interface XtermTerminalProps {
  active: boolean;
  onData: (data: string) => void;
  onResize?: (cols: number, rows: number) => void;
  onReady?: (handle: XtermTerminalHandle | null) => void;
  className?: string;
}

export function XtermTerminal({
  active,
  onData,
  onResize,
  onReady,
  className,
}: XtermTerminalProps): React.ReactElement {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const termRef = React.useRef<Terminal | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const onDataRef = React.useRef(onData);
  const onResizeRef = React.useRef(onResize);
  const onReadyRef = React.useRef(onReady);
  const activeRef = React.useRef(active);

  React.useEffect(() => {
    onDataRef.current = onData;
  }, [onData]);

  React.useEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  React.useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  React.useEffect(() => {
    activeRef.current = active;
  }, [active]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const terminal = new Terminal({
      cols: 28,
      rows: 14,
      cursorBlink: !prefersReducedMotion,
      convertEol: false,
      fontFamily: "var(--font-geist-mono), 'Geist Mono', ui-monospace, monospace",
      fontSize: 12,
      lineHeight: 1.35,
      scrollback: 2000,
      screenReaderMode: true,
      theme: {
        background: "#0d1117",
        foreground: "#e6edf3",
        cursor: "#58a6ff",
        selectionBackground: "rgba(88, 166, 255, 0.28)",
      },
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    if (terminal.textarea) {
      terminal.textarea.setAttribute("aria-label", "Terminal input");
    }
    try {
      fitAddon.fit();
    } catch {
      // Container may not have measurable layout during initial mount.
    }

    const dataDisp = terminal.onData((chunk) => {
      if (!activeRef.current) return;
      onDataRef.current(chunk);
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (activeRef.current && onResizeRef.current) {
          onResizeRef.current(terminal.cols, terminal.rows);
        }
      } catch {
        // Ignore resize when element is detached/hidden.
      }
    });
    resizeObserver.observe(container);

    termRef.current = terminal;
    fitRef.current = fitAddon;

    const handle: XtermTerminalHandle = {
      write: (data: string) => {
        termRef.current?.write(data);
      },
      clear: () => {
        termRef.current?.reset();
      },
      focus: () => {
        termRef.current?.focus();
      },
      fit: () => {
        const term = termRef.current;
        const fit = fitRef.current;
        if (!term || !fit) return null;
        try {
          fit.fit();
          return { cols: term.cols, rows: term.rows };
        } catch {
          return { cols: term.cols, rows: term.rows };
        }
      },
    };
    onReadyRef.current?.(handle);

    return () => {
      onReadyRef.current?.(null);
      resizeObserver.disconnect();
      dataDisp.dispose();
      terminal.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  return (
    <div
      ref={containerRef}
      data-testid="development-terminal-output"
      aria-label="Interactive terminal"
      onClick={() => termRef.current?.focus()}
      className={`h-64 w-full min-w-0 overflow-hidden rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[#0d1117] p-2 ${className ?? ""}`}
    />
  );
}
