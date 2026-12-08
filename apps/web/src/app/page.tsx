import Link from "next/link";
import { ArrowRight, BrainCircuit, Code2, ShieldCheck, Workflow } from "lucide-react";
import { Badge, Card, TheThread } from "@nexus/ui";

export default function LandingPage() {
  return (
    <div className="min-h-screen bg-[var(--nexus-bg)] text-[var(--nexus-text)]">
      {/* Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--nexus-border)] bg-[var(--nexus-bg)]/90 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
          <Link
            href="/"
            className="flex items-center gap-3 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--nexus-accent)]"
          >
            <svg viewBox="0 0 28 28" className="h-7 w-7" aria-hidden="true">
              <rect
                x="1"
                y="1"
                width="26"
                height="26"
                rx="6"
                fill="var(--nexus-surface-1)"
                stroke="var(--nexus-border)"
              />
              <path
                d="M7 18 L11 10 L17 18 L21 10"
                fill="none"
                stroke="var(--nexus-intelligence)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="21" cy="10" r="2" fill="var(--nexus-development)" />
            </svg>
            <span className="font-[family-name:var(--font-space-grotesk)] text-lg font-semibold tracking-tight">
              NEXUS
            </span>
          </Link>

          <nav aria-label="Landing actions" className="flex items-center gap-3">
            <Link
              href="/login"
              className="rounded-[var(--nexus-radius-md)] px-3 py-2 text-sm font-medium text-[var(--nexus-muted-text)] transition-colors hover:text-[var(--nexus-text)] focus-visible:outline-2 focus-visible:outline-[var(--nexus-accent)]"
            >
              Sign in
            </Link>
            <Link
              href="/register"
              className="inline-flex h-9 items-center gap-1.5 rounded-[var(--nexus-radius-md)] bg-[var(--nexus-accent)] px-4 text-sm font-medium text-[var(--nexus-accent-fg)] transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--nexus-accent)]"
            >
              Create account
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </nav>
        </div>
      </header>

      {/* Architectural Hero */}
      <main>
        <section className="nexus-grid-bg border-b border-[var(--nexus-border)]">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
            <div className="mb-6 flex flex-wrap items-center gap-3">
              <Badge tone="development">Phase 1 Foundation</Badge>
              <TheThread status="verified" label="Auth, Tenant Isolation & Design Tokens Active" />
            </div>

            <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-[var(--nexus-text)] sm:text-6xl sm:leading-[1.08]">
              One environment. Infinite possibilities.
            </h1>

            <p className="mt-6 max-w-2xl text-base leading-relaxed text-[var(--nexus-muted-text)] sm:text-lg">
              NEXUS unifies Intelligence, Software Development, and Durable Automation around one
              shared, tenant-isolated project identity—from verified planning through real execution
              and testing.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Link
                href="/register"
                className="inline-flex h-11 items-center gap-2 rounded-[var(--nexus-radius-md)] bg-[var(--nexus-accent)] px-5 text-sm font-medium text-[var(--nexus-accent-fg)] transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--nexus-accent)]"
              >
                Launch Workspace
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
              <Link
                href="/app"
                className="inline-flex h-11 items-center gap-2 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-1)] px-5 text-sm font-medium text-[var(--nexus-text)] transition hover:border-[var(--nexus-accent)]/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--nexus-accent)]"
              >
                Open Dashboard
              </Link>
            </div>
          </div>
        </section>

        {/* Three Pillars */}
        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <div className="mb-10 flex flex-col gap-2">
            <h2 className="text-2xl font-semibold sm:text-3xl">Three equally important pillars</h2>
            <p className="text-sm text-[var(--nexus-muted-text)]">
              Built in controlled, verified phases. Phase 1 establishes authentication, database
              isolation, workspace/project management, and the global application shell.
            </p>
          </div>

          <div className="grid gap-6 md:grid-cols-3">
            <Card className="flex flex-col justify-between p-6">
              <div>
                <div className="mb-4 flex items-center justify-between">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-intelligence)]/40 bg-[var(--nexus-intelligence)]/12 text-[var(--nexus-intelligence)]">
                    <BrainCircuit className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <Badge tone="intelligence">Phase 2 & 6</Badge>
                </div>
                <h3 className="text-lg font-semibold">Intelligence</h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--nexus-muted-text)]">
                  Dynamic model registry, multi-provider gateway (NVIDIA NIM, Gemini, Ollama),
                  rate-limit-aware routing, Model Council, and source-cited Research Lab.
                </p>
              </div>
              <div className="mt-6 border-t border-[var(--nexus-border)] pt-4 text-xs text-[var(--nexus-muted-text)]">
                Status: Shell navigation ready · Provider gateway queued for Phase 2
              </div>
            </Card>

            <Card className="flex flex-col justify-between p-6">
              <div>
                <div className="mb-4 flex items-center justify-between">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-development)]/40 bg-[var(--nexus-development)]/12 text-[var(--nexus-development)]">
                    <Code2 className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <Badge tone="development">Phase 3 & 4</Badge>
                </div>
                <h3 className="text-lg font-semibold">Development</h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--nexus-muted-text)]">
                  Monaco IDE, xterm.js controlled terminals, least-privilege Windows Local Companion,
                  Playwright visual testing, OpenCode agents, checkpoints, and Git.
                </p>
              </div>
              <div className="mt-6 border-t border-[var(--nexus-border)] pt-4 text-xs text-[var(--nexus-muted-text)]">
                Status: Project identity active · Companion & IDE queued for Phase 3
              </div>
            </Card>

            <Card className="flex flex-col justify-between p-6">
              <div>
                <div className="mb-4 flex items-center justify-between">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-automation)]/40 bg-[var(--nexus-automation)]/12 text-[var(--nexus-automation)]">
                    <Workflow className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <Badge tone="automation">Phase 9 & 10</Badge>
                </div>
                <h3 className="text-lg font-semibold">Automation</h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--nexus-muted-text)]">
                  NEXUS-owned React Flow workflow graphs, PostgreSQL-backed pg-boss execution,
                  authenticated webhooks, MCP Hub, and Hermes Agent orchestration.
                </p>
              </div>
              <div className="mt-6 border-t border-[var(--nexus-border)] pt-4 text-xs text-[var(--nexus-muted-text)]">
                Status: Architecture verified · Workflow runner queued for Phase 9
              </div>
            </Card>
          </div>
        </section>

        {/* Honest Security Foundation Callout */}
        <section className="mx-auto max-w-6xl px-4 pb-16 sm:px-6">
          <Card className="flex flex-col items-start justify-between gap-6 p-6 sm:flex-row sm:items-center">
            <div className="flex items-start gap-4">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--nexus-radius-md)] border border-[var(--nexus-success)]/40 bg-[var(--nexus-success)]/12 text-[var(--nexus-success)]">
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h3 className="text-base font-semibold">Multi-tenant isolation from day one</h3>
                <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
                  Backed by PostgreSQL 17 + pgvector, Drizzle ORM, Better Auth sessions, Zod
                  request contracts, and PostgreSQL Row-Level Security policies.
                </p>
              </div>
            </div>
            <Link
              href="/login"
              className="shrink-0 rounded-[var(--nexus-radius-md)] border border-[var(--nexus-border)] bg-[var(--nexus-surface-2)] px-4 py-2 text-sm font-medium text-[var(--nexus-text)] transition hover:border-[var(--nexus-accent)]/60"
            >
              Sign in to Workspace
            </Link>
          </Card>
        </section>
      </main>
    </div>
  );
}
