# NEXUS Open-Source & External Ecosystem Registry

> **Verification Date:** 2026-12-09  
> **Rule:** Candidate projects are NOT installed unless justified and selected for the active phase. Phase 0 installs zero OSS candidates.

---

## 1. Selected Core Stack (Baseline Dependencies)

| Package | Verified Version | Exact Licence | Commercial / Embedding | Maintenance & Footprint | Windows Support | Integration Method | Notes / Risks |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `next` | `16.5.1` | MIT | Permissive; free commercial use | Active (Vercel); medium-heavy build | Yes | Core web app (`apps/web`) | Requires TS >=6/7; verify Turbopack + Tailwind v4 |
| `react` / `react-dom` | `19.3.1` | MIT | Permissive | Active (Meta) | Yes | Core UI runtime | Compatible with R3F `9.8.2` (`>=19 <19.4`) |
| `typescript` | `6.0.3` (latest `7.0.2`) | Apache-2.0 | Permissive | Active (Microsoft) | Yes | Language & typecheck | **Pin `6.0.3`** initially because `typescript-eslint@8.75.0` caps at `<6.1.0` |
| `fastify` | `5.12.8` | MIT | Permissive | Active; low overhead | Yes | Core API (`apps/api`) | Pair with `@fastify/cors`, `@fastify/rate-limit`, `@fastify/websocket@11.3.8`, `@fastify/swagger` |
| `ws` / `@types/ws` | `8.23.2` / `8.18.2` | MIT / MIT | Permissive | Active; lightweight | Yes | `apps/companion` outbound WSS & `apps/api` tests | Verified Stage 3.1 on Node `v24.15.0` |
| `node-pty` | `1.1.0` | MIT | Permissive | Active; ships `node-addon-api` prebuilds | Yes (Win11 ConPTY prebuilds) | `apps/companion` PTY foundation | Verified Stage 3.1 prebuild load + `powershell.exe` spawn on Node `v24.15.0` (ABI `137`) without MSVC Build Tools |
| `zod` | `4.6.7` | MIT | Permissive | Active; lightweight | Yes | Shared schemas & validation | Compatible with `fastify-type-provider-zod@7.0.0`, `drizzle-zod@0.8.3`, MCP SDK `1.32.2` |
| `drizzle-orm` / `drizzle-kit` | `0.45.4` / `0.31.11` | Apache-2.0 / MIT | Permissive | Active; zero native deps | Yes | Database ORM & migrations | Requires `moduleResolution: "bundler"` or `"nodenext"` |
| `pg` | `8.23.1` | MIT | Permissive | Active; pure JS + optional native | Yes | PostgreSQL driver | Works natively on Windows |
| `undici` | `8.14.1` | MIT | Permissive | Active (Node.js HTTP client) | Yes | Pinned-IP SSRF dispatcher (`packages/security`) | Enables DNS-rebinding-safe TLS connections with SNI & manual redirect control |
| `pgvector` (PG ext) | PG ext | PostgreSQL License | Permissive (BSD/MIT-like) | Active | Yes (Docker/WSL2 easiest; native needs MSVC) | Vector storage in Postgres | Use Docker `pgvector/pgvector:pg17` or managed PG |
| `pg-boss` | `12.41.0` | MIT | Permissive | Active; PG `SKIP LOCKED` | Yes | Initial job & workflow queue | Peer dep `@opentelemetry/api@^1.9.0` |
| `better-auth` | `1.7.30` | MIT (paid optional EE cloud) | Core MIT free for commercial use | Active | Yes | Auth & multi-tenant sessions | Supports `next@16`, `drizzle-orm@0.45`, `pg@8` |
| `tailwindcss` | `4.3.5` | MIT | Permissive | Active | Yes | Styling (`apps/web`, `packages/ui`) | Use `@tailwindcss/postcss@4.3.5` |
| `shadcn` (CLI/templates) | `4.24.1` | MIT | Permissive (copy-owned components) | Active | Yes | UI component primitives | Customize with NEXUS tokens; no generic template look |
| `lucide-react` | `1.89.0` | ISC | Permissive | Active | Yes | UI icons | Tree-shakeable |
| `geist` / `@fontsource/space-grotesk` | `1.9.2` / `5.3.1` | SIL OFL-1.1 | Permissive font licenses | Active | Yes | Self-hosted `apps/web` fonts | Avoids `next/font/google` build-time network failures |
| `clsx` / `tailwind-merge` | `2.1.1` / `3.3.0` | MIT | Permissive | Active | Yes | `@nexus/ui` class helpers | Zero runtime overhead |
| `@fastify/helmet` / `@fastify/swagger-ui` | `13.2.1` / `6.1.5` | MIT | Permissive | Active | Yes | `apps/api` security headers & OpenAPI docs | Paired with `fastify-type-provider-zod@7.0.0` |
| `motion` | `15.0.2` | MIT (Motion+ paid) | Core `motion` MIT free commercial | Active | Yes | App & Animation Studio motion | Do not install Motion+ paid assets |
| `three` / `@react-three/fiber` | `0.187.0` / `9.8.2` | MIT / MIT | Permissive | Active; WebGL/WebGPU | Yes (RTX 3050 supported; lazy-load) | Landing 3D & Phase 8 3D scenes | Pause when hidden; static fallback for weak GPUs |
| `monaco-editor` / `@monaco-editor/react` | `0.58.0` / `4.7.0` | MIT / MIT | Permissive | Active (Microsoft) | Yes | Phase 3 IDE editor | Heavy bundle — lazy-load in Development workspace only |
| `@xterm/xterm` / `@xterm/addon-fit` | `6.0.0` / `0.11.0` | MIT / MIT | Permissive | Active | Yes | Phase 3 terminal UI | Requires backend PTY (`node-pty` risk noted in D-009); lazy-loaded client-side in Stage 3.2 Increment 1 |
| `playwright` / `@playwright/test` | `1.65.2` | Apache-2.0 | Permissive | Active (Microsoft) | Yes | E2E tests + Phase 3 browser preview | Launches Chromium on demand; do not keep idle |
| `@xyflow/react` | `13.0.3` | MIT | Permissive | Active | Yes | Phase 9 Automation canvas | NEXUS owns node schema and execution |
| `@modelcontextprotocol/sdk` | `1.32.2` | MIT | Permissive | Active (Anthropic/MCP) | Yes | Phase 10 MCP Hub & client | Wrap with strict allowlists and approval gates |
| `vitest` | `5.1.2` | MIT | Permissive | Active | Yes | Unit & integration tests | Fast ESM test runner |
| `eventsource-parser` | `4.1.3` | MIT | Permissive | Active; lightweight | Yes | SSE stream parsing (`packages/provider-adapters`) | Zero native deps; verified Phase 2 Stage 2 |
| `react-markdown` / `remark-gfm` | `10.1.0` / `4.0.1` | MIT / MIT | Permissive | Active | Yes | XSS-safe Markdown + GFM rendering (`apps/web`) | Verified Phase 2 Stage 5; pure React AST elements |
| `remark-math` / `rehype-katex` / `katex` | `6.0.0` / `7.0.1` / `0.19.1` | MIT / MIT / MIT | Permissive | Active | Yes | Mathematical notation rendering (`apps/web`) | Verified Phase 2 Stage 5 |

---

## 2. Explicit Licence Restrictions & Boundaries

| Project | Exact Licence | Restriction / Boundary | NEXUS Policy |
| :--- | :--- | :--- | :--- |
| `gsap` (`3.15.1`) | Webflow Standard "No Charge" License | **Prohibits** powering competing visual no-code website/animation builders or keyframe editors | **Forbidden** in Animation Studio (Phase 8). Allowed ONLY for hand-written landing-page sequences (Phase 5) if explicitly needed; `motion` + WAAPI preferred. |
| `n8n` | Sustainable Use License (SUL) | **Prohibits** embedding in commercial SaaS or letting external end-users build/run embedded n8n workflows without commercial agreement | **Never embedded.** NEXUS owns its workflow engine; connects to user's own n8n instance solely via authenticated webhook node (Phase 9). |
| `Open WebUI` | Open WebUI License (Source-Available) | Restricts multi-user/enterprise/white-label commercial production use | **Do not embed.** Reference UI patterns only if needed. |
| `Dify` | Dify Open Source License | Restricts multi-tenant SaaS & console logo removal | **Do not embed.** |
| `LobeChat` | LobeHub Community License | Restricts derivative commercial products | **Do not embed.** |

---

## 3. Candidate Projects Audit (Section 46 — Evaluate Only When Needed)

### A. Chat, Model Gateway & Observability
| Candidate | Official Repo | Licence | Commercial / Embedding | Integration Method | Selected? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **LibreChat** | `danny-avila/LibreChat` | MIT | Free commercial | Reference | No — NEXUS builds native multi-pillar UI |
| **Open WebUI** | `open-webui/open-webui` | Open WebUI License (Source-Available) | Paid enterprise for org/commercial/white-label | Reference only | **Reject for embedding** |
| **LobeChat** | `lobehub/lobe-chat` | LobeHub Community License | Paid license for derivatives | Reference only | **Reject for embedding** |
| **Dify** | `langgenius/dify` | Dify Open Source License | Paid for multi-tenant/white-label | Reference only | **Reject for embedding** |
| **LiteLLM** | `BerriAI/litellm` | MIT (core) + Enterprise | Core free; EE SSO/audit paid | Reference / optional external proxy | No — NEXUS builds lean TS `provider-gateway` (avoids Python proxy dependency) |
| **Langfuse** | `langfuse/langfuse` | MIT (core) + EE | Core self-host free | Reference / Phase 11 optional OTel target | Defer to Phase 11 |
| **Promptfoo** | `promptfoo/promptfoo` | MIT (CLI/core) + EE | CLI free; SaaS/team paid | Reference / optional eval runner (Phase 11) | Defer to Phase 11 |
| **LangGraph** | `langchain-ai/langgraph` | MIT | Free commercial | Reference | No — NEXUS uses native TS orchestration |

### B. Documents, Retrieval & Voice
| Candidate | Official Repo | Licence | Commercial / Embedding | Integration Method | Selected? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **RAGFlow** | `infiniflow/ragflow` | Apache-2.0 | Free commercial | Reference | No — too heavy (Elasticsearch/MinIO footprint) for 16 GB baseline |
| **LlamaIndex** | `run-llama/llama_index` | MIT | Free commercial | Reference / optional parser patterns | No — PG + pgvector first |
| **Unstructured** | `Unstructured-IO/unstructured` | Apache-2.0 | Free commercial (heavy Python deps) | Reference / optional Phase 6 parser | Evaluate in Phase 6 |
| **Qdrant** | `qdrant/qdrant` | Apache-2.0 | Free commercial | Future scale-out adapter | **Deferred** (pgvector first per Rule 10) |
| **Chroma** | `chroma-core/chroma` | Apache-2.0 | Free commercial | Future option | **Deferred** |
| **LanceDB** | `lancedb/lancedb` | Apache-2.0 | Free commercial | Future option | **Deferred** |
| **faster-whisper** | `SYSTRAN/faster-whisper` | MIT | Free commercial | Wrap (local STT) in Phase 11 | Evaluate in Phase 11 (Python/VRAM check) |
| **Kokoro-82M** | `hexgrad/kokoro` | Apache-2.0 | Free commercial | Wrap (local TTS) in Phase 11 | Evaluate in Phase 11 |
| **Piper** | `OHF-Voice/piper1-gpl` / `rhasspy/piper` | MIT (engine; verify per-voice CC-BY/MIT) | Engine free; check voice model licences | Wrap (local CPU TTS) in Phase 11 | Evaluate in Phase 11 (check voice checkpoint licence) |

### C. Development Agents & Builders
| Candidate | Official Repo | Licence | Windows Support | Integration Method | Selected? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OpenCode** | `anomalyco/opencode` | MIT | Yes (native `.exe` + `rg.exe` + `opencode-pty.exe`) | **Wrap via `opencode serve` HTTP/SSE adapter** | **YES — Phase 4 primary coding agent** |
| **OpenHands** | `All-Hands-AI/OpenHands` | MIT | Via Docker/WSL | Reference / Phase 10+ adapter | Future candidate |
| **Cline** | `cline/cline` | Apache-2.0 | Yes | Reference / optional adapter | Future candidate |
| **Goose** | `block/goose` | Apache-2.0 | Yes (native Rust CLI/app) | Reference / optional adapter | Future candidate |
| **Aider** | `Aider-AI/aider` | Apache-2.0 | Yes (Python) | Reference | Future candidate |
| **Kilo Code** | `Kilo-Org/kilocode` | MIT (client) / EE | Yes | Reference | Future candidate |
| **Qwen Code** | `QwenLM/qwen-code` | Apache-2.0 | Yes | Reference | Future candidate |
| **Dyad** | `dyad-sh/dyad` | Apache-2.0 (core) + Pro | Yes | Reference | No |
| **bolt.diy** | `stackblitz-labs/bolt.diy` | MIT | Yes | Reference | No |

### D. Design & Motion / Graphics
| Candidate | Official Repo | Licence | Commercial / Embedding | Integration Method | Selected? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Penpot** | `penpot/penpot` | MPL-2.0 | Permissive weak copyleft | Reference | No (Clojure/heavy stack) |
| **Onlook** | `onlook-dev/onlook` | Apache-2.0 | Free commercial | Reference (Design-to-Code AST patterns) | Reference in Phase 7 |
| **Puck** | `measuredco/puck` | MIT | Free commercial | Reference / Adapt (structured visual page editor) | Evaluate in Phase 7 |
| **GrapesJS** | `GrapesJS/grapesjs` | BSD-3-Clause (Studio SDK proprietary) | Core free; Studio SDK paid | Reference only | No (avoid Studio SDK lock-in) |
| **Webstudio** | `webstudio-is/webstudio` | **AGPL-3.0** | Copyleft network disclosure | Reference only | **Do not embed** (AGPL-3.0) |
| **Plasmic** | `plasmicapp/plasmic` | MIT (SDK) / **AGPL** (Studio) | Studio AGPL | Reference only | **Do not embed** Studio |
| **Excalidraw** | `excalidraw/excalidraw` | MIT | Free commercial | Reference / optional diagram canvas | Evaluate if needed |
| **OpenPencil** | `open-pencil/open-pencil` | MIT (Skia BSD-3-Clause) | Free commercial | Reference (`.pen` / Skia patterns) | Reference in Phase 7 |
| **Graphite** | `GraphiteEditor/Graphite` | MIT OR Apache-2.0 | Free commercial | Reference | Reference in Phase 7/8 |
| **screenshot-to-code** | `abi/screenshot-to-code` | MIT | Free commercial | Reference / Adapt patterns | Reference in Phase 7 |
| **Fabric.js / Konva / SVG.js** | Respective GitHub orgs | MIT / MIT / MIT | Free commercial | Adapt/Embed as needed in Phase 7/8 | Evaluate in Phase 7/8 |
| **React Spring** | `pmndrs/react-spring` | MIT | Free commercial | Optional spring helper | `motion` covers primary need |
| **Theatre.js** | `theatre-js/theatre` | **Apache-2.0 (`@theatre/core`) / AGPL-3.0 (`@theatre/studio`)** | **Studio is AGPL-3.0** | Reference only | **Do not embed `@theatre/studio`** in commercial SaaS |
| **Anime.js** | `juliangarnier/anime` | MIT | Free commercial | Optional WAAPI/timeline helper | Evaluate in Phase 8 |
| **Rive** | `rive-app/rive-wasm` | MIT (runtimes) / Proprietary (editor) | Runtime free; no native authoring API | Embed runtime only for playback/import | Playback only in Phase 8 |
| **Lottie (`lottie-web`)** | `airbnb/lottie-web` | MIT | Free commercial | Embed playback + supported JSON export | Phase 8 |
| **Lenis** | `darkroomengineering/lenis` | MIT | Free commercial | Optional smooth scroll (respect reduced motion) | Phase 5/7 optional |
| **FFmpeg** | `ffmpeg.org` | **LGPL v2.1+ (default) / GPL v2+ (with `--enable-gpl` like x264)** | Dynamic LGPL build allowed; GPL builds restrict proprietary distribution | External CLI process (user/server installed, report build licence) | Phase 8 media export |

### E. Development Tooling, Automation & Tasks
| Candidate | Official Repo | Licence | Commercial / Embedding | Integration Method | Selected? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **axe-core** | `dequelabs/axe-core` | MPL-2.0 | Free to embed; modified files stay MPL | **Wrap/Embed** in QA/Design Review | Phase 4 / Phase 7 |
| **OpenTelemetry** | `open-telemetry/opentelemetry-js` | Apache-2.0 | Free commercial | **Embed** in Phase 11 (and peer dep of `pg-boss`) | Phase 11 |
| **browser-use** | `browser-use/browser-use` | MIT | Free commercial | Reference | Playwright primary |
| **Vitest / Jest / Cypress / Storybook / Docusaurus** | Respective repos | MIT / MIT / MIT / MIT / MIT | Free commercial | **Vitest** selected for tests; others optional | Vitest Phase 1 |
| **Activepieces** | `activepieces/activepieces` | MIT (core) + Commercial (`packages/ee`) | Core MIT; EE commercial | Reference only | **Do not embed** in Phase 9 |
| **Temporal** | `temporalio/temporal` | MIT | Free self-host | Future durable runner option | **Deferred** (Rule 10: `pg-boss` first) |
| **Kestra / Windmill / Trigger.dev / Sim / Langflow / Node-RED** | Respective repos | Apache-2.0 / **AGPL-3.0** / Apache-2.0 / Apache-2.0+EE / MIT / Apache-2.0 | Windmill is AGPL-3.0; Sim `ee/` restricted | Reference only | **Do not stack** multiple workflow engines |
| **Plane / Vikunja / OpenProject** | Respective repos | **AGPL-3.0** / **AGPL-3.0** / **GPL-3.0** | Copyleft network/distribution | Reference only (study UX) | **Do not embed** — build Tasks natively (Phase 11) |
| **AppFlowy** | `AppFlowy-IO/AppFlowy` | MPL-2.0 (core) + Commercial | Core MPL-2.0 | Reference only | Build natively |
| **Super Productivity / WeKan** | Respective repos | MIT / MIT | Free commercial | Reference only | Build natively |

---

## Stage 3 Verification Note (2026-12-09)
- `packages/provider-gateway` introduced **zero new third-party dependencies**, reusing verified Stage 1/2 packages (`zod@4.6.7`, `drizzle-orm@0.45.4`, `undici@8.14.1`, `eventsource-parser@4.1.3`).

---

## Post-Phase-2 Architecture Review Additions (2026-12-09)

| Technology / Protocol | Verified Status & Exact Licence | Architectural Disposition |
| :--- | :--- | :--- |
| **MCP TypeScript SDK (`@modelcontextprotocol/sdk` → v2 `@modelcontextprotocol/client` & `server`)** | v1 MIT baseline; v2 **Apache-2.0** (2026 MCP spec) | **Adopt** cleanly inside Phase 10 `packages/mcp-client` with SHA-256 schema-drift locking; no unrestricted public marketplace |
| **Agent Client Protocol (ACP)** (`agentclientprotocol.com`) | **Apache-2.0** (Co-governed by Zed Industries & JetBrains; JSON-RPC 2.0 over stdio with `session/request_permission`) | **Adapt** cleanly for Phase 10 Hermes bridge (`integrations/hermes`) & editor tool interoperability |
| **OpenCode (`anomalyco/opencode`)** | **MIT**; v2 `opencode serve --port 4096 --hostname 127.0.0.1` + OpenAPI `/doc` + Basic Auth (`OPENCODE_SERVER_PASSWORD`); WSL recommended on Windows for heavy watching | **Wrap (Replaceable)** behind `CodingRuntimeAdapter` in Phase 4; never NEXUS's permanent core |
| **Hermes Agent (`NousResearch/hermes-agent`)** | **MIT** (`v0.22.0+119.g0e427d7` verified local); exposes ACP stdio & MCP `mcp-serve` | **Integrate** as user-paired external agent runtime in Phase 10; retain own `state.db`/skills |
| **Block / AAIF Goose (`aaif-goose/goose`, formerly `block/goose`)** | **Apache-2.0** (Rust `oi-kit` + native MCP client; Linux Foundation AAIF) | **Reference / Optional Future Adapter** (Phase 4/10) |
| **OpenHands (`OpenHands/OpenHands`)** | **MIT** (Docker container sandbox + Action-Observation REST server) | **Reference / Defer** to Phase 10+ cloud sandboxes (heavy for 16 GB Windows baseline) |
| **`node-pty@1.1.0`** | **MIT** (ships `win32-x64` & `win32-arm64` prebuilds) | **Adopt (with Phase 3 Node 24 ABI smoke test)** inside `apps/companion` |
| **Activepieces / n8n** | Activepieces: Core MIT + **`packages/ee` Commercial** (Embed SDK `$36k+/yr`); n8n: **SUL** (forbids multi-tenant/end-user workflow building) | **Reject Embedding**; Phase 9 Automation is 100% NEXUS-native (`@xyflow/react` + `pg-boss`) with outbound/inbound user n8n webhooks |
| **Temporal vs `pg-boss@12.41.0`** | Temporal: MIT (multi-service Go cluster `~16–32 GB RAM`); `pg-boss`: MIT (PG 13+/17 `SKIP LOCKED`) | **Adopt `pg-boss` (Phases 3–10); Defer Temporal** behind `WorkflowRuntimePort` until measured multi-region scale requires it |

---

## Stage 3.2 Increment 2 Installed Additions (2026-12-19)

| Package | Version | Licence | Scope | Integration Method |
| :--- | :--- | :--- | :--- | :--- |
| **`monaco-editor`** | `0.58.0` | **MIT** | `apps/web` only | Dynamically lazy-loaded (`ssr: false`) via `loader.config({ monaco })` and bundled local Web Workers (`editor`, `ts`, `json`, `css`, `html`); zero runtime CDN script fetches. |
| **`@monaco-editor/react`** | `4.7.0` | **MIT** | `apps/web` only | Thin React wrapper for `<Editor>` and `<DiffEditor>` pinned cleanly to local `monaco-editor@0.58.0`. |
