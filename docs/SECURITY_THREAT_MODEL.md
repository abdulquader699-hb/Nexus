# NEXUS Security Architecture & Threat Model

> **Status:** Phase 2.5 Priority 0 & Priority 1 Remediations Verified (Code Baseline `8c3370d`) · Priority 2 Remaining  
> **Scope:** Codebase security posture, resolved Priority 0/1 findings, remaining Priority 2 items, and STRIDE threat model for multi-user workspaces, native agents, IDE execution, and external integrations.

---

## 1. Security Foundation Audit (Verified State at `fa69cc8`)

### Strengths Verified in Code
1. **PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`):** Non-superuser `nexus_app` (`NOBYPASSRLS`) combined with `withWorkspaceScope` (`set_config(..., true)`) enforces transaction-local tenant boundaries on 15 tenant tables (`0000`–`0003`), personal vs workspace credential scoping (`0003`), and private conversation ownership.
2. **Cryptographic Credential Vault (`packages/security/src/crypto.ts`):** AES-256-GCM with 12-byte random IV, 16-byte tag, key versioning (`NEXUS_ACTIVE_KEY_VERSION` + `NEXUS_MASTER_KEYS_JSON`), and strict AAD binding (`workspaceId:credentialId:providerKey`). Write-only UI with zero DOM/browser storage leakage verified by Playwright.
3. **Stream Concurrency & Atomic Idempotency:** Two-level deterministic `pg_advisory_xact_lock` (workspace → user) bounds `active_stream_slots`, while `chat_idempotency_records` hashes canonical inputs cleanly and separates `202 in_progress`, `409 conflict`, and failed-key recovery.
4. **Attachment & Error Hygiene:** Magic-byte + strict UTF-8 + `JSON.parse` validation, non-public `AttachmentStorage` abstraction, `X-Content-Type-Options: nosniff`, `LOG_REDACT_PATHS`, and `sanitizeGatewayErrorMessage`.

### Audit Findings & Remediation Status (Updated Through `edfb25e`)

| Severity | Finding | Exact Code Location | Remediation Status & Verification |
| :--- | :--- | :--- | :--- |
| **Critical (Functional Lockout)** | **`WorkspaceProvider` locks out `viewer` role across entire `/app/*`** | `apps/web/src/components/workspace-context.tsx`, `apps/api/src/app.ts` | **FIXED (`P0-01`, `03c41ad`):** Audit fetch & Usage UI gated by role; Playwright E2E verifies `viewer` access without blocking error overlay. |
| **High (Multi-User Blocker)** | **Personal credential sync/probe Catch-22 & `workspace_models` RLS gap** | `apps/api/src/intelligence/models-routes.ts`, `packages/model-registry`, `0004_p0_model_scope_rls.sql` | **FIXED (`P0-02`/`P0-03`, `98ac45f`):** Owners of `personal` creds can sync/probe; RLS hides personal models/evidence/cooldowns from admins and blocks shared routes from referencing personal models. |
| **High (Resource Leak / DoS)** | **Undici pinned `Agent` pool leak + unbounded JSON response reads** | `packages/security/src/ssrf.ts`, `packages/provider-adapters/src/http.ts`, `integrations/ollama`, `packages/provider-gateway` | **FIXED (`P0-04`/`P0-05`, `bac1ab1` + `3b4d8e7`):** Per-request `Agent` closed deterministically; split streaming limits enforced (`2 MiB` completions, `4 MiB` discovery, `10 MiB` OpenRouter override, `64 KiB` errors, `Accept-Encoding: identity` on custom endpoints, Ollama bounds, SSE/gateway stream caps). |
| **High (Architecture Gap)** | **Platform-managed credentials placeholder only** | `apps/api/src/intelligence/context.ts`, `packages/provider-gateway/src/gateway.ts` | **OPEN (Priority 2 — `D-024`):** Deferred intentionally until Priority 2 authorization (`allow_platform_credentials = false` enforced in `0007`). |
| **Medium (Security Defense-in-Depth)** | **SSRF IPv6 Teredo/6to4 gaps & pre-auth DNS lookup** | `packages/security/src/ssrf.ts`, `apps/api/src/intelligence/credentials-routes.ts` | **FIXED (`P0-05`/`P0-06`, `bac1ab1`):** Teredo/6to4/discard/doc CIDRs blocked; workspace membership verified prior to `validateCredentialBaseUrl` DNS resolution. |
| **Medium (Storage & Runtime Hygiene)** | **`NEXUS_STORAGE_DIR` resolves relative to `process.cwd()`, symlink checks absent** | `packages/security/src/storage.ts`, `apps/api/src/env.ts` | **FIXED (`P0-11`, `dc3dcc9`):** Repo-root anchoring + segment-by-segment `lstat`/`realpath` symlink containment + `public/` rejection + atomic temp cleanup. |
| **Medium (Auth / Edge Security)** | **No CSRF custom header / origin guard; Swagger unauthenticated; IP-only rate limits** | `apps/api/src/app.ts`, `apps/api/src/platform-admin.ts`, `apps/web/src/lib/*` | **FIXED (`P1`, `31d981c` + `edfb25e`):** Production `/documentation*` gated behind fail-closed `platform_admin` (`users.platform_role` + `NEXUS_PLATFORM_ADMIN_USER_IDS`), `TRUST_PROXY` added, `/auth/sign-in/*` account-keyed rate limits active, and `X-NEXUS-CSRF: 1` + strict `Origin`/`Referer` + CORS enforced across mutating `/api/v1/*` routes. |
| **Medium (Gateway Correctness & Audit)** | **`NaN` routing comparator, post-completion DB error misattribution, tool deltas dropped** | `packages/provider-gateway/src/routing.ts`, `gateway.ts`, `0005_p0_idempotency_slot_id.sql` | **FIXED (`P0-07`..`P0-09`, `0410288`):** Zero-`NaN` routing comparator, isolated persistence failures, lease renewal & workspace slot caps, `stream_slot_id` idempotency recovery, and inert `toolCalls` persistence. |
| **Medium (Data Lifecycle & Ops)** | **6 `ON DELETE RESTRICT` FKs block user deletion; zero backup/TTL cleanup; `rotateKeys` RLS mismatch** | `0006`–`0008`, `packages/db/src/{rotate-keys,lifecycle,gc,backup-restore}.ts`, `packages/security/src/deletion-ledger.ts` | **FIXED (`P0-10`/`P0-12` + `P1`, `ace5352`, `a761fd1`, `ed9fee4`, `09c6627`, `85a3525`, `4bb7f5f`):** `nexus_app` key rotation verified; temp TTL & End Session active; `0007`/`0008` implement `D-025` hybrid deletion + sole-owner transfer guard; durable `FileDeletionLedger` + tested `pg_dump`/`pg_restore` staging anti-resurrection verified. |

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

1. **Right to Erasure & Hybrid Account Deletion (`D-025` — Implemented in P1 `0007`/`0008`):**
   - Personal artifacts (`personal` credentials, private conversations, personal attachments): hard deleted with account/member removal (`attachment_purge_queue` disk cleanup).
   - Shared workspace artifacts (`workspaces`, `projects`, `workspace` credentials): preserved via **mandatory sole-owner transfer** (`POST /api/v1/workspaces/:workspaceId/ownership-transfer`) or controlled `[Deleted User]` attribution; durable `security_audit_events` preserve redacted security/accounting trails across deletions.
2. **Five-Stage Workspace Deletion Lifecycle (`D-025` — Implemented in P1 `0008` + fail-closed remediation):** Enforce `active → deletion_requested → grace_period (14 days) → purging → deleted`, write-frozen mutations during deletion, `attachment_purge_queue` disk purge, explicit `initializeEmpty()` genesis bootstrap (`pnpm db:ledger:init`), and external HMAC-chained `FileDeletionLedger` (`NEXUS_DELETION_LEDGER_PATH`, dedicated `NEXUS_DELETION_LEDGER_HMAC_KEY`). Production verification/restore fails closed on missing ledger files (`LEDGER_MISSING`), zero-byte truncation (`LEDGER_EMPTY_OR_TRUNCATED`), missing HMAC secrets (`LEDGER_HMAC_KEY_REQUIRED`), `"unsigned"` records (`LEDGER_HMAC_INVALID`), corrupted JSON, tampered chains/HMACs, and symlinks prior to touching or exposing restored databases. Production durability requires independent backup custody for PostgreSQL dumps, the external ledger file, and external secrets-vault HMAC keys.
3. **Strict Opt-In Platform Credential Governance (`D-024`):** Default `allow_platform_credentials = false` enforced in schema (`0007`); execution and quota UI/budget controls remain gated until Priority 2.
4. **Temporary Chats & Approved Operational Retention (`P0-12` + `P1`):** `temporary_expires_at` (`NOW() + 24h`) + immediate `"End Session"` wipe; 7-day terminal `chat_idempotency_records` cleanup (per user under `FORCE RLS`, never removing active `in_progress` keys); 24h max `verification` tokens; expired cooldowns & 24h orphan blobs; indefinite workspace `audit_events` until explicit workspace purge; durable redacted `security_audit_events`.
5. **Backup & Recovery:** Verified `pnpm db:backup` / `pnpm db:restore` (`pg_dump -Fc -Z 6` compressed archive + canonical HMAC-SHA256 signed `.meta.json` keyed by `NEXUS_BACKUP_HMAC_KEY` / `NEXUS_BACKUP_HMAC_KEYS_JSON`, relying on host OS encryption at rest) staging workflow detecting simultaneous dump+metadata replacement, missing signatures, and missing keys before touching PG; confirms pre-existing cluster `nexus_app` grants, `FORCE RLS`, read-only `global_model_catalog`, migration state, ciphertext-only credential storage (`NEXUS_MASTER_KEY` / plaintext secrets / HMAC keys excluded), and external `FileDeletionLedger` idempotent tombstone reconciliation before exposing restored databases.
