# Schema and migration reference

## 1. Schema conventions

Schema modules live in `packages/db/src/schema/` and are re-exported from
`packages/db/src/schema/index.ts`. Follow an adjacent file in the same family rather than inventing a
new style.

Typical shape (`packages/db/src/schema/budget_policies.ts`):

```ts
export const budgetPolicies = pgTable(
  "budget_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    scopeType: text("scope_type").notNull(),
    scopeId: uuid("scope_id").notNull(),
    metric: text("metric").notNull().default("billed_cents"),
    windowKind: text("window_kind").notNull(),
    amount: integer("amount").notNull().default(0),
    hardStopEnabled: boolean("hard_stop_enabled").notNull().default(true),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyScopeActiveIdx: index("budget_policies_company_scope_active_idx")
      .on(table.companyId, table.scopeType, table.scopeId, table.isActive),
    companyScopeMetricUniqueIdx: uniqueIndex("budget_policies_company_scope_metric_unique_idx")
      .on(table.companyId, table.scopeType, table.scopeId, table.metric, table.windowKind),
  }),
);
```

Rules of thumb:

- `uuid("id").primaryKey().defaultRandom()` for entity IDs.
- `companyId` foreign key plus a company-leading index for every company-scoped table.
- `timestamp(..., { withTimezone: true })`; `createdAt`/`updatedAt` default to `now()`.
- JSON payloads: `jsonb("x").$type<SharedType>()`. Import the type from `@paperclipai/shared`.
- Text status columns are typed unions via `.$type<"a" | "b">()`, with constants in shared.
- Enums are avoided; existing code uses text plus validation and, where needed, a check constraint.
- Partial indexes are used for hot predicates (`approvals_pending_retention_idx` filters `status =
  'pending'`). SQL fragments come from `drizzle-orm`'s `sql`.
- Cyclic references use `(): AnyPgColumn => table.id`.

## 2. Schema change workflow (`doc/DATABASE.md`)

1. Edit `packages/db/src/schema/*.ts`.
2. Export each new table from `packages/db/src/schema/index.ts`.
3. `pnpm db:generate` from the repo root.
4. `pnpm -r typecheck` (or the lower-memory `node scripts/typecheck-low-memory.mjs`).
5. Update `packages/shared`, `server`, and `ui` consumers.

`pnpm db:generate` runs, in order: `check:migrations`, `clean`, `tsc -p tsconfig.json`,
`drizzle-kit generate`, `prune:snapshots`.

## 3. Migration compatibility

`packages/db/src/migration-compatibility.ts` classifies each migration by its worst statement:

| Class | Previous release behavior | Examples |
| --- | --- | --- |
| `online_compatible` | keeps working; no long lock | `CREATE TABLE` (and changes to a table created in the same migration), `CREATE INDEX CONCURRENTLY`, nullable `ADD COLUMN` or constant default, `ADD CONSTRAINT ... NOT VALID`, `CREATE TYPE`, `ALTER TYPE ... ADD VALUE` |
| `requires_staging` | breaks or rejects writes | `DROP TABLE`/`DROP COLUMN`, renames, `ALTER COLUMN ... TYPE`, `SET NOT NULL`, `DROP DEFAULT`, `NOT NULL` column without default, validated `CHECK`, `UNIQUE` on an existing table, `TRUNCATE`, `DELETE` |
| `unknown` | cannot be proven | plain `CREATE INDEX` on an existing table, validated foreign key on an existing table, `VALIDATE CONSTRAINT`, `UPDATE` backfill, `DO` block, `CREATE OR REPLACE FUNCTION`, triggers on existing tables, `DROP INDEX`, `DROP CONSTRAINT`, lock/duration hazards |

A migration takes the worst class of its statements. For an existing table, hand-edit generated SQL:
append `NOT VALID` to a foreign key and use `CREATE INDEX CONCURRENTLY`. A file that uses `CONCURRENTLY`
must also be added to `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS` in `packages/db/src/client.ts`; otherwise
the migrator runs it inside a transaction and the compatibility guard rejects it. Every statement in
such a file must be safe to repeat (`IF NOT EXISTS`), because a failed run restarts from the first
statement. Cloud stacks that serve two releases refuse `requires_staging` migrations during a rolling
deploy; split them into expand and contract releases.

## 4. Snapshot retention

`packages/db/src/migrations/meta/*_snapshot.json` describe schema state for future generation; they are
not backups. Keep the five newest, ordered by numeric migration prefix. `prune:snapshots` implements
this. Deleting old snapshots belongs in the same PR as the new migration. SQL files and every
`_journal.json` entry are permanent.

After a merge, rebase, or renumbering, re-run:

```sh
pnpm --filter @paperclipai/db prune:snapshots
```

## 5. Migration safety checks

`check:migrations` runs three checks:

- `check-migration-numbering.ts` — sequential numbering and journal consistency.
- `check-migration-safety.ts` — finds mutations of known-large tables without support indexes and
  non-concurrent index creation, compared against `migration-safety-baseline.ts`.
- `migration-compatibility.ts --check` — refuses a compatibility regression against the committed
  manifest.

Fix the migration or update the baseline with justification; do not silence the check.

## 6. Backfill checklist (`doc/DATABASE.md`)

- Create the index that supports the batch predicate before the loop.
- Batch by an indexed key (keyset), never by repeatedly scanning for the next unprocessed row.
- Split schema changes, index creation, and data backfill into separate phases with clear locking.
- Keep statements idempotent and restartable where possible.
- Prefer `NOT VALID` constraints plus a later `VALIDATE CONSTRAINT` release.

## 7. Local database

- `DATABASE_URL` unset → embedded PostgreSQL at `~/.paperclip/instances/default/db/`.
- Reset local dev by deleting that directory; do not rewrite migration history.
- External PostgreSQL: `docker compose up -d` (PostgreSQL 17 on `localhost:5432`) and
  `DATABASE_URL=postgres://paperclip:paperclip@localhost:5432/paperclip pnpm db:migrate`.
- Pooled deployments: keep `DATABASE_URL` on the runtime pooler and set `DATABASE_MIGRATION_URL` to a
  direct connection. Set `DATABASE_PREPARED_STATEMENTS=false` only when the pooler cannot support named
  prepared statements.
