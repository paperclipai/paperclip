---
name: paperclip-core
description: >-
  Foundational map of the Paperclip monorepo for OpenCode. Use first when working
  in this repository — to locate the owning module for a change, understand how
  the Express server, Drizzle database, shared contracts, board UI, CLI, adapters,
  and plugins fit together, and find the canonical dev, check, and verification
  commands. Load before any other paperclip-* skill.
  Trigger paths: `AGENTS.md`, `package.json`, `server/src/app.ts`, `rules/`.
---

# Paperclip Core

Paperclip is a control plane for AI-agent companies. It runs agents in **heartbeats** (short
execution windows), gives them tasks/issues, and enforces company scope, approvals, budgets, and an
activity log. This skill is the shared map and rulebook. It does not replace the code: the code and its
tests are the source of truth (`AGENTS.md` §1).

## Purpose and scope

This skill governs repository orientation and cross-cutting conventions. It delegates domain work:

| Work | Load |
| --- | --- |
| Schema or migration change | `paperclip-database` |
| New/changed HTTP endpoint | `paperclip-api-routes` |
| Task/issue behavior | `paperclip-issues` |
| Heartbeat, queue, retries, routines | `paperclip-heartbeat` |
| Native runtime, sessions, workspaces | `paperclip-agent-runtime` |
| Harness adapter work | `paperclip-adapters` |
| Platform extension without core edits | `paperclip-plugins` |
| Permissions, approvals, budgets, tool access, secrets | `paperclip-governance` |
| Paperclip's own skill catalog/library | `paperclip-skills` |
| Board UI | `paperclip-ui` |
| `paperclipai` commands | `paperclip-cli` |
| Tests, typecheck, build, release, deploy | `paperclip-verify-release` |

## Activation and collaboration

Load this skill when you are new to the repository, when you do not know which module owns a change,
or when you need the repo-wide invariants. Then load the owning domain skill explicitly — skills do not
chain automatically. Read [references/architecture.md](references/architecture.md) for the layer map and
request lifecycle, [references/conventions.md](references/conventions.md) for review rules, and
[references/commands.md](references/commands.md) for the verified command book.

## Verified source map

```text
server/src/index.ts              process boot: config, DB, createApp, listen
server/src/app.ts                createApp(db, opts): middleware, /api router, static UI
server/src/routes/               135 Express route modules; <domain>Routes(db) → Router
server/src/services/             domain services; factories like goalService(db)
server/src/modules/              bounded-context workflows (run-dispatch, wake-queue,
                                 agent-lifecycle, execution-admission, active-run-watchdog)
server/src/middleware/           auth/actor, validation, errors, idle admission, static UI
packages/db/src/schema/          203 Drizzle table modules
packages/db/src/migrations/      510 SQL migration entries + meta snapshots
packages/shared/src/             types, constants, zod validators (contract layer)
packages/adapter-utils/src/types.ts  ServerAdapterModule and adapter contracts
packages/adapters/               built-in harness packages (claude-local, codex-local, …)
packages/plugins/                plugin SDK, examples, sandbox providers
packages/skills-catalog/         app-shipped skill catalog (catalog/, generated/)
packages/paperclip-runner/       native runner (TypeScript + Rust)
ui/src/                          React 19 + Vite board
cli/src/                         paperclipai CLI
skills/                          Paperclip runtime/operational skills (product content)
rules/                           scoped review rules (*.mdc)
```

Companion docs: `AGENTS.md` (contributor contract), `doc/DEVELOPING.md` (setup and commands),
`doc/DATABASE.md`, `doc/CLI.md`, `DESIGN.md` (UI), `docs/` (user-facing docs).

## Verified commands

```bash
pnpm install                       # pnpm workspace install (Node >= 24.11.0, pnpm 9+)
node scripts/agent-preflight.mjs   # prepare a new/updated worktree
pnpm dev                           # API + UI, http://localhost:3100
pnpm dev:once                      # no file watching; applies pending migrations
pnpm dev:list / pnpm dev:stop      # inspect/stop the managed dev runner
pnpm verify                        # incremental local verification (default hand-off check)
pnpm test:run                      # full Vitest suite
pnpm -r typecheck                  # repo-wide typecheck
pnpm build                         # preflight links + recursive build
```

Do not run repo-wide checks on every change; use `pnpm verify` first (`AGENTS.md` §7). If `pnpm verify`
exits **2**, the change needs broader verification — run focused checks and let required CI cover the
rest, or use `pnpm verify --full` deliberately.

## Execution workflow

1. Read the task and identify the owning module from the table above. If two modules are plausible,
   read both before editing.
2. Load the owning domain skill and its references. Load `paperclip-database` and
   `paperclip-api-routes` together whenever persisted state is exposed over HTTP.
3. Trace the real workflow in source: route → service → schema → UI/CLI consumer. Do not infer behavior
   from filenames or from docs that disagree with code.
4. Keep company scope, contract synchronization, and invariants intact (see Guardrails).
5. Write the smallest test that proves the change, then run the narrowest check that proves it.
6. Report exactly what you ran, and what you could not run.

## Guardrails and verification

- **Company scope.** Every domain entity is company-scoped; enforce it in routes and services. The only
  instance-wide exceptions are enumerated in `rules/company-scope-exceptions.mdc` — do not add another
  without updating that list.
- **Contracts stay synchronized.** Schema/API changes must update `packages/db`, `packages/shared`,
  `server`, and `ui` consumers in the same change (`AGENTS.md` §5.2).
- **Control-plane invariants.** Single-assignee tasks, atomic issue checkout, approval gates for
  governed actions, budget hard-stop auto-pause, and activity logging for mutations.
- **Behavior lives in its owning module.** Shared code uses narrow normalized contracts; do not leak
  provider protocols or feature sequencing into shared policy (`rules/module-boundaries.mdc`).
- **No new idle polling.** Background work is event- or deadline-driven through the shared scheduler
  (`rules/sleep-aware-background-work.mdc`).
- **Read-only outside your task.** Do not refactor, delete, or reformat unrelated application files.
- **Secrets.** Never print, copy, or commit secret values; never place them in docs, comments, logs, or
  skill files.
- **Verification honesty.** A failing or skipped check is never a pass. State what was not run and why
  (`AGENTS.md` §7).
- **PR shape.** Fill every section of `.github/PULL_REQUEST_TEMPLATE.md`, including the Thinking Path,
  What Changed, Verification, Risks, Checklist, and Model Used; source files over 1,000 lines need a
  stated reason (`rules/pull-request-review.mdc`).
