# NEXUS Master Specification

## PART I — CORRECTIONS AND NON-NEGOTIABLE DECISIONS
These corrections override any earlier discussion or conflicting draft.
1. This is a real product, not a mock-up. A beautiful interface with dead buttons, fake model responses, simulated agent activity, placeholder metrics or nonfunctional integrations is a failed implementation.
2. One giant prompt cannot reliably build the whole platform. NEXUS is a collection of substantial systems. Build it in controlled, tested phases using this permanent specification.
3. Never rotate API keys or accounts to evade provider quotas. Support authorised credentials and provider failover only across permitted providers/routes. Respect rate limits, trial restrictions, account terms and Retry-After.
4. NVIDIA free/trial access must not be assumed unlimited or production-licensed. Verify current NVIDIA terms, endpoint eligibility, data use, retention and production restrictions from official sources before relying on it. Treat trial access as development/evaluation unless the current terms explicitly permit more. Do not send secrets, sensitive personal data or confidential customer data to a provider without an appropriate privacy and contractual basis.
5. Nemotron is the preferred default for the owner's website-building workflow, not a hardcoded dependency. Resolve current model IDs from a live/curated registry. Test Nemotron and other available models on a repeatable set of website tasks. Record measured performance and retain a configurable fallback. Never claim Nemotron is universally the best designer or coder without evidence.
6. Do not hardcode model names, capabilities, context sizes, quotas or availability. Model endpoints change. A model is usable only after its identifier and required capabilities are verified.
7. GSAP is not the Animation Studio engine. The Animation Studio must use an architecture based on Motion, CSS and the Web Animations API, with Three.js/React Three Fiber for appropriate 3D work. GSAP may be used only for hand-written NEXUS landing-page animation after current licence review; do not use it to power a no-code visual animation builder.
8. Do not embed n8n as NEXUS's public workflow engine without the necessary commercial agreement. NEXUS owns its workflow canvas, workflow schema and execution layer. It may connect to the owner's own n8n instance through authenticated webhooks.
9. Vercel or another frontend host alone is not sufficient. Long-running agents, terminal processes, workers, scheduled jobs and durable workflow execution require an always-on backend/worker environment. Local-machine capabilities require the owner's companion to be running and connected.
10. Keep initial infrastructure lean. Start with PostgreSQL for application data, pgvector for embeddings and pg-boss for the initial job queue. Do not add Redis, Qdrant, Temporal or multiple workflow engines by default. Introduce a separate service only when a measured requirement justifies it.
11. Free API access, open-weight models and self-hosted models are different things. Record them separately. Free does not mean unlimited, private, commercially licensed or production-ready.
12. Replacement is measured, not promised. NEXUS earns replacement of another tool by repeatedly completing real tasks to an acceptable standard. Maintain a benchmark of the owner's actual work.
13. Do not install every open-source project listed in this specification. Evaluate candidates, licences, security, maintenance, resource requirements and integration boundaries. Select only what is needed.
14. Never pretend a prototype is production functionality. Clearly label prototype-only authentication, payment, data or interactions. No fake deployment success, fake provider connection or invented usage data.
15. Do not let visual polish compromise core functionality, accessibility, responsiveness or performance. Both functional quality and visual quality are mandatory gates.

### Fixed baseline decisions
| Area | Decision |
| :--- | :--- |
| Product | Three equally important pillars: Intelligence, Development, Automation |
| Product form | Web application + secure Windows local companion; desktop installer later |
| Architecture | Modular monolith + dedicated worker processes initially |
| Frontend | Next.js, React, TypeScript, Tailwind CSS, shadcn/ui plus custom components |
| Backend | Fastify + TypeScript |
| Validation | Zod; strict TypeScript |
| Database | PostgreSQL + Drizzle ORM + pgvector |
| Initial queue | pg-boss backed by PostgreSQL |
| Authentication | Better Auth, multi-user-ready from the beginning |
| Realtime | Server-Sent Events for AI streams; WebSockets where terminal/companion/live execution requires them |
| Code editor | Monaco |
| Terminal UI | xterm.js |
| Browser automation | Playwright |
| Workflow canvas | React Flow / xyflow; NEXUS-owned node schema and runner |
| Coding agent | OpenCode first, behind a replaceable adapter; verify current server mode and licence |
| Agent integration | Hermes Agent through its supported API; do not rebuild Hermes |
| Protocol | Official MCP SDK/client approach, with explicit tool permissions |
| Motion | Motion, CSS and Web Animations API; Three.js/React Three Fiber for selected 3D |
| Landing-page motion | GSAP only for hand-written landing-page sequences if licence permits |
| Local companion | Node.js/TypeScript Windows service, least privilege |
| Deployment | Docker-based API and worker hosting; frontend may be deployed separately |
| Initial architecture style | Modular monolith; no premature microservices |

These are the selected starting recommendations. Phase 0 must verify current versions, compatibility, licensing and Windows support. If a decision is technically invalid, document evidence and propose the smallest safe correction for approval.

## PART II — PRODUCT VISION
### 1. What NEXUS is
NEXUS is an AI-powered digital creation, software engineering, automation and productivity environment.

It is not merely:
- another chatbot;
- a code-snippet generator;
- a basic website builder;
- a collection of unrelated AI tools;
- a rebranded copy of another product.

Its core principle is:
**One platform. Shared intelligence. Connected tools. Real execution.**

NEXUS should help a user move from a problem or idea to a completed, tested and verified result wherever technically possible and authorised.

Examples:
- Need a website: understand requirements, research, design, build, run, test and prepare deployment.
- Have a broken application: inspect the project, reproduce the problem, diagnose, modify, test and show evidence.
- Have repetitive work: create an editable workflow, configure credentials, test and run it.
- Need research: search, read sources, compare evidence and produce a cited report.
- Have too many tasks: organise, prioritise, schedule and delegate appropriate work to agents.
- Have documents: ingest, organise, search, extract and turn relevant information into useful outputs.
- Need integrations: connect APIs, MCP servers and external applications with explicit permissions.

### 2. Users and product stages
- Stage 1: the owner uses NEXUS personally with their own authorised provider keys, local projects, local tools and local companion.
- Stage 2: friends can use separate accounts, workspaces, projects, permissions, quotas and their own credentials or appropriately licensed hosted inference.
- Stage 3: public product, only after security, privacy, licensing, provider terms, operational cost, abuse controls and support readiness are addressed.

The product must be architected for multiple users from day one. Personal convenience must never create cross-user data or credential exposure.

### 3. Three equally important pillars
1. **Intelligence** — chat, reasoning, research, multimodal understanding, model routing, council, documents, voice, knowledge and memory.
2. **Development** — a real IDE, project management, AI builder, coding agents, terminal, browser preview, testing, Git, database and deployment.
3. **Automation** — visual workflows, triggers, integrations, durable execution, agents, schedules, MCP and Hermes.

Supporting studios and platform systems:
- Design Studio
- Animation Studio
- Task and Project Management
- Agent Studio
- Knowledge and Memory
- Prompt, Skills and Template Library
- Integration and MCP Hub
- Model and Provider Management
- Analytics and Monitoring
- Deployment and Hosting Management
- Security, Administration and Local Companion

These are connected capabilities, not separate products with disconnected context.

## PART III — GLOBAL EXPERIENCE AND NAVIGATION
### 4. Main navigation
- Home
- Intelligence
- Development
- Design
- Animation
- Automation
- Tasks
- Agents
- Knowledge
- Library
- Integrations
- Analytics

Bottom navigation:
- Settings
- Help and documentation
- Companion status
- Account and workspace switcher

### 5. Global application shell
All workspaces share:
- Customisable collapsible sidebar with navigation, recents, favourites and project shortcuts.
- Top bar with global search, Ctrl+K command palette, current workspace/project, notifications, help and account.
- Main workspace with its own focused layout.
- Optional collapsible contextual panel for assistant, project context, files, tools and agent activity.
- Consistent design tokens, components, interaction states and motion language.

The interface must be responsive, keyboard accessible and usable at common desktop and tablet sizes. Development workspaces may prioritise desktop but must not break on smaller screens.

### 6. Home dashboard
A real control centre, not a decorative card grid.

Include:
- Welcome and universal command centre: “What would you like to accomplish today?”
- Active projects and continue-working actions.
- Actual running agents and their real status.
- Tasks due and overdue.
- Recent workflow executions.
- Provider/model health and connection state.
- Recent activity.
- Quick actions and workspace launch.
- Companion connection status and resource information when available.

Universal command flow:
1. User describes an outcome.
2. NEXUS classifies the goal and identifies relevant workspaces.
3. It proposes a plan, dependencies, tools, permissions and likely resource needs.
4. User reviews/edits/approves.
5. NEXUS creates linked project/tasks/agent/workflow records as appropriate.
6. Execution runs with visible progress, approval gates and cancellation.
7. NEXUS verifies the result and presents evidence.

Never show fake counts, fake running tasks or invented provider health.

### 7. Shared project identity and context
One project ID must connect:
- conversations;
- project files and repositories;
- project architecture and decisions;
- design documents and Design DNA;
- animation documents;
- tasks and milestones;
- agent runs and tool permissions;
- workflows and executions;
- documents and knowledge;
- tests, builds and deployments;
- analytics and activity.

The global assistant and specialised agents may retrieve only context permitted for the current user, workspace, project and task. Context must be relevant and bounded, not indiscriminately copied into every prompt.

## PART IV — INTELLIGENCE STUDIO
### 8. Workspace and screens
Screens:
- Chat
- Model Council
- Research Lab
- Agent Chat
- Model Library
- Provider Manager
- Router and routing policies
- Knowledge Browser
- Voice Studio
- Prompt Library
- Evaluation Lab
- Usage and health
- History

Suggested layout:
- Left: conversations, folders, projects, pinned items and search.
- Centre: chat/research/council workspace.
- Right: collapsible context, selected model, tools, documents and run details.

### 9. Multi-model chat
Support:
- Streaming responses.
- Markdown, tables, math and syntax-highlighted code.
- File and image attachments.
- PDF and document understanding.
- Edit, regenerate, continue, copy, export and branch.
- Conversation folders, pins, search and history.
- Custom system instructions and saved prompts.
- Temporary conversations.
- Permissioned sharing.
- Artifacts and tool activity.
- Context controls and conversation summarisation.
- Voice input/output when configured.

Show model controls only when supported by the selected model: temperature, output limit, reasoning effort, tools, structured output and other provider-specific settings. Do not show nonfunctional controls.

### 10. Model Council
Modes:
- Parallel: independent answers.
- Debate: models critique and respond.
- Evaluator: independent evaluator assesses outputs.
- Consensus: synthesiser combines evidence.
- Specialist: models handle distinct domains.
- Pipeline: one model's result feeds the next.
- Arena: compare models against a common task and rubric.

Show per-model execution state, response, latency, errors and actual model ID. One model failure must not stop the others. Never claim a comparison occurred if only one model responded. Clearly separate agreement from verified truth.

### 11. Dynamic model registry and provider gateway
Initial provider candidates:
- NVIDIA NIM/API Catalog
- Google Gemini
- Groq
- OpenRouter
- Cerebras
- Cloudflare Workers AI
- Mistral
- Z.AI
- Hugging Face inference services
- Ollama
- LM Studio
- Generic OpenAI-compatible endpoints where their API contract is genuinely compatible

Provider adapters must normalise:
- authentication;
- request and response formats;
- streaming;
- tool calls;
- structured output;
- errors;
- rate-limit headers;
- retry/reset information;
- provider-specific parameters.

Registry fields:
- provider and exact model ID;
- version and last verification time;
- input/output modalities;
- context window where verified;
- streaming, tool calling, vision and structured-output support;
- embeddings/reranking/audio capabilities;
- capability probe results;
- price/free allocation where officially documented;
- open-weight/proprietary status;
- licence and commercial-use conditions;
- provider retention/training policy;
- availability/deprecation state.

Distinguish three separate properties:
1. Open-weight model.
2. Free hosted API allocation.
3. Locally hosted inference.

Model Library:
- search/filter by category and capability;
- model detail page;
- set default;
- test connection with a real request;
- show measured latency and last verified time;
- show terms/privacy warnings and official provider limits page.

Owner routing defaults:
- Website and app building: newest available, verified Nemotron model as preferred route.
- Planning and review: suitable Nemotron reasoning model if currently available.
- Debugging: an independent coding model when useful.
- Screenshot analysis: verified vision-capable model.
- Fast titles/classification: small fast model.
- User can override every assignment.

These are preferences, not hardcoded assumptions. Model IDs must be read from the live/curated registry. Benchmark candidates on the same real tasks and retain measured task-specific results.

Router modes:
- Manual
- Auto
- Best Reasoning
- Coding
- Fast
- Vision
- Research
- Local Only
- Cost Optimised
- Council

Routing score considers capability match, measured task performance, latency, cost, availability, context, tool support, privacy and user preference. Store and show why a route was selected. Never send an unsupported input to a model.

Credentials and failover:
Settings > AI Infrastructure:
- Add, nickname, test, enable/disable, rotate, delete.
- Show last success, errors, rate-limit state, cooldown, reset time when reported, associated models and priority.
- Keys are write-only in UI, encrypted at rest with AES-256-GCM or an equally reviewed scheme; master encryption key stays outside the database in protected environment/secret storage.
- Never log or expose secrets in frontend bundles, browser storage, telemetry or Git.

Classify:
- 429 rate limit;
- exhausted trial/quota/billing restriction;
- 401/403 authentication/permission;
- 404 unknown model/endpoint;
- 410 retired endpoint;
- 5xx provider outage;
- timeout/network error.

Respect Retry-After and provider reset headers. Apply cooldown, retry only when safe, then fail over to a compatible, separately authorised provider or local model. Explain the fallback to the user. Restore preferred route after documented cooldown. Never rotate accounts or keys to evade limits.

### 12. Research Lab
Modes:
- Quick
- Deep
- Comparative
- Academic
- Technical
- Market
- Fact Check
- Report

Workflow:
1. Clarify the research question when necessary.
2. Break it into subquestions.
3. Create a research plan.
4. Search using configured adapters.
5. Open and inspect actual sources.
6. Extract evidence and relevant passages.
7. Compare conflicts and source reliability.
8. Identify missing evidence and uncertainty.
9. Produce structured report with citations.
10. Save to Knowledge.

Potential adapters: SearXNG, Tavily, Exa, Firecrawl, Crawl4AI, arXiv and Semantic Scholar. Verify terms and costs. Cite only sources actually fetched; never fabricate citations or claim a page was read when it was not.

### 13. Documents, multimodal and retrieval
Initial supported formats:
- PDF, DOCX, TXT, Markdown, CSV, XLSX, PPTX;
- PNG, JPG/JPEG, WebP;
- MP3/WAV where speech pipeline is configured;
- source files, ZIP archives and repository imports.

Capabilities:
- summarise, question-answer, extract, compare, find contradictions;
- tables/charts where parsers support them;
- notes, flashcards, quizzes and action items;
- convert selected findings into tasks;
- source-linked answers and permission-aware retrieval.

Use PostgreSQL + pgvector initially. Implement ingestion status, parser errors, chunking, metadata, embeddings, hybrid retrieval and optional reranking. Qdrant/other vector databases are future options only if measurements justify them.

### 14. Voice and evaluation
Voice:
- speech-to-text, text-to-speech, interruption, transcripts, spoken summaries, commands, multilingual support.
- Candidate Whisper/faster-whisper, Kokoro and Piper; verify current licences, platform compatibility and resource use.
- Continuous listening must be opt-in and clearly indicated.

Evaluation Lab:
- same task across models;
- compile/test success;
- requirement coverage;
- number of attempts and human fixes;
- latency and cost where reported;
- tool-call and structured-output reliability;
- human rating and regression history.

Toolbox:
- writer, researcher, PDF assistant, code explainer, SQL assistant, API tester, regex builder, documentation generator, prompt studio, translator and image-generation connector.

## PART V — DEVELOPMENT STUDIO
### 15. Product requirement
Development Studio must be a genuine software development environment, not merely a code generator. It must support new and existing projects, actual file changes, terminal execution, live preview, browser testing, Git, debugging and evidence-based verification.

### 16. Project Hub
Project entry methods:
- natural language;
- blank project;
- template;
- Git repository;
- ZIP archive;
- authorised local directory through companion;
- recent project.

Project overview:
- stack and architecture;
- repository and branch;
- server/build/test status;
- issues and pending tasks;
- agent runs;
- recent changes;
- deployments;
- project documentation and decisions.

Keep README, setup, architecture, API, schema, environment reference and decisions accurate. Do not document functionality that does not exist.

### 17. AI Builder and execution modes
Modes:
- Ask: read/explain only; no writes.
- Plan: inspect and produce a plan; no writes.
- Agent: modify files and run approved commands.
- Edit: targeted change with reviewable diff.
- Autonomous: complete a scoped task under explicit permissions, resource limits and approval policy.

Lifecycle:
1. Understand requirements.
2. Inspect project and repository.
3. Identify architecture and constraints.
4. Plan files, changes, tests and risks.
5. Obtain approval according to mode/policy.
6. Create checkpoint/branch/worktree.
7. Modify files.
8. Install dependencies only when needed and approved.
9. Run application/build.
10. Inspect browser preview and logs.
11. Test and fix.
12. Verify against requirements.
13. Present diff, test output, screenshots and remaining limitations.

Pause, cancel, redirect and rollback must be available. Stop on time/token/step limits and repeated identical failures. No unlimited agent loop.

### 18. IDE and runtime
- Monaco editor: tabs, split panes, syntax highlighting, LSP where available, diagnostics, definition/references/rename/code actions, formatting, minimap, folding, search, diff and themes.
- File explorer: create/delete/rename/move/copy, multi-select, search, preview, Git status and ignore rules.
- AI inline actions: explain, refactor, fix, test, document, optimise, security review, dependency review.
- Change preview: accept/reject all, per file or per hunk; request revision.
- xterm.js terminal connected to real controlled process.
- Multiple terminals and background processes.
- Runtime manager: ports, logs, exit codes, health, restart, CPU/memory and limits.
- Live preview with desktop/tablet/mobile/custom viewport, console/network errors and screenshots.

Playwright should navigate, click, fill forms, test journeys and report results. Visual debugging loop: reproduce → screenshot → inspect → fix → retest.

### 19. Coding agents
Built-in specialist roles:
- Architect
- Product Analyst
- UI/UX
- Frontend
- Backend
- Database
- Animation
- Security
- QA
- DevOps
- Documentation
- Reviewer
- Debugger

OpenCode is the first coding runtime behind an adapter. Adapter contract should support start, stream events, approve, pause, cancel and result. Evaluate OpenHands, Cline, Goose, Aider, Kilo Code and Qwen Code later; do not bind the platform to one runtime.

Agent activity panel must show actual events:
- agent and task;
- selected model;
- current tool;
- files read/changed;
- commands run;
- tests;
- errors;
- approvals;
- result and evidence.

Parallel agents must use isolated Git worktrees/branches, explicit task/file ownership, merge validation and integration tests. Default local concurrency: one. Make concurrency adjustable based on hardware and user policy.

### 20. Git, database, testing and deployment
Git/GitHub:
- connect, clone, branch, commit, push/pull/fetch, merge/rebase, stash, diff/history, conflict resolution, PRs, reviews and issues.
- AI explains changes and risks.
- Approval before push, PR or external action.

Database Studio:
- connections, schema, tables, records, SQL, migrations, relationships, indexes, ER diagrams and backups.
- PostgreSQL first; support Supabase, Appwrite, PocketBase and project ORM integrations as adapters.
- AI schema design; approval for destructive operations.

Testing:
- unit, integration, API, end-to-end, visual, accessibility, performance, security and build.
- Preserve failure history and evidence.

Deployment:
- environments, variables/secrets, builds, logs, preview/production, domains, health checks, rollback and monitoring.
- Candidate adapters: Vercel, Cloudflare, Netlify, Railway, Render, Fly.io and Docker.
- Production deployment always requires approval.
- Declare success only after provider confirmation and an independent health check.

Extras:
- project intelligence refreshed on file change;
- architecture diagrams derived from actual code;
- dependency age, vulnerability, licence and unused-package review;
- quality dashboard with underlying measurements;
- checkpoints with compare and selective restore.

### 21. Project Autopilot
For a large request:
specification → missing questions → research → architecture → tasks → agents → design → implementation → tests → security review → fixes → deployment preparation → approval → delivery report.

Never grant unlimited authority. User can inspect, pause, redirect, cancel and revoke access at any time.

## PART VI — DESIGN STUDIO
### 22. Design workspace
Subsystems:
- Design Canvas
- AI Design Generator
- Website Builder
- UI/UX Designer
- Component Studio
- Design System Manager
- Responsive Studio
- Prototype Studio
- Asset Studio
- Reference Studio
- Design-to-Code
- Design Review

Layout:
- Left: pages, layers, components and assets.
- Centre: editable infinite canvas.
- Right: properties inspector.
- Floating contextual toolbar.

### 23. NEXUS Design Document
Create a structured design document as the shared source of truth for:
- pages, sections and nodes;
- components and instances;
- layout rules and styles;
- tokens and themes;
- assets;
- interactions;
- responsive overrides;
- animation references;
- versions and metadata.

Visual editing, AI edits, preview, validation and code generation must operate on this structured model. Do not treat a screenshot as an editable design.

### 24. Canvas, generation and website builder
Canvas tools:
- select, frame, section, shapes, line, text, image, icon, button, container, grid, auto-layout, component, group, mask and path where supported.
- drag, resize, align, distribute, reorder, duplicate, lock, hide, copy styles, undo/redo, shortcuts, zoom, pan and guides.
- Flexbox, CSS Grid, absolute/relative positioning, constraints, sticky and nested layouts.

Generator inputs:
- text, screenshot(s), URL, image, Figma file where API/licence permits, existing code, wireframe and multiple references.
- Steps: requirements, audience, direction approval, typography/colour, layout, components, pages, responsive rules, interactions, motion, render, evaluate and refine.
- Offer three genuinely different structural directions, not merely recoloured versions.
- Result must be editable and export into a Development project.

Website types:
business, portfolio, store, SaaS, landing, education, blog, docs, agency, event, personal and dashboard.

Page features:
- pages, navigation, header/footer, dynamic content, forms, SEO, domain and CMS integrations.
- sections: hero, navigation, features, products, testimonials, pricing, statistics, gallery, editorial content, contact and footer.
- functional dropdowns, accordions, tabs, carousels, modals, search, sticky navigation, counters, scroll and hover interactions.

Application design:
mobile, desktop, SaaS, admin, developer, productivity, analytics, AI and commerce interfaces; templates for authentication, onboarding, dashboard, settings, profile, tables, forms, analytics, notifications, search, chat and files. Consistency checker offers reviewable fixes.

### 25. Design systems, responsive and prototypes
Design tokens:
- colours, typography, spacing, component variants, borders, shadows, effects and motion references.
- multiple themes including dark, light, brand and high contrast.
- export CSS variables, JSON, Tailwind-compatible config and supported design-token format.

Design DNA: per-project identity containing brand, typography, palette, components, motion principles, layout preferences, references, restrictions and responsive guidelines. Apply it to AI-generated and manually edited work without overriding explicit user changes.

Responsive:
- large desktop, desktop, laptop, tablet, mobile and custom viewport.
- breakpoints, responsive typography, grids, visibility and touch targets.
- detect overflow, overlap, clipping, broken navigation, image scaling, small targets, unreadable text and layout shift; attach screenshots and element links.

Prototype:
- navigation, click, hover, scroll, modal, form, dropdown and conditional flows.
- Clearly label prototype-only functionality. A simulated login is not authentication; a simulated checkout is not payment processing.

Assets:
- images, icons, SVG, illustrations, logos, backgrounds, video, 3D, fonts and animations.
- upload, search, collections, crop, resize, convert, optimise, alt text, generation, source and licence tracking.
- WebP/AVIF where suitable.

Reference Studio analyses layout, typography, colour, spacing, components, responsiveness and motion for inspiration. Do not copy protected source code, assets or complete proprietary designs.

Design-to-code:
- HTML/CSS, React, Next.js, Tailwind and Vue where supported.
- reusable accessible components, tokens, asset references and interactions.
- Code-to-design only for supported structures; provide compatibility report.
- Two-way sync only for explicitly supported changes. Do not promise perfect round-tripping for arbitrary dynamic applications.

AI assistant can modify selected element, section or page; show preview/diff; accept, reject or refine.

Design review checks hierarchy, typography, spacing, contrast, layout, responsiveness, accessibility, consistency, performance and interaction. Every finding links to an element. No unexplained quality scores.

## PART VII — ANIMATION STUDIO
### 26. Two distinct animation products
A. Application/web motion: animations that run inside the website or app being built.
B. Standalone motion graphics: animations rendered/exported as media files.

Both are separate from the motion design of NEXUS itself.

Create:
- opening sequences and cinematic landing scenes;
- page transitions and scroll scenes;
- button, hover, component and navigation interactions;
- text, SVG and supported Lottie animations;
- 2D motion graphics;
- 3D scenes/objects, camera moves, lights and materials;
- particles, animated backgrounds, parallax, loaders and product showcases.

Editor:
- timeline, tracks, layers, keyframes, easing curves, springs, stagger, scroll triggers, interaction editor, motion paths;
- 3D scene graph with lights/materials/camera;
- preview and scrubbing;
- presets, versions, reduced-motion variant and performance meter.

AI must create editable animation data/keyframes, not opaque uneditable code. Users can refine by chat and direct editing.

Animation Document stores targets, tracks, keyframes, easing and triggers, referenced by the Design Document.

Export:
- web: Motion React code, CSS, Web Animations API, React Three Fiber and Lottie JSON only for supported features;
- media: WebM/MP4 through deterministic frame rendering and FFmpeg, GIF and image sequence.
- Report unsupported features and export limitations.
- Rive files may be imported/played where supported; do not claim to author native Rive files unless an authorised authoring API exists.

Verify licences for Theatre.js, Lottie tooling, Anime.js, React Spring and FFmpeg builds. Animation Studio must not use GSAP as its visual-builder runtime.

## PART VIII — AUTOMATION STUDIO
### 27. NEXUS-owned visual workflow system
Use React Flow/xyflow for the canvas. NEXUS owns:
- workflow document/schema;
- node definitions and typed input/output schemas;
- execution semantics;
- permissions and credentials;
- run history and UI.

Initial runner: pg-boss with PostgreSQL-persisted workflow/execution/step state. Design interfaces so a more durable engine can be introduced later if long-running workload requirements justify it.

Canvas:
- drag nodes, connect, branch, switch, filter, loops, parallel, merge, split, transform, sub-workflows, pause/resume, human approval, versioning, rollback, zoom and meaningful execution paths.

Triggers:
- manual, cron, interval, webhook and supported events (GitHub, email, file and form).

Initial node categories:
- LLM, agent, model choice;
- HTTP/API;
- sandboxed code;
- terminal and files;
- Git;
- PostgreSQL/Supabase;
- GitHub;
- Gmail/SMTP;
- Discord/Slack/Telegram;
- calendar and storage;
- MCP tool;
- Hermes task;
- authenticated n8n webhook to the user's own instance.

Every node must have a real implementation, validation schema, permission declaration, error behaviour and test. Never render a node as available when it is not implemented.

Reliability:
- retry with backoff;
- timeout;
- idempotency keys;
- error branches;
- concurrency limits;
- execution history;
- per-node logs;
- single-node test;
- replay where safe;
- redacted secrets.

Natural-language builder:
- user describes desired automation;
- AI generates editable graph and explains assumptions;
- workflow remains inactive until reviewed, credentials are configured and a test passes.

Evaluate Activepieces components only after checking MIT core versus commercial/enterprise/embedding boundaries. Evaluate Temporal only if measured durability requirements exceed the initial queue-based runner. Do not stack multiple overlapping workflow engines.

## PART IX — AGENTS, HERMES AND MCP
### 28. Agent Studio
Agent builder/registry fields:
- name, description, role, instructions;
- model and routing policy;
- skills and tools;
- memory scope;
- permissions;
- execution limits;
- approval policy;
- version and run history.

Built-in agents:
Research, Product Manager, UI/UX, Animation, Frontend, Backend, Database, Security, QA, DevOps, Documentation and Automation.

Support teams/subagents with explicit ownership and shared project context. Agent marketplace items are untrusted until reviewed.

### 29. Hermes integration
Connect the user's own Hermes instance through its supported API:
- authenticate and pair;
- health and capabilities;
- start task;
- stream status;
- retrieve results;
- inspect scheduled jobs and sessions;
- surface errors and permission requirements.

Hermes retains its own memory and skills. NEXUS is the control plane and user interface, not a reimplementation of Hermes. Never expose Hermes API publicly or store its credentials insecurely.

### 30. MCP Hub and Universal Tool Registry
MCP Hub:
- register servers;
- authentication and health;
- discover tools and descriptions;
- show availability;
- per-tool permissions;
- approvals;
- execution history;
- searchable directory.

Candidate servers: filesystem, GitHub, browser, Playwright, database, Supabase, Figma and terminal.

Treat server descriptions, resource content and tool outputs as untrusted data. Apply least privilege, allowlists, user consent and approval gates. No MCP server receives unrestricted access.

Universal Tool Registry records name, description, provider, capabilities, permissions, input/output schemas, availability and history for built-in, MCP and Hermes tools.

## PART X — TASKS, KNOWLEDGE AND LIBRARY
### 31. Task and Project Management
Personal:
- tasks/subtasks, priority, due dates, recurring tasks, reminders, calendar, daily planning, notes, attachments, tags, progress, time tracking, search and filters.

Projects:
- Kanban, list, calendar and timeline;
- milestones, dependencies, documents, members, comments, activity and goals.

AI:
- convert goals into project plans and tasks;
- estimate complexity transparently;
- assign work to suitable agents;
- track actual agent runs;
- request approvals;
- update task status only from real events.

A task may be marked “completed by agent” only when linked to a successful run and evidence.

Build natively. Study Plane (AGPL-3.0), Super Productivity (MIT), Vikunja, AppFlowy, WeKan and OpenProject; do not embed without licence review.

### 32. Knowledge and Memory
Layers:
- conversation;
- personal;
- project;
- document;
- agent;
- external integration.

Personal: notes, documents, preferences and research collections.
Project: source files, docs, architecture, decisions, issues, tasks, meeting notes, tests, bugs and history.
Agent: prior outcomes, reusable experience, skills and instructions.

Requirements:
- view, edit, delete, disable and scope stored records;
- exclude sensitive files and content;
- retrieve only relevant information;
- permission-aware search;
- source attribution and provenance;
- context compression and retrieval;
- distinguish stored fact, retrieved passage and model assumption.

Use PostgreSQL + pgvector first. Qdrant, Chroma or LanceDB may be evaluated later if justified.

### 33. Prompt, Skills and Template Library
Categories:
web development, UI/UX, frontend, backend, AI engineering, data science, cybersecurity, automation, research, marketing, writing, business, education and productivity.

Each item:
- title, description, category, tags, content, variables;
- author/source URL, licence, version and date;
- ratings and test results where available.

Features:
- versioning, search, filters, compare, test across models, private collections, import and permissioned sharing.

Skills declare:
- instructions;
- supported tools;
- dependencies;
- required permissions;
- input/output expectations;
- version and source.

Load skills selectively only when relevant. Treat imported prompts and skills as untrusted instructions until reviewed. Respect licences and attribution; do not scrape/repackage entire repositories without permission.

Potential seed sources: prompts.chat, Awesome Vibe Coding, GitHub skill repositories and Hugging Face resources; verify each item's own licence.

## PART XI — INTEGRATIONS AND ANALYTICS
### 34. Integration Hub
Potential categories:
- Development: GitHub, GitLab.
- Communication: Discord, Slack, Telegram.
- Email: Gmail, SMTP.
- Productivity: Google Calendar, Notion.
- Databases: PostgreSQL, Supabase.
- Storage: Google Drive, S3-compatible storage.
- Deployment: Vercel, Cloudflare and others.
- AI: NVIDIA, Gemini, Groq and other verified providers.
- Research: configured search APIs.
- Automation: webhooks and MCP.

Each integration declares:
- authentication method;
- requested permissions;
- supported operations;
- rate limits;
- data handling;
- health;
- triggers and actions.

Connection state becomes “connected” only after successful authentication and a real test. Support connect, test, configure, disconnect, logs and credential revocation.

### 35. Analytics and Monitoring
AI:
- requests, model/provider, latency, errors;
- token consumption only when provider reports it;
- rate-limit events, reported cost and local resource usage.

Agents:
- active/completed/failed runs;
- duration, tool usage, approvals and resource usage.

Automation:
- executions, success/failure, retries, schedules and webhook activity.

Development:
- projects, builds, tests, changes, deployments and errors.

Never invent usage numbers, remaining quotas or provider availability. Display “not reported” when the source does not provide a metric. Keep audit events and operational logs redacted.

## PART XII — VISUAL IDENTITY AND MOTION MANDATE
### 36. Quality target
NEXUS must look and feel like a distinctive, premium, world-class technology product. It must not look like a generic AI-generated dashboard.

Avoid:
- generic purple-gradient dashboard templates;
- random glowing blobs;
- repeated identical card grids;
- excessive glassmorphism;
- gratuitous 3D;
- noisy backgrounds behind work areas;
- decorative animation that conveys no information;
- inconsistent buttons, typography or spacing.

The landing page may be cinematic and expressive. The daily workspace must remain fast, legible and productive.

### 37. Visual concept: “The Thread”
A luminous, intelligent line represents work travelling from idea to verified result. It can form:
- the logo reveal;
- the three pillars on the landing page;
- a meaningful loading indicator;
- agent progress timeline;
- workflow execution edges;
- cross-workspace project journey.

The Thread moves only when real work moves. It must not falsely imply activity.

### 38. Starting colour tokens
These are starting tokens to validate, not a restriction against thoughtful refinement.

| Token | Dark | Light |
| :--- | :--- | :--- |
| Background | `#07090D` | `#F7F8FB` |
| Surface 1 | `#0F131A` | `#FFFFFF` |
| Surface 2 | `#151B25` | `#EEF1F6` |
| Border | `#252D3A` | `#DCE1EA` |
| Text | `#F4F6FA` | `#11151C` |
| Muted text | `#929BAA` | `#566070` |
| Intelligence | `#8B9CF7` | `#4355C7` |
| Development | `#4FD8E8` | `#08798A` |
| Automation | `#B18CFF` | `#6D3FD1` |
| Success | `#42C99A` | `#12805C` |
| Warning | `#E7B65C` | `#8F6100` |
| Error | `#F07178` | `#C2343D` |

Check every text/background pair for WCAG AA. Accent colours and button colours must be user-customisable without breaking contrast.

Typography starting direction:
- Space Grotesk headings;
- Geist interface;
- Geist Mono code.
Evaluate current availability/licensing and use a fallback stack.

Scale: 12, 14, 16, 20, 24, 32, 48, 72.
Spacing: 4 px base grid.
Radius: 6, 10, 16.
Use layered surfaces, fine borders, controlled light and restrained depth. Cool colour grading, bloom, grain and vignette may be used on landing visuals only.

### 39. Landing page and opening
First-time visitor sequence, maximum 3.5 seconds and skippable:
- darkness and a point of light;
- particles gather;
- The Thread draws the NEXUS mark;
- it divides into three pillar identities;
- headline appears: “One environment. Infinite possibilities.”
- page becomes interactive.

Returning users should restore context and become usable quickly (target under 600 ms for shell readiness, not a false promise for all network-dependent content).

Landing page:
- interactive 3D network using React Three Fiber where performance allows;
- scroll story showing one real request moving through Intelligence, Development and Automation;
- genuine product captures, not fabricated UI;
- pillar explorer;
- sign-in/register;
- graceful static fallback for weaker devices.

### 40. Motion system across the application
Starting timing tokens:
- press: 120 ms;
- hover/menu: 200 ms;
- panels: 320 ms;
- scene changes: 600 ms;
- easing: cubic-bezier(0.2, 0.8, 0.2, 1);
- restrained spring for draggable objects.

Polish all meaningful states:
- buttons: rest, hover, press, focus, loading, success, error, disabled;
- sidebar and workspace switching;
- tabs and active indicators;
- cards and panels;
- modals/dropdowns;
- notifications;
- page transitions;
- loading/progress;
- charts;
- command palette;
- chat streaming;
- agent timeline;
- workflow execution;
- editor and canvas interactions.

Workspace visual character:
- Intelligence: knowledge constellations and flowing information.
- Development: precise code grids and live signals.
- Automation: connected paths and moving execution data.
- Design: layered sheets, grids and creative surfaces.
- Tasks: timelines and progress relationships.

Performance and accessibility:
- target smooth 60 fps on the owner's laptop for ordinary interactions;
- lazy-load 3D and pause when hidden;
- no 3D behind the code editor;
- static fallback for weaker devices;
- honour prefers-reduced-motion;
- complete keyboard use and visible focus;
- animate transform/opacity where possible;
- measure load time, layout shift and animation performance.

Settings:
- dark/light theme;
- accent and button colour;
- editor theme;
- typography and font size;
- density;
- sidebar;
- animation intensity;
- reduced motion;
- workspace preferences.

## PART XIII — TECHNICAL ARCHITECTURE
### 41. Repository structure
Use a TypeScript monorepo. Adjust only after Phase 0 evidence.

```
nexus/
  apps/
    web/                 # Next.js application
    api/                 # Fastify API
    worker/              # pg-boss workers
    companion/           # Windows local companion
    desktop/             # Later, not Phase 1
  packages/
    ui/
    design-tokens/
    db/
    shared-types/
    provider-gateway/
    provider-adapters/
    model-registry/
    agent-adapters/
    workflow-core/
    mcp-client/
    design-document/
    project-context/
    security/
  integrations/
    nvidia/
    ollama/
    github/
    hermes/
  docs/
    ARCHITECTURE.md
    DECISIONS.md
    OSS_REGISTRY.md
    SECURITY.md
    PROGRESS.md
    TRACEABILITY.md
  infra/
    docker-compose.yml
    migrations/
    scripts/
```

Frontend never calls model providers directly. All provider requests pass through the server-side gateway.

Use `/api/v1`, shared Zod schemas, generated OpenAPI, consistent error format, pagination, rate limiting and authorisation on every route. Use SSE for model streams and WebSockets where interactive terminal/companion/live execution requires it.

### 42. Data model
Every user-owned record must have tenant/workspace ownership enforced in the data layer and tests.

Core entities (refine into migrations):
- Platform: users, workspaces, members, roles, sessions, invites, settings, notifications, audit_events, quotas.
- AI: providers, provider_credentials, models, model_capabilities, model_routes, provider_health, usage_events, conversations, messages, attachments, council_sessions/responses, research_sessions/sources, evaluation_runs.
- Knowledge/library: documents, chunks, embeddings, collections, memory_records, prompt_templates/versions, skills.
- Development: projects, project_members, repositories, file_metadata, project_context, environments, runtime_processes, terminal_sessions, agent_profiles/runs/tasks/tool_permissions/events, code_changes, checkpoints, Git connections/branches, test_runs/results, build_runs, deployments, environment_variables, database_connections, project_integrations.
- Design/motion: design_projects, design_documents, pages, nodes, components, instances, tokens, themes, assets, prototypes, interactions, breakpoints, versions, comments, exports, evaluations, code_generation_runs, reference_analyses, animation_documents, tracks, keyframes, renders.
- Automation/integrations: workflows, workflow_versions, nodes, edges, triggers, executions, execution_steps, schedules, webhooks, integrations, mcp_servers, mcp_tools, tool_permissions, companion_devices.
- Tasks: tasks, subtasks, boards, milestones, dependencies, time_entries, reminders, goals.

Use foreign keys, indexes, uniqueness, transaction boundaries, soft deletion only where justified, retention policies and tenant isolation tests. Never rely solely on frontend filtering for security.

### 43. Security
- Secrets encrypted at rest; redacted logs; never committed.
- Validate all input with Zod; strict TypeScript.
- Authorise every API operation and every project/file/tool action.
- Command risk levels; destructive actions, package installs, network access, push, deploy and messages to others require approval according to policy.
- Run untrusted/autonomous code in isolated containers with CPU, memory, time, filesystem and network limits.
- Treat websites, files, repositories, imported prompts, MCP descriptions and tool outputs as untrusted data, not system instructions.
- Protect against path traversal, unsafe ZIP extraction, SSRF, command injection, XSS, CSRF and cross-tenant access.
- Preview on a separate origin with appropriate isolation.
- Audit actions, allow permission revocation, dependency/secret scanning and tested backups/restores.
- Show provider privacy warnings before sensitive content is sent externally.
- Never expose local shell, local filesystem, Hermes API or companion credentials to a public URL.

### 44. Windows local companion
A lightweight Node.js/TypeScript companion:
- secure one-time pairing;
- outbound authenticated encrypted connection;
- localhost binding by default;
- explicit folder/workspace permissions;
- command approval and risk classification;
- process/resource limits;
- audit log;
- revoke/disconnect;
- controlled access to files, Git, terminal, Ollama, dev servers, browser automation, local MCP and Hermes.

A hosted website cannot access the owner's laptop merely because it is logged in. The companion must be running and explicitly paired. Public NEXUS must never gain unrestricted access to the owner's machine.

Cloud features must still work when the laptop is off. Cloud code execution uses isolated per-run/per-user workspaces.

### 45. Resource awareness
Owner hardware baseline: Windows 11 Lenovo LOQ, RTX 3050, 16 GB RAM, Ollama installed; local coding model has been reduced to a smaller 7B class model for resource reasons.

Design for:
- GPU/VRAM detection where supported;
- one large local model at a time;
- default local agent concurrency of one;
- optional services started on demand;
- no automatic launch of every model, worker and browser;
- resource dashboard for CPU/RAM/GPU;
- cloud offload for heavy tasks;
- stop/release idle processes;
- explain when a task exceeds local resources.

## PART XIV — OPEN-SOURCE AND EXTERNAL ECOSYSTEM AUDIT
### 46. Candidate projects, not mandatory dependencies
Evaluate relevant candidates only when needed:

Chat/model gateway/observability:
- LibreChat, Open WebUI, LobeChat, Dify, LiteLLM, Langfuse, Promptfoo, LangGraph.
Documents/retrieval:
- RAGFlow, LlamaIndex, Unstructured, Qdrant.
Development agents/builders:
- OpenHands, OpenCode, Cline, Goose, Aider, Kilo Code, Qwen Code, Dyad, bolt.diy.
Design:
- Penpot, Onlook, Puck, GrapesJS, Webstudio, Plasmic, Excalidraw, OpenPencil, Graphite, screenshot-to-code, Shot2Code, Fabric.js, Konva, SVG.js.
Motion/graphics:
- Motion, React Spring, Three.js, React Three Fiber, Theatre.js, Anime.js, Rive, Lottie, Lenis. Apply the GSAP restriction above.
Development tooling:
- Monaco, xterm.js, Playwright, browser-use, Vitest, Jest, Cypress, Storybook, axe-core, OpenTelemetry, Docusaurus.
Automation:
- Activepieces, Temporal, Kestra, Windmill, Trigger.dev, Sim, Langflow, Node-RED.

For every candidate record:
1. official repository and documentation;
2. exact licence and version;
3. commercial-use and embedding/redistribution conditions;
4. maintenance and release activity;
5. dependencies and runtime footprint;
6. security advisories;
7. deployment requirements;
8. integration method: embed, wrap, adapt or reference;
9. whether paid licence/enterprise agreement is required;
10. removal/replacement plan.

Distinguish open-source, source-available, fair-code, open-weight, free API, free allocation and paid enterprise components. Never assume a project's name or community reputation establishes its licence.

## PART XV — QUALITY GATES, ACCEPTANCE TESTS AND ROADMAP
### 47. Two independent gates for every phase
Functional Gate:
- real APIs and data;
- end-to-end behaviour works;
- error paths handled;
- security and permissions tested;
- migrations and rollback considered;
- automated and manual tests pass;
- no fake data, mock AI responses or dead controls.

Visual Gate:
- clear hierarchy and premium craft;
- consistent design system;
- all interaction states designed;
- polished, purposeful motion;
- desktop and mobile screenshots;
- accessibility and keyboard use;
- responsive behaviour;
- performance and reduced-motion checks;
- no broken or unfinished visual states.

A phase is not complete until both gates pass.

### 48. End-to-end acceptance tests
1. Connect NVIDIA, Gemini and Ollama; each returns a real streaming response; changing model reaches the selected model.
2. Three-model council; force one provider failure; remaining responses complete and the failure is shown.
3. Simulated 429 in a test adapter causes cooldown and visible compatible fallback; no real provider quota is abused.
4. Ask a question about a PDF and receive a source reference; research report contains citations to sources actually fetched.
5. Prompt and chat history persist after reload; disabled memory is excluded; voice input transcribes when configured.
6. Build a responsive portfolio with animations, contact form and backend endpoint: plan, design, code, install, run, preview, test form/mobile, build, fix and present evidence.
7. Import an existing repository (the owner's Signova project is a candidate), fix a real bug, show diff and tests.
8. Import ZIP safely, run a command, commit, create an approved migration, roll back a checkpoint, stop an agent, revoke permission and verify the blocked action.
9. Two agents work in separate worktrees and merge cleanly with integration validation.
10. Build an e-commerce landing page: editable design, token updates, desktop/mobile, generated code runs; screenshot becomes editable design.
11. Edit animation on timeline; export working code and a video file with limitations reported.
12. Scheduled and webhook workflows execute with logs and retry.
13. Execute a real Hermes run and a real MCP tool call with permission checks.
14. Deploy an app and verify from another device; user B cannot access user A's data, keys or local machine.

### 49. Replacement benchmark
Maintain at least 10 real tasks from the owner's normal work. Run them monthly and record:
- success/failure;
- requirement coverage;
- human corrections needed;
- elapsed time;
- cost/usage where reported;
- reliability over repeated attempts.

NEXUS replaces a tool for a task category only after repeated acceptable success. Do not claim complete replacement merely because the feature exists.

### 50. Phased roadmap
| Phase | Deliverable | Exit criteria |
| :--- | :--- | :--- |
| 0 | Verification, architecture, risk and licence audit | Decisions/docs/traceability approved |
| 1 | Design tokens, component system, landing, app shell, auth, database | Sign-in, tenant isolation and visual gate |
| 2 | Provider gateway, credentials, model registry, streaming chat | Tests 1 and 3 |
| 3 | Companion, files, editor, terminal and preview | Real command and server run |
| 4 | OpenCode agent, diffs, checkpoints, Git and testing | Tests 6–8 |
| 5 | Landing page and cinematic opening refinement | Visual gate; showcase-ready |
| 6 | Council, research, documents, knowledge and library | Tests 2, 4 and 5 |
| 7 | Design Studio | Test 10 |
| 8 | Animation Studio | Test 11 |
| 9 | Automation Studio | Test 12 |
| 10 | MCP, Hermes, agent teams and Autopilot | Tests 9 and 13 |
| 11 | Tasks, Database Studio, deployment, integrations, analytics, voice and evaluation | Real data and operational tests |
| 12 | Security hardening, public hosting and installer | Test 14 and release review |

Nothing in this specification is dropped. Advanced capabilities are scheduled after foundations, not silently removed.

## PART XVI — ENGINEERING AGENT WORKING CONTRACT
### 51. Your role
You are the lead product engineer, architect, security-conscious implementer and QA owner for NEXUS. Work inside the currently opened repository. `NEXUS_SPEC.md` is the source of truth.

### 52. Mandatory working rules
1. Build only the phase explicitly approved by the user.
2. Before coding a phase, provide scope, user journeys, architecture, file plan, migrations, API contracts, dependencies, risks, tests and acceptance criteria. Wait for approval.
3. Work in small verifiable steps. Run the app and relevant tests after each meaningful step.
4. Use strict TypeScript, Zod validation, migrations and tests.
5. Never create fake AI responses, fake metrics, fake status, fake agent events, fake connected integrations, placeholder buttons or invented data.
6. If something is unfinished, hide it or label it clearly “Not yet available”. Do not imply it works.
7. Verify current library versions, APIs, model IDs, licences, terms and Windows support using official sources. Record verification date and source. If uncertain, say so.
8. Never put secrets in source code, client bundles, logs, screenshots, Git or prompts.
9. Keep `docs/PROGRESS.md`, `docs/DECISIONS.md`, `docs/OSS_REGISTRY.md`, `docs/SECURITY.md`, `docs/ARCHITECTURE.md` and `docs/TRACEABILITY.md` current.
10. Documentation must describe only functionality that exists and has been tested.
11. Use Git commits after each coherent working milestone when Git is available.
12. Do not silently replace selected architecture, introduce extra infrastructure or add large dependencies.
13. Do not install every candidate package. Justify each dependency and record its licence.
14. Ask before destructive actions, production deployment, external messages, credential changes or operations outside granted workspace permissions.
15. Do not start the next phase automatically.
16. At phase completion, report exactly what works, what does not, commands/tests executed, output, screenshots, security findings, manual steps and known limitations.
17. Never claim success without evidence.

## PART XVII — ANTIGRAVITY PROMPTS
### 53. KICKOFF PROMPT — PASTE THIS FIRST
(See project kickoff instructions.)

### 54. REUSABLE PHASE PROMPT
(See project phase prompt template.)

## PART XVIII — FINAL PRODUCT STANDARD
NEXUS must be judged by two things together:
1. Can it genuinely complete useful work? It must understand, plan, execute, inspect, test and verify.
2. Does it feel exceptional to use? It must be visually distinctive, polished, responsive, accessible and animated with intention.

The phenomenal UI gets attention. Reliable execution earns trust. Shared context makes the platform coherent. Security makes it safe to use. Evidence makes its claims credible.

Build one genuinely powerful environment, not thirty disconnected AI tools.
