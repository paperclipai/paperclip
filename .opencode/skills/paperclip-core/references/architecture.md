# Paperclip architecture

Shared reference for all `paperclip-*` skills. Paths are relative to the repository root.

## 1. Workspace topology

`pnpm-workspace.yaml` includes `packages/*`, `packages/adapters/*`, `packages/plugins/*`,
`packages/plugins/examples/*`, `server`, `ui`, and `cli`. Two plugin paths are deliberately excluded
from the workspace (`packages/plugins/sandbox-providers/**` and
`packages/plugins/examples/plugin-orchestration-smoke-example`) to keep their third-party dependency
lockfiles independent. Do not add them to the root lockfile casually.

| Package | Role | Entry |
| --- | --- | --- |
| `server` (`@paperclipai/server`) | Express REST API, orchestration, workers | `server/src/index.ts` |
| `ui` (`@paperclipai/ui`) | React 19 + Vite board | `ui/src/main.tsx`, `ui/src/App.tsx` |
| `cli` (`paperclipai`) | install/onboard/doctor + control-plane client | `cli/src/index.ts` |
| `packages/db` | Drizzle schema, migrations, embedded Postgres, backup | `packages/db/src/index.ts` |
| `packages/shared` | types, constants, zod validators, API paths | `packages/shared/src/index.ts` |
| `packages/adapter-utils` | adapter contracts and shared execution utilities | `packages/adapter-utils/src/types.ts` |
| `packages/adapters/*` | built-in harness adapters | each package's `src/index.ts` |
| `packages/plugins/sdk` | plugin worker/UI/testing/bundler SDK | `packages/plugins/sdk/src/` |
| `packages/skills-catalog` | app-shipped skill catalog + manifest build | `packages/skills-catalog/src/` |
| `packages/paperclip-runner` | native runner (TS host + Rust `runner/`) | `packages/paperclip-runner/src/` |

## 2. Process boot

`server/src/index.ts` resolves configuration (`server/src/config.ts`), creates the database client from
`@paperclipai/db`, registers durable background owners, and calls `createApp(db, opts)`
(`server/src/app.ts`). `createApp` returns the HTTP server/app used by `server.listen`.

Inside `createApp`:

1. Security and observability middleware are installed first (trust proxy, request logging, tracing,
   compression, hostname guards).
2. `actorMiddleware` (`server/src/middleware/auth.ts`) resolves `req.actor` from a board session, an
   agent API key, or a run-scoped JWT.
3. A child `api` router is built and feature routers are mounted on it, for example
   `api.use("/companies", companyRoutes(db, storageService))`,
   `api.use(goalRoutes(db))`, and `api.use(issueRoutes(db, storageService, { … }))`.
4. The child router is mounted with `app.use("/api", api)` and a terminal `/api` handler returns the
   consistent not-found/error shape.
5. In dev, the Vite middleware serves `ui/`; in production, static UI assets are served from the built
   UI bundle packaged into the server payload by `scripts/prepare-server-ui-dist.sh`.

`GET /api/health` is the readiness probe used by the dev docs; company routes live under
`/api/companies/:companyId/...`.

## 3. Layering and ownership

```text
HTTP route            server/src/routes/<domain>.ts
  ↓ validates input    zod schema from @paperclipai/shared + middleware/validate.ts
  ↓ authorizes         routes/authz.ts helpers
  ↓ calls service      server/src/services/<domain>.ts (factory: <domain>Service(db))
  ↓ persists           Drizzle tables from @paperclipai/db
  ↓ records mutation   services/activity-log.ts logActivity()
```

- **Routes** own HTTP concerns: status codes, payload shape, auth checks, activity logging.
- **Services** own domain behavior and transactions. They are constructed per request/db:
  `const svc = goalService(db)`. Services are exported through `server/src/services/index.ts` in many
  domains; import the owning module directly when the barrel would create a cycle.
- **Modules** (`server/src/modules/`) own bounded-context workflows with explicit command/query
  boundaries and their own transactions — for example `agent-lifecycle`, `run-dispatch`, `wake-queue`,
  `execution-admission`, `active-run-watchdog`, `external-agents`. Do not pass a caller transaction
  into a module command; the command owns it.
- **Shared** (`packages/shared`) owns contracts only: types, constants, validators, telemetry helpers,
  API path constants. No server behavior.
- **DB** (`packages/db`) owns schema, migrations, and connection/client lifecycle.

The repository review rule `rules/module-boundaries.mdc` requires behavior to stay with its owning
module and any shared-contract change to be justified in the PR.

## 4. Extension points

| Surface | Contract | Where registered |
| --- | --- | --- |
| Agent harness | `ServerAdapterModule` (`packages/adapter-utils/src/types.ts:508`) | `server/src/adapters/registry.ts` |
| Plugin worker/UI | `PaperclipPluginManifestV1` + `definePlugin` | `server/src/services/plugin-*`, install via `/api/plugins/*` |
| Paperclip skill | `SKILL.md` package installed into `company_skills` | `packages/skills-catalog`, `server/src/routes/company-skills.ts` |
| MCP/tool connection | application → connection → catalog → profile → policy | `server/src/services/tool-access.ts` |
| Runner execution | native runtime + `packages/paperclip-runner` | `server/src/services/native-runtime/` |

## 5. Execution model

Agents do not run continuously. A wake request is admitted to a queue, coalesced when the agent is
already running, then dispatched as a `heartbeat_runs` row. The heartbeat coordinator
(`server/src/services/heartbeat.ts`) prepares environment, workspace, session and tool access, delegates
execution to the selected runtime, then settles the result and resources.

Two runtime modes exist on the same run row (`heartbeat_runs.runtime_mode`):

- `legacy` — the adapter's `execute()` runs on the server host or a configured target.
- native / runner — the Paperclip Runner protocol executes the harness, with durable checkpoints,
  sessions, and evidence under `server/src/services/native-runtime/`.

Run states are defined in `HEARTBEAT_RUN_STATUSES` (`packages/shared/src/constants.ts:1097`).

## 6. Durable background work

There is no per-feature timer fleet. Work that must happen later uses:

- `server/src/services/delivery-work-notifications.ts` — transaction-aware hints that work exists.
- `packages/db/src/work-signals.ts` — database work signals.
- `server/src/services/delivery-work-coordinator.ts` — coalescing, non-overlap, retries.
- `server/src/services/work-scheduler.ts` — in-process named deadlines (`schedule`, `cancel`,
  `nextWakeAt`). Durable rows remain the source of truth; owners restore deadlines at startup.

`rules/sleep-aware-background-work.mdc` is the review contract: no new idle scans, no
`setInterval` polling for empty work, and no unconditional `nextRunAt = now + interval`.

## 7. Client surfaces

- **Board UI** talks to the API through `ui/src/api/client.ts` (`apiFetch`) and per-domain modules in
  `ui/src/api/`. Routes and navigation are declared in `ui/src/App.tsx`.
- **CLI** uses `cli/src/client/http.ts` plus command modules in `cli/src/commands/`. The CLI can also
  call local services directly for lifecycle commands (install/onboard/doctor).
- **Agents** call `/api` with `Authorization: Bearer $PAPERCLIP_API_KEY`; mutation routes also expect
  `X-Paperclip-Run-Id` for the run audit trail (`skills/paperclip/SKILL.md`).
