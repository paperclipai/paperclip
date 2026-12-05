# Paperclip OpenCode Skills — Master Index

Blueprint and capability map for the repository-specific OpenCode skill collection in
`.opencode/skills/`.

- **Repository:** `hkdidj38-pixel/paperclip` (this checkout)
- **Session branch:** `arena/0ad836ef-paperclip`, branched from `629281b1e8a4bae014d682a99aa6cd790508414d`
  (the branch the original brief called `Z`; OpenCode skill IDs and paths below are branch-independent)
- **Target environment:** OpenCode project skills (`.opencode/skills/<id>/SKILL.md`)
- **Authoring basis:** actual source in this checkout, verified on 2026-11-28. `README.md`,
  `DESIGN.md`, and `doc/` were used as background only; the code and its tests are the source of truth
  (`AGENTS.md` §1).

## How OpenCode uses this collection

OpenCode derives a skill's ID from its path, not from frontmatter `name`. Every skill here is a
directory skill whose ID matches its folder:

```text
.opencode/skills/paperclip-issues/SKILL.md   →  ID: paperclip-issues
```

The model sees only each skill's ID, display name, and `description` until it loads the skill with the
`skill` tool. Keep descriptions intent-shaped. Load a skill explicitly with `@paperclip-issues` or let
the description route to it. Supporting `references/` files are not auto-loaded; each `SKILL.md` names
the file and when to read it.

## Repository capability inventory (verified)

| Capability | Actual responsibility | Verified source paths | Verified commands / entry points | Notes and gaps |
| --- | --- | --- | --- | --- |
| Monorepo workspace | pnpm workspace of app, UI, CLI, shared packages, adapters, plugins, catalogs | `package.json`, `pnpm-workspace.yaml`, `turbo.json` | `pnpm install`, `pnpm dev`, `pnpm build`, `pnpm typecheck`, `pnpm verify` | Node `>=24.11.0`, pnpm 9+ (`cli/package.json`, `doc/DEVELOPING.md`) |
| Server control plane | Express API, services, modules, background work | `server/src/index.ts`, `server/src/app.ts`, `server/src/routes/`, `server/src/services/`, `server/src/modules/` | `pnpm dev` → `http://localhost:3100`; `GET /api/health` | `createApp(db, opts)` mounts routers under `/api`; 135 route modules |
| Board UI | React 19 + Vite board, token-only design system, Storybook | `ui/src/App.tsx`, `ui/src/pages/`, `ui/src/api/`, `ui/src/index.css`, `ui/storybook/` | `pnpm dev:ui`, `pnpm storybook`, `pnpm build-storybook` | Routes live in `ui/src/App.tsx`; design rules in `DESIGN.md` |
| Database | Drizzle schema (203 modules), 510 migration entries, embedded Postgres | `packages/db/src/schema/`, `packages/db/src/migrations/`, `packages/db/src/client.ts` | `pnpm db:generate`, `pnpm db:migrate`, `pnpm --filter @paperclipai/db check:migrations`, `prune:snapshots` | Snapshot retention is 5 files (`rules/database-migration-snapshots.mdc`) |
| Shared contracts | Types, constants, zod validators, API path constants | `packages/shared/src/` (`constants.ts`, `validators/`, `types/`) | consumed by `server`, `ui`, `cli` | Contract synchronization is mandatory (`AGENTS.md` §5.2) |
| Task / issue domain | Issues (= tasks), relations, checkout, comments, documents, work products, interactions, execution policy | `server/src/routes/issues.ts`, `packages/db/src/schema/issues.ts`, `issue_documents.ts`, `issue_work_products.ts`, `docs/api/issues.md` | REST `/api/issues/*`; `npx paperclipai issue --help` | Single-assignee, atomic checkout (`AGENTS.md` §5.3) |
| Agent lifecycle | Hire, prepare, verify, ready, pause, resume, terminate | `server/src/modules/agent-lifecycle/`, `server/src/services/agent-lifecycle.ts`, `doc/AGENT-LIFECYCLE.md` | `GET/POST /api/agents*`, `docs/api/agents.md` | Lifecycle commands own their transactions |
| Heartbeat / scheduling | Queue admission, coalescing, dispatch, run lifecycle, retries, recovery, timers | `server/src/services/heartbeat.ts`, `server/src/services/heartbeat/`, `server/src/modules/wake-queue/`, `server/src/modules/run-dispatch/` | `paperclipai heartbeat run`, `docs/api/agents.md` wake/stop | `heartbeat.ts` is a coordinator; behavior belongs in modules (`rules/heartbeat-execution-boundaries.mdc`) |
| Routines | Recurring timed/webhook/API work that creates runs | `server/src/services/routines.ts`, `server/src/services/routine-*`, `packages/db/src/schema/routines.ts`, `docs/api/routines.md` | `/api/companies/:companyId/routines`, `paperclipai routine*` | Agents may only create routines assigned to themselves |
| Background work | Shared scheduler, delivery-work coordinator, idle sleep, watchdogs | `server/src/services/work-scheduler.ts`, `delivery-work-coordinator.ts`, `packages/db/src/work-signals.ts`, `server/src/modules/active-run-watchdog/` | — | No new idle polling (`rules/sleep-aware-background-work.mdc`) |
| Agent runtimes | Legacy adapter execution and native runner runtime, sessions, environments, workspaces | `server/src/adapters/`, `server/src/services/native-runtime/`, `server/src/services/heartbeat/runtime-execution.ts`, `packages/paperclip-runner/` | — | Runtime mode is recorded per run (`heartbeat_runs.runtime_mode`) |
| Adapters | Harness integrations (Claude, Codex, Cursor, Gemini, Grok, Kimi, OpenCode, Pi, Hermes, OpenClaw, process, HTTP) | `packages/adapters/*`, `packages/adapter-utils/src/types.ts`, `docs/adapters/` | `GET /api/companies/:companyId/adapters/:type/models` | Contract type: `ServerAdapterModule` |
| Plugins | Worker/UI plugins, tools, connectors, jobs, webhooks, DB namespace, settings | `packages/plugins/sdk/`, `packages/plugins/examples/`, `server/src/routes/plugins.ts`, `server/src/services/plugin-*.ts`, `doc/plugins/` | `paperclipai plugin init/install/list`, `/api/plugins/*` | Trusted code; single-node runtime installs today (`doc/plugins/PLUGIN_SPEC.md`) |
| Governance — access | Memberships, principal grants, permission keys, agent keys, board-only routes | `server/src/routes/authz.ts`, `server/src/services/access.ts`, `authorization.ts`, `packages/shared/src/constants.ts` | `/api/companies/:companyId/access*` | `assertCompanyAccess`, `assertBoard`, `assertBoardOrAgent` |
| Governance — approvals | Approval queue and decisions (hires, strategy, governed actions) | `server/src/routes/approvals.ts`, `server/src/services/approvals.ts`, `packages/db/src/schema/approvals.ts`, `docs/api/approvals.md` | `/api/approvals/*` | Approval gates are a control-plane invariant |
| Governance — budgets & cost | Budget policies, reservations, incidents, enforcement, cost events | `server/src/services/budgets.ts`, `budget-admission-controls.ts`, `budget-enforcement-worker.ts`, `packages/db/src/schema/budget_*.ts` | `/api/companies/:companyId/budgets`, `/costs` | Hard-stop auto-pause is an invariant |
| Governance — tool access | Applications, connections, catalog, profiles, policies, gateway, approvals, audit | `server/src/services/tool-access.ts`, `server/src/services/tool-access/`, `docs/api/tool-connections.md`, `doc/MCP-ACCESS-GOVERNANCE.md` | `/api/companies/:companyId/tools/*`, `/api/tool-gateway/*` | Profile = visibility; policy = per-call decision |
| Secrets | Company/user secrets, versions, bindings, proposals, providers | `server/src/services/secrets.ts`, `secret-proposals.ts`, `packages/db/src/schema/company_secrets.ts` | `/api/companies/:companyId/secrets*`, `paperclipai secrets*` | Never copy secret values into docs or skills |
| Paperclip skills system | Bundled catalog, company skill library, imports, versions, agent assignment, skill tests | `packages/skills-catalog/`, `server/src/routes/company-skills.ts`, `server/src/services/skill-*`, `skills/`, `skills-releases/` | `paperclipai skills*`, `/api/companies/:companyId/skills*` | Catalog install ≠ agent attach |
| CLI | `paperclipai` lifecycle, onboarding, diagnostics, and control-plane client | `cli/src/index.ts`, `cli/src/commands/`, `cli/src/client/`, `doc/CLI.md` | `paperclipai <cmd>`; local source via `pnpm paperclipai` or `node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts` | Use `--body-file`/stdin for content-bearing args |
| Verification | Incremental local verify, Vitest projects, typecheck, build, CI lanes | `scripts/local-verify.mjs`, `vitest.config.ts`, `scripts/run-vitest-stable.mjs`, `.github/workflows/` | `pnpm verify`, `pnpm test:run`, `pnpm -r typecheck`, `pnpm build` | Exit 2 means broader verification is required |
| Release & deploy | Calendar versions, canary→nightly→beta→stable, npm/GitHub/Docker | `scripts/release.sh`, `doc/RELEASING.md`, `doc/CHANNELS.md`, `Dockerfile`, `doc/DOCKER.md`, `doc/DEPLOYMENT-MODES.md` | `./scripts/release.sh <channel> --dry-run`, `docker build -t paperclip-local .` | Stable notes live under `releases/` (file named for the version) |

### Explicit non-goals

- No skill for features that do not exist in this checkout (for example a public plugin marketplace or
  iframe-sandboxed plugin UI). Those are future-scope in `doc/plugins/PLUGIN_SPEC.md`.
- No duplicate of `skills/paperclip/` (Paperclip's runtime heartbeat skill). That directory is product
  content that agents load during heartbeats. This collection teaches an OpenCode coding agent how the
  repository works.
- No edits outside `.opencode/`. Application code, tests, configs, and scripts stay untouched.

## Skill ecosystem (implemented)

Thirteen skills, merged by owning module so no skill is filler. All thirteen are written and statically
validated (see `VALIDATION_REPORT.md`). IDs are lowercase kebab-case and match their directory.

| ID | Governs | Primary verified paths | Companion skills |
| --- | --- | --- | --- |
| `paperclip-core` | Repository map, architecture, invariants, conventions, canonical commands; shared references for every other skill | `AGENTS.md`, `rules/`, `package.json`, `server/src/app.ts` | all |
| `paperclip-database` | Drizzle schema, migrations, snapshots, embedded Postgres, DB test fixtures | `packages/db/src/schema/`, `migrations/`, `client.ts` | `paperclip-api-routes`, `paperclip-verify-release` |
| `paperclip-api-routes` | Adding/changing Express routes and services: authz, validation, activity log, errors, contracts | `server/src/routes/`, `server/src/services/`, `server/src/middleware/` | `paperclip-database`, `paperclip-governance`, `paperclip-ui` |
| `paperclip-issues` | Task/issue lifecycle: statuses, checkout, comments, documents, work products, execution policy, interactions | `server/src/routes/issues.ts`, `packages/db/src/schema/issues.ts`, `docs/api/issues.md`, `docs/guides/execution-policy.md` | `paperclip-heartbeat`, `paperclip-cli` |
| `paperclip-heartbeat` | Heartbeat coordinator, queue/dispatch, run states, retries/recovery, routines, timers, idle-safe background work | `server/src/services/heartbeat.ts`, `heartbeat/`, `modules/run-dispatch/`, `modules/wake-queue/`, `services/work-scheduler.ts` | `paperclip-agent-runtime`, `paperclip-adapters` |
| `paperclip-agent-runtime` | Legacy vs native execution, sessions, environments, workspaces, run evidence, runner package | `server/src/services/native-runtime/`, `packages/paperclip-runner/`, `server/src/services/heartbeat/runtime-execution.ts` | `paperclip-heartbeat`, `paperclip-adapters` |
| `paperclip-adapters` | Adapter contract and authoring: package layout, `ServerAdapterModule`, execute/result, env test, skill sync, registration | `packages/adapters/`, `packages/adapter-utils/src/types.ts`, `docs/adapters/creating-an-adapter.md` | `paperclip-agent-runtime`, `paperclip-plugins` |
| `paperclip-plugins` | Plugin SDK, manifest, capabilities, worker/UI, tools/connectors, jobs/webhooks, lifecycle, local install | `packages/plugins/`, `server/src/services/plugin-*`, `doc/plugins/` | `paperclip-adapters`, `paperclip-governance` |
| `paperclip-governance` | Permissions/access, approvals, budgets and cost control, tool access and MCP policy, secrets, prompt-injection defense | `server/src/routes/authz.ts`, `services/access.ts`, `approvals.ts`, `budgets.ts`, `tool-access.ts`, `doc/MCP-ACCESS-GOVERNANCE.md` | `paperclip-api-routes`, `paperclip-issues` |
| `paperclip-skills` | Paperclip's own skill system: `SKILL.md` format, bundled catalog, company library, imports/versions, agent attach, skill tests | `packages/skills-catalog/`, `server/src/routes/company-skills.ts`, `services/skill-*`, `docs/guides/agent-developer/` | `paperclip-cli`, `paperclip-governance` |
| `paperclip-ui` | Board UI architecture, routes/nav, API client, design tokens, forms, Storybook, render-cost rules | `ui/src/`, `DESIGN.md`, `ui/storybook/`, `ui/src/index.css` | `paperclip-api-routes`, `paperclip-core` |
| `paperclip-cli` | `paperclipai` command architecture, client transport, adding commands, safe invocation, auth/login | `cli/src/index.ts`, `cli/src/commands/`, `cli/src/client/`, `doc/CLI.md` | `paperclip-issues`, `paperclip-skills` |
| `paperclip-verify-release` | Verification selection and lanes, test budgets, typecheck/build, release channels, Docker and deployment modes | `scripts/local-verify.mjs`, `vitest.config.ts`, `scripts/release.sh`, `Dockerfile`, `doc/RELEASING.md` | all |

## Cross-skill workflow chains

1. **Ship a new API capability**
   `paperclip-core` → `paperclip-api-routes` → `paperclip-database` (if persisted) → `paperclip-governance`
   (if authority is involved) → `paperclip-ui` (if exposed) → `paperclip-verify-release`.
2. **Fix a stuck task or run**
   `paperclip-issues` (task state) → `paperclip-heartbeat` (queue, retry, recovery) →
   `paperclip-agent-runtime` (session/workspace/provider) → `paperclip-adapters` (harness-specific) →
   `paperclip-verify-release`.
3. **Add a harness integration**
   `paperclip-adapters` → `paperclip-agent-runtime` → `paperclip-verify-release`.
4. **Extend the platform without touching core**
   `paperclip-plugins` (capability/manifest) → `paperclip-governance` (risk and approvals) →
   `paperclip-verify-release`.
5. **Add or change a reusable agent playbook**
   `paperclip-skills` → `paperclip-cli` (if CLI surface) → `paperclip-verify-release`.
6. **Change a board screen**
   `paperclip-ui` → `paperclip-api-routes` (if API shape changes) → `paperclip-verify-release`.
7. **Operate or automate a company**
   `paperclip-cli` → `paperclip-issues` → `paperclip-governance` (approvals, budgets, tool access).

## Installation and usage

Project-local discovery needs no configuration: OpenCode searches `.opencode/skills` from the working
directory. To reuse the collection in another checkout, copy `.opencode/skills/` and
`.opencode/SKILLS_INDEX.md`, or register the folder in `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "skills": ["./team-skills"]
}
```

Load a skill explicitly with `@paperclip-issues`, or ask a question whose intent matches its
`description`. Skills do not auto-chain: when a `SKILL.md` says to load a companion, load it.

## Example OpenCode prompts

- "Add a `GET /api/companies/:companyId/archived-projects` route with the right access check, activity
  logging, and tests." → `paperclip-api-routes`, `paperclip-database`
- "A run has been `running` for two hours with no events. Trace the recovery path and tell me what to
  check." → `paperclip-heartbeat`, `paperclip-agent-runtime`
- "Add a nullable `riskScore` column to `issues` and surface it in the API." → `paperclip-database`,
  `paperclip-api-routes`
- "Write a plugin that adds a dashboard widget and a read-only connector tool." → `paperclip-plugins`
- "Add a `gemini_cli` adapter package and register it." → `paperclip-adapters`
- "Why does installing a catalog skill not make the agent use it?" → `paperclip-skills`
- "Add a `paperclipai project archive` command." → `paperclip-cli`
- "The approvals page shows stale rows after a decision." → `paperclip-ui`, `paperclip-api-routes`
- "Which tests should I run for a change in `server/src/services/heartbeat/`?" →
  `paperclip-verify-release`, `paperclip-heartbeat`
- "Prepare a canary release dry run." → `paperclip-verify-release`
- "Load `paperclip-core`, `paperclip-adapters`, and `paperclip-verify-release`. Trace how a new
  `ServerAdapterModule` is registered end-to-end across the server, UI, and environment tests, and tell me
  the exact verification lane to run." → `paperclip-core`, `paperclip-adapters`,
  `paperclip-verify-release`

## Validation

`VALIDATION_REPORT.md` records the static path/link checks, command-existence checks, dry runs that
were actually executed, and the environment limits that prevented heavier verification (no pnpm or
`node_modules` in the authoring sandbox; Node 22 versus the repo's `>=24.11.0` policy).

Summary of the final run: 13 skills, 27 reference files, 470 cited repository paths, 27 relative links,
and 220 command lines validated with 0 errors. Six read-only repository checks ran successfully
(`check-no-git-push`, `check-node-version-policy`, `check-forbidden-tokens`, `check-token-gates`,
`check-module-boundaries`, `check-maps`). No skill content lives outside `.opencode/`.
