# NEXUS Security Architecture & Threat Model

> **Status:** Audit Findings + Target Security Architecture (Pre-Phase-3 Review Baseline: `fa69cc8`)  
> **Scope:** Existing codebase audit, verified security/functional defects, STRIDE threat model for multi-user workspaces, native agents, IDE execution, and external integrations.

---

## 1. Security Foundation Audit (Verified State at `fa69cc8`)

### Strengths Verified in Code
1. **PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`):** Non-superuser `nexus_app` (`NOBYPASSRLS`) combined with `withWorkspaceScope` (`set_config(..., true)`) enforces transaction-local tenant boundaries on 15 tenant tables (`0000`–`0003`), personal vs workspace credential scoping (`0003`), and private conversation ownership.
2. **Cryptographic Credential Vault (`packages/security/src/crypto.ts`):** AES-256-GCM with 12-byte random IV, 16-byte tag, key versioning (`NEXUS_ACTIVE_KEY_VERSION` + `NEXUS_MASTER_KEYS_JSON`), and strict AAD binding (`workspaceId:credentialId:providerKey`). Write-only UI with zero DOM/browser storage leakage verified by Playwright.
3. **Stream Concurrency & Atomic Idempotency:** Two-level deterministic `pg_advisory_xact_lock` (workspace → user) bounds `active_stream_slots`, while `chat_idempotency_records` hashes canonical inputs cleanly and separates `202 in_progress`, `409 conflict`, and failed-key recovery.
4. **Attachment & Error Hygiene:** Magic-byte + strict UTF-8 + `JSON.parse` validation, non-public `AttachmentStorage` abstraction, `X-Content-Type-Options: nosniff`, `LOG_REDACT_PATHS`, and `sanitizeGatewayErrorMessage`.

### Verified Defects & Gaps in Current Codebase (Must Fix Before Multi-User / Phase 3)

| Severity | Finding | Exact Code Location | Impact & Required Remediation |
| :--- | :--- | :--- | :--- |
| **Critical (Functional Lockout)** | **`WorkspaceProvider` locks out `viewer` role across entire `/app/*`** | `apps/web/src/components/workspace-context.tsx` (`loadWorkspaceDetails`), `apps/api/src/app.ts:1045` (`GET /audit-events` requires `member`) | Any user with `viewer` role receives `403` on bootstrap and hits a blocking full-screen error overlay on every `/app/*` page. Gate audit fetch by `role !== "viewer"` or omit quietly. |
| **High (Multi-User Blocker)** | **Personal credential sync/probe Catch-22 & `workspace_models` RLS gap** | `apps/api/src/intelligence/models-routes.ts:321,394`, `packages/model-registry/src/index.ts:206`, `0002_intelligence_core.sql:381` | Non-admin `member` can create/test `personal` keys but gets `403` calling `/sync` or `/probe`; `admin` cannot see member's personal key via RLS, yet `workspace_models` RLS lacks `sharing_scope` awareness on direct `PATCH`. Allow owners of `personal` credentials to sync/probe their own keys while enforcing `sharing_scope` on `workspace_models` mutations. |
| **High (Resource Leak / DoS)** | **Undici pinned `Agent` pool leak + unbounded JSON response reads** | `packages/security/src/ssrf.ts:371-401`, `packages/provider-adapters/src/http.ts:243` | `safeExternalFetch` creates an `undici.Agent` per request and closes it only in `catch` (leaking sockets/handles on normal JSON & SSE calls). `performSafeExternalJson` reads `res.text()` unbounded. Close dispatcher reliably on completion/stream end and add max byte cap. |
| **High (Architecture Gap)** | **Platform-managed credentials placeholder only** | `apps/api/src/intelligence/context.ts:162-170`, `packages/provider-gateway/src/gateway.ts` | `platformManagedAvailable` is surfaced to UI, but `NEXUS_PLATFORM_*` env secrets are never decrypted/resolved or quota-governed in `ProviderGateway`. |
| **Medium (Security Defense-in-Depth)** | **SSRF IPv6 Teredo/6to4 gaps & pre-auth DNS lookup** | `packages/security/src/ssrf.ts:95-163`, `apps/api/src/intelligence/credentials-routes.ts:156` | Teredo (`2001::/32`), 6to4 (`2002::/16`), and IPv4 doc CIDRs are not blocked; `POST /credentials` triggers DNS resolution *before* `withWorkspaceScope` checks membership/role. |
| **Medium (Storage & Runtime Hygiene)** | **`NEXUS_STORAGE_DIR` resolves relative to `process.cwd()`, symlink checks absent** | `packages/security/src/storage.ts:167-187`, `packages/security/src/index.ts:70-81` | Relative `./data/attachments` writes to `apps/api/data/attachments` vs repo root depending on launch dir; `resolveContainedPath` lacks `fs.realpath` symlink check and accepts `""`/`"."`. |
| **Medium (Auth / Edge Security)** | **No CSRF custom header / origin guard; Swagger unauthenticated; IP-only rate limits** | `apps/api/src/app.ts:118-130, 398-404`, `apps/web/src/lib/api.ts` | Relying solely on cookie `SameSite` + CORS without explicit CSRF header/Origin verification on state-changing routes; `/documentation` exposed unauthenticated in production; IP-only `@fastify/rate-limit` lacks `trustProxy` and per-account keying on `/auth/*`. |
| **Medium (Gateway Correctness & Audit)** | **`NaN` routing comparator, post-completion DB error misattribution, tool deltas dropped** | `packages/provider-gateway/src/routing.ts:610,637,658-667`, `gateway.ts:471-531, 946-957` | `(-Infinity) - (-Infinity) = NaN` short-circuits `fast`/`cost_optimised` tie-breakers; DB errors in `onBeforeFinalizeCompleted` trigger healthy credential cooldown & duplicate provider retries; requests without `conversationId` bypass slots/idempotency; `complete()` holds 60s slot vs 90s deadline; inert tool deltas are dropped on persist. |
| **Medium (Data Lifecycle & Ops)** | **6 `ON DELETE RESTRICT` FKs block user deletion; zero backup/TTL cleanup; `rotateKeys` RLS mismatch** | `0000_initial.sql`, `0002_intelligence_core.sql`, `packages/db/src/rotate-keys.ts` | Deleting users fails with FK errors; `is_temporary` chats and unlinked attachments never expire; workspace deletion leaks disk blobs; `rotateCredentialMasterKeys` fails silently under `nexus_app` RLS. |

---

## 2. Target Multi-User Security Boundaries (STRIDE Threat Model)

### 2.1 Trust Boundaries
1. **Browser (`apps/web`) ↔ API (`apps/api`):** Untrusted client input; strictly validated via Zod schemas, CSRF/Origin checks, Better Auth cookies, and role checks. Secrets never cross into browser bundles/storage.
2. **API ↔ PostgreSQL (`nexus_app`):** Every tenant query must execute inside `withWorkspaceScope` (`set_config`), except explicit pre-tenant session/membership lookups and platform operator maintenance jobs using tightly audited admin contexts.
3. **API/Worker ↔ Upstream Providers & Custom URLs:** `safeExternalFetch` SSRF pinning; redirect blocking; strict timeouts & response size caps; explicit billing/retention policies displayed before sensitive use.
4. **LLM Context ↔ External Content / Tools:** All web fetches, uploaded files, repository contents, MCP tool schemas/outputs, and imported prompts/skills are **untrusted data**, wrapped in isolation delimiters and sanitized.
5. **Control Plane ↔ Local Companion / Code Sandbox:** Explicit device pairing, directory canonicalization allowlists, risk-tiered human approvals (`T0–T3`), and isolated containers (`no-new-privileges`, `pids-limit`, restricted network).

### 2.2 Threat Analysis & Mitigations for Expanded Capabilities

| Threat | Vector | Control / Architectural Mitigation |
| :--- | :--- | :--- |
| **Prompt Injection → Unauthorized Execution** | Malicious repo `README.md`, webpage, or MCP tool output instructs coding/automation agent to read `.env` or `curl` secrets outward | LLM proposals undergo deterministic policy/schema validation; `.env`/secret patterns blocked by filesystem read allowlists; `T2`/`T3` actions pause at signed Human Approval Gate; egress blocked in test sandboxes. |
| **Cross-Tenant / Admin Snooping on Personal Keys or Chats** | Workspace admin attempts to read member's private chat, personal key, or abuse `workspace_models` | Separate `sharing_scope = 'personal'` (`created_by_user_id = current_user_id` RLS) and `conversations.visibility = 'private'`; admin role grants management ONLY over `sharing_scope = 'workspace'` assets and explicitly shared items. |
| **MCP Tool Poisoning / Rug Pull** | Remote MCP server alters tool description after initial approval to hide exfiltration instructions | Store SHA-256 `(name, description, inputSchema)` on approval; verify hash prior to every invocation; suspend on schema/description drift until re-approved. |
| **Local Machine Takeover via Companion** | Compromised web session tries to launch `powershell -enc ...` on user laptop | Companion stays off unless manually launched & paired; binds `127.0.0.1` only; validates folder allowlists with `fs.realpath`; requires explicit user approval inside UI/local tray prompt for `T2`/`T3` commands. |
| **Runaway Costs / Quota Exhaustion / Infinite Loops** | Stuck agent loop or shared platform-key abuse exhausts API credits | Multi-layer caps: per-user & per-workspace RPM, concurrent stream/run leases, per-run step/token/time budgets, identical-call loop detector (`>= 3`), and platform-key daily/monthly workspace caps (`allow_platform_credentials = false` unless granted). |
| **Privilege Escalation via ZIP / Path Traversal / Symlinks** | Crafted project ZIP or file edit contains symlink to `/etc/passwd` or `../../.env` | Pre-extract entry check rejecting `..`, absolute paths, and symlink entries (`S_IFLNK`); validate final target via `fs.realpath()` containment against workspace root. |

---

## 3. Data Lifecycle, Privacy Retention & Deletion Governance

1. **Right to Erasure & Hybrid Account Deletion (`D-025`):** Replace blocking `ON DELETE RESTRICT` blockers cleanly in Phase 2.5 ([PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md)):
   - Personal artifacts (`personal` credentials, private conversations, personal attachments): hard deleted with account/member removal (+ `purged_blobs_outbox` disk purge).
   - Shared workspace artifacts (`workspaces`, `projects`, `workspace` credentials): preserve shared assets via **mandatory ownership transfer** or controlled `[Deleted User]` pseudonymization; `usage_events` & `audit_events` preserve aggregate non-PII accountability.
2. **Five-Stage Workspace Deletion Lifecycle (`D-025`):** Enforce `Active → Deletion Requested → Grace Period → Purging → Deleted`, async attachment purge via `purged_blobs_outbox`, backup expiration windows, and non-PII `deletion_tombstones` anti-resurrection checks during restore verification.
3. **Strict Opt-In Platform Credential Governance (`D-024`):** Default `allow_platform_credentials = false`; separate platform-admin entitlement controls from workspace administration; enforce daily/monthly request, token, and spending limits with automatic suspension on breach.
4. **Temporary Chats & Orphaned Blobs:** Set `temporary_expires_at` (`NOW() + 24h`), immediate UI `"End Session"` wipe, and periodic GC of unlinked blobs, expired cooldowns, and old idempotency keys.
5. **Backup & Recovery:** Tested `pg_dump` / `pg_restore` verification staging workflow confirming `nexus_app` grants, `FORCE RLS`, and deleted-tombstone exclusion.
