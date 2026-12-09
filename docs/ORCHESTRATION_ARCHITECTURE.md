# NEXUS Orchestration Engine Architecture

> **Status:** **Proposed Architecture** (Foundation in Phase 3 `apps/worker` `pg-boss` → Expanded DAG & Task Planning in Phases 6/9/10)  
> **Rule Reference:** `NEXUS_SPEC.md` Part I #10 & Part VIII §27 — Keep infrastructure lean (`pg-boss` on PostgreSQL 17 first; defer Temporal unless measured scale demands it).

---

## 1. Core Architectural Principle: Separate Reasoning from Execution

NEXUS strictly separates **five execution responsibilities** so model hallucinations can never trigger unauthorized operations:

| Layer | Responsibility | Nature | Can Bypass Permissions? |
| :--- | :--- | :--- | :--- |
| **1. LLM Reasoning** | Clarify intent, generate candidate DAG/plan/tool args, synthesize results | Probabilistic (`ProviderGateway`) | **Never.** Proposals have zero execution authority |
| **2. Deterministic Orchestrator** | Validate graph/plan Zod schemas, topologically sort dependencies, enforce deadlines/retries, dispatch jobs | Deterministic TypeScript (`@nexus/workflow-core`) | Authoritative scheduler & state verifier |
| **3. Human Authorization** | Approve `T2`/`T3` operations, budget increases, inactive AI-drafted workflows, production deploys | Interactive UI Gate | Overrides/cancels automated steps cleanly |
| **4. Native Agent Executor** | Run bounded agent step loops (`@nexus/agent-core`) over allowed tools | Supervised Loop inside Sandbox/Companion | Constrained strictly to run intersection permissions |
| **5. External Integration Executor** | Call SSRF-safe external HTTP webhooks, MCP tools, Hermes ACP, user n8n | Isolated Adapter (`integrations/*`) | Constrained by registered capability ACLs |

---

## 2. Queue & Workflow Engine Evaluation (`pg-boss` vs. Alternatives)

| Option | Licence | Runtime Footprint (16 GB Host) | Verdict | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **`pg-boss@12.41.0`** | **MIT** | Runs inside single lightweight Node `apps/worker` (~150 MB) + existing PG 17 container (`512 MB`) | **Adopt (Phases 3–10)** | Uses PostgreSQL `SKIP LOCKED`, transactional job enqueueing inside RLS units of work, built-in cron scheduling, retries, dead-lettering, and backoff |
| **Temporal** (`temporalio/temporal`) | MIT (core) | Multi-service Go cluster (Frontend, History, Matching, Worker) + DB + optional ES (**~16–32 GB RAM** baseline cluster) | **Defer** | Massively exceeds local 16 GB laptop budget and violates "no premature distributed infrastructure"; adopt only if high-scale cloud multi-region durability requires millions of concurrent long-lived workflows |
| **Activepieces** | MIT + Commercial EE (`packages/ee`) | Postgres + Redis + Node workers (`$36k+/yr` commercial embed floor for white-label/multi-tenant) | **Reject for Embedding** | Multi-tenant SaaS builder UI/SDK sits behind commercial EE licensing; violates NEXUS control ownership |
| **Windmill / Kestra / Node-RED** | AGPL-3.0 / Apache-2.0 | Additional JVM/Rust/Python services + DB/queue silos | **Reject** | Overlapping engines fragment auth, RLS, secrets vault, and resource budget |

**Architectural Future-Proofing:** Wrap job/step transitions behind an internal `WorkflowRuntimePort` interface (`enqueueStep`, `scheduleCron`, `signalApproval`, `recordStepOutcome`) backed by `pg-boss` in `apps/worker`, ensuring Temporal or another durable runner could be swapped in Phase 12+ cloud scaling without rewriting node schemas or UI contracts.

---

## 3. Orchestration Execution Model (`@nexus/workflow-core`)

```mermaid
flowchart TB
  Trigger["Trigger: Manual / Cron / Signed Webhook / Domain Event"] --> CreateRun["1. Create workflow_runs Row + Deduplication Key (RLS)"]
  CreateRun --> EnqueueRoot["2. Enqueue Step Job in pg-boss (Same PG Transaction)"]
  EnqueueRoot --> WorkerClaim["3. apps/worker Claims Step (SKIP LOCKED)"]
  WorkerClaim --> PolicyGate["4. Independent Policy, Quota & Approval Check"]
  PolicyGate -->|"Blocked / Denied"| FailStep["Mark Step Failed/Blocked + Trigger Error Edge"]
  PolicyGate -->|"Awaiting Human Approval"| PauseApproval["Set Run status = awaiting_approval (Release Worker Slot!)"]
  PauseApproval -->|"Signed Approval Signal"| EnqueueResume["Re-enqueue Step in pg-boss"]
  PolicyGate -->|"Permitted"| ExecNode["5. Execute Node with Hard Timeout & AbortSignal"]
  ExecNode -->|"Success"| PersistOutput["6. Persist Step Output + Redacted Logs -> Enqueue Next Ready DAG Nodes"]
  ExecNode -->|"Transient Error & Attempts Left"| RetryBackoff["pg-boss Exponential Backoff + Jitter"]
  ExecNode -->|"Permanent Error"| FailBranch["Follow Error Edge or Terminate Run Failed"]
```

### Critical Execution Guarantees
1. **Zero Idle Polling / Zero Blocked Workers on Human Approval:** When a workflow hits a Human Approval node (or multi-hour delay), the worker writes `status = 'awaiting_approval'`, persists checkpoint state in `workflow_step_runs`, and **immediately releases the `pg-boss` worker thread**. Approval resumes via event enqueue — costing 0 MB RAM while waiting.
2. **Idempotency at Node Granularity:** Every `workflow_step_runs` record carries `(run_id, node_id, attempt)` idempotency keys passed through to outbound webhooks, email connectors, and `ProviderGateway` (`clientRequestId`) to prevent duplicate side effects on worker crashes.
3. **Parallel Fan-Out & Join:** DAG nodes whose upstream dependency edges are all `completed` execute concurrently up to a workspace-configurable `max_concurrent_steps` ceiling (default `2` for lightweight IO nodes, `1` for local coding/model nodes).
4. **Hard Timeouts, Cancellation & Dead-Lettering:**
   - Every node enforces an explicit `timeoutMs` (`AbortSignal.timeout`) and propagates run cancellation (`workflow_runs.status = 'cancelled'`) checked before and during step execution.
   - Exhausted retries route to `dlq` status with full redacted input/error evidence for manual inspection and safe replay.

---

## 4. Natural-Language Planning to Editable Workflows (`Home` & `Automation Studio`)

When a user describes an outcome in Home's Universal Command Flow (`NEXUS_SPEC.md` §6) or Automation Studio's NL Builder (§27):
1. **Classify & Ground:** Deterministic classifier checks whether the goal belongs in chat, a single coding task, a project task list, or a multi-step DAG.
2. **Draft Graph / Plan Artifact:** LLM outputs JSON conforming strictly to NEXUS's **Zod Node & Edge Catalog Schema** — **never raw executable JS from untrusted templates** unless placed inside an explicit sandboxed node requiring approval.
3. **Inactive Draft State:** Newly AI-generated workflows are persisted strictly with `is_active = false`, `approval_status = 'draft'`, missing credentials highlighted cleanly, and single-node dry-run verification required before scheduled/webhook activation.

---

## 5. Cross-Pillar Observability

- **Unified Run Ledger:** Intelligence Council runs, Research runs, Agent runs, CI/Test runs, and Automation DAG executions share normalized telemetry fields (`runId`, `workspaceId`, `projectId`, `triggeredByUserId`, `status`, `startedAt`, `finishedAt`, `errorCode`, `costUnknownOrUsd`).
- **Telemetry Standard:** Structured Pino logs (redacted via `LOG_REDACT_PATHS`) + `@opentelemetry/api` spans (already peer-required by `pg-boss@12.41.0`) ready for optional Phase 11 OpenTelemetry export without vendor lock-in.
