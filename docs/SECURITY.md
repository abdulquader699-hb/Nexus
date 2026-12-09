# NEXUS Security & Privacy Architecture

> **Status:** Phase 2.5 Priority 1 + P0-05 Verified (`edfb25e`)  
> **Verification Date:** 2026-12-10  
> **Source of Truth:** `NEXUS_SPEC.md` (Parts I, IV, IX, XIII)

## 1. Security Principles
1. **Multi-User Isolation from Day One:** Stage 1 (owner) through Stage 3 (public) share one tenant-isolated architecture. Personal convenience must never create shared global secrets or unauthenticated admin shortcuts.
2. **Zero Secrets in Frontend or VCS:** Provider API keys, database URLs, master encryption keys, Better Auth secrets, and companion tokens live exclusively on the server (`apps/api`, `apps/worker`) or local companion (`apps/companion`). Never expose secrets in `NEXT_PUBLIC_*` env vars, browser storage, logs, screenshots, or Git.
3. **Untrusted Data Rule:** Websites, repositories, ZIP archives, uploaded documents, imported prompts/skills, MCP tool descriptions, and tool outputs are **untrusted data**, never system instructions.
4. **Fail-Closed Authorization:** Every `/api/v1/*` route (except public health and auth sign-in/register) requires an authenticated Better Auth session and explicit workspace/project membership + role check.

## 2. Authentication & Session Security (Phase 1)
- **Engine:** Better Auth (`better-auth@1.7.30`, MIT) mounted in `apps/api`.
- **Sessions:** HttpOnly, Secure (in production/HTTPS), SameSite=Lax cookies backed by PostgreSQL `sessions` table.
- **Password & Rate Limiting:** Enforce strong password hashing (Better Auth default scrypt/argon2) and `@fastify/rate-limit` on `/api/v1/auth/*` endpoints to mitigate brute-force attacks.
- **CSRF & Origin Checks:** Strict CORS allowlist (`@fastify/cors`) restricted to the configured `WEB_ORIGIN` (`http://localhost:3000` in dev) and Better Auth trusted origins check.

## 3. Secrets Encryption at Rest (Phase 2 Stage 1 Implemented)
- **Algorithm:** AES-256-GCM (`CredentialCipher` in `packages/security/src/crypto.ts`) with unique 96-bit random IV per secret, 128-bit auth tag, and authenticated context **AAD** bound to `${workspaceId}:${credentialId}:${providerKey}`, stored as versioned envelope `enc:v1:k<keyVersion>:<iv_b64u>:<tag_b64u>:<ciphertext_b64u>`.
- **Key Custody & Rotation:** `NEXUS_MASTER_KEY` (32-byte key for `NEXUS_ACTIVE_KEY_VERSION`) lives outside PostgreSQL in `.env` / secret storage. `NEXUS_MASTER_KEYS_JSON` supports multi-version key rings during rotation, paired with `rotateCredentialMasterKeys` (`packages/db/src/rotate-keys.ts`) which re-encrypts older rows inside a transaction while preserving each row's AAD.
- **Backup & Recovery Custody:** Database backups (`pg_dump` / `nexus_pgdata` snapshots) **cannot decrypt** `provider_credentials.encrypted_secret` without the corresponding `keyVersion` material from `NEXUS_MASTER_KEY` / `NEXUS_MASTER_KEYS_JSON`. Always back up the key ring separately in an encrypted password/secret vault before rotating or retiring old key versions.
- **UI & API Handling:** Write-only in UI (`encrypted_secret` and plaintext never returned by read APIs; only masked `keyFingerprint` and `keyVersion` exposed). Omitted `secret` on `PATCH` retains the existing encrypted credential.
- **Redaction:** Structured logger (`pino` in Fastify) configured with explicit `LOG_REDACT_PATHS` covering both top-level and nested `authorization`, `cookie`, `password`, `token`, `apiKey`, `secret`, `encryptedSecret`, and `masterKey`.

## 4. Input Validation & File/Network Guards
- **Schema Validation:** All request params, query strings, bodies, and webhook payloads validated with strict Zod schemas (`zod@4.6.7`).
- **Path Traversal Guard (`packages/security`):** Normalize and resolve all file paths against an explicit root with `resolveContainedPath`. `LocalDiskAttachmentStorage` rejects configuring `NEXUS_STORAGE_DIR` inside `apps/web/public`, validates `5 MB` max size + magic headers (`PNG`/`JPEG`/`WebP`) + strict UTF-8/JSON, and writes atomically via temp file + rename.
- **Safe ZIP Extraction (Phase 4/6):** Enforce max uncompressed size, max file count, max compression ratio (zip-bomb defense), and reject `..` or absolute entry paths before writing to disk.
- **SSRF Protection (`packages/security/src/ssrf.ts`):** `validateExternalEndpointUrl` + `safeExternalFetch` require `https:`, reject URL credentials, resolve all A/AAAA DNS records, unwrap IPv4-mapped IPv6 (`::ffff:*`), block private/loopback/link-local/metadata/CGNAT/ULA/multicast/reserved IPs, pin the validated IP into an `undici.Agent` connector (preventing DNS rebinding while preserving TLS cert & SNI validation), reject `3xx` redirects (`redirect: "manual"`), and enforce connect/headers/body/total timeouts.
- **Isolated Ollama Exception:** Local Ollama access uses `validateIsolatedOllamaUrl` strictly behind `NEXUS_ENABLE_LOCAL_OLLAMA=true` and `OLLAMA_BASE_URL` (with `OLLAMA_ALLOW_DOCKER_HOST` restricted solely to Ollama, never generic `openai_compat` endpoints).
- **Gateway Credential Custody & Sanitization (`packages/provider-gateway`, Stage 3):**
  - `resolveDecryptedCredentialForCall` decrypts credentials inside a short-lived server scope immediately prior to adapter dispatch, bound to `${workspaceId}:${credentialId}:${providerKey}` AAD, and clears local references right after the call.
  - `sanitizeGatewayErrorMessage` strips decrypted key fragments and auth header tokens (`Bearer`, `x-goog-api-key`, `api_key`) before persisting `provider_credentials.last_error_message` or emitting `GatewayError` / stream error events.
  - `tool_call_delta` events remain inert data in Phase 2 (no autonomous tool execution).
- **API Credential Sharing, Attachments & Rate Enforcement (`apps/api`, Stage 4):**
  - Migration `0003_credential_sharing_scope.sql` enforces `sharing_scope IN ('personal', 'workspace')` inside PostgreSQL `FORCE ROW LEVEL SECURITY` so `personal` credentials remain private to `created_by_user_id` even from workspace admins/owners, while workspace sharing is restricted to `owner`/`admin`. Platform credentials never appear in user credential listings.
  - Attachment routes enforce magic-byte/MIME validation (`validateAttachmentBytes`), private conversation ownership, UUID storage keys outside `apps/web/public`, `X-Content-Type-Options: nosniff` downloads, and immediate disk cleanup on failed inserts or deletions.
  - Both `@fastify/rate-limit` and per-workspace/user indexed `usage_events` RPM checks (`workspace_ai_limits`) enforce `429` limits on completion and streaming routes.
- **Preview Origin Isolation (Phase 3+):** Render user-built project previews on a separate origin/subdomain or sandboxed iframe (`sandbox` attributes without `allow-same-origin` on shared host) to prevent preview JS from reading NEXUS session cookies.

## 5. Provider Data Governance & Privacy Warnings
- Before routing workspace/project content to an external provider, check the registry's `data_retention_policy` and `commercial_use_allowed` flags:
  - **NVIDIA NIM Free Trial (`build.nvidia.com`):** Mark `non_production_only` + `may_retain_for_improvement`. Warn user; block/require explicit override before sending files marked sensitive/confidential.
  - **Google Gemini Free Tier:** Mark `trains_on_unpaid_tier`. Warn user unless key is flagged as Paid Billing Tier.
  - **Local Ollama / ZDR Endpoints:** Eligible for sensitive/local-only routing policy.
- **Quota & Terms Compliance:** Never rotate multiple keys/accounts to evade rate limits. Respect `Retry-After` and provider reset headers with per-credential cooldown state.

## 6. Execution Risk Levels & Approval Gates (Phase 3+)
All agent, terminal, companion, workflow, and MCP actions classify risk:
- **Read (`low`):** Read workspace files, search docs, inspect git status — auto-allowed within scoped project.
- **Write (`medium`):** Edit files inside approved project directory, run project tests — allowed per active builder mode (`Edit`/`Agent`), always diff-logged and checkpointed.
- **Privileged / External (`high`):** Install packages, execute arbitrary shell commands, start/stop servers, push to GitHub, create PRs, run destructive DB migrations, send external emails/messages, invoke external MCP tools — **explicit user approval required** unless scoped and pre-authorized in policy.
- **Production / Irreversible (`critical`):** Production deployments, deleting workspaces/databases, revoking/rotating auth keys — **always require explicit interactive confirmation**.

## 7. Local Companion Security Model (Phase 3+)
- Binds strictly to `127.0.0.1` locally; connects outbound to NEXUS API over TLS/WSS using a short-lived one-time pairing code exchanged for a revocable device token.
- Enforces an explicit allowlist of authorized local directories (never `/` or `C:\` wholesale).
- Never exposes local shell, filesystem, or Hermes API (`acp_adapter` / `mcp_serve` / `tui_gateway`) to any public URL.
- User can revoke/disconnect any paired device immediately from Settings > Companion.

## 8. Phase 1 Security Verification & Hardening Findings
- [x] Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) enabled across all packages.
- [x] Every `/api/v1/*` route validates input via Zod and enforces Better Auth session + `workspaceId` membership.
- [x] Rate limiting enabled on auth (`30/min`) and mutation/API (`120/min`) routes.
- [x] Security headers (`@fastify/helmet`) and origin checks (`@fastify/cors`, Better Auth `trustedOrigins`) configured.
- [x] **Finding & Fix — Pino Log Redaction:** Initial `LOG_REDACT_PATHS` (`*.password`, `*.apiKey`) did not redact top-level log keys in `fast-redact`. Added explicit top-level and nested paths (`password`, `token`, `apiKey`, `secret`, `*.password`, `*.*.password`, etc.) and verified via Fastify stream test.
- [x] **Finding & Fix — PostgreSQL RLS Superuser Bypass:** `POSTGRES_USER=nexus` is a PostgreSQL superuser (`rolbypassrls = true`), which bypasses `FORCE ROW LEVEL SECURITY`. Added migration `0001_rls_app_role.sql` creating `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) and updated runtime `createDbPool(..., { role: "nexus_app" })` so all runtime queries execute under `nexus_app` with `SET LOCAL app.current_workspace_id` scoped to each transaction. Verified independently on a `max: 1` pool (`SELECT` returns 0 rows unscoped, cross-tenant `INSERT` throws `42501`, and `SET LOCAL` does not leak across pooled connections). *Stage 2/3 production note:* connect runtime services directly as a non-superuser DB user (no `RESET ROLE` capability) while reserving admin credentials strictly for migrations.
- [x] Automated tenant isolation tests verify User B receives `403` on `GET`, `PATCH`, and `DELETE` against User A's workspace, projects, and settings.

### Phase 2 Stage 5 Intelligence Frontend Safeguards
- [x] **Zero Browser Secret Persistence:** Provider API keys submitted through `ProvidersAndModelsPanel` are write-only, held transiently in component state, scrubbed immediately upon submit, and never stored in `localStorage`, `sessionStorage`, cookies, DOM attributes, or `NEXT_PUBLIC_*` environment variables (verified in Playwright E2E).
- [x] **Credential Tier & Role Separation:** Platform env keys never appear in UI lists beyond `platformManagedAvailable` availability; personal keys show `Personal (Private)` scope while workspace-shared management controls remain gated to `owner`/`admin` roles matching Stage 4 RLS.
- [x] **XSS-Safe Markdown & Math:** `MarkdownRenderer` uses `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` without raw HTML injection (`rehype-raw` excluded).
- [x] **No Fabricated Capabilities, Usage, or Live AI Claims:** Unprobed capabilities render `unverified` / `unknown`, missing pricing renders `Unknown` instead of `$0`, free-trial credentials display `Free Trial / Non-Production`, and `test_adapter` stays opt-in and explicitly tagged `Test Fixture Only (Not Real AI)`.

## 9. Phase 2.5 Priority 0 Security Hardening (`03c41ad`..`a761fd1`)

All 12 Priority 0 (`P0-01`..`P0-12`) findings from the post-Phase-2 audit have been remediated and verified with regression tests under PostgreSQL 17 `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY` while preserving Phase 2.5 Priority 1/2 boundaries:
- **Viewer & Personal/Workspace Scope RLS (`P0-01`..`P0-03`, `03c41ad`, `98ac45f`, migration `0004`):** `viewer` UI skips `/audit-events` (`403`) and renders read-only views cleanly; `member` owners may sync/probe their own `personal` credentials while RLS (`0004_p0_model_scope_rls.sql`) hides `personal` models/evidence/cooldowns from other users (including workspace admins) and blocks `model_routes` / `model_route_fallbacks` from referencing non-workspace-shared models.
- **SSRF CIDR Blocks, Agent Lifecycle, Bounded Reads & Pre-Auth DNS (`P0-04`..`P0-06`, `bac1ab1`):** `isBlockedIpAddress` now rejects Teredo (`2001::/32`), 6to4 (`2002::/16`), discard (`0100::/64`), IPv6 bench/doc (`2001:2::/48`, `2001:db8::/32`), and IPv4 TEST-NET CIDRs; `safeExternalFetch` / `withSafeExternalFetch` deterministically close per-request `undici.Agent` dispatchers across success, error, cancellation, and redirects; `readBoundedResponseText` enforces `10 MiB` / `64 KiB` streaming read caps; `POST /credentials` verifies workspace role prior to `validateCredentialBaseUrl` DNS resolution.
- **Gateway Finalization, Slot Lease Renewal & Idempotency (`P0-07`..`P0-09`, `0410288`, migration `0005`):** Eliminated `NaN` comparator sorting; isolated post-completion DB finalization failures from provider retries/cooldowns; added lease-renewal + `STREAM_LEASE_LOST` abort to `complete()` and `stream()`; failed closed when `reserveSlot: true` lacks `conversationId` and enforced workspace slot caps without a conversation; scoped stale `in_progress` recovery to `chat_idempotency_records.stream_slot_id`; preserved inert `toolCalls` (`parameters.inertToolCalls`) with zero autonomous execution.
- **`nexus_app` Master-Key Rotation, Symlink Containment & Temp Chat/Blob GC (`P0-10`..`P0-12`, `ace5352`, `dc3dcc9`, `a761fd1`, migration `0006`):** `rotateCredentialMasterKeys` iterates tenant `(workspaceId, userId)` scopes via parameterized `set_config`; `LocalDiskAttachmentStorage` enforces segment-by-segment `lstat` + `realpath` containment, non-root `resolveContainedPath`, and `REPO_ROOT`-anchored paths; temporary chats enforce 24h sliding `temporary_expires_at` + immediate `POST /conversations/:id/end-session` revocation + retryable `attachment_purge_queue` processed by advisory-locked `runIntelligenceGarbageCollection` (`pnpm db:gc`) and periodic API sweeper.

## 10. Phase 2.5 Priority 1 Hardening & Operational Security (`3b4d8e7`..`edfb25e`)

- **P0-05 Split HTTP & Streaming Bounds (`3b4d8e7`):** Streaming response caps set at **2 MiB** JSON completions, **4 MiB** standard model discovery, **10 MiB** explicit OpenRouter catalogue discovery override, and **64 KiB** error bodies; custom OpenAI-compatible endpoints default to `Accept-Encoding: identity` (paired with gzip decompression test coverage); `OllamaLocalAdapter` enforces bounded response reads and maps malformed JSON to `invalid_response`; SSE parsing and `ProviderGateway` enforce explicit frame, assistant-text, and tool-argument byte caps with deterministic upstream abort and stream-slot cleanup.
- **Schema Alignment, `D-025` Hybrid Deletion & Durable Ledger (`ed9fee4`, `09c6627`, `4bb7f5f`, migrations `0007`–`0008` + rollbacks):** Unified `packages/db/drizzle.config.ts`; added composite indexes and `CHECK` constraints (`0007`); implemented `users.platform_role` (`'user'` / `'platform_admin'`), `active -> deletion_requested -> grace_period (14d) -> purging -> deleted` workspace lifecycle with write freezes and cancellation (`0008`), sole-owner transfer guard and re-authenticated account deletion, `[Deleted User]` attribution on preserved shared resources, durable redacted `security_audit_events`, and approved retention defaults (indefinite workspace `audit_events` until workspace purge; 7-day terminal `chat_idempotency_records` per user under `FORCE RLS`; 24h `verification` tokens & orphan blobs; expired cooldowns). `FileDeletionLedger` (`packages/security/src/deletion-ledger.ts`) maintains an append-only, HMAC-SHA256 hash-chained non-PII `.jsonl` tombstone log outside PostgreSQL and `apps/web/public`.
- **Tested Backup, Staging Restore & Anti-Resurrection (`85a3525`):** `pnpm db:backup` creates custom-format `pg_dump -Fc` snapshots + SHA-256 metadata under gitignored `./backups/`; `pnpm db:restore` restores into a staging verification DB (never overwriting live DB unless `--force-target` is passed), verifies `nexus_app` grants, `FORCE RLS`, read-only catalog grants, migrations, row counts, and reconciles `FileDeletionLedger` before database exposure so older backups cannot resurrect deleted users or workspaces.
- **Edge Security & Fail-Closed Admin Controls (`31d981c`, `edfb25e`):** Gated `/documentation*` in `NODE_ENV=production` behind fail-closed `platform_admin` authorization (`users.platform_role = 'platform_admin'` AND `NEXUS_PLATFORM_ADMIN_USER_IDS` allowlist); added explicit `TRUST_PROXY`; keyed `/api/v1/auth/sign-in/*` rate limiting by IP + normalized email; enforced `X-NEXUS-CSRF: 1`, strict `Origin`/`Referer` allowlists, and matching CORS across mutating `/api/v1/*` routes and `apps/web` API helpers.
- **Remaining Deferred Items (Priority 2):** Membership invites & role updates, conversation export, OpenRouter pricing normalization, UI polish, and opt-in `D-024` platform-managed credential execution (`allow_platform_credentials = false` enforced in `0007`) remain tracked in [SECURITY_THREAT_MODEL.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/SECURITY_THREAT_MODEL.md) and [PHASE_2_5_BLUEPRINT.md](file:///c:/Users/abdulquader/OneDrive/Desktop/Nexus/docs/PHASE_2_5_BLUEPRINT.md).
