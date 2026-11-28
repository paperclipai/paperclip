# CLI architecture

## 1. Entrypoint

`cli/src/index.ts`:

1. Creates a Commander `program` named `paperclipai`, with `enablePositionalOptions()`.
2. Registers top-level local commands: `install`, `uninstall`, `update`/`upgrade`, `onboard`, `doctor`
   (alias `--fix`), `env`, `channels`, `configure`, `db:backup`, `allowed-hostname`, `run`.
3. Registers `service`, `heartbeat run`, `test-drive`, `runtime`, `mcp`, and the `worktree` helpers.
4. Registers API client command groups: context/connect/connections/email/company/issue/agent/project/
   goal/token/prompt/approval/activity/dashboard/cost/workspace/access/routine-api/adapter/managed-agent/
   asset/skill/skills/routines/feedback/plugin/teams.
5. A global `preAction` hook:
   - skips config/credentials for `runtime` setup;
   - handles `test-drive` isolation and redacts its API key from argv;
   - applies `--data-dir` override;
   - loads `PAPERCLIP_*` env from the config file;
   - initializes telemetry.

Package: `paperclipai`, `bin` → built `dist/index.js`, built with esbuild (`cli/esbuild.config.mjs`).

## 2. Common client options

`addCommonClientOptions(command, { includeCompany })` in `commands/client/common.ts` adds:

```text
-c, --config <path>      config file
-d, --data-dir <path>    isolated data directory
--context <path>         CLI context file
--profile <name>         context profile
--api-base <url>         server base URL
--api-key <token>        bearer token (avoid in shared shells)
--json                   machine-readable output
-C, --company-id <id>    company scope (when includeCompany)
```

`resolveCommandContext(opts, { requireCompany: true })` returns `{ api, companyId, json, … }` and resolves
the API base and credentials from flags → context profile → config → defaults. `resolveApiBase` and
`normalizeApiBase` live beside it; `apiPath` tags paths for escaping.

## 3. HTTP client

`cli/src/client/http.ts`:

- `PaperclipApiClient` with `get/post/put/patch/delete`.
- `ApiRequestError` (server responded with an error payload) vs `ApiConnectionError` (network/refused).
- Auth headers come from the resolved context; board auth can be browser-approved
  (`cli/src/client/board-auth.ts`, `doc/CLI.md` auth section).
- MCP auth lives in `cli/src/client/mcp-auth.ts`.

## 4. Output and errors

- `printOutput(data, { json })` prints JSON when `--json`, otherwise a compact human form.
- `formatInlineRecord` formats key/value rows.
- `handleCommandError(error)` prints a concise message and exits non-zero. It never prints stack traces or
  secrets; use it instead of `console.error` + `process.exit(1)`.

## 5. Context profiles and data dirs

- Context file (`--context`, default under the data dir) stores API base, token, and named profiles.
- `--data-dir` isolates config, DB, instance state, and logs; used by tests, worktrees, and env-lab.
- `--profile` selects a context profile; `--api-base`/`--api-key` override for one invocation.
- `PAPERCLIP_*` env from the config file is loaded before the action runs.

## 6. Local commands

| Command | Purpose | Key file |
| --- | --- | --- |
| `install` / `uninstall` / `update` | Managed per-user CLI store, channels, rollback | `install.ts`, `update.ts` |
| `onboard` | First-run wizard, bind mode, optional service | `onboard.ts` |
| `doctor` | Diagnostics + `--repair` | `doctor.ts` |
| `run` | Onboard + doctor + start server | `run.ts` |
| `service` | Background service install/restart/status/logs | `service.ts` |
| `configure` | Config sections (llm, database, logging, server, storage, secrets) | `configure.ts` |
| `env` | Print deployment env vars | `env.ts` |
| `db:backup` | One-off DB backup | `db-backup.ts` |
| `heartbeat run` | Invoke one agent heartbeat and stream logs | `heartbeat-run.ts` |
| `worktree` | Worktree-local instance init/seed/repair/cleanup | `worktree.ts` |
| `env-lab` | Deterministic local environment fixtures | `env-lab.ts` |
| `test-drive` | Isolated manual test instance | `test-drive.ts` |
| `runtime` | Explicit runtime setup/import | `runtime.ts` |
| `mcp` | Human-consented MCP login/proxy | `mcp.ts` |

## 7. Client command groups

Every `commands/client/<domain>.ts` exports `register<Domain>Commands(program)` and defines a
`program.command("<domain>")` group with subcommands. Examples: `issue` (create/list/get/update/checkout/
documents/relations), `agent`, `project`, `goal`, `approval`, `routine`, `cost`, `budget`, `secrets`,
`skills`, `plugin`, `adapter`, `access`, `workspace`, `token`, `run`, `prompt`, `asset`, `team`, `email`.

Path construction uses `apiPath` template escaping and the resolved `ctx.companyId`, e.g.
`/api/companies/${ctx.companyId}/issues`.

## 8. Tests and release

- Tests: `cli/src/__tests__/*.test.ts` with `cli/vitest.config.ts` (node env, 30s hooks). Parity tests
  assert command registration and route coverage (`access-parity`, `activity-parity`,
  `admin-asset-skill-parity`).
- Typecheck: `pnpm --filter paperclipai typecheck`; build: `pnpm --filter paperclipai build`.
- Packaging/release is root-level: `scripts/build-npm.sh`, `scripts/release.sh`, `release:*` scripts.
