# NEXUS Phased Expansion Roadmap

> **Status:** **Approved Architectural Priority Direction** (Post-Phase-2 Blueprint)  
> **Sequencing Principle:** Remediate verified Phase 1–2 security/correctness defects first (**Phase 2.5**), then deliver foundational intelligence context, development runtime, native agents, orchestration, and Integration Center capabilities **ahead of** cosmetic landing-page showcase polish. No arbitrary calendar dates; phases unlock strictly via Functional + Visual + Security Gates.

---

## Summary Sequence

| Phase | Title | Complexity | Key Unlocks |
| :--- | :--- | :--- | :--- |
| **2.5** | Foundation Hardening & Multi-User Remediation ([PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md)) | **Medium** | **P0 (`a761fd1`):** 12 security/correctness fixes; **P1 (`74c3984`):** hybrid deletion (`D-025`), fail-closed deletion ledger, HMAC-signed PG backups/restores, indexes/checks; **P2 (Authorized):** invites/roles/removal, export, `D-024` platform credentials, OpenRouter pricing & UI polish |
| **3** | `apps/worker` (`pg-boss`), Windows/WSL2 Companion, Project Intelligence & IDE Core | **High** | Durable `pg-boss` worker, Windows-default + optional Ubuntu 24.04 WSL2 Companion (`D-026`), `@nexus/project-context` repo/ADR/`pgvector` indexer, Monaco, xterm.js PTY, isolated Preview |
| **4** | Native Agent Runtime (`@nexus/agent-core`), Memory, Quality Intelligence & Replaceable Coding Agents | **High** | Persistent tool calls & agent memory, `T0–T3` Approval Gate, loop detector, Git worktrees/checkpoints, replaceable OpenCode (`opencode serve`) adapter, Quality Intelligence (automated test & static security analysis), Playwright QA loop |
| **5** | Context Expansion, Knowledge Graph, Model Council & Research Lab | **High** | PDF/DOCX/CSV ingestion into `pgvector`, entity/dependency Knowledge Graph, view/edit/disable memory scopes, 7-mode Model Council, cited SSRF-safe Research Lab, Prompt/Skill Library |
| **6** | Automation Studio & User n8n Webhook Bridge | **High** | React Flow (`@xyflow/react`) DAG UI, `@nexus/workflow-core` + `pg-boss` runner, node schemas, NL-to-inactive-draft, external n8n webhook bridge (`SUL`-compliant) to user-owned instances |
| **7** | Integration Center, Hermes Agent, MCP Hub, Curated External Agents & Parallel Agent Teams | **Very High** | Unified Integration Center, paired user-owned Hermes ACP/MCP bridge, `@modelcontextprotocol/sdk` Hub with explicit permissions & schema-drift defense, curated external agent capabilities, disjoint worktree parallel teams, Autopilot |
| **8–9** | Design Studio & Animation Studio | **Very High** | Structured Design AST (`@nexus/design-document`), Design DNA tokens, `axe-core` review, Design-to-Code, Animation timeline + WAAPI/Motion/R3F/FFmpeg export (no GSAP builder) |
| **10** | Operations & Infrastructure Suite, NEXUS Deploy (`Vercel` first), Tasks, DB Studio & Voice | **High** | **NEXUS Deploy** (Vercel first via user-owned accounts; `D-027` Hobby non-commercial restriction; provider-independent control plane), **NEXUS Environment Manager**, **NEXUS Observability**, **NEXUS Recovery**, **NEXUS Cost Intelligence**, native Tasks tied to agent evidence, PG Schema/SQL Studio, opt-in local Voice, 10-task Replacement Benchmark |
| **11** | Multi-Provider Deploy Expansion, Cloud Sandboxes, Public Hardening & Showcase Polish | **Very High** | Future Netlify, Render, Railway, Cloudflare & self-hosted VPS/Docker deploy adapters + AI-assisted deploy failure diagnosis/repair; ephemeral per-run Docker sandboxes; curated agent ecosystem; OTel, Desktop packaging & skippable R3F landing polish |

*(Note: Compared to original `NEXUS_SPEC.md` §50 baseline numbering, landing visual polish is explicitly moved after functional engineering, context, agents, automation, and integrations per architectural priority review; zero capabilities are dropped.)*

---

## Detailed Phase Specifications

### Phase 2.5 — Foundation Hardening & Multi-User Remediation (Mandatory Before Phase 3)
Full Priority 0 / Priority 1 / Priority 2 task breakdown, coupled/isolated defect grouping, migration `0004`/`0005` rollback design, `D-024` platform credential governance, `D-025` Data-Retention Matrix, tested backup/restore scripts, and regression test suite are specified in **[PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md)**.

### Phase 3 — `apps/worker` (`pg-boss`), Windows/WSL2 Companion, Project Context Foundation & IDE Core
- **Objective:** Establish the durable `pg-boss` background runner, local machine Companion (`D-026`), **foundational `@nexus/project-context` indexing** (so agent memory starts natively rather than later), and the Development Studio IDE shell.
- **Required Architecture & New Packages:**
  - `apps/worker`: Minimal Node + `pg-boss@12.41.0` daemon running scheduled retention GC + async file/repo indexing.
  - `apps/companion`: `127.0.0.1` outbound WSS daemon defaulting to **Windows Native (PowerShell)** with **optional per-project `Ubuntu-24.04` WSL2** toggle, sharing identical `T0–T3` policy, `fs.realpath` allowlists, path-translation guards, audit logging, and cancellation. Zero continuous Docker dependency.
  - `packages/project-context`: Deterministic `.gitignore`/`.nexusignore`/secret-excluding SHA-256 repo scanner, symbol/ADR indexer, `pgvector` + `tsvector` scoped retrieval.
  - `apps/web`: Lazy-loaded `monaco-editor@0.58.0`, `@xterm/xterm@6.0.0`, file explorer, origin-isolated preview iframe, Companion switcher/status drawer.
- **Acceptance Criteria:** Real Monaco edit/save → real PowerShell & optional WSL2 build/test command via Companion → origin-isolated live preview → Companion directory allowlist blocks WSL/Windows escape → revoke blocks immediately → `@nexus/project-context` retrieves project files & ADRs via RLS-scoped query.

### Phase 4 — Native Agent Runtime, Agent Memory & Replaceable Coding Agents
- **Objective:** Ship `@nexus/agent-core` wired directly to `@nexus/project-context`, persistent tool calls, Human Approval Gate (`T0–T3`), Git checkpoints, and replaceable `opencode serve` coding adapter.
- **Required Architecture & New Packages:**
  - `packages/agent-core`: Bounded step state machine, Universal Tool Registry, `T0–T3` policy evaluator, loop detector, personal/project/agent memory read-write scopes.
  - `packages/agent-adapters`: `CodingRuntimeAdapter` interface + initial `opencode` HTTP/SSE adapter (`127.0.0.1` + Basic Auth via Companion) + deterministic replay fixture adapter.
  - `apps/web`: Ask/Plan/Edit/Agent/Autonomous modes, unified hunk diff accept/reject, Approval Queue drawer, live Agent Activity Panel.
- **Acceptance Criteria:** Tests 6–8 from `NEXUS_SPEC.md` §48 (build portfolio app, fix real repo bug with diff/tests, ZIP bomb/symlink rejection, `T2`/`T3` approval pause & deny recovery, checkpoint rollback, OpenCode swapped in mock adapter contract test without touching UI/runtime tables).

### Phase 5 — Context Expansion, Knowledge Browser, Model Council & Research Lab
- **Objective:** Extend `@nexus/project-context` with multi-format document ingestion (PDF/DOCX/CSV/XLSX/Markdown), explicit memory visibility/toggle/delete controls, 7-mode Model Council orchestration, and SSRF-safe cited Research Lab (`NEXUS_SPEC.md` Tests 2, 4, 5).

### Phase 6 — Automation Studio & User n8n Webhook Bridge
- **Objective:** Build NEXUS-owned visual workflow editor (`@xyflow/react`) + `@nexus/workflow-core` DAG runner on `pg-boss`, triggers (manual/cron/webhook/event), single-node test/replay, NL-to-inactive-workflow builder, and SUL-compliant external n8n webhook bridge (`integrations/n8n`) — NEXUS never depends on n8n as core (`NEXUS_SPEC.md` Test 12).

### Phase 7 — Integration Center, Hermes Agent, MCP Hub & Parallel Agent Teams
- **Objective:** Unify all external ecosystems under governed lifecycle (`integration_connections`), ship `integrations/hermes` (ACP/MCP bridge to user's paired Hermes), `packages/mcp-client` with SHA-256 tool-schema-drift defense, disjoint Git worktree parallel subagents (default local concurrency `1`), and Project Autopilot (`NEXUS_SPEC.md` Tests 9 & 13).

### Phase 8–9 — Design Studio & Animation Studio
- **Objective:** Structured Design AST (`@nexus/design-document`), Design DNA tokens, interactive visual canvas, responsive breakpoint validator, `axe-core` review, Design-to-Code, Animation timeline/keyframes/3D scene graph (`three`/R3F) + WAAPI/Motion/Lottie/FFmpeg export with limitation disclosures (**zero GSAP inside builder**, zero AGPL embeds) (`NEXUS_SPEC.md` Tests 10 & 11).

### Phase 10 — Operations & Infrastructure Suite, NEXUS Deploy, Tasks, Database Studio, Voice & Evaluation Lab
- **Objective:** Deliver NEXUS-owned operations and deployment control alongside native productivity and audio tooling:
  - **NEXUS Deploy (`D-027`):** Provider-independent deployment engine owned by NEXUS (framework & infra detection, project-to-deployment mapping, preview & production promotions, approval gates, deployment history & streamed logs, environment/config sync, and AI-assisted deployment failure diagnosis & repair). Ships **Vercel** as the preferred first replaceable adapter using **user-owned Vercel accounts and credentials**. Explicitly enforces Vercel Hobby's **personal/non-commercial restriction** — NEXUS never designs a commercial multi-tenant hosting service around shared Hobby accounts.
  - **NEXUS Operations & Infrastructure:** **NEXUS Observability** (application/deployment monitoring & telemetry), **NEXUS Environment Manager** (secret/config drift checks & per-environment env vars), **NEXUS Recovery** (staged backup/restore orchestration & checkpoint rollback UI), **NEXUS Cost Intelligence** (provider + deployment cost attribution & optimization guidance), infrastructure recommendations, and agent/workflow execution history.
  - **Core Workbench Suites:** Native Kanban/timeline Tasks linked strictly to agent-run evidence, PostgreSQL Database Studio, SaaS Integration Hub connectors (GitHub, email, messaging), opt-in local Voice (`faster-whisper`/Piper/Kokoro verification), and 10-task Replacement Benchmark dashboard.

### Phase 11 — Multi-Provider Deploy Expansion, Cloud Sandboxes, Curated Ecosystem & Showcase Polish
- **Objective:** Extend **NEXUS Deploy** with **Netlify, Render, Railway, Cloudflare, and self-hosted VPS/Docker** replaceable adapters; ship ephemeral per-run Docker/microVM cloud code sandboxes (`--network=none` default) for workspaces without a local Companion; introduce a **future curated agent ecosystem**; evaluate Temporal only if measured `pg-boss` throughput ceilings justify it; and deliver optional desktop packaging and skippable `<= 3.5s` R3F landing polish (`NEXUS_SPEC.md` Test 14).

---

## Cross-Cutting Capability Index (Architectural Ownership)

| Domain | Approved Capabilities Preserved | Target Stage |
| :--- | :--- | :--- |
| **NEXUS Deploy** | Vercel first (user-owned creds + Hobby non-commercial rule `D-027`), provider-independent adapter abstraction, Netlify/Render/Railway/Cloudflare/VPS/Docker, framework/infra detection, preview/prod, logs/history, AI deploy diagnosis & repair, env mapping | Phase 10–11 |
| **Native Intelligence** | Native agent runtime, native workflow/orchestration engine, Project Intelligence, persistent project context, Knowledge Graph, Research Lab, Model Council, Voice interaction, Quality Intelligence (automated testing & static security analysis) | Phase 3–10 |
| **Development Environment** | Native coding environment, OpenCode replaceable coding engine, terminal & execution environments, Git checkpoints & recovery, Windows PowerShell + optional WSL2 (`D-026`), preview environments, automated verification | Phase 3–4 |
| **Integrations & Automation** | Integration Center, user-owned Hermes instances, user-owned n8n instances, MCP integrations with explicit permissions, user-owned AI providers & local models, curated external agent capabilities, native orchestration | Phase 6–7 |
| **Operations & Infrastructure** | NEXUS Observability, NEXUS Environment Manager, NEXUS Recovery, NEXUS Cost Intelligence, app/deployment monitoring, infrastructure recommendations, agent & workflow execution history | Phase 2.5 P1–P2 (foundations) → Phase 10 |
| **Collaboration & Ecosystem** | Private personal environments, permission-controlled workspace sharing, membership invitations & role management (`P2`), future curated agent ecosystem | Phase 2.5 P2 → Phase 11 |
