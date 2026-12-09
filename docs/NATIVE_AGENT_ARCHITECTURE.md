# NEXUS Native Agent Platform Architecture

> **Status:** **Proposed Architecture** (Target: Phase 4 Foundation → Phase 10 Full Autonomy & Teams)  
> **Prerequisites:** Phase 2 (`fa69cc8`) + Remediation Sprint (Phase 2.5) + Phase 3 (`apps/companion` & `pg-boss` worker)  
> **Ownership Mandate:** NEXUS owns its native agent runtime, state machine, memory, tool registry, and approval engine. External runtimes (OpenCode, Hermes) plug in as optional, replaceable execution adapters.

---

## 1. Strategic Critique of External Agent Frameworks

Before designing NEXUS's runtime, we evaluate whether existing agent frameworks should become NEXUS's core foundation:

| Candidate | Licence | Verdict | Architectural Rationale |
| :--- | :--- | :--- | :--- |
| **LangGraph** (`langchain-ai/langgraph`) | MIT | **Reject as core** | Introduces LangChain's opinionated state/checkpointer abstractions that duplicate PostgreSQL/RLS semantics and fight multi-tenant Zod contracts |
| **OpenHands** (`OpenHands/OpenHands`) | MIT | **Defer / Optional Adapter** | Python + Docker-heavy Action/Observation runtime; valuable reference and optional Phase 10 cloud-sandbox adapter, but too heavy for 16 GB Windows baseline as primary core |
| **Block / AAIF Goose** (`aaif-goose/goose`) | Apache-2.0 | **Reference / Optional Adapter** | Rust CLI/runtime (`oi-kit`) heavily centered on MCP; strong pattern reference, but cross-language embedding complicates tight Drizzle/PG RLS audit integration |
| **OpenCode** (`anomalyco/opencode`) | MIT | **Wrap as Replaceable Coding Adapter (Phase 4)** | Clean client/server HTTP+SSE architecture (`opencode serve`), OpenAPI 3.1 spec, native Windows & WSL binaries; serves coding tasks initially without owning NEXUS's control plane |
| **Hermes Agent** (`NousResearch/hermes-agent`) | MIT | **Integrate via External Control Plane (Phase 10)** | Operates independently with its own skills/memory via ACP/MCP (`acp_adapter/server.py`, `mcp-serve`); connected strictly via Integration Center, never Nexus's native foundation |
| **Native TypeScript Agent Runtime (`@nexus/agent-core`)** | Internal | **Adopt** | Runs directly inside NEXUS `apps/api` + `apps/worker` (`pg-boss`), sharing Drizzle RLS transactions, `ProviderGateway`, AES-256-GCM credentials, and typed Zod tool contracts |

---

## 2. Why Current Code Is Insufficient (`fa69cc8`)

Audit of `packages/provider-gateway/src/gateway.ts`, `packages/provider-adapters/src/types.ts`, and `apps/api/src/intelligence/conversations-routes.ts` shows:
1. `AdapterCompletionRequest` and `GatewayExecutionRequest` have **no `tools` or `toolChoice` schema**.
2. `ProviderGateway.stream` emits `tool_call_delta` as inert display telemetry, sets `firstTokenEmitted = true`, and **discards accumulated tool calls during message persistence** (tool-only streams persist `content: ""`).
3. Chat requests do not track execution budgets (step count, wall-clock run ceiling, accumulated token budget across multi-turn loops) or pause for human approval.

Stage 3/4 deliberately kept tool calls inert. Native agents require extending `ProviderGateway` cleanly rather than bypassing it.

---

## 2.5 Dependency Architecture: Intelligence, Context, Memory, Agents & Orchestration

Agent memory and project understanding cannot be retrofitted as an afterthought in later phases. NEXUS sequences them as a layered dependency chain starting in **Phase 3–4**:

```mermaid
flowchart TB
  Context["1. @nexus/project-context (Phase 3–4 Foundation)<br/>Repo AST Index, ADRs, File Hashes, pgvector + tsvector Hybrid Store, Memory Layers"] --> Gateway["2. ProviderGateway + Model Registry (Phase 2 / 2.5)<br/>Bounded Token Budgets, Trust-Tagged Context Packets, Tool Schemas"]
  Context --> Agents["3. @nexus/agent-core (Phase 4)<br/>Step State Machine, Project/Personal/Agent Memory Read-Write, T0-T3 Policy Gate"]
  Agents --> Coding["4. CodingRuntimeAdapter (Phase 4)<br/>OpenCode Replaceable Engine / Native Loop on Git Worktrees"]
  Agents --> Orch["5. @nexus/workflow-core + pg-boss (Phase 3 Queue -> Phase 6 DAGs)<br/>Multi-Step Dependencies, Approvals, Retries, Schedules & Integrations"]
  Orch --> Context
```

- **Shared Memory First:** Even before autonomous editing launches, Phase 3 delivers deterministic project file indexing + scoped context retrieval (`@nexus/project-context` base) so Phase 4 native agents wake up with structured repository architecture, decisions (`docs/*`), recent test failures, and scoped personal/project memory instead of stateless prompt stuffing.
- **Coding Engine Replaceability:** OpenCode accelerates initial file-edit/command execution behind `CodingRuntimeAdapter`, while NEXUS retains exclusive ownership of project context, agent identity, permissions, execution policy, execution history UI, and tool authorization.

---

## 3. Native Agent Conceptual Architecture

```mermaid
flowchart LR
  User["User / Schedule / Workflow Trigger"] --> PolicyCheck["1. Deterministic Policy & RBAC Gate"]
  PolicyCheck -->|"Allowed"| LoadRun["2. Create agent_runs (RLS Scoped)"]
  LoadRun --> Planner["3. Planner / Turn Loop (ProviderGateway)"]
  Planner -->|"Text Response"| Finish["Complete & Persist Evidence"]
  Planner -->|"Tool Call Request"| ToolValidate["4. Zod Schema + Capability + Risk Check"]
  ToolValidate -->|"Risk: Read/Safe"| ExecuteTool["5. Tool Executor (Scoped FS / DB / HTTP / Git / MCP)"]
  ToolValidate -->|"Risk: Write/Exec/External"| ApprovalGate["6. Pause Run -> Human Approval Request"]
  ApprovalGate -->|"Approved"| ExecuteTool
  ApprovalGate -->|"Denied / Timeout"| DenyFeedback["Inject Tool Denial Observation"]
  ExecuteTool --> Observe["7. Untrusted Observation Sanitizer + Audit Log"]
  DenyFeedback --> Planner
  Observe -->|"Steps < max_steps & Budget OK"| Planner
  Observe -->|"Budget Exhausted / Identical Loop"| PauseOrFail["Stop Safely + Checkpoint State"]
```

---

## 4. Core Domain Model (`@nexus/agent-core`)

### 4.1 Agent Categories & Scoping Matrix

| Agent Category | Owner Scope | Default Capabilities | Sandbox / Approval Posture | Build Phase |
| :--- | :--- | :--- | :--- | :--- |
| **Personal Assistant Agents** | Private (`workspace_id` + `created_by_user_id`) | Knowledge retrieval, summarization, task drafting | Read-only + personal memory writes | Phase 4 / 6 |
| **Project Coding Agents** | Project-scoped (`workspace_id` + `project_id`) | Repo read, diff proposal, sandboxed test/build, Git branch/worktree | Read/branch safe; shell/install/push gated by risk policy | Phase 4 |
| **Research Agents** | Private or Project-scoped | Configured web search adapters, SSRF-safe page fetch, citation ledger | SSRF-enforced outbound HTTPS; zero shell/FS writes | Phase 6 |
| **Workspace Agents** | Shared (`workspace_id`, admin-published) | Approved shared skills, shared workspace KB, team reporting | Strict allowlisted tools; personal data excluded | Phase 10 |
| **Automation Agents** | Triggered by `pg-boss` workflow nodes | Scoped integration actions under predefined schema | Unattended execution allowed ONLY for pre-approved risk tiers (`low`/`scoped_write`) | Phase 9–10 |
| **System Agents** | Platform internal (`retention_gc`, health) | No arbitrary LLM prompts; deterministic maintenance tasks | Runs in `apps/worker` without tenant LLM exposure | Phase 3 / 6 |

### 4.2 Agent Definition (`agent_profiles`) Schema Concept
- Identity: `id`, `workspaceId`, `projectId?`, `createdByUserId`, `visibility` (`'private' | 'project' | 'workspace'`), `slug`, `name`, `roleCategory`.
- Intelligence Policy: `systemInstructions`, `routerMode`, `preferredModelId?`, `requiredCapabilities`, `temperature`, `maxOutputTokens`.
- Bound Tools & Knowledge: `agent_tool_bindings` (explicit allowlist of tool IDs + parameter constraints, e.g., `allowedPathGlobs`), `allowedMemoryScopes` (`conversation`, `personal`, `project`, `workspace`).
- Guardrails: `maxStepsPerRun` (default 12), `maxDurationSeconds` (default 300), `maxCostUsd?`, `maxConcurrentSubagents` (`1` local default), `approvalMode` (`'strict' | 'balanced_read_auto' | 'custom'`).
- Versioning: immutable snapshot reference stored on every `agent_runs` record so editing an agent never alters audit history of prior runs.

---

## 5. Execution Lifecycle & State Machine

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Planning: Worker claims pg-boss lock
  Planning --> ExecutingModel: Context built + Gate passed
  ExecutingModel --> AwaitingTool: Normalized tool_call emitted
  ExecutingModel --> Completed: Final assistant text (no pending tools)
  AwaitingTool --> AwaitingApproval: Tool risk requires human sign-off
  AwaitingApproval --> RunningTool: Explicit user approval signed
  AwaitingApproval --> DeniedStep: User denied or TTL expired
  AwaitingTool --> RunningTool: Tool pre-authorized in run policy
  RunningTool --> Planning: Observation recorded (< max_steps)
  DeniedStep --> Planning: Denial observation recorded
  ExecutingModel --> Paused: User pause / budget warning / loop detected
  Paused --> Planning: User resume with optional guidance
  ExecutingModel --> Failed: Unrecoverable provider/policy error
  RunningTool --> Failed: Sandbox crash / unrecoverable error
  ExecutingModel --> Cancelled: User abort / parent cancellation
  AwaitingApproval --> Cancelled: User abort
  Completed --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

### Key Loop Protections
1. **Repeated-Call Loop Detector:** Track rolling hash of `(toolName, canonicalArgsJson)` per run; `>= 3` identical failing or circular invocations force `Paused` (`LOOP_DETECTED`) rather than burning tokens.
2. **Dual Budgets:** Enforce hard limits on **step count**, **elapsed wall clock**, **total tokens** (provider-reported), and **subagent depth** (default max depth `2`).
3. **Checkpoint Persistence:** Persist every step (`agent_run_steps`: `step_index`, `kind`, `input`, `output`, `tool_calls`, `approval_id`, `token_usage`, `latency_ms`) in PostgreSQL so an API restart recovers runs from the last committed step cleanly via `pg-boss`.

---

## 6. Tool Registry, Risk Tiers & Human Approval Gate

All tools (native built-in, companion local, coding adapter, MCP server, or integration action) register into a single **Universal Tool Registry** (`tool_definitions`) declaring:
- `toolKey` (namespaced, e.g., `fs.read_file`, `git.create_branch`, `shell.exec`, `http.request`)
- `inputSchema` / `outputSchema` (Zod JSON Schema)
- `riskTier`:
  - `T0 (Read-Only)`: `fs.read_file`, `git.status`, `kb.search`, `pg.select_readonly` -> Auto-allowed if agent binding permits.
  - `T1 (Workspace Reversible Write)`: Write inside isolated worktree/temp dir, draft message, create task -> Auto-allowed in `balanced` development mode; requires checkpoint first.
  - `T2 (Privileged / Local Mutation)`: Arbitrary package install, `shell.exec`, DB schema migration, host companion path write -> **Explicit Human Approval required** (unless narrow command prefix allowlist matched, e.g., `pnpm test`).
  - `T3 (External / Irreversible Side Effect)`: `git push`, PR creation, sending email/Slack/Discord message, webhook firing, production deployment, credential modification -> **Mandatory Explicit Human Approval always**, never auto-bypassed by prompt instructions.

### Authorization Enforcement Invariant
When an LLM returns a `tool_call`:
1. Parse and validate JSON arguments against `tool_definition.inputSchema`.
2. Verify `tool_definition.toolKey` is in the **intersection** of `(agent_profile.allowed_tools ∩ run.policy.allowed_tools ∩ current_user.workspace_permissions)`.
3. Resolve tenant credential/sandbox handle server-side — **the LLM never supplies raw API keys, filesystem roots, or tenant IDs**.
4. Wrap tool output in explicit untrusted delimiters (`<tool_observation trust="untrusted" tool="...">`) and strip ANSI/control sequences before feeding back to the LLM.

---

## 7. Multi-Agent Communication & Delegation

Rather than complex actor-mesh infrastructure in Phase 4, Phase 10 adds **Hierarchical Scoped Delegation**:
- **Parent-to-Child Spawn (`delegate_task` tool):** A coordinator agent may invoke a bounded subagent **only** from its pre-approved delegate list (`allowed_delegate_profile_ids`), with strictly a **subset** of the parent's permissions and remaining budget (`child.budget <= parent.remainingBudget`).
- **Typed Artifacts Over Shared Transcripts:** Child agents do not inherit arbitrary full conversation streams; they receive an explicit structured brief + scoped project files and return a structured result artifact (`summary`, `evidenceRefs`, `status`, `filesModified`).
- **File Ownership / Conflict Avoidance:** Parallel coding subagents must target **disjoint Git worktrees** (`project_id` + branch + `worktree_path`), verified by deterministic merge-conflict & test validation before proposing changes to the user.
- **No Unbounded Recursive Swarms:** Hard depth cap (`max_depth = 2`) and host concurrency limit (`1` on local 16 GB laptop by default).

---

## 8. Observability, Testing & Evidence

- **Agent Activity Timeline UI:** Streams live step events (`planning`, `tool_requested`, `awaiting_approval`, `tool_completed`, `checkpoint_created`, `completed`) driven strictly by DB-backed SSE events (`agent_run_events`), integrating `TheThread` motif truthfully.
- **Evidence-Linked Completion:** Tasks or code fixes marked "Completed by Agent" must attach concrete immutable references (`diff_hash`, `test_run_id`, `exit_code`, `screenshot_attachment_id`, or `fetched_url_sha256`).
- **Deterministic Agent Test Harness:** Replay scripted mock tool-calling sequences through `DeterministicTestAdapter` (extended cleanly with deterministic `tool_calls` fixture support) to test loops, approval pause/resume, denial injection, permission boundaries, and crash recovery in CI without live API spend.
