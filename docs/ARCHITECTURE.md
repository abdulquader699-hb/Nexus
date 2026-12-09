# NEXUS Architecture Specification

> **Status:** Phase 2.5 Priority 1 Verified (Code Baseline `8c3370d`) · Priority 2 & Phase 3+ Pending Authorization  
> **Verification Date:** 2026-12-10  
> **Source of Truth:** `NEXUS_SPEC.md`

## 1. Architectural Overview

NEXUS is structured as a **TypeScript modular monolith** with dedicated background worker processes and an optional, least-privilege Windows Local Companion service. No premature microservices, no Redis, no Temporal, and no Qdrant are introduced in the initial baseline.

### Core Processes
1. **`apps/web` (Next.js 16 + React 19 + Tailwind CSS v4 + shadcn/ui)**
   - Renders the landing experience, global shell, navigation across the three pillars (Intelligence, Development, Automation), and studios.
   - **Strict Boundary:** Never calls AI model providers directly and never holds provider secrets. Communicates exclusively with `apps/api` (`/api/v1/*`) and Better Auth endpoints over HTTP/SSE/WebSockets.
2. **`apps/api` (Fastify 5 + Zod + OpenAPI)**
   - Owns all REST API routes (`/api/v1/*`), SSE streams (chat, council, research, agent events), WebSocket endpoints (terminal, companion relay, live runtime status), Better Auth session verification, tenant/workspace authorization, and input/output Zod validation (`fastify-type-provider-zod`).
3. **`apps/worker` (Node.js + pg-boss)**
   - Consumes PostgreSQL-backed `pg-boss` queues for asynchronous and durable jobs: document ingestion/embeddings, scheduled workflows, webhook executions, evaluation runs, and long-running background agent tasks.
4. **`apps/companion` (Node.js/TypeScript Windows Service — Phase 3+)**
   - Runs locally on the owner's Windows 11 machine (`127.0.0.1` by default) with explicit one-time pairing and outbound authenticated WebSocket/TLS connection to the API when active.
   - Bridges controlled local filesystem access, Git operations, local dev servers, Ollama, OpenCode, and Hermes Agent without exposing local ports publicly.

## 2. Monorepo Layout

Managed via `pnpm` workspaces (`corepack enable` / `pnpm@12.26.0` verified):

```text
nexus/
  NEXUS_SPEC.md
  package.json
  pnpm-workspace.yaml
  tsconfig.base.json
  apps/
    web/                 # Next.js 16 (App Router, Tailwind v4, shadcn/ui)
    api/                 # Fastify 5 API + Better Auth + OpenAPI + SSE/WS
    worker/              # pg-boss background job workers (Phase 2+/6+/9+)
    companion/           # Windows local companion service (Phase 3+)
    desktop/             # Future desktop wrapper (Phase 12, deferred)
  packages/
    design-tokens/       # Starting colour/type/spacing/motion tokens + CSS vars
    ui/                  # Shared accessible UI primitives + "The Thread" motif
    shared-types/        # Shared Zod schemas, API DTOs, error shapes
    security/            # AES-256-GCM crypto, redaction, path/SSRF guards
    db/                  # Drizzle ORM schema, migrations, tenant query helpers
    provider-gateway/    # Normalized AI gateway, retry/cooldown/failover (Phase 2 Stage 3)
    provider-adapters/   # Normalized contract, test adapter, OpenAI-compat, Groq, OpenRouter (Stage 2)
    model-registry/      # Catalog vs workspace model registry & capability evidence (Stage 2)
    project-context/     # Shared project identity & bounded context retrieval (Phase 3+)
    agent-adapters/      # OpenCode & future coding runtime adapters (Phase 4)
    design-document/     # Structured NEXUS Design & Animation AST (Phase 7-8)
    workflow-core/       # NEXUS-owned node schemas & DAG runner (Phase 9)
    mcp-client/          # Official @modelcontextprotocol/sdk client + policy (Phase 10)
  integrations/
    nvidia/              # Phase 2 Stage 2 (NVIDIA NIM OpenAI-compatible adapter)
    gemini/              # Phase 2 Stage 2 (Google Gemini native v1beta adapter)
    ollama/              # Phase 2 Stage 2 (Isolated local Ollama adapter)
    github/              # Phase 4
    hermes/              # Phase 10 (ACP / MCP / Gateway bridge to local Hermes)
  docs/
    ARCHITECTURE.md
    DECISIONS.md
    OSS_REGISTRY.md
    SECURITY.md
    PROGRESS.md
    TRACEABILITY.md
    PHASE_1_CHECKLIST.md
  infra/
    docker-compose.yml   # PostgreSQL 17/18 + pgvector for local/prod parity
    migrations/          # Drizzle SQL migrations
    scripts/             # Verification, backup/restore, healthcheck scripts
```

## 3. Data & Persistence Architecture

- **Primary Database:** PostgreSQL with `pgvector` extension.
- **ORM & Migrations:** `drizzle-orm` + `drizzle-kit` + `drizzle-zod`. All schema changes must use versioned SQL migrations in `infra/migrations/` (or `packages/db/drizzle/`) with explicit rollback steps considered.
- **Job Queue:** `pg-boss` using the same PostgreSQL database (`pgboss` schema).
- **Multi-Tenant Isolation:**
  - Every tenant-owned table includes `workspace_id` (and `created_by_user_id` where relevant) with foreign keys and composite indexes.
  - Authorization middleware resolves the authenticated Better Auth session and verifies workspace membership + role before passing a scoped `TenantContext` to data access helpers.
  - Cross-tenant isolation is enforced at the database query layer (`withWorkspaceScope` using parameterized `set_config('app.current_workspace_id', ..., true)` and `set_config('app.current_user_id', ..., true)`) plus PostgreSQL `FORCE ROW LEVEL SECURITY` under the `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) role.
  - **Phase 2 Stage 1 Database Additions (`0002_intelligence_core.sql`):**
    - `global_model_catalog` (read-only `SELECT` to `nexus_app`), `provider_credentials`, `workspace_models`, `workspace_model_capability_evidence`, `provider_cooldowns`, `model_routes`, `model_route_fallbacks`, `workspace_ai_limits`, `active_stream_slots`, `conversations` (private by default, deferred circular `active_leaf_message_id` FK), `messages` (3-column self-FK `ON DELETE SET NULL (parent_message_id)`), `chat_idempotency_records`, `message_attachments`, and `usage_events`.
    - Two-level deterministic advisory locks (`pg_advisory_xact_lock` workspace → user) protect `active_stream_slots` concurrency limits.
    - Attachment bytes are abstracted behind `AttachmentStorage` (`LocalDiskAttachmentStorage` at `NEXUS_STORAGE_DIR=./data/attachments`, excluded from Git and `apps/web/public`).

## 4. Phase 1 Minimal Architecture Scope

Phase 1 establishes the verified foundation without premature complexity:
- **Included in Phase 1:**
  - Monorepo workspace (`pnpm`, strict `tsconfig.base.json`, Vitest, Playwright).
  - `packages/design-tokens` + `packages/ui` (WCAG AA checked dark/light tokens, Space Grotesk / Geist / Geist Mono font stack, base interactive components, reduced-motion support, and "The Thread" component ready to reflect real state).
  - `packages/db` + PostgreSQL connection + Better Auth tables + core tenant tables (`users`, `sessions`, `accounts`, `verifications`, `workspaces`, `workspace_members`, `workspace_settings`, `projects`, `audit_events`).
  - `apps/api` (Fastify 5 `/api/v1/health`, `/api/v1/auth/*` via Better Auth, `/api/v1/workspaces/*`, `/api/v1/projects/*`, `/api/v1/settings`, OpenAPI `/documentation`).
  - `apps/web`: Minimal honest landing page shell (non-bloated, responsive, sign-in/register CTA, static fallback) + authenticated Global App Shell (collapsible sidebar, top bar with `Ctrl+K` command palette, workspace/project switcher, Settings screen for theme/tokens/density/motion, and Home Dashboard showing real workspace/project/settings data and honest "Not yet connected / Phase 2+" indicators where subsystems are pending).
- **Explicitly Deferred from Phase 1:**
  - Live LLM calls, provider credentials vault, chat streaming (Phase 2).
  - Local companion, Monaco editor, xterm.js terminal, Playwright preview loop (Phase 3).
  - Coding agents / OpenCode / Git (Phase 4).
  - Full 3D cinematic landing polish (Phase 5).
  - `apps/worker` `pg-boss` consumer loop (scaffolded in Phase 2/6 when async jobs exist; healthcheck/queue schema only if needed).

## 5. Local Hardware & Environment Alignment

Verified host environment (2026-12-09):
- **OS:** Windows 11 Home Single Language (Build 26300, 64-bit)
- **Hardware:** Lenovo 83DV (LOQ), 16 GB RAM (~15.8 GiB usable), NVIDIA GeForce RTX 3050 6 GB Laptop GPU (6144 MiB VRAM, driver 610.88), ~267 GiB free on `C:`.
- **Installed:** Node.js `v24.15.0`, npm `11.12.1`, Corepack `0.34.6`, Git `2.54.0.windows.1`, Hermes Agent `v0.22.0+119.g0e427d7` (with bundled Python `3.14.7` & `uv`).
- **Missing on Host (Action Required before Phase 1 runtime):**
  - PostgreSQL + `pgvector` (either native Windows PostgreSQL + pgvector, or Docker Desktop + WSL2 — see `DECISIONS.md` D-002).
  - `pnpm` activation via `corepack enable` (or `npm i -g pnpm`).
  - Future phases: Ollama (Phase 2 local inference), OpenCode CLI (Phase 4), FFmpeg (Phase 8 media export).

Resource constraints:
- With 16 GB RAM and 6 GB VRAM, NEXUS must never auto-launch Docker containers, headless browsers, background workers, and local LLMs simultaneously unless triggered by user action.
- Local agent concurrency defaults to `1`; heavy tasks route to authorized cloud providers with user visibility.

## 6. Phase 2 Stage 3: Provider Gateway & Routing (`packages/provider-gateway`)

- **Public Interface (`ProviderGateway`):** Exposes `resolveRoute`, `complete`, and `stream` backed by `AdapterRegistry` (`nvidia`, `gemini`, `ollama`, `groq`, `openrouter`, `openai_compat`, `test_adapter`), without duplicating provider-specific HTTP code.
- **Routing Modes (8):** `manual`, `auto`, `best_reasoning`, `coding`, `fast`, `vision`, `local_only`, and `cost_optimised`. Required capabilities (`streaming`, `vision`, `structured_output`, `reasoning_effort`) must have verified `state = "supported"` in `workspace_model_capability_evidence`; `"unknown"` is never treated as supported. Configurable `preferNemotron` boosts matching catalog/workspace candidates only when explicitly requested.
- **Retry, Cooldown & Failover Semantics:**
  - Permanent errors (`auth_error`, `invalid_model`, `retired_endpoint`, `quota_exhausted`, `ssrf_blocked`) are never retried on the same target.
  - Transient errors (`provider_outage`, `timeout`, `network_error`, retryable pre-first-token empty streams) use bounded exponential backoff with jitter capped by remaining request deadline and `AbortSignal`.
  - `429` / quota responses persist `provider_cooldowns` rows (`credential`, `model:<externalModelId>`, or `provider:<providerKey>`) honoring `Retry-After`.
  - Pre-first-token failover applies to automatic modes only (`manual` never switches models silently); post-first-token failures NEVER retry or switch providers (`terminalStatus: "interrupted"`).
- **Concurrency, Idempotency & Usage:**
  - Integrates `reserveStreamSlot`, `renewStreamSlot`, and `releaseStreamSlot` (workspace-then-user advisory locks) with automatic slot release on completion, cancellation, error, or early iterator `.return()`.
  - Atomic idempotency serialized per `(workspaceId, conversationId, clientRequestId)` via PostgreSQL `pg_advisory_xact_lock` + RLS over `chat_idempotency_records`: mismatched `payloadHash` -> `409 IDEMPOTENCY_CONFLICT`; active identical requests await up to `waitForInProgressMs` or return `202 IDEMPOTENCY_IN_PROGRESS`; completed keys reuse stored results; failed/interrupted/cancelled keys return `409 IDEMPOTENCY_PREVIOUSLY_FAILED` unless explicit `allowFailedKeyRecovery` is enabled; orphaned `in_progress` keys without live stream slots recover safely after `staleInProgressMs`.
  - Usage and verified cost calculation (`usage_events`) preserves `provider_reported` / `not_reported` usage sources and sets `costStatus = "unknown"` (`reported_cost_usd = NULL`) whenever pricing metadata or token counts are absent.

## 7. Phase 2 Stage 4: Fastify Intelligence API Routes (`apps/api/src/intelligence/`)

- **Modular Endpoints:**
  - Credentials (`credentials-routes.ts`): `/api/v1/workspaces/:workspaceId/credentials` (`GET`, `POST`, `PATCH`, `DELETE`, `POST .../test`) with personal (`sharingScope = "personal"`) vs workspace (`"workspace"`) access enforced via migration `0003_credential_sharing_scope.sql` + RLS; platform env credentials remain hidden (`platformManagedAvailable` boolean only).
  - Providers, Catalog, Models & Routing (`models-routes.ts`): `/api/v1/providers`, `/api/v1/catalog/models`, `.../providers`, `.../models` (`GET`, `POST /sync`, `POST /:id/probe`, `PATCH /:id`), `.../routes` (`GET`, `PUT /:taskCategory`, `POST /resolve`), and `.../ai-limits` (`GET`, `PATCH`).
  - Conversations, Branching, SSE Streaming & Usage (`conversations-routes.ts`): private conversation CRUD, sibling-branch `send` / `edit` / `regenerate` completions (`POST .../messages`), normalized SSE (`POST .../stream` mapping `stream_start`, `text_delta`, `tool_call_delta`, `usage`, `provider_done`, `error`, `cancelled`, single `stream_end` with `reply.raw.on("close")` disconnect abort), and tenant-scoped `GET .../usage`.
  - Attachments (`attachments-routes.ts`): Base64 JSON upload (`8 MB` JSON / `5 MB` decoded limit via `validateAttachmentBytes`), UUID storage keys via `AttachmentStorage`, `X-Content-Type-Options: nosniff` download streaming, and orphan cleanup on DB failures or deletion.
- **OpenAPI 3.x Documentation:** Published at `/documentation/json` with typed Zod contracts and schema `components.examples` covering success, validation, auth, authorization, rate limits, provider failures, idempotency, and streaming events.

## 8. Phase 2 Stage 5: Intelligence Studio UI (`apps/web`)

- **Authenticated Intelligence Client (`apps/web/src/lib/intelligence-api.ts`):** Wraps Stage 4 `/api/v1` endpoints with cookie credentials (`include`), typed `StreamSseEvent` SSE parsing (`ReadableStream` + `AbortSignal`), `XMLHttpRequest` Base64 attachment uploads with progress tracking, and distinct handling for HTTP `202` (`IDEMPOTENCY_IN_PROGRESS`), `409` (`IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_PREVIOUSLY_FAILED`), and `429` (`Retry-After`).
- **Workspace & Conversation Experience (`apps/web/src/app/app/intelligence/page.tsx`):**
  - `ConversationSidebar` (`conversation-sidebar.tsx`): Desktop rail + mobile slide-over drawer for private threads with live search, folder filtering, pinning, inline rename/folder editing, and deletion.
  - `ChatWorkspace` (`chat-workspace.tsx`): Multi-turn SSE streaming view with `TheThread` live status tracking, inert `tool_call_delta` trace display, `Stop` client-abort cancellation, interrupted partial-output preservation, failed-key recovery action, edit-to-branch / regenerate / continue operations, sibling branch switcher (`< i/N >`), attachment staging/preview, and XHR validation feedback.
  - `MarkdownRenderer` (`markdown-renderer.tsx`): XSS-safe `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` (`katex`) + copyable syntax-highlighted code blocks (no raw HTML evaluation).
- **Model Registry, Routing & Usage Views:**
  - `ModelAndRoutingControls` (`model-selector.tsx`): Exposes all 8 backend routing modes, task categories, explicit `verified` vs `unverified` capability badges (`unsupported`, `supported`, `unknown`), unverified context handling, free-trial/non-production badges, `Test Fixture Only` disclosure, and `/routes/resolve` preview.
  - `ProvidersAndModelsPanel` (`providers-models-panel.tsx`): Platform/personal/workspace tier overview, write-only secret add/edit forms, opt-in `test_adapter` toggle (off by default), connection testing, explicit model sync & capability probing, workspace routing policy & AI limit controls, and read-only global curated reference catalog.
  - `UsagePanel` (`usage-panel.tsx`): Displays provider-reported token totals, verified cost totals only when tariff data exists (`Unknown` otherwise), and per-event breakdown without fabricated `$0` or simulated metrics.

## 9. Post-Phase-2 Architecture Review, Phase 2.5 Hardening & Expansion Blueprint

Following verification of `fa69cc8`, an end-to-end codebase inspection identified concrete Phase 1–2 security, correctness, and operational lifecycle defects alongside the expanded multi-user platform blueprint. Phase 2.5 Priority 0 (`03c41ad`..`a761fd1`, migrations `0004`–`0006`), Priority 1 + P0-05 Refinement (`3b4d8e7`..`74c3984`, migrations `0007`–`0008`, `FileDeletionLedger`, `pnpm db:backup`/`restore`, and API edge security), and Priority 2 (`ac8f4a6`..`95ba348`, migration `0009` membership invitations, member removal cleanup, conversation Markdown/JSON export, `D-024` platform credential governance & auto-suspension, OpenRouter pricing normalization, fallback chain selector & UI polish) are now implemented and verified cleanly before Phase 3 authorization:

- **Expanded Master Specification:** [NEXUS_EXPANDED_MASTER_SPEC.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/NEXUS_EXPANDED_MASTER_SPEC.md)
- **Native Agent Platform (`@nexus/agent-core`):** [NATIVE_AGENT_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/NATIVE_AGENT_ARCHITECTURE.md)
- **AI Development Environment (`apps/companion` & Replaceable Coding Adapters):** [AI_DEVELOPMENT_ENVIRONMENT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/AI_DEVELOPMENT_ENVIRONMENT.md)
- **Integration Center (Hermes, User n8n Webhooks, OpenCode, Ollama, MCP Hub):** [INTEGRATION_CENTER_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/INTEGRATION_CENTER_ARCHITECTURE.md)
- **Deterministic Orchestration (`@nexus/workflow-core` + `apps/worker` `pg-boss`):** [ORCHESTRATION_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ORCHESTRATION_ARCHITECTURE.md)
- **Security Audit & Threat Model:** [SECURITY_THREAT_MODEL.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/SECURITY_THREAT_MODEL.md)
- **Phased Roadmap & Phase 2.5 Blueprint:** [ROADMAP.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ROADMAP.md), [PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md)
