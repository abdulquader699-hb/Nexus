# NEXUS AI Development Environment Architecture

> **Status:** **Partially Implemented (Phase 3 Stage 3.1 + Stage 3.2 Increments 1–2 Active → Stage 3.3 Preview Next → Phase 4 OpenCode & Agent Builder)**
> **Non-Negotiable Principle:** NEXUS owns the IDE experience, project context, diffs, checkpoints, terminal UI, preview verification loop, and Git approvals. Coding engines like `opencode serve` remain replaceable execution adapters.

---

## 1. Strategic Architecture: Native vs. Replaceable External Engines

| Capability | Architectural Choice | Ownership Boundary | Rationale & Trade-offs |
| :--- | :--- | :--- | :--- |
| **Project Hub, Workspaces & File Tree** | **Native** (`apps/api`, `packages/db`, `apps/web`) | NEXUS Core | Single `project_id` binds chats, tasks, docs, design docs, Git, runs, and previews |
| **Code Editor & Diff Viewer** | **Monaco Editor** (`monaco-editor@0.58.0`, MIT) lazy-loaded | NEXUS UI | Industry-standard editing, diffing, diagnostics without bundling a full VS Code Electron fork |
| **Terminal UI** | **xterm.js** (`@xterm/xterm@6.0.0`, MIT) | NEXUS UI | Pure TypeScript browser terminal streaming over authenticated WSS |
| **Terminal PTY Backend** | **`apps/companion`** using `node-pty@1.1.0` (MIT, `win32-x64` prebuilds) | NEXUS Local Companion | Keeps host shells cleanly separated behind explicit folder allowlists & approval policies |
| **Browser Preview & Visual Verification** | **Origin-isolated iframe + Playwright (`1.65.2`, Apache-2.0)** | NEXUS Companion / Worker | On-demand Playwright loops (screenshot → DOM/console inspection → targeted fix → retest) |
| **Autonomous Coding Loop** | **OpenCode (`opencode serve`, MIT)** first behind `CodingRuntimeAdapter` | **Replaceable External Adapter** | Gives immediate verified editing/tooling velocity in Phase 4 while NEXUS preserves checkpoints, diffs, approvals, and UX ownership |
| **Repository Indexing & Symbol Context** | **Native deterministic AST/chunk indexer** (`ts-morph`/Tree-sitter + PG `pgvector` + FTS) | NEXUS Core (`@nexus/project-context`) | Reused uniformly by Chat, Agents, Code Review, and Design-to-Code without calling an LLM just to read file trees |
| **Git & GitHub Control** | **Native CLI wrapper** inside Companion/Sandbox + GitHub REST/OAuth connector | NEXUS Core | Worktree creation, atomic checkpoints, diff parsing, and mandatory approval before `push` / PR |

---

## 2. Two-Tier Execution Environments: Local Companion vs. Cloud Sandbox

NEXUS explicitly supports both local Windows development (16 GB RAM / RTX 3050 baseline) and future multi-user cloud workspaces without mixing their trust models:

```mermaid
flowchart TB
  WebIDE["NEXUS Web IDE (Next.js: Monaco + xterm.js + Diff Review)"] -->|"HTTPS / WSS"| API["Fastify API (apps/api)"]
  API -->|"Policy + Approval Check"| Dispatcher{"Execution Target"}

  Dispatcher -->|"Owner Local Project"| CompTunnel["Authenticated Outbound WSS Tunnel"]
  CompTunnel --> Companion["Windows Local Companion (apps/companion, 127.0.0.1)"]
  Companion --> AllowedDir["Folder Allowlist + Path Traversal Guard"]
  Companion --> Worktree["Git Worktree / Checkpoint"]
  Companion --> OpenCodeLocal["Optional opencode serve (127.0.0.1, Basic Auth)"]

  Dispatcher -->|"Cloud / Hosted Project (Phase 12)"| DockerOrch["Ephemeral Per-Run Docker Sandbox"]
  DockerOrch --> Limits["CPU / RAM / PID / ReadOnly Root / Network Egress Block"]
```

### 2.1 Windows Local Companion (`apps/companion`) — Phase 3 (`D-026`)
- **Pairing & Network Safety:** Short-lived one-time pairing code + asymmetric device signature (`companion_devices`). Connects **outbound** from localhost (`127.0.0.1`) to `apps/api` via TLS WebSocket; never opens inbound public ports and never requires Docker Desktop to run continuously on the local laptop.
- **Dual Runtime Modes (`Windows Native Default` + `Optional Per-Project WSL2`):**
  1. **Windows Native Mode (Default):** Uses **PowerShell** as default shell, Windows-native filesystem paths, controlled process trees, and explicit working-directory allowlists. Ideal for Node/Next/TypeScript/Windows desktop workflows with zero virtualization overhead.
  2. **WSL2 Mode (`Ubuntu 24.04` Opt-In per Project):** Provides Linux-native CLI toolchains, POSIX file-watching (recommended if running `opencode serve` on large Linux-targeted repos), controlled path translation (`\\wsl.localhost` / `/mnt/<drive>` mapping strictly checked against the project allowlist), and independent process/memory bounds.
- **Non-Negotiable Cross-Mode Policy Invariant:** Both Windows Native and WSL2 modes pass through the **exact same authorization check, `T0–T3` command risk policy, working-directory containment check (`fs.realpath` canonicalization preventing symlink escapes), audit logging, and cancellation signal**. Switching a project from Windows to WSL2 (or running `wsl.exe` inside PowerShell) **must never bypass directory allowlists or host restrictions**.

### 2.2 Isolated Cloud Execution Sandboxes — Phase 4/12 Cloud Parity
- **Non-Negotiable Rule:** Untrusted repositories, ZIP imports, and multi-user cloud workspace code **must never execute directly on the `apps/api` or `apps/worker` host OS**.
- Each cloud code/test run spawns an ephemeral container with:
  - `--cap-drop=ALL`, `--security-opt=no-new-privileges`, non-root UID, `--pids-limit`, `--memory`, `--cpus` caps;
  - Ephemeral project volume mount (scoped strictly to that workspace/project snapshot);
  - Default **disabled egress** (`--network=none`) during build/test except an optional SSRF-filtered registry proxy when dependency install is explicitly approved.

---

## 3. Repository Understanding & Project Memory (`@nexus/project-context`)

1. **Deterministic Ingestion (Zero LLM Cost):**
   - Respect `.gitignore`, `.nexusignore`, and sensitive file exclusions (`.env*`, `*.pem`, `*.key`, secrets patterns).
   - Hash files with SHA-256 (`project_file_index`) for incremental delta re-indexing on save/commit.
   - Extract file tree, TypeScript/JS imports/exports, package manifests, database migrations, and ADRs (`docs/*.md`).
2. **Semantic + Lexical Hybrid Retrieval (`pgvector` + PostgreSQL `tsvector`):**
   - Avoids Elasticsearch/Qdrant overhead on the 16 GB machine.
   - Returns compact, cited snippets (`path`, `lineStart..lineEnd`, `sha256`, `score`) constrained by strict token budgets per task.

---

## 4. Checkpoints, Multi-Agent Worktrees & Coding Loop

```mermaid
sequenceDiagram
  actor Dev as Developer
  participant UI as Development Studio UI
  participant API as Fastify API + Policy Engine
  participant Comp as Companion / Sandbox
  participant OC as Coding Adapter (OpenCode / Native)

  Dev->>UI: Select Mode (Ask / Plan / Edit / Agent / Autonomous) & prompt
  UI->>API: Submit task (projectId, mode, policy)
  API->>Comp: Verify clean state or create Git checkpoint branch/stash
  Comp-->>API: checkpointRef recorded in DB
  API->>OC: Start scoped session (bound to checkpoint worktree & policy)
  loop Bounded Step Execution
    OC-->>API: Stream reasoning / proposed file read / command / diff
    API-->>UI: Forward normalized SSE events
    alt Command or Write Requires Approval
      API-->>UI: Request approval (riskTier, exact diff/command)
      Dev->>UI: Approve or Reject
      UI->>API: Signed decision
      API->>OC: Forward approval/denial
    end
  end
  API->>Comp: Compute final Git diff + run test/typecheck verification
  Comp-->>API: Exit code + test logs + optional Playwright screenshot
  API-->>UI: Present reviewable hunk diff + evidence + One-Click Rollback
```

### Key Safeguards
- **Five Distinct Interaction Modes (`NEXUS_SPEC.md` §17):**
  - `Ask` (read-only Q&A), `Plan` (read + editable spec/plan artifact), `Edit` (targeted diff requiring per-file/hunk accept), `Agent` (multi-step edit + test commands under approval), `Autonomous` (bounded multi-step completion strictly inside pre-created Git worktree/checkpoint with hard time/step/failure stops).
- **Safe ZIP Import:** Stream-inspect uncompressed sizes (ZIP bomb cap e.g. 100 MB), reject symlinks (`S_IFLNK`) and `..` traversal entry names before writing any extracted byte.
- **Parallel Development Agents (Phase 10):** Spin up **N distinct Git worktrees** (`nexus/wt/<runId>`) with explicit disjoint path scopes enforced by the worktree write interceptor; merge only after automated `typecheck` + `test` validation passes.
- **Preview Origin Isolation:** Embedded web previews execute on a distinct localhost/sandbox port/subdomain (never sharing cookies or `localStorage` with `apps/web` session origins).

---

## 5. Windows 11 Local Database Startup & Troubleshooting

- **PostgreSQL 17 Container (`infra/docker-compose.yml`):** Uses `pgvector/pgvector:pg17` (`nexus-postgres`), named persistent volume `nexus_pgdata`, localhost-only binding (`127.0.0.1:${POSTGRES_PORT:-5432}:5432`), bounded memory (`512m`) and CPU (`1.0`), and `restart: unless-stopped` so `nexus-postgres` automatically starts whenever Docker Desktop's WSL2 engine starts unless explicitly stopped via `corepack pnpm db:down`.
- **Docker Desktop Sign-In Auto-Start:** On Windows 11, Docker Desktop (`EngineTypeWindows: "wsl2"`) is configured with `AutoStart: true` (`%APPDATA%\Docker\settings-store.json`) and enabled under Windows Startup Apps (`HKCU\...\StartupApproved\Run`) so Docker Engine initializes on Windows sign-in and automatically brings `nexus-postgres` online (full post-reboot OS sign-in behavior must be verified manually across a Windows reboot).
- **Idempotent Startup Helper (`infra/scripts/ensure-db.ps1`):**
  - Run `corepack pnpm db:ensure` (or `powershell -NoProfile -ExecutionPolicy Bypass -File infra/scripts/ensure-db.ps1`) to safely verify Docker Engine, launch Docker Desktop if closed, start/reuse `nexus-postgres`, and wait for `pg_isready` without touching volumes or data.
  - Other safe lifecycle commands: `corepack pnpm db:health`, `corepack pnpm db:up`, and `corepack pnpm db:down` (never `docker compose down -v` on non-disposable data).
- **Troubleshooting:**
  - If `ensure-db.ps1` times out waiting for Docker Engine, check `wsl --status` and `docker desktop status`, verify virtualization / WSL2 are healthy, and inspect Docker Desktop logs via `docker desktop logs`.
  - If `nexus-postgres` fails health checks, run `docker logs nexus-postgres --tail 50` and verify port `5432` on `127.0.0.1` is not occupied by another local PostgreSQL service.
