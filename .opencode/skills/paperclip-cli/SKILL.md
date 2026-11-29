---
name: paperclip-cli
description: >-
  Work on the `paperclipai` CLI: command registration, API client commands,
  context profiles and auth, data-dir isolation, local install/service commands,
  output/JSON conventions, error handling, and CLI tests. Use when adding or
  changing a CLI command, debugging auth/context resolution, or scripting
  Paperclip operations.
  Trigger paths: `cli/src/`, `doc/CLI.md`.
---

# Paperclip CLI

`paperclipai` (npm `paperclipai@0.3.1`, source `cli/`) is two tools in one: a thin authenticated client
for the `/api` surface, and a local operator tool for install, config, service, worktree, and backup
commands.

## Purpose and scope

This skill covers `cli/` architecture, command authoring, context/auth, output, and tests. It defers API
contracts to `paperclip-api-routes` and the underlying behavior to the domain skills
(`paperclip-issues`, `paperclip-heartbeat`, `paperclip-skills`, `paperclip-plugins`, `paperclip-governance`).

## Activation and collaboration

Load this skill when adding a CLI command or flag, fixing `--context`/`--api-base`/auth resolution,
changing output formatting or exit behavior, or documenting a CLI workflow. Load the owning domain skill
for semantics behind the command. Read [references/cli-architecture.md](references/cli-architecture.md)
for registration and resolution, and
[references/adding-and-testing-commands.md](references/adding-and-testing-commands.md) for patterns, tests,
and release.

## Verified source map

```text
cli/src/index.ts                    program, global preAction, command registration order
cli/src/commands/client/common.ts   addCommonClientOptions, resolveCommandContext, apiPath,
                                    printOutput, handleCommandError, formatInlineRecord
cli/src/commands/client/*.ts        domain commands (issue, agent, project, goal, approval, …)
cli/src/commands/*.ts               local commands (onboard, doctor, install, update, service,
                                    worktree, env-lab, db-backup, heartbeat-run, runtime, mcp)
cli/src/client/http.ts              PaperclipApiClient, ApiRequestError, ApiConnectionError
cli/src/client/context.ts           CLI context file, profiles, board auth
cli/src/config/                     config, data-dir, env loading
cli/src/__tests__/                  CLI tests (commander-parity, auth, lifecycle, …)
cli/vitest.config.ts                node environment, 30s hooks
doc/CLI.md                          CLI reference (auth, safety, commands)
```

## Verified commands

```bash
pnpm paperclipai --help
pnpm paperclipai doctor --repair
pnpm paperclipai onboard -y
pnpm paperclipai run
pnpm paperclipai install --version <v>
pnpm paperclipai update --check
pnpm paperclipai channels --json
pnpm paperclipai service status
pnpm paperclipai service restart
pnpm paperclipai service logs
pnpm paperclipai env
pnpm paperclipai configure -s database
pnpm paperclipai db:backup --json
pnpm paperclipai env-lab up
pnpm paperclipai worktree init
pnpm paperclipai heartbeat run -a <agentId> --source on_demand --trigger manual
pnpm paperclipai issue list -C <companyId>
pnpm paperclipai agent list -C <companyId>
pnpm paperclipai skills browse
pnpm paperclipai plugin list
pnpm exec vitest run --config cli/vitest.config.ts cli/src/__tests__/access-parity.test.ts
pnpm --filter paperclipai typecheck
pnpm --filter paperclipai build
```

## Execution workflow

1. Decide whether the command is an **API client** command (belongs in `commands/client/<domain>.ts`) or a
   **local** command (config, process, filesystem, service).
2. Register it in `cli/src/index.ts` (or the domain `register*Commands` function) with a stable name and
   explicit options; use `addCommonClientOptions` for API commands.
3. Implement with `resolveCommandContext` + `PaperclipApiClient`/`ctx.api`; never call the database.
4. Print through `printOutput(data, { json })`; add a human-readable formatter only when it adds value.
5. Throw typed errors and let `handleCommandError` format them; preserve non-zero exit on failure.
6. Resolve `companyId` from the context/`-C`, never guess; require it when the API path needs it.
7. Add tests (registration/parity, option parsing, HTTP interaction) and update `doc/CLI.md`.
8. Run the focused Vitest lane, `typecheck`, and `build`; then `pnpm verify`.

## Guardrails and verification

- **No secrets in argv or output.** Never require a token as a positional argument; accept
  `--api-key-env`/env or stored auth. Never echo tokens, secret values, or raw headers. Prefer
  `--body-file`/stdin for content-bearing arguments (`doc/CLI.md` security section).
- **No auth bypass.** The CLI is a client: it uses the same authz, company scoping, and approval rules as
  the API. A local `--data-dir` isolates state, not permissions.
- **Company scoping is explicit.** Require `-C/--company-id` (or a resolved profile) and pass it into the
  path via `apiPath`; do not silently pick the first company.
- **Isolation for tests/worktrees.** `--data-dir` must isolate config, DB, and instance state; test-drive
  additionally asserts database isolation.
- **Stable UX.** Command names, flags, JSON shape, and exit codes are a contract for scripts. Breaking a
  flag requires a deprecation path.
- **Node policy.** `warnIfUnsupportedNodeVersion` runs at startup; do not suppress it.
- **Telemetry/config hooks.** Global `preAction` applies data-dir override, loads env, and inits telemetry;
  do not duplicate that in a command.
- **Verification.** Run the CLI test lane, typecheck, and build. State if a live server was unavailable, so
  the command was tested only for registration/parsing.
