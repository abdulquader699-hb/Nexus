# NEXUS Expanded Master Specification

> **Document Status:** Architecture Review & Master Blueprint (Post-Phase-2, Pre-Phase-3)  
> **Baseline Commit Verified:** `fa69cc8` (Phase 2 Stage 5 complete)  
> **Authorization State:** Planning & Specification Only — NO code or schema changes authorized  
> **Baseline Source Preserved:** [NEXUS_SPEC.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/NEXUS_SPEC.md)

---

## Status Classification Taxonomy

Every capability in this document carries an explicit implementation state:

| Label | Meaning |
| :--- | :--- |
| **Implemented** | Built, wired end-to-end, and verified in repository at commit `fa69cc8` |
| **Partially Implemented** | Schema, UI prop, or boolean exists, or has verified defects/missing execution path |
| **Approved Direction / Planned** | User-approved product direction scheduled in the roadmap; not yet implemented |
| **Proposed** | Architectural design recommended for approval prior to phase kickoff |
| **Deferred** | Intentionally postponed until measured load or maturity justifies complexity |
| **Rejected** | Excluded for licensing, architectural bloat, or vendor lock-in reasons |

---

## 1. Central Product Identity & Architectural Philosophy

**NEXUS is a unified AI development and intelligence platform with its own native intelligence, native development environment, native agents, and deterministic orchestration capabilities, where external integrations extend rather than define the platform.**

NEXUS must **not** become:
- Another generic multi-model chat wrapper;
- A thin shell over upstream LLM providers;
- An n8n or Hermes clone or unauthorized hosted SaaS wrapper;
- A passive dashboard displaying external integration telemetry; or
- Thirty disconnected tools lacking shared identity, context, and permissions.

Core invariants:
1. **NEXUS owns the core control plane:** UI, authentication, multi-user permissions, project identity, context retrieval, native agent runtime, execution policy engine, and audit log live in NEXUS.
2. **Offline / Standalone Utility:** Core project workspaces, knowledge bases, deterministic workflows, native file/DB tooling, and local models remain functional even when third-party external integrations (Hermes, n8n, cloud SaaS connectors) are disconnected.
3. **Zero Fabricated State:** Never fabricate metrics, unverified capabilities, `$0` cost for unpriced models, or simulated agent success (`NEXUS_SPEC.md` Part I).
4. **LLM-Independent Policy Enforcement:** Models propose plans or tool calls; **deterministic TypeScript/SQL policy engines** check workspace/user permissions, approval gates, SSRF rules, and budgets before any side effect occurs.
5. **Lean Local-First Resource Envelope:** Designed for the verified baseline host (Windows 11, 16 GB RAM, RTX 3050 6 GB VRAM, WSL2 + Docker Desktop, PG 17 in 512 MB cap) — on-demand heavy runtimes, no stacked redundant engines.

---

## 2. Verified Implementation Baseline (Phases 0, 1, and 2)

Detailed evidence and defects are documented in Section 4 and [SECURITY_THREAT_MODEL.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/SECURITY_THREAT_MODEL.md).

| Milestone | Status at `fa69cc8` | Verified Components |
| :--- | :--- | :--- |
| **Phase 0** | **Implemented** | Ecosystem licence audit, hardware constraints, working contract ([DECISIONS.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/DECISIONS.md), [OSS_REGISTRY.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/OSS_REGISTRY.md)) |
| **Phase 1** | **Implemented** (`1ffaa0e`) | Monorepo (`pnpm`), `@nexus/design-tokens`, `@nexus/ui` (`TheThread`), PostgreSQL 17 + `pgvector`, Better Auth, core tenant tables (`0000`, `0001` `nexus_app` `NOBYPASSRLS`), Next.js App Shell + `Ctrl+K`, Fastify `/api/v1` |
| **Phase 2 Stage 1** | **Implemented** (`1674590`) | `packages/security` (AES-256-GCM + AAD + key ring, SSRF DNS pinning, `AttachmentStorage`), `0002_intelligence_core.sql` (13 tables + PG RLS + advisory concurrency locks), curated `global_model_catalog` |
| **Phase 2 Stage 2** | **Implemented** (`2bfbf4b`) | `packages/provider-adapters`, `integrations/{nvidia,gemini,ollama}`, `packages/model-registry` (catalog vs workspace discovery + `workspace_model_capability_evidence`) |
| **Phase 2 Stage 3** | **Implemented** (`0eeae15`, `250f40a`) | `packages/provider-gateway` (8 routing modes, cooldowns, pre-first-token failover, concurrency leases, atomic `chat_idempotency_records`, `usage_events`) |
| **Phase 2 Stage 4** | **Implemented** (`717bb27`) | `apps/api/src/intelligence/*`, `0003_credential_sharing_scope.sql` (personal vs workspace RLS), SSE streaming, client-disconnect abort, Base64 attachments, OpenAPI 3.x |
| **Phase 2 Stage 5** | **Implemented** (`fa69cc8`) | `/app/intelligence` UI (`Workspace`, `Providers & Models`, `Usage`), streaming Markdown/KaTeX, branching `< i/N >`, XHR attachments, responsive desktop & mobile Playwright E2E |

---

## 3. Multi-User Architecture & Three-Tier Credential Governance

**Status:** **Partially Implemented** (DB schema & personal/workspace RLS exist; platform-managed keys & member invite/role management are unimplemented).

NEXUS supports private single-user work **and** permissioned multi-user collaboration inside workspaces without collapsing ownership boundaries.

### 3.1 Three Distinct Axes of Access Control

Every sensitive resource separates three independent permissions:
1. **Ownership (`owner`):** Who created/controls the underlying secret or artifact (`platform`, `user`, or `workspace`).
2. **Configuration / Management (`manage`):** Who can add, rotate, enable/disable, test, delete, or share the credential/integration (`platform_admin`, `personal_owner`, or `workspace_owner/admin`).
3. **Execution / Capability Use (`use`):** Who can run inference or invoke a capability using that connection without ever viewing its plaintext secret.

### 3.2 Credential Ownership Categories

| Category | Storage & Isolation | Who Sees Secret | Who Manages Config | Who Uses Capability | Current Code State |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A. Platform-Managed** | Backend env / KMS vault outside tenant tables | Platform operator only; never users/workspace admins | Platform admin via separate platform policy surface (`D-024`) only | Explicitly enabled workspaces (`allow_platform_credentials = true`) within daily/monthly spend, token, rate & model caps | **Partially Implemented** (`platformManagedAvailable` exists; strict opt-in & gateway wiring in **Phase 2.5 P2**) |
| **B. Personal (`sharing_scope = 'personal'`)** | `provider_credentials` + RLS `created_by_user_id = current_user_id` | Write-only masked (`...last4`); never visible to other members/admins | Owner user (`member`+) **only** | Owner user **only** | **Partially Implemented** (storage & chat use work; `member` personal sync/probe fix + deletion cascade in **Phase 2.5 P0/P1**) |
| **C. Workspace-Shared (`sharing_scope = 'workspace'`)** | `provider_credentials` + RLS `workspace_id` | Write-only masked (`...last4`); never visible to `member`/`viewer` | Workspace `owner` / `admin` | `owner`, `admin`, `member` (with `workspace_models` RLS tightened in P0) | **Implemented Core** (member invites & role workflows in **Phase 2.5 P2**) |

### 3.3 Workspace Collaboration & Privacy Invariants
- **Private-by-Default Conversations:** `conversations` stay `visibility = 'private'` unless explicitly shared in a future sharing ACL table (`conversation_shares`), never implicitly readable by admins.
- **Explicit Sharing Before Viewer Intelligence Access:** `viewer` users cannot access private conversations or member/workspace credentials until explicit resource ACLs exist.
- **Role Matrix Evolution:** Existing workspace roles (`owner`, `admin`, `member`, `viewer`) gain **Membership Management APIs** (invite via time-limited hashed token, role change, removal, ownership transfer) and per-capability **Workspace Policy Overrides** before external team onboarding.

---

## 4. Target Platform Architecture (Post-Phase-2 Evolution)

```mermaid
flowchart TB
  subgraph Client["Presentation Layer (Next.js 16 — apps/web)"]
    WebShell["AppShell, Ctrl+K & TheThread"]
    WebIntel["Intelligence Studio (Implemented)"]
    WebDev["Development Studio: Monaco, xterm, Preview (Planned)"]
    WebAgents["Agent Studio & Run Inspector (Proposed)"]
    WebAuto["Automation Canvas — xyflow (Planned)"]
    WebInteg["Integration Center & MCP Hub (Proposed)"]
  end

  subgraph ControlPlane["NEXUS Control Plane (Fastify 5 API — apps/api)"]
    Auth["Better Auth Sessions + CSRF + Role/Policy Guard"]
    Gateway["ProviderGateway + Model Registry (Implemented)"]
    AgentRuntime["Native Agent Runtime & Tool Policy Engine (Proposed)"]
    ContextEngine["Project Context & Memory Retrieval — pgvector (Proposed)"]
    OrchEngine["Deterministic Orchestration Engine (Proposed)"]
    IntRegistry["Integration Lifecycle & MCP Proxy (Proposed)"]
  end

  subgraph AsyncWorkers["Durable Background Plane (apps/worker — Planned)"]
    PgBoss["pg-boss Queues + Cron Scheduler on PG 17"]
    Ingest["Document/Repo Indexer & Embeddings"]
    WorkflowRunner["DAG Workflow & Scheduled Agent Runner"]
  end

  subgraph ExecutionPlane["Isolated Execution Plane"]
    Companion["Windows Local Companion — 127.0.0.1 Outbound WSS (Planned)"]
    Sandbox["Ephemeral Docker / Worktree Sandboxes (Proposed)"]
  end

  subgraph DataPlane["Persistence & Vault (PostgreSQL 17 + pgvector)"]
    PG[("PostgreSQL 17 (FORCE RLS under nexus_app)")]
    Vault["AES-256-GCM + AAD Key Ring (Implemented)"]
    BlobStore["AttachmentStorage / Artifact Store (Implemented)"]
  end

  Client -->|"HTTP / SSE / WS (/api/v1/*)"| ControlPlane
  ControlPlane --> DataPlane
  ControlPlane --> AsyncWorkers
  AsyncWorkers --> DataPlane
  ControlPlane <-->|"Signed Outbound WSS"| Companion
  ControlPlane --> Sandbox
  Companion -->|"Scoped Local Files, Git, Ollama, OpenCode, Hermes"| PG
```

### Component Architecture Summary

| Domain Pillar | Blueprint Document | Core Architectural Responsibility |
| :--- | :--- | :--- |
| **1. Native Intelligence** | §5 below | Context memory layers (`pgvector`), project-aware grounding, multi-model Council, Research Lab, prompt/skill registry, non-LLM deterministic pipelines |
| **2. Native Agent Platform** | [NATIVE_AGENT_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/NATIVE_AGENT_ARCHITECTURE.md) | NEXUS-owned agent definitions, state machine, tool registry, memory scopes, human approval engine, delegation, and subagent isolation |
| **3. AI Development Environment** | [AI_DEVELOPMENT_ENVIRONMENT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/AI_DEVELOPMENT_ENVIRONMENT.md) | Project workspace, repo AST/vector indexer, Windows Companion (`apps/companion`), Monaco, PTY terminal, Git worktree isolation, replaceable coding-agent adapters (`opencode serve`) |
| **4. Integration Center** | [INTEGRATION_CENTER_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/INTEGRATION_CENTER_ARCHITECTURE.md) | Unified lifecycle for Hermes, user-owned n8n webhooks, OpenCode, Ollama, MCP servers (`@modelcontextprotocol/sdk`), and external OAuth/API apps |
| **5. Orchestration Engine** | [ORCHESTRATION_ARCHITECTURE.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ORCHESTRATION_ARCHITECTURE.md) | Separates LLM planning from deterministic DAG/workflow execution (`pg-boss`), retry/timeout/idempotency rules, and policy-enforced approvals |
| **6. Security & Governance** | [SECURITY_THREAT_MODEL.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/SECURITY_THREAT_MODEL.md) | Audit findings, STRIDE threat model, sandbox isolation, SSRF/redirect hardening, retention/deletion lifecycle, multi-user permission guarantees |
| **7. NEXUS Deploy & Operations** | [ROADMAP.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ROADMAP.md) (`D-027`) | Provider-independent deployment control plane (`Vercel` first with user-owned accounts + non-commercial Hobby boundary, Netlify/Render/Railway/Cloudflare/VPS/Docker), framework detection, AI deploy diagnosis/repair, NEXUS Observability, Environment Manager, Recovery & Cost Intelligence |
| **8. Roadmap & Remediation** | [ROADMAP.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/ROADMAP.md), [PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md) | Detailed P0/P1/P2 Phase 2.5 Hardening Blueprint + dependency-ordered Phases 3–11 prioritizing core functionality over cosmetic landing polish |

---

## 5. Native Intelligence Evolution (Beyond Multi-Model Chat)

### 5.1 Three-Tier Capability Separation

| Capability | Classification | Foundation Source |
| :--- | :--- | :--- |
| Multi-provider streaming chat, sibling branching, attachment staging, 8 routing modes | **Implemented** | `packages/provider-gateway`, `apps/api/src/intelligence`, `apps/web` |
| Temporary chat TTL enforcement, markdown/JSON conversation export, fallback chain UI, platform credential routing, OpenRouter pricing normalization | **Partially Implemented / Extended** | Existing `conversations.is_temporary`, `model_route_fallbacks`, `isPlatformManagedCredentialConfigured()` |
| Conversation-to-project promotion (spec/task extraction), Project/Personal/Document hybrid `pgvector` + FTS memory, Model Council, cited Research Lab | **Proposed New Foundations** | New `@nexus/project-context`, `apps/worker` (`pg-boss`), PG tables with RLS |

### 5.2 Multi-Scoped Context & Memory Architecture
Rather than dumping workspace files into every prompt, NEXUS will introduce `@nexus/project-context` with deterministic query planning and strict RLS boundaries:
1. **Ephemeral Conversation Context:** Active branch messages, attachments, and sliding summary checkpoints.
2. **Personal Memory (`user_id` + `workspace_id` RLS):** Explicitly saved user preferences, conventions, and scratchpads — never visible to other workspace members.
3. **Project Context (`project_id` + `workspace_id` RLS):** Indexed repo tree, symbols, ADRs (`ARCHITECTURE.md`, `DECISIONS.md`), test failure logs, build configs, and linked documents.
4. **Workspace Knowledge (`workspace_id` RLS):** Shared approved reference manuals, reusable prompt templates, and audited skills.

Every context packet passed to an LLM tags:
- **Source & Provenance URI** (`file://`, `doc://`, `msg://`, `web://`);
- **Trust Level** (`trusted_system`, `workspace_curated`, `untrusted_external`);
- **Token Budget Allocation** computed deterministically *before* invoking `ProviderGateway`.

### 5.3 Where NOT to Use an LLM
To keep latency low and costs/quotas controlled:
- **File tree scanning, Git status/diff parsing, syntax checking, AST symbol indexing:** Deterministic parsers & CLI tools (`tsc`, `eslint`, AST parsers).
- **Document chunking, MIME/magic-byte verification, deduplication (SHA-256), FTS keyword matching (`tsvector`):** PostgreSQL + Node pipelines.
- **Credential routing, cooldown filtering, token budgeting, permission checking:** Pure TypeScript policy engine + SQL (`ProviderGateway`).
- **Telemetry, cost computation, queue scheduling:** `pg-boss` + PostgreSQL queries (LLM invoked **only** for synthesis, planning, coding, critique, or natural-language queries).

---

## 6. Target Product Information Architecture (Navigation Scaling)

The current Phase 1–2 shell (`12` main items + `4` bottom items in `NEXUS_NAV_ITEMS`) avoids clutter only if **pillar grouping and contextual sub-navigation** are introduced as studios activate:

```text
Top Bar: [NEXUS] | Workspace Switcher | Project Context Pill | Search / Ctrl+K | Approvals Badge | Notifications | Account

Primary Sidebar (Grouped by Pillar, collapsible to icons):
  WORKSPACE
    - Home (Control Center & Outcome Planner)
    - Projects (Hub, Settings, Members)
  INTELLIGENCE
    - Chat & Council
    - Research Lab
    - Knowledge & Memory
    - Prompt & Skill Library
  BUILD & AUTOMATE
    - Development Studio (Code, Terminal, Preview, Git, DB)
    - Design & Motion (Phase 7-8)
    - Automation & Agents (Workflows, Native Agents, Task Queue)
  GOVERNANCE & INTEGRATIONS
    - Integration Center (Cloud Providers, MCP, Hermes, n8n, APIs)
    - Analytics, Usage & Audit
  BOTTOM UTILITY
    - Companion Status | Workspace Admin | Settings | Help & Docs
```

Role-based progressive disclosure:
- **Viewer:** Sees shared projects, shared Intelligence artifacts (once ACL sharing ships), read-only catalogs/docs; hides secret forms and mutation actions.
- **Member:** Sees own private chats, personal credentials, assigned projects, permitted agents/workflows, and personal usage.
- **Admin / Owner:** Unlocks Workspace Admin (member invites/roles, workspace-shared credentials, routing defaults, AI rate/concurrency limits, approval policies, workspace audit logs).
- **Platform Operator (separate operator surface):** Manages platform-owned credentials and global model catalog curation — isolated cleanly from tenant workspace UIs.

---

## 7. Real-World Hardware & Operational Constraints

Baseline verified hardware (Windows 11, 16 GB RAM, RTX 3050 6 GB VRAM, PostgreSQL 17 container limited to 512 MB RAM / 1 CPU):
- **Never auto-start Docker containers, headless browsers, multiple local 7B models, and heavy worker pools simultaneously.**
- Keep local runtime execution **on-demand**: PG 17 (~512 MB cap), Fastify API + Next.js (~400–600 MB), `pg-boss` inside a single lightweight `apps/worker` (~150 MB), Companion (~100 MB) only when paired, Playwright Chromium (~400–800 MB) strictly per active visual-test task, and Ollama capped at **1 active local model at a time** (3B–7B quantized models fit inside 6 GB VRAM when desktop GPU memory is free; larger models fall back to cloud routes cleanly with user visibility).
- **Default local agent execution concurrency = `1`** per workspace unless overridden explicitly by admin resource policy.
