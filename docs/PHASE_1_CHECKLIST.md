# Phase 1 Task & Acceptance Checklist

> **Phase 1 Goal:** Design tokens, core component system, minimal honest landing page, Global Application Shell, Better Auth multi-user authentication, and PostgreSQL + Drizzle ORM + pgvector database foundation with strict tenant isolation.

## Pre-Implementation Prerequisites
- [x] User approved Phase 0 documents and decisions (`D-001` `typescript@6.0.3`, `D-002` Option A Docker+WSL2 `pgvector/pgvector:pg17`, `D-008` `pnpm@12.26.0`).
- [x] `pnpm@12.26.0` enabled via Corepack.
- [ ] **Manual Host Prerequisite Pending:** Install/enable WSL2 + Docker Desktop on Windows 11, copy `.env.example` to `.env` with a generated `BETTER_AUTH_SECRET`, and run `pnpm db:up` + `pnpm db:migrate`.

## Implementation Tasks

### 1. Monorepo & Tooling Scaffold
- [x] Initialized Git repository (`git init`) and `.gitignore`.
- [x] Created `pnpm-workspace.yaml`, root `package.json` (`packageManager: "pnpm@12.26.0"`), `pnpm-lock.yaml`, `tsconfig.base.json`, `eslint.config.mjs`, and `vitest.config.mts`.
- [x] Scaffolded `infra/docker-compose.yml` (`pgvector/pgvector:pg17`, `mem_limit: 512m`, persistent `nexus_pgdata` volume) and `infra/scripts/db.mjs` (`db:up`, `db:down`, `db:health`).

### 2. Design Tokens & Core UI (`packages/design-tokens`, `packages/ui`)
- [x] Implemented dark & light colour tokens from `NEXUS_SPEC.md` §38 and verified all text/background/accent pairs pass WCAG AA in Vitest (`8/8` tests pass).
- [x] Configured typography (`@fontsource/space-grotesk`, `geist`), 4 px spacing grid, radii (`6, 10, 16`), and motion tokens (`120/200/320/600 ms`, `prefers-reduced-motion`).
- [x] Built accessible `Button`, `Input`, `Card`, `Badge`, and `TheThread` components.

### 3. Database & Security (`packages/db`, `packages/security`, `packages/shared-types`)
- [x] Defined Drizzle schema & `packages/db/drizzle/0000_initial.sql` (Better Auth tables + `workspaces`, `workspace_members`, `workspace_settings`, `projects`, `audit_events`, `pgvector` extension, and PostgreSQL RLS policies with `FORCE ROW LEVEL SECURITY`).
- [x] Implemented `packages/shared-types` Zod v4 schemas (`3/3` tests pass) and `packages/security` log redaction, path traversal guard, and role hierarchy (`3/3` tests pass).

### 4. Backend API (`apps/api`)
- [x] Configured Fastify 5 with `fastify-type-provider-zod`, `@fastify/swagger` + `@fastify/swagger-ui`, `@fastify/cors`, `@fastify/rate-limit`, `@fastify/helmet`, and redacted Pino logging.
- [x] Mounted Better Auth (`/api/v1/auth/*`) with automatic personal workspace provisioning hook.
- [x] Implemented `/api/v1/health`, `/api/v1/me`, `/api/v1/workspaces`, `/api/v1/workspaces/:id/projects`, `/api/v1/workspaces/:id/settings`, `/api/v1/workspaces/:id/audit-events`.
- [x] Verified OpenAPI spec, fail-closed `401`, and Zod `400` contract tests (`3/3` pass).
- [ ] **Pending Live DB Execution:** Run `apps/api/src/app.test.ts` live PostgreSQL + Better Auth + cross-tenant `403` isolation tests once Docker Desktop + PostgreSQL is started (`2` tests currently skipped when DB unreachable).

### 5. Web Application (`apps/web`)
- [x] Built honest responsive landing page (`/`), `/login`, `/register`, Global Shell (12 main + bottom nav, `Ctrl+K` command palette, workspace/project switcher, collapsible context panel), Home Dashboard (`/app`), Settings (`/app/settings`), Help (`/app/help`), and honest Phase-status routes (`/app/[module]`).
- [x] Verified `/`, `/login`, `/register` in Playwright across desktop (`1440×900`) and mobile (`390×844`) with zero console errors (`4/4` UI tests pass).
- [ ] **Pending Live DB Execution:** Run end-to-end Playwright `/register` → `/app` project CRUD → `/app/settings` theme persistence tests once PostgreSQL + API are running (`2` E2E tests currently skipped when API/DB unreachable).
