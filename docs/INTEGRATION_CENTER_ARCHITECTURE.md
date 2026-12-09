# NEXUS Integration Center Architecture

> **Status:** **Proposed Architecture** (Targeted Staged Implementation: Phases 3–4 Companion/OpenCode → Phase 9 Webhooks/n8n → Phase 10 Hermes & MCP Hub → Phase 11 SaaS Connectors)  
> **Non-Negotiable Principle:** NEXUS owns the unified UI, project context, permissions, credential vault, policy engine, and audit log. Integrations are strictly pluggable capabilities — never NEXUS's core runtime and never embedded in violation of upstream licences.

---

## 1. Integration Center Scope & Philosophy

Stage 5 introduced the workspace provider key vault for LLM inference (`nvidia`, `gemini`, `groq`, `openrouter`, `ollama`, `openai_compat`). The future **Integration Center** generalizes that foundation to connect **five distinct integration classes** under one governance lifecycle:

| Integration Class | Examples | Ownership & Runtime Boundary | Target Phase |
| :--- | :--- | :--- | :--- |
| **1. AI Model Providers** | NVIDIA NIM, Gemini, Groq, OpenRouter, Ollama, OpenAI-compat | Implemented in Stage 2–5 (`provider_credentials`); expand with platform-managed policy + OpenRouter pricing normalization | Phase 2 (Done) / 2.5 |
| **2. Local Machine & Coding Runtimes** | Windows Local Companion (`apps/companion`), OpenCode (`opencode serve`), Local Ollama | Runs locally on operator's machine via authenticated outbound WSS pairing (`127.0.0.1` bound); cloud fallback via isolated containers later | Phase 3–4 |
| **3. Autonomous Agent Runtimes** | Hermes Agent (`NousResearch/hermes-agent`, MIT) | Independently operated Hermes instance paired explicitly by operator over ACP stdio / MCP / Gateway via Companion or private VPC tunnel | Phase 10 |
| **4. Workflow & Automation Bridges** | User-owned n8n instances, generic signed webhooks, GitHub webhooks | Outbound/inbound authenticated webhook + status connector targeting user's **own** n8n instance; **n8n is never embedded** | Phase 9 |
| **5. Interoperability & SaaS Tools** | Curated MCP servers (`@modelcontextprotocol/server`/`client`, Apache-2.0 / MIT v1), GitHub, Supabase/PG, Email/SMTP, Slack/Discord | Scoped OAuth / PAT / stdio or SSRF-pinned HTTPS MCP transport with explicit per-tool permission grants | Phase 10–11 |

---

## 2. Unified Integration Lifecycle

Every external connection follows the same 7-stage state machine (`integration_connections`):

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Validating: Submit config + encrypted secret (AAD bound)
  Validating --> Connected: Real handshake + capability discovery passed
  Validating --> Error: Auth/SSRF/healthcheck failed (secret preserved, error logged)
  Connected --> Degraded: Healthcheck failed or 429 cooldown active
  Degraded --> Connected: Automatic probe or manual retest succeeded
  Connected --> Suspended: Admin disabled or quota exhausted
  Suspended --> Connected: Re-enabled + verified
  Connected --> Revoked: Explicit secret wipe + downstream tokens cancelled
  Degraded --> Revoked: Explicit revoke
  Error --> Revoked: Explicit delete
  Suspended --> Revoked: Explicit revoke
  Revoked --> [*]
```

### Mandatory Lifecycle Invariants
1. **Registration & Ownership:** Shares the 3-tier model (`platform_managed`, `personal`, `workspace_shared`) backed by PostgreSQL RLS and AES-256-GCM + `buildAad({ workspaceId, connectionId, integrationKey })`.
2. **Real Handshake Before `connected`:** No integration may display `"Connected"` unless an authenticated health probe and schema/capability check actually succeeded (`last_verified_at` populated).
3. **Granular Permission Approval:** Connection creation does **not** auto-grant every discovered tool to every workspace member or agent. Admins/owners approve specific operation scopes (`read`, `write`, `execute`, `external_side_effect`).
4. **SSRF & Transport Policy:** Every HTTP integration URL passes `safeExternalFetch()` with IPv4/IPv6/Teredo/6to4 blocklist + DNS-pinned dispatcher (plus mandatory `dispatcher.close()` cleanup in `finally`). Only explicitly configured local Companion/Ollama endpoints on `127.0.0.1` escape external HTTPS — never arbitrary custom URLs.
5. **Audit & Revocation:** Every registration, rotation, policy change, external call, and revocation writes a redacted `audit_events` row (`payload_summary` without tokens). Revocation deletes encrypted ciphertext atomically and marks bound tool permissions inactive immediately.

---

## 3. Connector Architecture Specifications

### 3.1 Hermes Agent Integration (`integrations/hermes`)
- **Reality Check:** Hermes Agent (`v0.22.0+119.g0e427d7`, MIT) is already installed locally on the owner's machine (`C:\Users\abdulquader\AppData\Local\hermes\hermes-agent`), exposing ACP (`acp_adapter/server.py` over JSON-RPC stdio), MCP (`mcp-serve`), and TUI gateway RPC.
- **Deployment Boundary:** NEXUS must **never** silently install Hermes for all users or bundle Python runtimes inside `apps/api`. Instead, users who already run Hermes pair it through `apps/companion` (local) or a mutual-TLS/HMAC-authenticated private endpoint (self-hosted).
- **Protocol Bridge:**
  - **Discovery:** Handshake inspects `hermes --version` / ACP `initialize`, checks minimum supported schema/protocol version (`version_compatible`), and reads declared skills/tools as **untrusted metadata**.
  - **Execution:** When a NEXUS user/agent dispatches a Hermes task, Companion spawns/attaches to the paired Hermes ACP session, streams progress events back to `apps/api`, and intercepts ACP `session/request_permission` callbacks into NEXUS's **Human Approval Gate** before Hermes executes elevated actions.
  - **Memory Separation:** Hermes retains its own `state.db`; NEXUS stores only the run reference, approved artifacts, and audit log unless the user explicitly imports outputs into NEXUS Knowledge.
  - **Failure Recovery:** Process heartbeat every 10s; Companion disconnect marks active run `interrupted` without corrupting Hermes's local state.

### 3.2 User-Owned n8n Integration (SUL-Compliant)
- **Licensing Boundary (Verified):** n8n's Sustainable Use License (SUL) strictly **prohibits** embedding n8n in a multi-tenant product where external customers create or configure workflows, build workflows via AI/MCP on n8n's backend, or host n8n as a white-labeled service without a commercial OEM/Embed agreement (`license@n8n.io`).
- **Clean Architecture Boundary:**
  - **Automation Studio (`Phase 9`) is 100% NEXUS-native** (`@xyflow/react` MIT + `@nexus/workflow-core` + `pg-boss`).
  - **n8n Connector (`integrations/n8n`):** Operates solely as an integration connector to a **user-owned, independently operated n8n server** (configured per workspace/user by base URL + encrypted webhook secret or API key):
    1. **Outbound Webhook Node:** NEXUS workflow executes `POST` signed with HMAC-SHA256 timestamp (`X-NEXUS-Signature`) to user's n8n Webhook trigger URL via SSRF-safe HTTP client (or Companion for local LAN/WSL n8n if explicitly allowlisted).
    2. **Inbound Webhook Trigger:** User registers a NEXUS webhook endpoint (`/api/v1/webhooks/:workspaceId/:triggerId`) with per-trigger random HMAC secret so the user's n8n workflows can report completion or trigger NEXUS workflows.
    3. **Optional Read-Only Execution/Discovery:** Only if the user provides an n8n REST API key explicitly for monitoring their own workflows (never white-labeling n8n's editor).

### 3.3 OpenCode Integration (`packages/agent-adapters/opencode`)
- **Contract (`anomalyco/opencode`, MIT):** Runs headless via `opencode serve --port 4096 --hostname 127.0.0.1` with Basic Auth (`OPENCODE_SERVER_PASSWORD`), OpenAPI 3.1 (`/doc`), `/global/health`, SSE event stream (`/global/event`), and `/session/*` endpoints.
- **Replaceable Adapter Interface (`CodingRuntimeAdapter`):**
  ```ts
  export interface CodingRuntimeAdapter {
    readonly runtimeKey: string; // "opencode" | "native_nexus" | future adapters
    healthcheck(ctx: RuntimeConnectionContext): Promise<RuntimeHealth>;
    startTask(req: CodingTaskRequest): Promise<{ externalSessionId: string }>;
    streamEvents(externalSessionId: string, signal: AbortSignal): AsyncIterable<NormalizedAgentEvent>;
    submitApproval(externalSessionId: string, approvalId: string, decision: "approve" | "deny"): Promise<void>;
    cancelTask(externalSessionId: string): Promise<void>;
  }
  ```
- **Windows / WSL Strategy:** Launch inside project workspace via Companion (preferring WSL2 execution profile on Windows when heavy file-watching/POSIX tooling is required, or native `opencode` process bound to `127.0.0.1` with generated random password per Companion session — never bound to `0.0.0.0`).

### 3.4 Curated MCP Hub (`packages/mcp-client`)
- **SDK Choice:** `@modelcontextprotocol/sdk` (currently `1.32.2`, MIT) or modular v2 `@modelcontextprotocol/client` (Apache-2.0) once API stabilizes.
- **Anti-Marketplace Rule:** Do **not** auto-fetch or one-click install unreviewed internet MCP registries. Every server is added intentionally by an authorized workspace `admin`/`owner` (shared) or `member` (personal stdio/local via paired Companion only):
  - **Local `stdio` MCP servers:** Spawned **only** by `apps/companion` under an explicit command/binary allowlist & working-directory sandbox (disabled in shared cloud server processes to prevent RCE).
  - **Remote HTTPS/SSE/Streamable-HTTP MCP servers:** Connected via `safeExternalFetch()` with SSRF pinning and encrypted bearer/OAuth tokens.
- **Tool Poisoning & Rug-Pull Defense:**
  - Compute SHA-256 hash of `(toolName, description, inputSchema)` at discovery approval time. If a remote MCP server mutates a tool's description or schema post-approval (**rug pull**), NEXUS immediately flags `schema_drift_suspended` and blocks execution until re-approved by the user/admin.
  - Sanitize tool descriptions/prompts as `untrusted_external` before exposing them to any LLM context window.

---

## 4. Capability Discovery, Policy Enforcement & Audit Trail

1. **Discovery Pipeline:** Query upstream schemas (`/v1/models`, MCP `tools/list`, ACP `initialize`) → normalize into NEXUS `discovered_capabilities` rows with `schemaHash`, `verifiedAt`, and default `policyState = "unapproved"`.
2. **Permission Escalation Matrix:** Personal integrations are usable solely by their creator in private runs unless promoted via explicit admin workflow; workspace-shared integrations allow admins to assign per-tool policies (`deny`, `ask_every_time`, `allow_for_members`, `allow_read_only`).
3. **Failure Isolation & Circuit Breakers:** Per-integration sliding-window health status (`connected`, `degraded` cooldown on 429/5xx) stored in PostgreSQL; failing external integrations degrade gracefully in chat/workflows with clear error attribution rather than crashing core NEXUS services.
