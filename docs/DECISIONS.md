# NEXUS Architecture & Technical Decisions Log

All entries record verification date, evidence, alternatives considered, and approval status.

---

### D-001: TypeScript Compiler Version Pinning (Phase 1)
- **Date:** 2026-12-09
- **Status:** Proposed for User Approval
- **Verified Evidence:**
  - `npm view typescript dist-tags` shows `latest` is `7.0.2` (native Go compiler `tsgo`), `6.0.3` is latest 6.x, and `5.9.3` is latest 5.x.
  - `typescript@7.0.2` removes the Node.js programmatic compiler API (migrated to Go binary).
  - `npm view typescript-eslint peerDependencies` (`8.75.0`) requires `typescript: ">=4.8.4 <6.1.0"`.
  - `next@16.5.1` supports TS 6/7, and `drizzle-orm@0.45.4` supports modern `moduleResolution: "bundler"` / `"nodenext"`.
- **Decision:** Pin `typescript@6.0.3` across the monorepo in Phase 1 so `tsc`, `eslint`/`typescript-eslint`, `tsx`, `vitest`, and `drizzle-kit` share a single compatible toolchain without bridge hacks (`@typescript/typescript6`). Re-evaluate `typescript@7.x` once `typescript-eslint` publishes official TS 7 support.

---

### D-002: Local PostgreSQL + pgvector Provisioning on Windows 11 Home
- **Date:** 2026-12-09
- **Status:** Needs User Decision Before Phase 1 Coding
- **Verified Evidence:**
  - Currently, neither `psql` (PostgreSQL), `docker`, nor `wsl` is installed on the host machine (`Windows 11 Home Single Language`, 16 GB RAM).
  - Running `pgvector` on Windows natively requires compiling `pgvector` with MSVC/Visual Studio C++ tools, whereas Docker + WSL2 provides pre-built `pgvector/pgvector:pg17` images with exact production parity.
  - However, Docker Desktop + WSL2 consumes ~2–4 GB RAM continuously on a 16 GB laptop when running alongside Next.js, Fastify, and a browser.
- **Options:**
  - **Option A (Recommended for parity):** Enable WSL2 and install Docker Desktop (or lightweight Rancher/Podman/WSL2 PostgreSQL) using `infra/docker-compose.yml` (`pgvector/pgvector:pg17`), started on-demand via `pnpm db:up` / stopped when idle to protect the 16 GB RAM budget.
  - **Option B (Lowest RAM footprint):** Install native Windows PostgreSQL 17 + prebuilt/compiled `pgvector` DLL (or use an external/managed PostgreSQL with `pgvector` such as Neon/Supabase dev DB for Phase 1 while keeping `docker-compose.yml` for CI/prod).
- **Smallest Safe Recommendation:** Use Docker + WSL2 with `infra/docker-compose.yml` (on-demand start/stop) as primary, OR a free/dev remote PostgreSQL+pgvector instance ONLY if the user prefers not to enable WSL2 yet.
- **Phase 1 Update (2026-12-09):** User approved **Option A** (`WSL2 + Docker Desktop`, `pgvector/pgvector:pg17`, `mem_limit: 512m`, persistent volume `nexus_pgdata`). `infra/docker-compose.yml` and `infra/scripts/db.mjs` (`db:up`, `db:down`, `db:health`) are implemented; executing `db:up` on this host requires the user to install/enable WSL2 + Docker Desktop.

---

### D-010: Self-Hosted Fonts (`geist` + `@fontsource/space-grotesk`)
- **Date:** 2026-12-09
- **Status:** Verified & Adopted
- **Verified Evidence:** `next/font/google` failed `next build` when `fonts.googleapis.com` could not be reached during offline/sandboxed compilation.
- **Decision:** Bundle `geist@1.9.2` (SIL OFL-1.1) and `@fontsource/space-grotesk@5.3.1` (SIL OFL-1.1) locally in `apps/web` so Next.js production builds remain deterministic and offline-safe while honoring the exact typography direction in `NEXUS_SPEC.md` §38.

---

### D-011: Same-Origin `/api/v1/*` Rewrite Proxy in `apps/web`
- **Date:** 2026-12-09
- **Status:** Verified & Adopted
- **Decision:** Proxy `/api/v1/*` from Next.js (`apps/web/next.config.ts`) to `API_INTERNAL_URL` (`http://127.0.0.1:4000`) so Better Auth `SameSite=Lax` HttpOnly cookies operate on a single origin (`http://localhost:3000`) without weakening CORS or exposing PostgreSQL/secrets to the frontend.

---

### D-012: TypeScript 6.0 Explicit `"types": ["node"]` in Node Packages
- **Date:** 2026-12-09
- **Status:** Verified & Adopted
- **Verified Evidence:** `typescript@6.0.3` defaults `compilerOptions.types` to `[]`, requiring explicit `"types": ["node"]` in Node packages (`@nexus/security`, `@nexus/db`, `@nexus/api`) for `node:*` imports.

---

### D-013 through D-018: Phase 2 Stage 1 Approved Security & Storage Decisions
- **Date:** 2026-12-09
- **Status:** Approved & Implemented in Stage 1
- **D-013 (RBAC):** Only `owner`/`admin` manage credentials & routing policies; `member`+ use enabled providers & manage private conversations; `viewer` remains blocked (`403`) until sharing ACLs exist.
- **D-014 (Ollama):** Adapter & isolated URL rules built/tested; live local inference deferred until Ollama is deliberately installed.
- **D-015 (HTTP/SSE Stack):** Node 24 native `fetch` / `undici@8.14.1` (MIT) + Zod v4 + lightweight SSE parser (installed in Stage 2).
- **D-016 (Master Key Custody):** `NEXUS_MASTER_KEY` generated in `.env` without modifying `BETTER_AUTH_SECRET`; supports `NEXUS_MASTER_KEYS_JSON` key ring & `rotateCredentialMasterKeys`.
- **D-017 (Attachment Storage):** `AttachmentStorage` abstraction backed by `LocalDiskAttachmentStorage` at `NEXUS_STORAGE_DIR=./data/attachments` (gitignored, blocked from `apps/web/public`).
- **D-018 (Global Model Catalog):** Read-only `global_model_catalog` seeded via curated `seed-models.ts`; `nexus_app` restricted to `SELECT` only.

---

### D-003: Zod v4 Alignment Across API, ORM, and MCP
- **Date:** 2026-12-09
- **Status:** Verified & Adopted
- **Verified Evidence:**
  - `zod@4.6.7` (`latest`) is installed/resolved cleanly by `fastify-type-provider-zod@7.0.0` (`>=4.1.5`), `drizzle-zod@0.8.3` (`^3.25.0 || ^4.0.0`), and `@modelcontextprotocol/sdk@1.32.2` (`^3.25 || ^4.0`).
- **Decision:** Standardize on `zod@^4.6.7` across `packages/shared-types`, `apps/api`, and `apps/web`.

---

### D-004: Fastify + Better Auth Integration Pattern
- **Date:** 2026-12-09
- **Status:** Verified & Adopted
- **Verified Evidence:**
  - `better-auth@1.7.30` (MIT) supports `pg@^8.0.0`, `drizzle-orm@^0.45.2`, `next@^16.0.0`, and `react@^19.0.0`.
  - Better Auth supports framework-agnostic Web Request/Response handlers, allowing `apps/api` (Fastify) to mount `/api/v1/auth/*` directly as the single authoritative auth server, while `apps/web` forwards cookies/session requests to `apps/api` (or via Next.js rewrite/proxy on same-site origin) so sessions work uniformly across REST, SSE, and WebSockets.
- **Decision:** Mount Better Auth inside `apps/api` backed by PostgreSQL + Drizzle adapter (`packages/db`). `apps/web` never connects directly to PostgreSQL.

---

### D-005: OpenCode & Hermes Agent Integration Boundaries
- **Date:** 2026-12-09
- **Status:** Verified (Phase 0) — Implementation in Phase 4 (OpenCode) & Phase 10 (Hermes)
- **Verified Evidence:**
  - **OpenCode (`anomalyco/opencode`):** MIT License; native Windows support (`opencode-desktop-win-x64.exe`, signed Windows helper binaries `rg.exe`, `opencode-pty.exe`); headless server mode via `opencode serve --port 4096 --hostname 127.0.0.1` exposing OpenAPI 3.1 (`/doc`), health (`GET /global/health`), SSE event stream (`GET /global/event`), and session endpoints (`POST /session/:id/message`, `/prompt_async`, `/command`, `/shell`). Not currently installed locally.
  - **Hermes Agent (`NousResearch/hermes-agent`):** MIT License; **already installed locally** at `C:\Users\abdulquader\AppData\Local\hermes\hermes-agent` (`v0.22.0+119.g0e427d7`, Python `3.14.7`). Verified three official programmatic surfaces in local codebase:
    1. `acp_adapter/server.py` (Agent Client Protocol server over stdio/JSON-RPC: initialize, sessions, prompts, tool events, approvals, model switching).
    2. `mcp_serve.py` (`hermes mcp serve` stdio MCP server exposing 9+ conversation/channel/approval tools).
    3. `tui_gateway/server.py` (JSON-RPC gateway for sessions, checkpoints, config, slash commands).
- **Decision:** Wrap OpenCode behind `packages/agent-adapters` using its HTTP/SSE `serve` contract (via Companion when local). Wrap Hermes via `integrations/hermes` using its ACP / MCP stdio adapters (via Companion when local), preserving Hermes's own state (`state.db`) and skills without rebuilding Hermes.

---

### D-006: AI Provider Terms, Trial Boundaries, and Model Discovery
- **Date:** 2026-12-09
- **Status:** Verified — Enforced in Phase 2 Design
- **Verified Evidence:**
  - **NVIDIA NIM (`integrate.api.nvidia.com/v1`):** OpenAI-compatible; supports `GET /v1/models` with Bearer token. **Critical Terms Constraint:** `build.nvidia.com` free access is governed by NVIDIA API Trial Terms — strictly for individual developer exploration, prototyping, testing, and evaluation; **commercial/production use is prohibited** without NVIDIA AI Enterprise / paid licensing, and trial inputs/outputs may be used for model/product improvement (not zero-data-retention).
  - **Google Gemini (`generativelanguage.googleapis.com/v1beta/models`):** Supports live model discovery (`?key=` or `x-goog-api-key`). **Critical Terms Constraint:** Unpaid/Free Tier allows Google to use prompts, files, and outputs for product improvement and human review; Paid Tier (linked Cloud Billing) provides non-training data governance.
  - **Groq (`api.groq.com/openai/v1/models`):** OpenAI-compatible model discovery; subject to GroqCloud ToS and rapid model deprecation.
  - **OpenRouter (`openrouter.ai/api/v1/models`):** Exposes pricing, context length, modalities, and `zdr` (zero data retention) flags per model endpoint.
  - **Ollama (`localhost:11434/api/tags` & `/v1/models`):** Local open-weight inference; no external data retention; subject to individual model weights licences (Apache-2.0, MIT, Llama Community License, etc.). Not currently installed locally.
- **Decision:** Registry entries (`model_registry`) must store `tier_type` (`open_weight` | `free_api_trial` | `paid_api` | `local_self_hosted`), `commercial_use_allowed`, and `data_retention_policy`. UI must surface privacy/non-production warnings before sending sensitive project data to trial/free-tier endpoints.

---

### D-007: GSAP and n8n Hard Boundaries
- **Date:** 2026-12-09
- **Status:** Verified & Enforced
- **Verified Evidence:**
  - **GSAP (`gsap@3.15.1`):** Webflow's "Standard 'no charge' license" (`https://gsap.com/standard-license`) permits commercial websites/apps, **but strictly prohibits** using GSAP to power a competing visual no-code website builder, visual keyframe timeline editor, or no-code animation SaaS.
  - **n8n (Sustainable Use License):** Permits internal business automation and agency service work, **but prohibits** embedding n8n as the workflow engine of a commercial multi-tenant SaaS or exposing n8n's builder/execution to external end-users without an n8n commercial/embed agreement.
- **Decision:**
  - Animation Studio (Phase 8) uses **Motion (`motion@15.0.2`, MIT)**, CSS, Web Animations API, and **Three.js / React Three Fiber (`MIT`)**. GSAP is strictly restricted (at most) to hand-written NEXUS landing-page code if explicitly desired in Phase 5, and is **never** installed inside Animation Studio.
  - Automation Studio (Phase 9) uses **React Flow (`@xyflow/react@13.0.3`, MIT)** + NEXUS-owned node schemas + `pg-boss` runner. n8n is supported solely as an optional outbound/inbound authenticated webhook node targeting the user's own external n8n instance.

---

### D-008: Package Manager Selection
- **Date:** 2026-12-09
- **Status:** Proposed for User Approval
- **Verified Evidence:** `corepack@0.34.6` is installed with Node `v24.15.0`; `pnpm@12.26.0` (MIT) is latest on npm. `pnpm` is not yet activated on PATH.
- **Decision:** Use `pnpm` workspaces (`packageManager` field in root `package.json`, activated via `corepack enable` or `npx pnpm`) for strict dependency isolation and fast workspace linking in the monorepo.

---

### D-009: Windows Terminal PTY (`node-pty`) Risk Mitigation
- **Date:** 2026-12-09
- **Status:** Flagged for Phase 3
- **Verified Evidence:** `@xterm/xterm@6.0.0` (MIT) provides the browser terminal UI. On Windows, `node-pty@1.1.0` (MIT) relies on native C++ ConPTY bindings (prebuilds or MSVC Build Tools when prebuilds don't match Node `v24.15.0` ABI).
- **Decision:** Do not install `node-pty` in Phase 1. In Phase 3 (`apps/companion`), verify `node-pty` prebuilt binary availability for Node 24 on Windows x64 first, with fallback to `child_process` ConPTY wrapper or OpenCode's signed `opencode-pty` helper if native build tools are absent.

---

### D-019: Provider Gateway Routing, Retry/Cooldown & Cost Policies (Phase 2 Stage 3)
- **Date:** 2026-12-09
- **Status:** Verified & Implemented (`packages/provider-gateway`)
- **Decision & Invariants:**
  - **Unknown Means Ineligible / Unknown Cost:** Missing capability evidence (`state = "unknown"`) never satisfies a required capability (`streaming`, `vision`, `structured_output`, `reasoning_effort`). Missing pricing metadata or missing provider token counts yield `costStatus = "unknown"` and `reported_cost_usd = NULL` rather than `$0`.
  - **First-Token Failover Boundary:** Retries and automatic failover may occur strictly **before** any user-visible `token` or `tool_call_delta` has reached the caller; once a first token is emitted, failures terminate as `"interrupted"` without silently switching providers. Manual selections (`routerMode = "manual"`) never silently switch models.
  - **Deadline vs Client Cancel:** Adapter aborts triggered while gateway `AbortSignal.timeout(remainingMs)` has fired and caller `abortSignal` has not are normalized as `errorClass = "timeout"` (`504`), distinct from client `"cancelled"`.
  - **Idempotency State Semantics (`chat_idempotency_records`):** Serialized via per-key `pg_advisory_xact_lock`. Identical `payloadHash` replays: `completed` returns stored result (`idempotencyReused: true`); active `in_progress` awaits up to `waitForInProgressMs` (default `2000ms`) or returns `202 IDEMPOTENCY_IN_PROGRESS` (`GatewayIdempotencyInProgressError`); `failed`/`interrupted`/`cancelled` returns `409 IDEMPOTENCY_PREVIOUSLY_FAILED` (`GatewayIdempotencyFailedError`) unless `allowFailedKeyRecovery: true` is passed; stale orphaned `in_progress` records without an active `active_stream_slots` row recover atomically past `staleInProgressMs`. Mismatched `payloadHash` always returns `409 IDEMPOTENCY_CONFLICT`.
  - **No New Dependencies:** Stage 3 reuses verified Stage 1/Stage 2 dependencies (`zod@4.6.7`, `drizzle-orm@0.45.4`, `undici@8.14.1`, `eventsource-parser@4.1.3`) with zero new npm packages.

---

### D-020: Credential Sharing Scopes & API Request Payload Hashing (Phase 2 Stage 4)
- **Date:** 2026-12-09
- **Status:** Verified & Implemented (`0003_credential_sharing_scope.sql`, `apps/api`)
- **Decision & Invariants:**
  - **Personal vs Workspace vs Platform Credentials:** Migration `0003_credential_sharing_scope.sql` adds `provider_credentials.sharing_scope` (`'personal' | 'workspace'`, default `'workspace'`) enforced at PostgreSQL RLS (`nexus_app`). Workspace `member`+ users may store `personal` credentials private to their user ID; only `owner`/`admin` may create, manage, or promote credentials to `workspace` sharing. Platform-owned environment keys are indicated strictly via boolean `platformManagedAvailable` and never stored or listed as user credentials.
  - **Canonical Client Request Hashing for Turn Idempotency:** Chat completion and SSE endpoints hash the immutable client request inputs (`conversationId`, `mode`, `targetMessageId`, `content`, `attachmentIds`, `selectedModelId`, `routerMode`, `taskCategory`, `parameters`) rather than the mutable `activeLeafMessageId` history walk, so retries of an already-completed request always resolve cleanly to `idempotencyReused: true` (`200`) instead of colliding with advanced conversation state.
  - **SSE Pre-Stream Error Handling:** Streaming pulls the first gateway event before `reply.hijack()`, ensuring auth/RBAC/idempotency/concurrency errors return structured JSON HTTP status codes (`401`/`403`/`202`/`409`/`429`) while mid-stream failures emit normalized SSE `error` + single `stream_end` (`terminalStatus: "interrupted"`) and preserve partial assistant content.

---

### D-021: Intelligence Studio UI Stack, Write-Only Vault & Capability Honesty (Phase 2 Stage 5)
- **Date:** 2026-12-09
- **Status:** Verified & Implemented (`apps/web`)
- **Decision & Invariants:**
  - **MIT Markdown & Math Rendering:** Selected `react-markdown@10.1.0`, `remark-gfm@4.0.1`, `remark-math@6.0.0`, `rehype-katex@7.0.1`, and `katex@0.19.1` (all MIT; zero GPL/proprietary deps) paired with a lightweight zero-dependency token highlighter (`CodeBlock`) to preserve tight 16 GB RAM build/runtime footprints without heavy editor bundles.
  - **Write-Only Browser Handling:** Secrets entered into the credential vault form are never re-populated during edits, never written to browser storage, and masked (`...last4`) strictly from Stage 4 API summaries.
  - **Explicit Opt-In for Deterministic Test Adapter:** `test_adapter` is excluded from the provider selector unless the operator explicitly enables `"Show deterministic test adapter"` and is tagged `Test Fixture Only (Not Real AI)` across credential cards, route controls, and assistant message headers.
  - **Targeted UI Refresh Scopes:** Credential, model, route, and limit mutations invoke targeted workspace refresh scopes (`credentials`, `models`, `routes`, `limits`) and lazy `Usage` loading rather than re-polling static catalogs on every action.

---

### D-022: Post-Phase-2 Expansion Boundaries & Mandatory Phase 2.5 Hardening
- **Date:** 2026-12-09
- **Status:** Proposed for User Approval
- **Verified Ecosystem & Audit Evidence:**
  - **MCP SDK (`@modelcontextprotocol/sdk` v1.x MIT → v2 `@modelcontextprotocol/client` / `server` Apache-2.0):** Suitable for structured tool discovery/calls with strict schema-hash rug-pull checks; unsafe as an open unreviewed marketplace.
  - **Agent Client Protocol (`agentclientprotocol.com`, Apache-2.0, Zed + JetBrains co-governed):** Standardized JSON-RPC 2.0 stdio lifecycle (`initialize`, `session/*`, `session/request_permission`), directly supported by Hermes `acp_adapter/server.py` (MIT).
  - **OpenCode (`anomalyco/opencode`, MIT) & Goose (`aaif-goose/goose`, Apache-2.0):** Verified open licences; OpenCode 2.x requires `OPENCODE_SERVER_PASSWORD` Basic Auth for `opencode serve --port 4096` and recommends WSL2 on Windows for heavy filesystem watching.
  - **Activepieces & n8n Limits Verified:** n8n's Sustainable Use License prohibits customer-facing workflow building/embedding without OEM contracts; Activepieces white-label embed UI/SDK resides inside commercial `packages/ee` (`$36,000+/yr` baseline).
  - **Temporal vs `pg-boss@12.41.0` (MIT):** Self-hosted Temporal requires multi-service Go clusters (`~16–32 GB RAM` baseline), exceeding local development envelopes; `pg-boss` runs cleanly on PostgreSQL 17 `SKIP LOCKED`.
- **Decisions:**
  1. Schedule **Phase 2.5 (Hardening & Multi-User Remediation)** prior to Phase 3 to resolve verified audit defects (`viewer` lockout, `member` personal key sync/probe, `undici.Agent` leak, cwd-relative `AttachmentStorage`, `NEXUS_PLATFORM_*` wiring, gateway bugs, member invitations, chat export, and temp chat TTL).
  2. NEXUS builds and owns `@nexus/agent-core`, `@nexus/project-context`, and `@nexus/workflow-core` (`pg-boss` behind `WorkflowRuntimePort`). OpenCode wraps behind replaceable `CodingRuntimeAdapter`; Hermes and n8n integrate strictly as external user-authorized instances in the Integration Center.

---

### D-023 — Phase 2.5 Foundation Hardening (P0 / P1 / P2 Governance)
- **Date:** 2026-12-09
- **Status:** **Approved (Design & Planning Only)**
- **Decision:** Authorize Phase 2.5 as the mandatory next engineering milestone structured strictly across three priority tiers in [PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md): **Priority 0** (12 security & correctness remediations, each with a mandatory regression test), **Priority 1** (data lifecycle, hybrid deletion, tested PG backups/restores, indexes/checks, production API doc gating), and **Priority 2** (membership invites/roles, conversation export, opt-in platform credentials, pricing normalization). Lower-priority features must not delay P0 remediation.

---

### D-024 — Platform-Managed Credential Governance
- **Date:** 2026-12-09
- **Status:** **Approved with Strict Opt-In**
- **Decision:** Every workspace defaults to `allow_platform_credentials = false`. Platform-managed credentials may be enabled solely through explicit platform-level authorization outside workspace admin permissions, enforced with daily/monthly request, token, and spending caps, per-user limits, provider/model restrictions, usage attribution, audit logging, and automatic suspension on limit breach — never exposing underlying keys.

---

### D-025 — Account and Workspace Deletion (Hybrid Ownership Model)
- **Date:** 2026-12-09
- **Status:** **Approved**
- **Decision:** Never apply indiscriminate cascading deletion across shared work. Personal credentials, private chats, and personal attachments delete cleanly on member/account removal, while shared workspace projects/credentials support ownership transfer or controlled `[Deleted User]` pseudonymization preserving accountability. Workspace deletion enforces a five-stage lifecycle (`Active → Deletion Requested → Grace Period → Purging → Deleted`), async attachment/blob purge, backup expiration, and tombstone exclusion on recovery.

---

### D-026 — Companion Runtime Environment
- **Date:** 2026-12-09
- **Status:** **Approved**
- **Decision:** `apps/companion` defaults to **Windows Native execution** (PowerShell + Windows paths + directory allowlists) with optional per-project **`Ubuntu-24.04` WSL2 execution**. Both environments enforce identical authorization, `T0–T3` risk policy, filesystem containment (`fs.realpath`), audit logging, and cancellation without allowing environment switching to bypass restrictions or requiring continuously running Docker.

---

### D-027 — NEXUS Deploy & Vercel Hobby Non-Commercial Boundary
- **Date:** 2026-12-10
- **Status:** **Approved Direction (Phase 10–11 Roadmap)**
- **Decision:** Introduce **NEXUS Deploy** as a provider-independent deployment intelligence and orchestration layer where NEXUS owns approvals, framework/infrastructure detection, environment/configuration mapping, project-to-deployment tracking, history, and AI-assisted deployment failure diagnosis/repair while external hosting targets execute through replaceable adapters. **Vercel** is designated the preferred first hosting adapter using **user-owned Vercel accounts and credentials** (later expanding to Netlify, Render, Railway, Cloudflare, and self-hosted VPS/Docker). **Commercial Boundary:** Explicitly respect Vercel Hobby tier's personal/non-commercial terms — NEXUS must never build a commercial hosting service atop shared Hobby accounts.

---

### D-028 — Phase 3 Consolidated Package Architecture
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Pending Stage 3.0 Authorization)**
- **Decision:** Introduce only packages that represent distinct security boundaries or shared domain engines in Phase 3:
  - **Introduce in Phase 3:** `apps/companion` (host execution daemon), `@nexus/execution-policy` (deterministic `T0–T3` & path/command validator shared across API, Companion, and Agent Core), `@nexus/agent-core` (NEXUS-owned agent profiles, state machine, tool registry, approvals, cancellation, loop/budget guards), `@nexus/project-context` (deterministic repo/symbol/ADR indexer & retrieval), `@nexus/coding-runtime` (minimal `CodingRuntimeAdapter` contract + native/deterministic adapters; replaces prior `packages/agent-adapters` naming for coding engines), and on-demand `apps/worker` (`pg-boss` at Stage 3.5).
  - **Consolidate / Defer:** Do **not** create separate `packages/terminal`, `packages/git`, or `packages/preview` wrappers in Phase 3 — keep shared Zod DTOs in `@nexus/shared-types`, host execution inside `apps/companion`, and browser UI inside `apps/web`. Defer `packages/workflow-core` to Phase 6 (Automation Studio).
- **Reasoning:** Prevents premature package proliferation while isolating host-privileged code (`apps/companion`), deterministic policy enforcement (`@nexus/execution-policy`), core agent IP (`@nexus/agent-core`), and coding-engine replaceability (`@nexus/coding-runtime`).

---

### D-029 — Outbound-Only Companion WSS, Browser WS Tickets & Three Authorization Boundaries
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Pending Stage 3.0 Authorization)**
- **Decision:**
  - `apps/companion` opens **no inbound listening ports** for browser/remote connections; it connects strictly **outbound** over Ed25519 challenge-response authenticated WSS to `apps/api` (`/api/v1/companion/ws`) with short-lived renewable sessions and SAS pairing confirmation.
  - `apps/web` never bypasses `apps/api` to talk directly to local daemons. Browser WebSocket upgrades (`/api/v1/development/ws`) enforce strict `Origin` verification **plus** a single-use 30-second opaque `ws-ticket` minted over CSRF-protected (`X-NEXUS-CSRF: 1`) HTTP `POST` (Cross-Site WebSocket Hijacking defense).
  - Enforce **three independent authorization boundaries** on every local action: (1) **NEXUS API Authorization** (Better Auth, workspace role, `FORCE RLS`, `T0–T3` backend approval check), (2) **Companion-Side Execution Policy** (independent host `@nexus/execution-policy` evaluation, `shell: false` for structured tools, immutable `.env`/key/`.ssh` secret denylist, canonical args-hash verification), and (3) **Local OS Project Grants** (DPAPI/user-sealed local grant store + `fs.realpath` containment confirmed on the workstation).
- **Security Invariant:** Browser session compromise or malicious API payload cannot grant arbitrary workstation access without an existing OS-confirmed local project grant, nor can any approval token override immutable secret-denylist or path-containment rules. Device revocation (local CLI or API `DELETE`), session disconnection, and `AbortSignal` synchronously trigger OS process-tree termination (`taskkill /T /F` / `-pgid`).

---

### D-030 — Private Per-User Companion Devices & Local Project Bindings
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Pending Stage 3.0 Authorization)**
- **Decision:** Companion devices (`companion_devices`), pairings (`companion_pairings`), terminal sessions (`terminal_sessions`), and per-workstation local root bindings (`project_local_bindings`) are strictly owner-scoped per user (`user_id = current_user_id()`) under PostgreSQL `FORCE ROW LEVEL SECURITY`. Workspace collaborators and workspace administrators never gain access to another member's workstation, local paths, or paired Companion daemon.

---

### D-031 — On-Demand `apps/worker` (`pg-boss`) Timing at Stage 3.5
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Pending Stage 3.0 Authorization)**
- **Decision:** Keep Stages `3.0`–`3.4` inside `apps/api` + `apps/companion` (preserving `P25-Q3` advisory-locked sweeps) and introduce `apps/worker` (`pg-boss@12.41.0` in an isolated `pgboss` PostgreSQL schema, `concurrency: 1`) strictly on-demand (`pnpm worker:start`) in **Stage 3.5** for asynchronous repository indexing, durable agent continuation, and scheduled GC handoff.
- **Reasoning:** Respects the 16 GB RAM local development constraint (`~90–180 MB` on-demand vs avoiding unnecessary always-running background processes during early Phase 3 stages).

---

### D-032 — Offline-First Lexical Project Intelligence & Dimension-Safe `pgvector`
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Pending Stage 3.0 Authorization)**
- **Decision:** `@nexus/project-context` must operate completely offline without external AI providers, API keys, embeddings, or local GPU models by relying on deterministic file scanning (`.gitignore`/`.nexusignore`/secret-excluding), SHA-256 deduplication, structural symbol/ADR extraction, and PostgreSQL `tsvector` GIN lexical retrieval. Semantic vector search (`pgvector`) is strictly an optional Reciprocal Rank Fusion enhancement populated only when an embedding provider is explicitly enabled, using dimension-compatible partial HNSW indexes (`embedding_dim` matched cleanly to `VECTOR(1024)` / explicit dimension partitions).

---

### D-033 — Authoritative Roadmap Reconciliation & Navigation Phase Badge Alignment
- **Date:** 2026-12-10
- **Status:** **Approved (Blueprint Finalized — Implementation Deferred to Stage 3.0 for Code)**
- **Decision:** Designate [docs/ROADMAP.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ROADMAP.md) (`Phase 3`–`Phase 11`) as the single authoritative phase numbering source across `ROADMAP.md`, `DECISIONS.md`, `NEXUS_EXPANDED_MASTER_SPEC.md`, `TRACEABILITY.md`, and live frontend metadata (`NEXUS_NAV_ITEMS` in `packages/shared-types/src/index.ts`, updated in Stage 3.0). Preserve all approved capabilities without omission or unintended relocation, including **NEXUS Deploy** (`D-027`, Vercel first via user-owned accounts) in Phases 10–11.

---

### D-034 — Companion Protocol v2, Development Plane CSWSH Defenses & Terminal Lifecycle (Stage 3.2 Increment 1)
- **Date:** 2026-12-18
- **Status:** **Implemented & Security-Remediated (Stage 3.2 Increment 1)**
- **Decision:**
  - Advance Companion WSS protocol to **v2** (`COMPANION_PROTOCOL_VERSION = 2`) supporting project-contained filesystem metadata (`stat_file`), atomic file operations, literal exact-match patch application, structured `shell: false` execution, and multiplexed interactive PTY session control (`pty_open`, `pty_write`, `pty_resize`, `pty_close`) with asynchronous `pty_output` / `pty_exit` relay frames and timestamp-aware replay nonce pruning. v1 daemons fail handshake cleanly rather than silently ignoring new tasks.
  - Enforce canonical target immutable-sensitive-path containment (`paths.ts`, `policy.ts`, `filesystem.ts`) on both lexical relative paths and resolved realpath targets inside the project root so in-root symlinks/junctions (`.env`, `.ssh`, `.git/hooks`) cannot bypass the denylist.
  - Enforce CSWSH defense on `/api/v1/development/ws` via strict `Origin` allowlist checks rejecting missing, empty, `"null"`, malformed, and unlisted origins (`4400`) **plus** bounded single-use 30-second CSPRNG `ws-ticket`s (`POST /api/v1/development/ws-ticket`, CSRF-protected) scoped strictly to `(userId, workspaceId, projectId, deviceId)`.
  - Enforce symmetric, fail-closed terminal session teardown: browser WebSocket closure, UI project/workspace switching, device revocation, or unexpected Companion disconnects propagate `device_offline` notifications, terminate host PTY trees, close affected browser sockets (`4403`), clear buffered input, and idempotently transition `terminal_sessions` rows to `closed` / `terminated` under advisory-locked per-device concurrency limits.

---

### D-035 — Stage 3.2 Increment 2 IDE Authoring, Non-Destructive Checkpoints & Disconnect-Safe Approvals
- **Date:** 2026-12-19
- **Status:** **Implemented (Stage 3.2 Increment 2)**
- **Decision:**
  - Scope Stage 3.2 Increment 2 around local `monaco-editor@0.58.0` / `@monaco-editor/react@4.7.0` (MIT, bundled with local module workers and zero CDN runtime fetches), bounded filesystem lifecycle (`create`, `rename`, `T2`-gated `delete`, substring search, binary/size protection), structured hardened Git workflows, non-destructive Git checkpoints, and a durable T2/T3 approval queue (`0012_p3_dev_git_approvals.sql`), while scheduling origin-isolated live preview and streaming background runners cleanly in **Stage 3.3** (`D-028`).
  - Implement non-destructive Git checkpoints (`git_checkpoints`) via an isolated temporary `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` pinned under `refs/nexus/checkpoints/<id>`, capturing `HEAD`, staged index changes, unstaged tracked edits, and safe non-ignored untracked files without modifying the user's working directory or `git stash list`. Restoration verifies the ref/object, auto-creates a `pre_restore_auto` safety checkpoint first, preserves `.gitignore`d artifacts (e.g. `node_modules`, `.env`), and restores both worktree and exact staged index under T2 human approval.
  - Enforce a 6-state atomic approval lifecycle (`pending -> approved -> executing -> consumed | denied | expired`) with explicit `execution_outcome` (`pending | succeeded | failed | ambiguous_disconnect`), SHA-256 payload digest verification on both API and Companion (`approval` context inside Ed25519-signed envelopes), atomic `claim_token` reservation, safe `executing -> approved` rollback on pre-dispatch `COMPANION_OFFLINE` disconnects, and `consumed (ambiguous_disconnect)` finalization on post-dispatch mid-flight disconnects so silent replay/double-execution cannot occur.
