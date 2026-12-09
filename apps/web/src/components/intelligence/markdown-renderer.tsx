"use client";

import "katex/dist/katex.min.css";
import * as React from "react";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

const TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|async|await|export|import|from|type|interface|class|extends|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|def|class|elif|SELECT|FROM|WHERE|INSERT|INTO|UPDATE|DELETE|CREATE|TABLE|ALTER|JOIN|ON|AND|OR|NOT|NULL|TRUE|FALSE|true|false|null|undefined)\b|\b\d+(?:\.\d+)?\b)/g;

function highlightCodeLine(line: string, lineIdx: number): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;

  let match = TOKEN_RE.exec(line);
  let tokenIdx = 0;
  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls = "text-[var(--nexus-intelligence)]";
    if (token.startsWith("//") || token.startsWith("#") || token.startsWith("/*")) {
      cls = "text-[var(--nexus-muted-text)] italic";
    } else if (token.startsWith("\"") || token.startsWith("'") || token.startsWith("`")) {
      cls = "text-[var(--nexus-success)]";
    } else if (/^\d/.test(token)) {
      cls = "text-[var(--nexus-warning)]";
    } else if (/^(true|false|null|undefined|TRUE|FALSE|NULL)$/.test(token)) {
      cls = "text-[var(--nexus-development)]";
    }
    parts.push(
      <span key={`${lineIdx}-${tokenIdx++}`} className={cls}>
        {token}
      </span>
    );
    lastIndex = match.index + token.length;
    match = TOKEN_RE.exec(line);
  }
  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts.length > 0 ? parts : line;
}

function CodeBlock({ language, code }: { language: string; code: string }): React.ReactElement {
  const [copied, setCopied] = React.useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors when denied
    }
  }

  const lines = code.replace(/\n$/, "").split("\n");

  return (
    <div className="my-3 overflow-hidden rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-bg)]">
      <div className="flex items-center justify-between border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 py-1.5 text-xs">
        <span className="font-[family-name:var(--font-geist-mono)] text-[11px] text-[var(--nexus-muted-text)]">
          {language || "code"}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="Copy code block"
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--nexus-muted-text)] transition hover:bg-[var(--nexus-surface-1)] hover:text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[var(--nexus-success)]" aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              Copy
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-xs leading-relaxed text-[var(--nexus-text)]">
        <code className="font-[family-name:var(--font-geist-mono)]">
          {lines.map((line, idx) => (
            <div key={idx} className="min-h-[1.25em]">
              {highlightCodeLine(line, idx)}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

const markdownComponents: Components = {
  p: ({ children }) => <p className="mb-2.5 last:mb-0 leading-relaxed">{children}</p>,
  h1: ({ children }) => (
    <h1 className="mt-4 mb-2 text-lg font-semibold text-[var(--nexus-text)]">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3.5 mb-2 text-base font-semibold text-[var(--nexus-text)]">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 mb-1.5 text-sm font-semibold text-[var(--nexus-text)]">{children}</h3>
  ),
  ul: ({ children }) => <ul className="mb-2.5 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2.5 list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-2 border-[var(--nexus-intelligence)] pl-3 text-[var(--nexus-muted-text)]">
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-[var(--nexus-radius-sm)] border border-[var(--nexus-border)]">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-3 py-1.5 font-medium">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border-b border-[var(--nexus-border)]/70 px-3 py-1.5">{children}</td>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--nexus-intelligence)] underline underline-offset-2 hover:opacity-85"
    >
      {children}
    </a>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? "");
    const match = /language-([\w-]+)/.exec(className ?? "");
    const isBlock = Boolean(match) || text.includes("\n");
    if (isBlock) {
      return <CodeBlock language={match?.[1] ?? "text"} code={text} />;
    }
    return (
      <code className="rounded bg-[var(--nexus-surface-2)] px-1.5 py-0.5 font-[family-name:var(--font-geist-mono)] text-[0.85em] text-[var(--nexus-text)]">
        {children}
      </code>
    );
  },
};

export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content,
}: {
  content: string;
}): React.ReactElement {
  return (
    <div className="min-w-0 break-words text-sm text-[var(--nexus-text)]">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
