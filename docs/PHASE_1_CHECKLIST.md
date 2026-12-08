# Phase 1 Task & Acceptance Checklist

> **Phase 1 Goal:** Design tokens, core component system, minimal honest landing page, Global Application Shell, Better Auth multi-user authentication, and PostgreSQL + Drizzle ORM + pgvector database foundation with strict tenant isolation.

## Pre-Implementation Prerequisites
- [x] User approved Phase 0 documents and decisions (`D-001` `typescript@6.0.3`, `D-002` Option A Docker+WSL2 `pgvector/pgvector:pg17`, `D-008` `pnpm@12.26.0`).
- [x] `pnpm@12.26.0` enabled via Corepack.
- [x] WSL2 + Docker Desktop (`29.10.1`) running; `.env` configured with generated `BETTER_AUTH_SECRET`; `pnpm db:up`, `pnpm db:health`, and `pnpm db:migrate` verified.

## Implementation Tasks

### 1. Monorepo & Tooling Scaffold
- [x] Initialized Git repository and `.gitignore`.
- [x] Created `pnpm-workspace.yaml`, root `package.json` (`packageManager: "pnpm@12.26.0"`), `pnpm-lock.yaml`, `tsconfig.base.json`, `eslint.config.mjs`, and `vitest.config.mts`.
- [x] Scaffolded `infra/docker-compose.yml` (`pgvector/pgvector:pg17`, `mem_limit: 512m`, persistent `nexus_pgdata` volume) and `infra/scripts/db.mjs` (`db:up`, `db:down`, `db:health`), with persistence verified across container restart.

### 2. Design Tokens & Core UI (`packages/design-tokens`, `packages/ui`)
- [x] Implemented dark & light colour tokens from `NEXUS_SPEC.md` §38 and verified all text/background/accent pairs pass WCAG AA in Vitest (`8/8` tests pass).
- [x] Configured self-hosted typography (`@fontsource/space-grotesk`, `geist`), 4 px spacing grid, radii (`6, 10, 16`), and motion tokens (`120/200/320/600 ms`, `prefers-reduced-motion`).
- [x] Built accessible `Button`, `Input`, `Card`, `Badge`, and `TheThread` components.

### 3. Database & Security (`packages/db`, `packages/security`, `packages/shared-types`)
- [x] Defined Drizzle schema & migrations (`0000_initial.sql`, `0001_rls_app_role.sql`) with Better Auth tables, `workspaces`, `workspace_members`, `workspace_settings`, `projects`, `audit_events`, `pgvector` (`1.0.0`) + `pgcrypto` (`1.3`), and `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) Row-Level Security enforcement.
- [x] Implemented `packages/shared-types` Zod v4 schemas (`3/3` tests pass) and `packages/security` log redaction (top-level + nested), path traversal guard, and role hierarchy (`3/3` tests pass).

### 4. Backend API (`apps/api`)
- [x] Configured Fastify 5 with `fastify-type-provider-zod`, `@fastify/swagger` + `@fastify/swagger-ui`, `@fastify/cors`, `@fastify/rate-limit`, `@fastify/helmet`, and redacted Pino logging.
- [x] Mounted Better Auth (`/api/v1/auth/*`) with automatic personal workspace provisioning hook and loopback `trustedOrigins` in non-production environments.
- [x] Implemented `/api/v1/health`, `/api/v1/me`, `/api/v1/workspaces`, `/api/v1/workspaces/:id/projects`, `/api/v1/workspaces/:id/settings`, `/api/v1/workspaces/:id/audit-events`.
- [x] Verified all 7 API Vitest tests (`7/7` pass, `0` skipped): OpenAPI, `401`, `400`, Pino redaction, DB+`pgvector` health, auth lifecycle, cookies, auto-workspace, CRUD, settings, cross-tenant `GET`/`PATCH`/`DELETE` `403`, and independent `nexus_app` RLS + `max: 1` pool `SET LOCAL` cleanup.

### 5. Web Application (`apps/web`)
- [x] Built honest responsive landing page (`/`), `/login`, `/register`, Global Shell (12 main + 3 bottom nav, `Ctrl+K` command palette, workspace/project switcher, collapsible context panel), Home Dashboard (`/app`), Settings (`/app/settings`), Help (`/app/help`), and honest Phase-status routes (`/app/[module]`).
- [x] Verified all 6 Playwright E2E tests (`6/6` pass, `0` skipped) across desktop (`1440×900`) and mobile (`390×844`) including live `/register`, project persistence after reload, `Ctrl+K`, Light theme persistence, and logout → login, with screenshots visually inspected.
