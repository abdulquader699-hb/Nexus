# NEXUS Security & Privacy Architecture

> **Status:** Phase 0 Baseline  
> **Verification Date:** 2026-12-09  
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

## 3. Secrets Encryption at Rest (Phase 2+)
- **Algorithm:** AES-256-GCM authenticated encryption with unique 96-bit random IV per secret and 128-bit auth tag, stored as versioned ciphertext (`v1:<iv>:<tag>:<ciphertext>`).
- **Key Custody:** `NEXUS_MASTER_KEY` (32-byte base64/hex) stored outside PostgreSQL in environment/secret manager. Support key-version tagging for future rotation.
- **UI Handling:** Write-only in UI (never returned in GET responses; only masked suffix/nickname and verification metadata returned).
- **Redaction:** Structured logger (`pino` in Fastify) configured with explicit redaction paths (`req.headers.authorization`, `req.headers.cookie`, `*.apiKey`, `*.token`, `*.secret`, `*.password`).

## 4. Input Validation & File/Network Guards
- **Schema Validation:** All request params, query strings, bodies, and webhook payloads validated with strict Zod schemas (`zod@^4.6.7`).
- **Path Traversal Guard (`packages/security`):** Normalize and resolve all file paths against an explicit workspace/project root with realpath verification (`path.resolve` + prefix check + symlink escape denial).
- **Safe ZIP Extraction (Phase 4/6):** Enforce max uncompressed size, max file count, max compression ratio (zip-bomb defense), and reject `..` or absolute entry paths before writing to disk.
- **SSRF Protection (Phase 2/6/9):** Block outbound user-triggered HTTP/webhook/research fetches to private/loopback/link-local IP ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`) after DNS resolution unless explicitly allowlisted for local companion/Ollama/Hermes adapters.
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
