# NEXUS Phase 2.5 — Foundation Hardening & Multi-User Remediation Blueprint

> **Status:** **Priority 0, Priority 1 & Priority 2 Complete & Verified** (`D-023`–`D-027`, `P25-Q1`–`P25-Q3`)  
> **Code Baseline Preserved:** `1ffaa0e` / `fa69cc8` / Docs Baseline `e0b254d` / P1 Final `74c3984`  
> **P0 Delivery Commits:** `03c41ad`, `98ac45f`, `bac1ab1`, `0410288`, `ace5352`, `dc3dcc9`, `a761fd1`  
> **P1 + P0-05 Delivery Commits:** `3b4d8e7`, `ed9fee4`, `09c6627`, `85a3525`, `31d981c`, `4bb7f5f`, `edfb25e`, `8c3370d`, `74c3984`  
> **P2 Delivery Commits:** `7ee13df`, `ac8f4a6`, `1d4ef39`, `58b2ddc`, `95ba348` (plus final E2E & docs commit)

---

## 1. Execution Discipline & Dependency Architecture

Phase 2.5 strictly prioritizes **security and correctness before operations, and operations before completeness**:
- **Priority 0 (Security & Correctness):** 12 remediations gating everything else. No P1 or P2 feature may block or relax P0.
- **Priority 1 (Data Lifecycle & Operational Reliability):** Hybrid deletion lifecycle, data-retention matrix, blob GC, DB indexes/constraints, backup/restore testing, and production OpenAPI gating.
- **Priority 2 (Platform Completeness):** Membership invites/role changes, conversation export, opt-in `allow_platform_credentials = false` platform credential execution (`D-024`), OpenRouter pricing normalization, and stale UI cleanup.

```mermaid
flowchart LR
  P0A["P0-Group A: Security & SSRF/FS (ssrf.ts, storage.ts, http.ts)"] --> P1A["P1-Group A: Blob Purge, Backups & Retention GC"]
  P0B["P0-Group B: Auth & Personal/Model RBAC (viewer lockout, sync/probe, rotateKeys)"] --> P1B["P1-Group B: Schema 0004 (Indexes, CHECKs, Deletion FKs, Lifecycle)"]
  P0C["P0-Group C: Gateway & Slot Integrity (NaN, finalization hook, slots, idempotency, tool persist)"] --> P2A["P2: Platform Creds (D-024), Invites, Export & Pricing"]
  P1B --> P1A
  P1B --> P2A
```

---

## 2. Priority 0 — Security and Correctness (Must Ship First)

| ID | Defect (Audit Ref) | Root Cause & Planned Technical Fix | Coupling / Isolation | Mandatory Regression Test |
| :--- | :--- | :--- | :--- | :--- |
| **P0-01** | **Viewer lockout bug** | `WorkspaceProvider` calls `listAuditEvents` unconditionally while `GET /audit-events` requires `member` (`app.ts:1045`). Gate `listAuditEvents` cleanly in UI by `role !== "viewer"` AND hide/disable `Usage` tab for `viewer` (`intelligence/page.tsx`). Also verify `WorkspaceProvider` handles partial `403` cleanly. | Isolated (`apps/web`) | Playwright test: register/assign `viewer`, navigate `/app`, `/app/settings`, `/app/intelligence` → zero blocking error, read-only views render. |
| **P0-02** | **Personal credential model sync & probe authorization** | `models-routes.ts:321,394` & `packages/model-registry/src/index.ts:206` demand `admin`, blocking non-admin `member` owners of `personal` credentials while RLS hides `personal` creds from admins. Inspect `credential.sharingScope`: allow `createdByUserId === userId` for `"personal"` (minimum `member`), require `"admin"` ONLY for `"workspace"`, AND verify membership inside `withWorkspaceScope` BEFORE calling `adapter.discoverModels`. | **Coupled with P0-03** (`sharingScope` model governance) | PG 17 API test: `member` creates personal cred → `POST /models/sync` (`200`) → `POST /probe` (`200`); same `member` syncing `workspace` cred → `403`; `admin` attempting to sync/probe `member`'s personal cred → `404`/`403`. |
| **P0-03** | **Workspace model authorization & `sharing_scope` enforcement** | `workspace_models_tenant_isolation` (`0002:381`) checks only `workspace_id`, allowing an admin knowing a personal model UUID to `PATCH /models/:id`. Harden RLS on `workspace_models`, `workspace_model_capability_evidence`, `provider_cooldowns`, and `model_route_fallbacks` to join `provider_credentials` ownership (`sharing_scope = 'workspace' OR cred.created_by_user_id = current_user_id`), AND disallow workspace-shared `model_routes` from binding a `personal` model in `PUT /routes/:taskCategory`. | **Coupled with P0-02** (and SQL migration `0004`) | PG 17 RLS & API test: User A (`member`) syncs personal model `M_p`; Admin User B cannot `PATCH /models/M_p`, cannot probe `M_p`, and cannot set `M_p` as workspace route default (`400`/`404`). |
| **P0-04** | **`undici.Agent` pool leak on SSRF fetches** | `safeExternalFetch` (`ssrf.ts:371-401`) closes per-request `undici.Agent` only inside `catch`. Wrap JSON calls (`performSafeExternalJson`) and SSE streams (`streamExternalSse`) cleanly via explicit `close()` callback returned or `using` / `finally` hook invoked once response stream ends/cancels/errors. | **Coupled with P0-05 & P0-06** (`packages/security` + `packages/provider-adapters`) | Unit/mock-server test verifying `agent.close()` spy runs on `200 JSON`, `200 SSE completion`, `client AbortSignal`, `4xx`, and `network error`. |
| **P0-05** | **Unbounded external response reads & pre-auth DNS** | `performSafeExternalJson` (`http.ts:243`) buffers `res.text()` unbounded; `POST /credentials` (`credentials-routes.ts:156`) resolves DNS *before* `withWorkspaceScope`. Enforce streaming `MAX_EXTERNAL_JSON_BYTES` (e.g. `4 MB` models catalog, `2 MB` completions) throwing `invalid_response`, AND move `validateCredentialBaseUrl` *inside* after `withWorkspaceScope` auth/role verification (or pre-check membership). | **Coupled with P0-04 & P0-06** | SSRF integration test: unauthenticated/non-member `POST /credentials` returns `403`/`404` with **0 DNS lookups** triggered; oversized JSON body (`> cap`) aborts cleanly without OOM. |
| **P0-06** | **IPv6 SSRF address-range gaps** | `isBlockedIpAddress` (`ssrf.ts:95-163`) omits IPv6 Teredo (`2001::/32`), 6to4 (`2002::/16`), discard/benchmark (`0100::/64`), and IPv4 doc CIDRs (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`). Add explicit IPv6 prefix checks and extract embedded IPv4 checks for 6to4/Teredo cleanly. | Isolated in `ssrf.ts` (**bundle in P0 SSRF PR**) | Vitest SSRF matrix testing `2001::1`, `2002:0a00:0001::1` (encapsulated `10.0.0.1`), `2002:c0a8:0101::1`, and `192.0.2.1` → `SsrfValidationError`. |
| **P0-07** | **Gateway routing comparator `NaN` defects & mode coercion** | `selectRoutingCandidates` (`routing.ts:610,637,658-667`) compares `(-Infinity) - (-Infinity) = NaN` in `fast`/`cost_optimised`. Replace `Number.NEGATIVE_INFINITY` with `(hasMetric ? 1 : 0)` primary tuple key + positive numeric tie-breaker (zero `Infinity`/`NaN` arithmetic); separate explicit `routerMode = "manual"` from fallback hints; also align `fallbackOrderModelIds` display vs `maxFailoverCandidates`. | Isolated in `packages/provider-gateway/src/routing.ts` | Unit test: 2 candidates with `latency = null` in `fast` mode or unpriced in `cost_optimised` mode must honor `isRoutePreferred`, `preferNemotron`, `verified`, and `priority` cleanly without `NaN`. |
| **P0-08** | **Gateway post-completion DB finalization & duplicate usage bugs** | Calling `recordUsageEvent` before `onBeforeFinalizeCompleted` (`gateway.ts:471-531, 1040-1054`) treats downstream DB errors as provider failures, triggering duplicate `"failed"` usage rows, healthy-key cooldowns, and provider re-execution. Move provider execution/error boundary cleanly *above* persistence: record provider telemetry/cooldowns ONLY for upstream adapter errors; isolate persistence errors (`POST_COMPLETION_PERSIST_ERROR`) so healthy keys never enter cooldown and no duplicate LLM retry occurs. | **Coupled with P0-09** (`gateway.ts`) | Gateway test: inject throw in `onBeforeFinalizeCompleted` after test-adapter succeeds → assert adapter invoked **once**, **0 cooldown rows** created, **0 duplicate LLM failures** recorded. |
| **P0-09** | **Conversation idempotency, stream-slot TTL & tool persistence** | (a) `complete()` (`gateway.ts:349`) acquires 60s slot with no renewal against 90s deadline → add renewal interval identical to `stream()`. (b) `stream()` swallows `renewStreamSlot` failure → surface lease-loss abort. (c) `idempotency.ts:245` checks *any* active slot in conversation rather than `slotId` / stale threshold → track `streamSlotId` or lease owner cleanly; remove dummy `00000000` UUIDs on reuse; preserve token `usage` & `tool_call` artifacts on message persistence (still **inert**, zero execution until Phase 4!). (d) Enforce workspace-level slot limit even when `conversationId` is absent (`gateway.complete`/`stream` programmatic callers). | **Coupled with P0-08 & 0004** | PG 17 race tests: (1) concurrent `complete()` > lease renewal survives without slot expiry; (2) disconnected concurrent stream does not block sibling stale-idempotency recovery; (3) inert `tool_call` chunks persist accurately and survive idempotency replay. |
| **P0-10** | **Credential master-key rotation under `nexus_app`** | `rotateCredentialMasterKeys` (`packages/db/src/rotate-keys.ts`) runs under `nexus_app` without `set_config` workspace scope → RLS silently returns 0 rows. Refactor into an explicit CLI/operator flow accepting privileged migration/admin connection OR iterating `workspaces` / per-workspace RLS transactions with `FORCE RLS` compatibility and strict verification count assertions. | Isolated (`packages/db` + test) | PG 17 test: run key rotation under actual runtime pool configuration with 2 workspaces + personal keys → assert exact rows rotated (`v1 -> v2`), verify decryption succeeds under `nexus_app`, and assert `scanned > 0`. |
| **P0-11** | **Filesystem symlink containment & `NEXUS_STORAGE_DIR` cwd drift** | `LocalDiskAttachmentStorage` (`storage.ts:167`) resolves `./data/attachments` against `process.cwd()`; `resolveContainedPath` skips `fs.realpath` and allows `""`/`"."`. (a) Resolve relative `NEXUS_STORAGE_DIR` strictly against repo/config root (or require normalized absolute/anchor resolution in `env.ts`), rejecting relative cwd drift. (b) Update `AttachmentStorage` path validator to reject empty/dot targets, block non-staging `tmp` collisions (`randomUUID()`), clean temp files in `finally`, verify parent/root via `fs.realpath`, and block generic `public/` web roots. | Isolated (`packages/security` + `apps/api/src/env.ts`) | Unit security test: symlink inside storage root pointing outside fails read/put (`E_SYMLINK_ESCAPE`); relative `NEXUS_STORAGE_DIR` resolves identically from `/` and `/apps/api`; failed `rename` cleans `.tmp`. |
| **P0-12** | **Attachment & temporary conversation cleanup security** | Currently `is_temporary` conversations and abandoned uploaded attachments remain indefinitely (`conversations-routes.ts`), creating privacy leaks for users expecting ephemeral threads and filling disk quotas. Enforce temporary thread retention guarantees cleanly: mark `temporary_expires_at` (`NOW() + 24h` by default) + immediate explicit `"End Temporary Session"` purge (`DELETE`), reject reading expired temp chats (`404`), and purge disk blobs via `AttachmentStorage`. | **Links P0 cleanup hook to P1 lifecycle** | API + FS test: create temporary conversation + upload attachment → expire TTL / end session → `GET` returns `404` and `AttachmentStorage.exists()` returns `false`. |

### P0 Independent Verification & Acceptance Criteria
- Every P0 item (`P0-01`..`P0-12`) has dedicated Vitest / PostgreSQL 17 `nexus_app` / Playwright regression tests verified passing across `17` Vitest files (`74/74` tests), `10/10` Playwright E2E checks (`desktop-chromium` `1440x900` + `mobile-chromium` `390x844`), and forward/rollback runs on migrations `0004`–`0006`.
- **P0 Exit Gate (VERIFIED):** Zero viewer lockout errors (`P0-01`); member personal-credential sync/probe + workspace-sharing RLS isolation enforced (`P0-02`/`P0-03`, `98ac45f`); IPv6 Teredo/6to4/discard/TEST-NET CIDR blocks, `undici.Agent` dispatcher close hooks, `10 MiB`/`64 KiB` bounded external reads, and zero pre-auth DNS lookups (`P0-04`..`P0-06`, `bac1ab1`); zero `NaN` comparator defects, isolated post-completion DB finalization errors, lease-renewal & stream-slot invariants, `stream_slot_id` crash recovery, and inert `toolCalls` persistence (`P0-07`..`P0-09`, `0410288`); tenant-scoped `nexus_app` key rotation (`P0-10`, `ace5352`); segment-by-segment `lstat`/`realpath` symlink escape blocking and `REPO_ROOT`-anchored storage (`P0-11`, `dc3dcc9`); 24h sliding temporary-chat TTL, immediate `POST /conversations/:id/end-session` revocation, retryable `attachment_purge_queue` + `pnpm db:gc` (`P0-12`, `a761fd1`).

---

## 3. Priority 1 — Data Lifecycle, Schema Integrity & Operational Reliability

### 3.1 Migration Strategy & Rollback (Shipped P0 `0004`–`0006` + Planned P1 `0007+`)

P0 schema fixes shipped independently with verified forward + rollback scripts under `packages/db/drizzle/`:
- `0004_p0_model_scope_rls.sql` (+ `rollback/0004_rollback.sql`): `workspace_models`, `workspace_model_capability_evidence`, `provider_cooldowns`, and `model_routes` / `model_route_fallbacks` `sharing_scope` RLS & `WITH CHECK` policies.
- `0005_p0_idempotency_slot_id.sql` (+ `rollback/0005_rollback.sql`): `chat_idempotency_records.stream_slot_id` (`ON DELETE SET NULL`).
- `0006_p0_temp_chat_ttl.sql` (+ `rollback/0006_rollback.sql`): `conversations.temporary_expires_at`, `conversations.terminated_at`, partial indexes, and `attachment_purge_queue` (+ RLS) for bounded `runIntelligenceGarbageCollection` (`pnpm db:gc`).

Implemented Priority 1 schema work (`3b4d8e7`..`edfb25e`, migrations `0007`–`0008` + tested PG 17 rollbacks):
1. **`0007_p1_hardening.sql`** (Unified Drizzle schema config `packages/db/drizzle.config.ts`, composite indexes, `CHECK` constraints, `platform_role`, and `D-025` hybrid user deletion FKs):
   - Unified `drizzle.config.ts` across `src/schema.ts` and `src/intelligence-schema.ts` while keeping audited SQL migrations authoritative for custom RLS, `FORCE RLS`, partial indexes, and composite foreign keys.
   - Added composite indexes:
     - `usage_events(workspace_id, user_id, created_at)`
     - `provider_cooldowns(workspace_id, cooldown_until)`
     - `messages(workspace_id, conversation_id, created_at)`
     - `workspace_models(workspace_id, provider_key)`
     - `active_stream_slots(workspace_id, user_id, conversation_id, expires_at)`
     - `message_attachments(workspace_id, message_id)`
   - Added `SQL CHECK` constraints across core & intelligence domains (`role`, `status`, `availability_state`, `router_mode`, `visibility`, non-negative byte/latency/limit bounds); `usage_events_status_chk` retains `'success'` alongside `'completed'` for backwards-compatible Phase 2 fixture rows.
   - Added `users.platform_role` (`'user'` / `'platform_admin'`, paired with fail-closed `NEXUS_PLATFORM_ADMIN_USER_IDS` allowlist in `apps/api/src/platform-admin.ts`), replaced blocking `ON DELETE RESTRICT` FKs with `ON DELETE SET NULL` + `[Deleted User]` attribution / ownership preservation, and cascaded personal-only records per `D-025`.
2. **`0008_p1_workspace_lifecycle.sql`** (Workspace deletion lifecycle, `security_audit_events`, and durable external tombstone integration):
   - Added workspace lifecycle columns (`lifecycle_state`, `deletion_requested_at`, `grace_expires_at`, `deletion_requested_by_user_id`), write freeze enforcement during `deletion_requested` / `grace_period` / `purging` / `deleted`, `POST /api/v1/workspaces/:workspaceId/deletion` & `.../deletion/cancel`, ownership transfer endpoint (`POST /api/v1/workspaces/:workspaceId/ownership-transfer`), sole-owner guard + re-auth password account deletion (`DELETE /api/v1/me`), and member personal-data purge helpers (`packages/db/src/lifecycle.ts`).
   - Added durable `security_audit_events` (non-PII redacted `actor_label` / `actor_user_id_hash`, retained across user and workspace deletion) and reused existing `attachment_purge_queue` (`P0-12`) rather than creating a duplicate `purged_blobs_outbox`.
3. **Rollback & Pre-Migration Backup Strategy (PostgreSQL 17 Verified):**
   - Captured pre-migration `pg_dump --format=custom` backup prior to applying `0007`/`0008`, validated forward apply → `0007_rollback.sql` / `0008_rollback.sql` → forward re-apply directly against PostgreSQL 17 (`nexus_app` + `FORCE RLS`).

### 3.2 Backup, Restore, HMAC Integrity & Anti-Resurrection Procedures (Implemented & Live Verified)
- Implemented `packages/db/src/backup-restore.ts` + CLI scripts `infra/scripts/backup.mjs` (`pnpm db:backup`), `infra/scripts/restore.mjs` (`pnpm db:restore`), and `infra/scripts/ledger-init.mjs` (`pnpm db:ledger:init`), with gitignored backup artifacts (`backups/`, `*.dump`, `*.dump.meta.json`, `*.backup`):
  - `pnpm db:backup`: Executes custom-format `pg_dump -Fc -Z 6` (compressed archive; **not** encrypted at rest by `pg_dump`, relying on host OS/BitLocker volume encryption) to `0o700` `./backups/` (`0o600` POSIX permissions best-effort) + `.meta.json` sidecar storing `sha256`, `byteSize`, and a canonical HMAC-SHA256 signature (`signatureVersion: 1`, `signatureKeyId`, `hmacSha256`) signed with `NEXUS_BACKUP_HMAC_KEY` / `NEXUS_BACKUP_HMAC_KEYS_JSON` (defaulting fail-closed to `"production"` mode; `--dev-mode` / `--dev-allow-unsigned` blocked when `NODE_ENV=production`). While database dumps **do contain** `provider_credentials.encrypted_secret` AES-256-GCM ciphertext rows, plaintext provider API keys and external `NEXUS_MASTER_KEY` / `NEXUS_BACKUP_HMAC_KEY` / `NEXUS_DELETION_LEDGER_HMAC_KEY` secrets are never exported in dumps or metadata.
  - `pnpm db:restore`: Fails closed in `"production"` mode if backup `.meta.json` is missing (`BACKUP_METADATA_MISSING`), signature is missing (`BACKUP_SIGNATURE_MISSING`), backup HMAC key/key-ID is unavailable (`BACKUP_HMAC_KEY_REQUIRED` / `BACKUP_SIGNATURE_KEY_UNKNOWN`), dump+metadata were replaced (`BACKUP_SIGNATURE_INVALID`), ledger HMAC key is missing (`LEDGER_HMAC_KEY_REQUIRED`), ledger file is missing (`LEDGER_MISSING`), ledger is 0-byte truncated (`LEDGER_EMPTY_OR_TRUNCATED`), or ledger JSON/chain/HMAC is tampered — **before** creating staging DBs or running `pg_restore`. Restores into a disposable staging database (refusing live overwrite unless `--force-live` is passed, and automatically dropping failed/interrupted staging DBs), verifies cluster `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) existence, `FORCE RLS` across 16 tables, read-only catalog permissions, migrations, and reconciles `FileDeletionLedger` idempotently before exposing restored data.
- **Durable Deletion Ledger & Independent Recovery Design (`packages/security/src/deletion-ledger.ts`):**
  - Explicit operational modes (`"production"` vs `"development"`) + explicit genesis initialization (`ledger.initializeEmpty()` / `pnpm db:ledger:init`). Production restores never accept SHA-256-only entries (`"unsigned"`) and never auto-initialize a missing ledger.
  - **Deployment Recovery Architecture:** Requires three isolated failure/backup domains: (1) PG storage & `.dump`/`.meta.json` archives, (2) `NEXUS_DELETION_LEDGER_PATH` synced/backed up independently of DB dumps (e.g., off-host versioned/object-lock storage), and (3) `.env` / secrets-manager vault holding `NEXUS_MASTER_KEY`, `NEXUS_BACKUP_HMAC_KEY` / `NEXUS_BACKUP_HMAC_KEYS_JSON`, and `NEXUS_DELETION_LEDGER_HMAC_KEY`. Pre-restore operator runbook: verify ledger file + HMAC keys + cluster `nexus_app` exist before running staging `pnpm db:restore`; if ledger/key is lost, restoration stays halted (fail-closed) until recovered from independent backups or audited out-of-band. Backup HMAC rotation uses `NEXUS_BACKUP_HMAC_KEYS_JSON` + `NEXUS_ACTIVE_BACKUP_KEY_ID` across the dump retention window before retiring old keys.

### 3.3 P0-05 Refinement, Approved Retention Sweeps & API Edge Hardening (Implemented)
- **P0-05 Split HTTP & Streaming Bounds (`3b4d8e7`):** Enforced streaming-byte bounds during reads: **2 MiB** JSON completions, **4 MiB** standard model discovery, **10 MiB** explicit OpenRouter catalogue discovery override, **64 KiB** error bodies, `OllamaLocalAdapter` bounded reads + malformed JSON → normalized `invalid_response`, `Accept-Encoding: identity` default on untrusted custom `openai_compat` endpoints (+ compressed gzip handling tests), SSE max line/event size bounds, and `ProviderGateway` assistant text/tool-argument byte caps with slot/stream cleanup.
- **Approved Operational Retention (`packages/db/src/gc.ts` & `0008`):** Single-roundtrip advisory-locked PG 17 sweeper enforcing: **indefinite** workspace `audit_events` until explicit workspace purge; **durable** redacted `security_audit_events`; **7-day** retention for terminal `chat_idempotency_records` (executed per user under `FORCE RLS`, preserving active `in_progress` keys); **24-hour** max `verification` tokens; expired `provider_cooldowns`; **24-hour** unlinked orphan `message_attachments`; **24-hour** `is_temporary` conversations; **14-day** workspace deletion grace purge; and retryable `attachment_purge_queue` disk blob deletion.
- **API & Operational Security (`31d981c` & `edfb25e`):** Gated `/documentation` and `/documentation/json` strictly behind `NODE_ENV !== "production"` or authenticated `platform_admin` (`P25-Q1` fail-closed `users.platform_role` + `NEXUS_PLATFORM_ADMIN_USER_IDS` allowlist), added explicit `TRUST_PROXY` handling, account/email-keyed rate limits on `/api/v1/auth/sign-in/*`, and `X-NEXUS-CSRF: 1` + strict `Origin`/`Referer` + matching CORS guards across mutating `/api/v1/*` routes (`apps/web` API clients and Playwright API helpers updated accordingly).

---

## 4. D-024 Platform-Managed Credential Governance Specification

Strict default: **`allow_platform_credentials = false`** on every provisioned workspace (`workspace_ai_limits` + dedicated `workspace_platform_policies` table).

```mermaid
flowchart TB
  Req["Inference Request in Workspace W by User U"] --> Policy["Load workspace_platform_policies (Read-Only for Workspace!)"]
  Policy -->|"allow_platform_credentials == false"| Deny["Exclude Platform Credentials (User/Workspace Keys Only)"]
  Policy -->|"allow_platform_credentials == true"| Suspended{"Auto-Suspended or Expired?"}
  Suspended -->|"Yes"| DenyReason["Exclude & Surface Quota/Policy Notice"]
  Suspended -->|"No"| Match{"Provider/Model in Allowed Allowlist?"}
  Match -->|"No"| Deny
  Match -->|"Yes"| BudgetCheck["Check Workspace Daily/Monthly Req + Token + Spend Caps & User Daily Cap"]
  BudgetCheck -->|"Exceeded"| AutoSuspend["Mark Quota Exceeded / Auto-Suspend -> Audit Event"]
  BudgetCheck -->|"Within Caps"| Execute["Decrypt Env Platform Key Server-Side -> ProviderGateway"]
  Execute --> Attribute["Write usage_events (ownership = 'platform', workspace_id, user_id, cost)"]
```

### Mandatory Enforcement Rules
1. **Strict Admin Separation:**
   - **Platform Administrator** (configured explicitly outside workspace roles via server config / `platform_role = 'platform_admin'`): ONLY identity permitted to grant `allow_platform_credentials = true`, set spend/token/request budgets, restrict allowed providers/models (`nvidia`, `gemini`, etc.), and suspend abuse.
   - **Workspace Owner/Admin:** Cannot enable platform keys for themselves, cannot edit platform caps, and can at most toggle an enabled allocation **off** cleanly or allocate stricter sub-limits per workspace member (`can_use_platform_credentials`), **never seeing the API key**.
2. **Enforced Budgets:** Track atomic/near-real-time rolling usage against `daily_request_limit`, `monthly_request_limit`, `monthly_token_limit`, `monthly_spend_cap_usd`, and `per_user_daily_request_limit`; auto-suspend on breach and log `platform_policy.suspended` audit event.
3. **Never Default Open:** Workspace creation (`createWorkspaceWithDefaults`) and user signup must **never** auto-grant platform credentials.

---

## 5. D-025 Hybrid Account & Workspace Deletion Model & Data-Retention Matrix

### 5.1 Workspace Deletion State Machine

`Active` → `Deletion Requested` *(authorized by sole/confirmed `owner` + re-auth)* → `Grace Period` *(e.g. 14-day recovery window, API mutations frozen/read-only except Cancel Deletion)* → `Purging` *(irreversible DB cleanup + `purged_blobs_outbox` disk/object deletion)* → `Deleted` *(DB rows gone, `deletion_tombstones` non-PII marker retained through backup window)*.

### 5.2 Complete Data-Retention Matrix (Required Before Implementation)

| Data Category | Owner / Scope | On User Account Deletion | On Workspace Member Removal | On Workspace Deletion (`Deleted` State) | Retention & Audit Note |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`user`, `session`, `account`, `verification`** | Individual | Delete sessions/accounts/verifications immediately; delete or anonymize `user` record | N/A | N/A | Zero orphaned credentials/tokens |
| **Personal Credentials (`sharing_scope='personal'`)** | Individual | **Hard Delete immediately** (cascade encrypted blob + ciphertext) | **Hard Delete** member's personal creds inside that workspace | **Hard Delete** in `Purging` | Never transferred to other users |
| **Private Conversations (`conversations`, `messages`)** | Individual | **Hard Delete** + enqueue attachments to `attachment_purge_queue` | **Hard Delete** member's private threads in that workspace | **Hard Delete** + blob purge | Private data never leaked on departure |
| **Personal Attachments (`message_attachments`)** | Individual | Queue `storageKey` into `attachment_purge_queue` → remove DB & disk bytes | Queue workspace-scoped private attachments → purge | Purge all blobs asynchronously with retry | Verified zero orphan files remain |
| **Workspace-Shared Credentials (`sharing_scope='workspace'`)** | Workspace | **Preserve** if shared (`created_by_user_id` set `NULL` or transferred to remaining `owner`/`admin`) | **Preserve** cleanly | **Hard Delete** in `Purging` | Secret governance survives creator exit |
| **Shared Projects (`projects`) & Settings** | Workspace | **Transfer ownership** to co-owner/admin; if sole member, block delete until workspace deleted or transferred; if forced, pseudonymize creator (`created_by_user_id = NULL`, label `[Deleted User]`) | **Preserve** (`created_by_user_id` preserved or pseudonymized on full account delete) | **Hard Delete** in `Purging` | Prevents team data loss |
| **Workspace Ownership (`workspaces`)** | Workspace | Require **explicit ownership transfer** OR explicit workspace deletion before sole owner deletes account | N/A (`owner` cannot be casually removed without transfer) | Follow 5-stage `Grace Period` → `Purging` lifecycle | Eliminates accidental orphaned teams |
| **`usage_events`, `audit_events` & `security_audit_events`** | Workspace / Accounting | `user_id ON DELETE SET NULL` + non-PII `actor_label = '[Deleted User]'`; preserve durable `security_audit_events` | Keep immutable workspace accounting/audit rows | Workspace `audit_events` retained until workspace purge; `security_audit_events` retained across workspace purge with PII redaction | Preserves financial/security accountability without PII |

---

## 6. Priority 2 — Platform Completeness (Implemented)

Implemented in dependency-ordered commits (`ac8f4a6`, `1d4ef39`, `58b2ddc`, `95ba348`):
1. **Workspace Membership Lifecycle:** `GET /members`, `GET/POST/DELETE /invitations` (SHA-256 hashed single-use token returned once, 7-day TTL, owner-only `admin` invites, `FORCE RLS` email+tokenHash scoping), `POST /api/v1/invitations/accept` (active-workspace check + replay protection), `PATCH /members/:userId` (`owner` immutability guard, `canUsePlatformCredentials` toggle), and `DELETE /members/:userId` (`removeWorkspaceMember` purging member personal credentials & private conversations inside that workspace).
2. **Conversation Export & Per-Thread Parameters:** `GET /workspaces/:wsId/conversations/:convId/export?format=markdown|json` enforcing `createdByUserId === userId` private isolation, active-branch traversal, and sanitized `Content-Disposition`, plus `conversations.default_parameters` persistence and `"MD"` / `"JSON"` UI exports.
3. **Platform-Managed Credential Execution (`D-024`):** `workspace_platform_policies` DB trigger (`enforce_workspace_platform_policy_guard` blocking `42501` unless `app.platform_admin_write` or `app.platform_quota_suspend`), fail-closed `assertPlatformAdminAndAudit` (`GET /api/v1/platform/admin/workspaces`, `PUT .../platform-policy`, `POST .../unsuspend`), workspace admin `PATCH .../platform-policy` (`workspaceOptOut` only), server-side gateway quota & allowlist enforcement with advisory-locked auto-suspension (`429 PLATFORM_QUOTA_EXCEEDED`), zero key exposure, and `usage_events.credential_ownership = 'platform'` attribution.
4. **OpenRouter Pricing & UI Completeness:** `normalizeOpenRouterPricing` (`prompt`/`completion` USD/token → verified per-1M rates or `verifiedFree`, `null` on missing/negative), ordered fallback-chain editor in `ProvidersAndModelsPanel`, delete confirmations on credentials & conversations, persisted `sidebarCollapsed`, and stale Phase 2 copy cleanup across Home, `AppShell`, and Settings.

---

## 7. Verification, Regression & Independent Acceptance Criteria

| Priority Group | Independent Acceptance Gate |
| :--- | :--- |
| **P0 Security & Correctness** | 12/12 P0 regression tests pass under `nexus_app` + `FORCE RLS`; Playwright confirms zero `viewer` errors, zero DNS pre-auth lookups, zero `undici.Agent` handle leaks, zero `NaN` comparator outcomes. |
| **P1 Data Lifecycle & Ops** | Live `pnpm db:backup` / `pnpm db:restore` verified on PG 17 (`FORCE RLS`, anti-resurrection zero resurrected users/workspaces); durable `FileDeletionLedger` + `0007`/`0008` forward+rollback verified; retention sweeper, sole-owner guard, `D-025` deletion, `/documentation` gate, `TRUST_PROXY`, account auth rate limits, and `X-NEXUS-CSRF`/Origin checks passing. |
| **P2 Completeness** | PG 17 API/DB/Gateway suites (`89/89` Vitest) and two-user Playwright E2E (`priority2.spec.ts` desktop + mobile) verify invitation -> email-match RLS -> role update -> member personal purge -> conversation Markdown/JSON export -> `allow_platform_credentials = false` default -> platform-admin enablement + quota auto-suspension + `workspaceOptOut` with zero secret leakage. |

---

## 8. Decision Status (Approved Conditions for Priority 1 & Priority 2)

1. **P25-Q1 — Platform Administrator Designation (`D-024`): APPROVED WITH CONDITIONS.** Combination of DB `platform_role` + server-side `NEXUS_PLATFORM_ADMIN_USER_IDS` allowlist (verified-email bootstrap only; fail closed when empty; never grantable via ordinary workspace APIs).
2. **P25-Q2 — Workspace Deletion Grace Period & Temp Chat TTL (`D-025` / `P0-12`): APPROVED.** Default **`14 days`** workspace deletion recovery grace period; default **`24 hours`** inactivity expiration for `is_temporary = true` conversations + immediate `"End Session"` revocation (shipped in `P0-12` / `a761fd1`).
3. **P25-Q3 — Async Purge Execution Timing: APPROVED WITH CONDITIONS.** Lightweight concurrency-safe periodic sweeper inside `@nexus/api` + `pnpm db:gc` CLI using PostgreSQL advisory locks (`0x4e580004, 1`), bounded batches, and retryable queue shipped in `P0-12` for attachment/temp cleanup, ready to generalize to `D-025` workspace purge in P1 and `apps/worker` in Phase 3.
