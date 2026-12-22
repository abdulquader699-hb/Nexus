"use client";

import * as React from "react";
import * as monaco from "monaco-editor";
import Editor, { DiffEditor, loader } from "@monaco-editor/react";

// Bind @monaco-editor/react strictly to the local monaco-editor@0.58.0 bundle — NEVER use CDN.
loader.config({ monaco });

let monacoWorkersConfigured = false;
function ensureLocalMonacoWorkers(): void {
  if (monacoWorkersConfigured || typeof window === "undefined") return;
  monacoWorkersConfigured = true;
  const g = window as unknown as {
    MonacoEnvironment?: { getWorker?: (workerId: string, label: string) => Worker };
  };
  g.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      if (label === "json") {
        return new Worker(
          new URL("monaco-editor/language/json/json.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (label === "css" || label === "scss" || label === "less") {
        return new Worker(
          new URL("monaco-editor/language/css/css.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (label === "html" || label === "handlebars" || label === "razor") {
        return new Worker(
          new URL("monaco-editor/language/html/html.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (label === "typescript" || label === "javascript") {
        return new Worker(
          new URL("monaco-editor/language/typescript/ts.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      return new Worker(
        new URL("monaco-editor/editor/editor.worker.js", import.meta.url),
        { type: "module" }
      );
    },
  };
}

export function detectMonacoLanguage(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (base === "dockerfile") return "dockerfile";
  const ext = base.includes(".") ? base.split(".").pop() ?? "" : "";
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
    case "tsx":
      return "typescript";
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return "javascript";
    case "json":
    case "jsonc":
      return "json";
    case "md":
    case "mdx":
      return "markdown";
    case "css":
      return "css";
    case "scss":
      return "scss";
    case "html":
    case "htm":
      return "html";
    case "sql":
      return "sql";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "yml":
    case "yaml":
      return "yaml";
    case "sh":
    case "bash":
      return "shell";
    case "ps1":
    case "psm1":
      return "powershell";
    case "xml":
    case "svg":
      return "xml";
    default:
      return "plaintext";
  }
}

export function buildScopedMonacoUri(scopeKey: string | undefined, relativePath: string): string {
  const cleanRel = relativePath.replace(/^\/+/, "");
  if (!scopeKey) return cleanRel;
  return `nexus://${encodeURIComponent(scopeKey)}/${cleanRel}`;
}

export function disposeMonacoModel(scopeKey: string | undefined, relativePath: string): void {
  if (typeof window === "undefined") return;
  const targetUri = buildScopedMonacoUri(scopeKey, relativePath);
  const existing = monaco.editor.getModel(monaco.Uri.parse(targetUri));
  existing?.dispose();
}

export function disposeMonacoScopeModels(scopeKey: string): void {
  if (typeof window === "undefined" || !scopeKey) return;
  const prefix = `nexus://${encodeURIComponent(scopeKey)}/`;
  for (const model of monaco.editor.getModels()) {
    if (model.uri.toString().startsWith(prefix)) {
      model.dispose();
    }
  }
}

export interface MonacoCodeEditorProps {
  scopeKey?: string;
  path: string;
  value: string;
  theme: "dark" | "light";
  readOnly?: boolean;
  onChange: (value: string) => void;
  onSave?: () => void;
  onCursorChange?: (line: number, column: number) => void;
}

export function MonacoCodeEditor({
  scopeKey,
  path,
  value,
  theme,
  readOnly = false,
  onChange,
  onSave,
  onCursorChange,
}: MonacoCodeEditorProps): React.ReactElement {
  ensureLocalMonacoWorkers();

  const onSaveRef = React.useRef(onSave);
  onSaveRef.current = onSave;
  const onCursorChangeRef = React.useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const valueRef = React.useRef(value);
  valueRef.current = value;

  const language = detectMonacoLanguage(path);
  const monacoTheme = theme === "light" ? "vs" : "vs-dark";
  const scopedPath = buildScopedMonacoUri(scopeKey, path);

  return (
    <div
      data-testid="monaco-code-editor"
      className="h-[380px] w-full overflow-hidden rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)]"
    >
      <Editor
        path={scopedPath}
        language={language}
        value={value}
        theme={monacoTheme}
        keepCurrentModel
        onChange={(next) => {
          if (typeof next === "string") {
            onChange(next);
          }
        }}
        onMount={(editor) => {
          // If a preserved Monaco model remounts after a conflict diff view or read-only banner,
          // synchronize it to React's authoritative value when it diverges.
          const model = editor.getModel();
          if (model && model.getValue() !== valueRef.current) {
            model.setValue(valueRef.current);
          }
          editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
            onSaveRef.current?.();
          });
          editor.onDidChangeCursorPosition((evt) => {
            onCursorChangeRef.current?.(evt.position.lineNumber, evt.position.column);
          });
        }}
        options={{
          ariaLabel: "File contents",
          readOnly,
          minimap: { enabled: false },
          fontSize: 13,
          lineNumbers: "on",
          tabSize: 2,
          automaticLayout: true,
          scrollBeyondLastLine: false,
          renderWhitespace: "selection",
          wordWrap: "off",
        }}
      />
    </div>
  );
}

export interface MonacoDiffViewerProps {
  path: string;
  original: string;
  modified: string;
  theme: "dark" | "light";
}

export function MonacoDiffViewer({
  path,
  original,
  modified,
  theme,
}: MonacoDiffViewerProps): React.ReactElement {
  ensureLocalMonacoWorkers();

  const diffEditorRef = React.useRef<monaco.editor.IStandaloneDiffEditor | null>(null);

  React.useEffect(() => {
    return () => {
      const editor = diffEditorRef.current;
      diffEditorRef.current = null;
      if (!editor) return;
      const models = editor.getModel();
      try {
        editor.setModel(null);
      } catch {
        // Ignore if widget already disposed.
      }
      queueMicrotask(() => {
        models?.original?.dispose();
        models?.modified?.dispose();
      });
    };
  }, []);

  const language = detectMonacoLanguage(path);
  const monacoTheme = theme === "light" ? "vs" : "vs-dark";

  return (
    <div
      data-testid="monaco-diff-editor"
      className="h-[380px] w-full overflow-hidden rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)]"
    >
      <DiffEditor
        original={original}
        modified={modified}
        language={language}
        theme={monacoTheme}
        keepCurrentOriginalModel
        keepCurrentModifiedModel
        onMount={(editor) => {
          diffEditorRef.current = editor;
        }}
        options={{
          readOnly: true,
          renderSideBySide: true,
          minimap: { enabled: false },
          fontSize: 12,
          automaticLayout: true,
          scrollBeyondLastLine: false,
        }}
      />
    </div>
  );
}
