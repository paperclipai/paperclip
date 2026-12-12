# Verified command book

Every script below exists in the root `package.json` or is a real file in `scripts/`. Commands that
mutate state are marked. Run from the repository root unless stated otherwise.

## Setup and dev

| Command | Purpose | Notes |
| --- | --- | --- |
| `pnpm install` | Install the workspace | Node `>=24.11.0`, pnpm 9+ |
| `node scripts/agent-preflight.mjs` | Prepare a new/updated worktree | Cached; `--explain`, `--no-cache`, `--skip-rust-debug` |
| `pnpm dev` | API + UI watch mode | `http://localhost:3100`; managed runner; idempotent |
| `pnpm dev:once` | No watch, applies pending migrations | Stale boot shows a restart banner |
| `pnpm dev:list` / `pnpm dev:stop` | Inspect/stop this repo's managed dev runner | Add `--data-dir` for isolated state |
| `pnpm dev:server` / `pnpm dev:ui` | Run one side only | UI dev server proxies to API |
| `pnpm dev:mobile` / `pnpm dev:both` | Production-bundle preview on `:3101` | Binds `0.0.0.0`, proxies `/api` |
| `pnpm storybook` | Storybook on `:6006` | UI system verification surface |
| `pnpm build-storybook` | Static Storybook build | Used by visual tests/deploy |
| `pnpm docs:dev` | Mintlify docs dev server | `cd docs` |

Health checks:

```sh
curl http://localhost:3100/api/health      # {"status":"ok"}
curl http://localhost:3100/api/companies   # JSON array
```

## Verification and tests

| Command | Scope | Notes |
| --- | --- | --- |
| `pnpm verify` | Incremental selection over changed files | Default hand-off check; `--base`, `--explain`, `--full`, `--no-cache` |
| `pnpm test:run` | Full Vitest suite | Runs `scripts/run-vitest-stable.mjs` |
| `pnpm test:watch` | Vitest watch | — |
| `pnpm test:run:general` | General lane | Ensures package links + plugin build deps |
| `pnpm test:run:serialized` | Serialized lane | For resource-heavy suites |
| `pnpm -r typecheck` | Repo-wide typecheck | Memory-limited alternative: `node scripts/typecheck-low-memory.mjs` |
| `pnpm typecheck:build-gaps` | Server build + gap typecheck | — |
| `pnpm build` | Links + recursive build | Server build also builds runner vendor |
| `pnpm test:e2e` | Playwright board e2e | Opt-in; not on every change |
| `pnpm test:release-smoke` | Release smoke | Opt-in |
| `pnpm test:lifecycle-baseline` | Lifecycle baseline harness | `tests/lifecycle-baseline/run.mjs` |
| `pnpm test:runner-acceptance` | Runner acceptance suite | Separate Vitest config |
| `pnpm smoke:mcp-fixtures` | MCP fixture harness | Other `smoke:*` scripts exist per subsystem |

`pnpm verify` exit codes: `0` pass, `1` failure, `2` broader verification required. Do not follow exit 2
with an automatic full local run.

## Database

| Command | Purpose |
| --- | --- |
| `pnpm db:generate` | Generate a Drizzle migration (runs checks, prunes snapshots) |
| `pnpm db:migrate` | Apply pending migrations (embedded DB when `DATABASE_URL` is unset) |
| `pnpm db:backup` | `./scripts/backup-db.sh` |
| `pnpm --filter @paperclipai/db check:migrations` | Numbering, safety, compatibility checks |
| `pnpm --filter @paperclipai/db prune:snapshots` | Enforce five-snapshot retention |

## Static checks

| Command | Checks |
| --- | --- |
| `pnpm check:module-boundaries` | Module boundary rules |
| `pnpm check:no-git-push` | Forbids unapproved `git push` in adapters/runtime |
| `pnpm check:tokens` | Forbidden design tokens |
| `pnpm check:token-gates` | Token sync + cliplab character |
| `pnpm check:node-version` | Node version policy |
| `pnpm build:feature-catalog` | Regenerate the feature catalog |
| `node scripts/check-maps.mjs` | Feature/agent access map references |
| `node scripts/storybook-catalog.mjs` | Storybook catalog index |

## CLI

| Command | Purpose |
| --- | --- |
| `npx paperclipai <command>` | Safe default; passes arguments as inert `argv` |
| `node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts <command>` | Run local CLI source safely |
| `pnpm paperclipai` (fully literal lifecycle/setup commands) | Only entries in the exact allowlist in `server/src/__tests__/cli-invocation-safety.test.ts` |
| `pnpm exec paperclipai …` | Broken: the root workspace does not link the binary |

**Never** pass content-bearing values through `pnpm paperclipai` or `pnpm run <script> -- <args>`.
`pnpm` builds a shell command string and interprets backticks, `$( )`, and `$NAME` before the CLI runs
(`doc/CLI.md`). See `paperclip-cli` for the full matrix.

## Release and packaging

| Command | Purpose |
| --- | --- |
| `./scripts/release.sh canary --dry-run` | Preview a canary release |
| `./scripts/release.sh stable --date YYYY-MM-DD --print-version` | Print the version a stable would use |
| `./scripts/release.sh stable` | Publish stable (requires a soaked beta) |
| `pnpm release:canary` / `pnpm release:stable` | Script wrappers |
| `pnpm release:github` | Create the GitHub release |
| `pnpm release:rollback` | Roll back `latest` |
| `pnpm build:npm` | Build the npm artifact |
| `docker build -t paperclip-local .` | Build the standard image |

## Documentation and maps

- `doc/DEVELOPING.md` — setup, dev, test commands.
- `doc/DATABASE.md` — database setup and schema-change workflow.
- `doc/CLI.md` — CLI reference and safe invocation matrix.
- `doc/RELEASING.md`, `doc/CHANNELS.md` — release channels.
- `docs/` — user-facing product docs; `docs/api/` — public API reference.
