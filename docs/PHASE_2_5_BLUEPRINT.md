# NEXUS Phase 2.5 — Foundation Hardening & Multi-User Remediation Blueprint

> **Status:** **Priority 0 Complete & Verified** · Priority 1 & Priority 2 Pending Authorization (`D-023`–`D-026`, `P25-Q1`–`P25-Q3`)  
> **Code Baseline Preserved:** `fa69cc8` / Docs Baseline `e0b254d`  
> **P0 Delivery Commits:** `03c41ad`, `98ac45f`, `bac1ab1`, `0410288`, `ace5352`, `dc3dcc9`, `a761fd1`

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

Remaining Priority 1 schema work (pending Priority 1 authorization) will extend into `0007+`:
1. **`0007_p1_hardening.sql`** (Unify remaining indexes, `CHECK` constraints, and `D-025` user deletion FKs):
   - Tighten `workspace_models`, `workspace_model_capability_evidence`, `provider_cooldowns`, `model_route_fallbacks` RLS policies cleanly using parent `provider_credentials` ownership (`sharing_scope = 'workspace' OR created_by_user_id = current_user_id`).
   - Add missing composite indexes:
     - `usage_events(workspace_id, user_id, created_at)`
     - `provider_cooldowns(workspace_id, cooldown_until)`
     - `messages(workspace_id, conversation_id, created_at)`
     - `workspace_models(workspace_id, provider_key)`
     - `active_stream_slots(workspace_id, user_id, conversation_id, expires_at)`
     - `message_attachments(workspace_id, message_id)`
   - Add `SQL CHECK` constraints for enum-like domains (`role`, `status`, `availability_state`, `router_mode`, `visibility`) and non-negative numeric bounds (`byte_size > 0`, `latency_ms >= 0`, `requests_per_* > 0`).
   - Add `conversations.temporary_expires_at` (`timestamptz`) and partial index for cleanup.
   - Replace the 6 blocking `ON DELETE RESTRICT` user FKs carefully per **`D-025` Hybrid Ownership Model** (see Section 5 below).
2. **`0008_p1_workspace_lifecycle.sql`**:
   - Add workspace deletion state columns (`lifecycle_state`, `deletion_requested_at`, `grace_expires_at`, `deletion_requested_by_user_id`) + `deleted_user_tombstones` / pseudonymization support + `purged_blobs_outbox` (transactional outbox guaranteeing disk/object cleanup even across crashes).
3. **Rollback Strategy (PostgreSQL 17):**
   - Every forward migration includes an accompanying documented downgrade script (`packages/db/drizzle/rollback/0007_rollback.sql`, `0008_rollback.sql`) tested inside a disposable PG 17 database, plus mandatory **pre-migration `pg_dump --format=custom`** snapshot before running `db:migrate` on any persistent volume.

### 3.2 Backup & Restore Procedures (Tested Deliverable — Not Docs-Only)
- Create `infra/scripts/backup.mjs` & `infra/scripts/restore.mjs` (or package scripts `db:backup`, `db:restore`, `db:verify-backup`):
  - `db:backup`: Runs `docker exec nexus-postgres pg_dump -Fc` to `./backups/` (gitignored!) + captures key-ring version metadata reminder (**never dumping `.env` keys inside SQL dumps**).
  - `db:restore`: Restores into a **verification staging database** (never overwriting live `nexus` DB by default unless `--force-target` specified), verifies `nexus_app` role grants, `FORCE ROW LEVEL SECURITY`, row counts, and verifies **deleted/purged workspace tombstones stay absent** (`D-025` anti-resurrection check).
- **Backup Retention & Tombstone Rule (`D-025`):** Maintain a lightweight non-PII `deletion_tombstones (entity_type, entity_id_hash, deleted_at)` registry or automated backup-window policy (`backups expire <= 30 days`) + post-restore replay scrubber if an older backup is restored for disaster recovery so explicitly deleted accounts/workspaces do not silently reappear.

### 3.3 Other Priority 1 Deliverables
- **Orphan & Expired Record Sweeper:** Lightweight scheduled sweep (on startup + manual/CLI trigger + future Phase 3 `apps/worker` `pg-boss` cron — **avoiding an extra daemon until Phase 3** unless `pg-boss` runs in-process/CLI cleanly!) purging: expired `is_temporary` conversations, unlinked `message_attachments` (`message_id IS NULL` & `age > 24h`) via `purged_blobs_outbox`, expired `provider_cooldowns`, expired `verification` tokens, and expired `chat_idempotency_records`.
- **Audit Retention & Privacy Redaction:** Add configurable `audit_events` index/pruning policy and exclude PII fields (`email`, raw prompt text) from metadata.
- **API Documentation & Edge Hardening:** Gate `/documentation` Swagger UI strictly behind `NODE_ENV !== "production"` OR platform-operator session auth; add `trustProxy` opt-in env config + account/email keying on `/auth/sign-in` rate limiters + `Origin`/CSRF custom-header check (`X-NEXUS-CSRF` / `Origin` strict match) on mutating `/api/v1/*` routes.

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
| **Private Conversations (`conversations`, `messages`)** | Individual | **Hard Delete** + enqueue attachments to `purged_blobs_outbox` | **Hard Delete** member's private threads in that workspace | **Hard Delete** + blob purge | Private data never leaked on departure |
| **Personal Attachments (`message_attachments`)** | Individual | Queue `storageKey` into `purged_blobs_outbox` → remove DB & disk bytes | Queue workspace-scoped private attachments → purge | Purge all blobs asynchronously with retry | Verified zero orphan files remain |
| **Workspace-Shared Credentials (`sharing_scope='workspace'`)** | Workspace | **Preserve** if shared (`created_by_user_id` set `NULL` or transferred to remaining `owner`/`admin`) | **Preserve** cleanly | **Hard Delete** in `Purging` | Secret governance survives creator exit |
| **Shared Projects (`projects`) & Settings** | Workspace | **Transfer ownership** to co-owner/admin; if sole member, block delete until workspace deleted or transferred; if forced, pseudonymize creator (`created_by_user_id = NULL`, label `[Deleted User]`) | **Preserve** (`created_by_user_id` preserved or pseudonymized on full account delete) | **Hard Delete** in `Purging` | Prevents team data loss |
| **Workspace Ownership (`workspaces`)** | Workspace | Require **explicit ownership transfer** OR explicit workspace deletion before sole owner deletes account | N/A (`owner` cannot be casually removed without transfer) | Follow 5-stage `Grace Period` → `Purging` lifecycle | Eliminates accidental orphaned teams |
| **`usage_events` & `audit_events`** | Workspace / Accounting | `user_id ON DELETE SET NULL` + store non-PII `actor_label = '[Deleted User]'`; keep aggregate token/cost & security trail | Keep immutable workspace accounting/audit rows | Purge all PII payloads; expire workspace audit/usage with workspace purge (or retain redacted platform billing summary if platform creds used) | Preserves financial/security accountability without PII |

---

## 6. Priority 2 — Platform Completeness

Only begins cleanly after Priority 0 is verified (and P1 schema foundations align):
1. **Workspace Membership Lifecycle:** `GET /members`, `POST /invitations` (hashed single-use token, TTL, role assignment), `POST /invitations/:token/accept`, `PATCH /members/:userId` (role updates, `owner` transfer guard), `DELETE /members/:userId` (triggering private credential & private thread cleanup inside that workspace).
2. **Conversation Export:** `GET /workspaces/:wsId/conversations/:convId/export?format=markdown|json` respecting private ownership (`createdByUserId === userId`) and active branch traversal, plus `"Export Markdown"` & `"Export JSON"` UI actions.
3. **Platform-Managed Credential Execution (`D-024`):** Wire `NEXUS_PLATFORM_*` key resolution inside `ProviderGateway` gated strictly by `workspace_platform_policies.allow_platform_credentials` + budgets + auto-suspension + admin policy UI (platform-admin route/drawer).
4. **Provider Pricing & Route UI Completeness:** Fix OpenRouter pricing key mapping (`prompt`/`completion` -> verified tariff rates in `model-registry`), add fallback-chain selector UI in `ProvidersAndModelsPanel` (fixing the `fallbackModelIds: []` overwrite bug), add delete confirmation dialogs, persist `sidebarCollapsed` + per-thread parameters cleanly, and clean stale "Phase 2 pending" dashboard/settings copy.

---

## 7. Verification, Regression & Independent Acceptance Criteria

| Priority Group | Independent Acceptance Gate |
| :--- | :--- |
| **P0 Security & Correctness** | 12/12 new P0 regression tests fail prior to patch and pass after under `nexus_app` + `FORCE RLS`; `git grep`/Playwright confirm zero `viewer` errors, zero DNS pre-auth lookups, zero `undici.Agent` handle leaks, zero `NaN` comparator outcomes. |
| **P1 Data Lifecycle & Ops** | Live backup/restore dry-run passes against a staging PG 17 database including anti-resurrection tombstone check; temp-chat TTL + orphan blob purge leave zero disk residue; sole-owner transfer + member removal + hybrid deletion tests pass; `EXPLAIN` verifies indexed queries; `/documentation` blocked unauthenticated in prod config. |
| **P2 Completeness** | Two-user Playwright/API workflow verifies invitation → member role → private vs shared isolation → `allow_platform_credentials = false` denial → platform-admin opt-in enablement + quota auto-suspension → conversation Markdown/JSON export. |

---

## 8. Decision Status (Approved Conditions for Priority 1 & Priority 2)

1. **P25-Q1 — Platform Administrator Designation (`D-024`): APPROVED WITH CONDITIONS.** Combination of DB `platform_role` + server-side `NEXUS_PLATFORM_ADMIN_USER_IDS` allowlist (verified-email bootstrap only; fail closed when empty; never grantable via ordinary workspace APIs).
2. **P25-Q2 — Workspace Deletion Grace Period & Temp Chat TTL (`D-025` / `P0-12`): APPROVED.** Default **`14 days`** workspace deletion recovery grace period; default **`24 hours`** inactivity expiration for `is_temporary = true` conversations + immediate `"End Session"` revocation (shipped in `P0-12` / `a761fd1`).
3. **P25-Q3 — Async Purge Execution Timing: APPROVED WITH CONDITIONS.** Lightweight concurrency-safe periodic sweeper inside `@nexus/api` + `pnpm db:gc` CLI using PostgreSQL advisory locks (`0x4e580004, 1`), bounded batches, and retryable queue shipped in `P0-12` for attachment/temp cleanup, ready to generalize to `D-025` workspace purge in P1 and `apps/worker` in Phase 3.
