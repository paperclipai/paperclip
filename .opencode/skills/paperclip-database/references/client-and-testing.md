# Database client and testing reference

## 1. Client entry points (`packages/db/src/client.ts`)

| Export | Purpose |
| --- | --- |
| `createDb(url)` | Main pooled Drizzle client; one owner per process/test |
| `databaseClientOptionsFromEnv()` | Reads `DATABASE_*` tuning variables |
| `withDedicatedDbConnection` | Exclusive session outside the main pool, for finalization locks |
| `preparedStatementStats`, `databaseConnectionBudget` | Observability |
| `createOwnedDatabaseListener`, `livenessDb`, `controllerLeaseDb`, `checkpointDb`, `fileStorageDb` | Purpose-specific clients and listeners |
| `inspectMigrations`, `applyPendingMigrations`, `migratePostgresIfEmpty` | Migration inspection/application |
| `ensurePostgresDatabase`, `resetPostgresDatabase` | Embedded Postgres helpers |
| `afterTransactionCommit` | Deferred effects after a successful commit |

Behavior that matters when writing code:

- The main pool is named `paperclip:<boot id>` so sessions are attributable in `pg_stat_activity`.
- Dedicated connections are cached and bounded (`DATABASE_DEDICATED_CONNECTION_MAX`, default 24); always
  up to four idle clients are retained per owner.
- Transient connection failures are retried only for idempotent operations
  (`server/src/database-retry.ts`). Do not wrap transactional writes in a blind retry.
- `packages/db/src/work-signals.ts` publishes database work signals used by the delivery-work
  coordinator. Await intent registration before the write in the same transaction.

Optional tuning variables (all optional; see `doc/DATABASE.md`): `DATABASE_POOL_MAX`,
`DATABASE_IDLE_TIMEOUT_SECONDS`, `DATABASE_CONNECT_TIMEOUT_SECONDS`, `DATABASE_MAX_LIFETIME_SECONDS`,
`DATABASE_APPLICATION_NAME`, `DATABASE_PREPARED_STATEMENTS`.

## 2. Embedded Postgres for tests

`packages/db/src/test-embedded-postgres.ts` exports:

- `getEmbeddedPostgresTestSupport()` — platform probe; use it to choose `describe` vs `describe.skip`.
- `startEmbeddedPostgresTestDatabase(prefix)` — starts or clones a migrated template cluster and returns
  `{ connectionString, cleanup, … }`.
- `EMBEDDED_POSTGRES_TEST_TIMEOUT_MS` — the 20-second fixture budget used by harnesses.

Template cache: a fully migrated cluster is published under
`$TMPDIR/paperclip-embedded-postgres-templates-<uid>/<key>`, keyed by embedded-postgres version, initdb
flags, and every migration file. Later suites copy it. The root is private to the OS user (`0700`,
real directory, owner-only) and is ignored when those checks fail. `PAPERCLIP_TEST_POSTGRES_TEMPLATE=0`
bypasses the cache.

External admin server: set `PAPERCLIP_TEST_POSTGRES_ADMIN_URL` to a role that can create databases. Each
fixture creates a random database and drops it at cleanup; it never stops the external server.
`DATABASE_URL` does not select this path.

Shared-server command:

```sh
node cli/node_modules/tsx/dist/cli.mjs packages/db/src/test-postgres-command.ts -- pnpm exec vitest run --project @paperclipai/db
```

## 3. Server-side harnesses

`server/src/__tests__/helpers/route-test-harness.ts` exports the standard route-test lifecycle:

```ts
import { Router } from "express";
import request from "supertest";
import { expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

const myRoutes = (_db: Db) => {
  const router = Router();
  router.get("/companies/:companyId/mine", (req, res) => {
    res.json({ companyId: req.params.companyId });
  });
  return router;
};

describeEmbeddedPostgres("my routes", () => {
  const ctx = useEmbeddedPostgres("paperclip-my-routes-");
  it("reads company data", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Acme");
    const app = routeApp(ctx.db, actor, myRoutes);
    const res = await request(app).get(`/api/companies/${companyId}/mine`);
    expect(res.status).toBe(200);
  });
});
```

`routeApp` mounts every factory at `/api` and installs the synthetic `actor` on each request; the test
should not add another path prefix or auth override.

Other useful helpers:

- `helpers/embedded-postgres.ts` — re-exports the DB test helpers.
- `helpers/drain-heartbeat-runs.ts` — drain queued/running work before deleting fixtures. Route-triggered
  heartbeats require `drainActiveRunExecutions()` plus wake admission drain.
- `helpers/truncate-with-deadlock-retry.ts` — truncation that retries deadlocks.
- `helpers/route-census-fixture.ts`, `statement-census.ts`, `database-statement-meter.ts` — query-count
  assertions.
- `helpers/isolated-test-home.ts` — isolate `PAPERCLIP_HOME` for filesystem-touching tests.

`routeApp(db, actor, ...routerFactories)` builds an Express app with a synthetic actor and the real error
handler. Use it instead of calling `createApp` unless you need full app wiring.

## 4. Test budget

`rules/test-budget.mdc` applies to `packages/db/src/**/*.test.ts`:

- No unbudgeted real-clock sleeps over one second.
- No historical SQL migration replay sprawl.
- No brittle prose-grep tests.
- No tiny standalone embedded-Postgres files; use the shared harness.

Prefer one behavior-level test in an existing suite over a new file that boots its own cluster.

## 5. Backup and restore

`packages/db/src/backup-lib.ts` implements backup/restore:

- CLI: `pnpm db:backup` (`scripts/backup-db.sh`), `paperclipai db-backup`.
- Backup is streamed/binary-aware; retention is configurable.
- Restore is guarded and should not run against a live instance without an explicit operator decision.

## 6. Debugging a migration failure

1. Read the failing check output: numbering, safety, or compatibility.
2. Inspect the generated SQL in `packages/db/src/migrations/`.
3. For safety findings on large tables, add the support index or split the statement.
4. For compatibility regressions, rewrite as expand/contract or document the staging requirement.
5. Re-run `pnpm --filter @paperclipai/db check:migrations`.
6. If the local embedded DB is wedged, stop the server, delete the local data directory, and re-run
   `pnpm dev` (it recreates and migrates the database).
