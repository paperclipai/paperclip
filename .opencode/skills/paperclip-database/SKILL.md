---
name: paperclip-database
description: >-
  Work with Paperclip's PostgreSQL layer: Drizzle schema modules, generated
  migrations and the five-snapshot retention rule, migration compatibility,
  embedded Postgres, the database client and pools, and DB-backed tests. Use for
  adding or changing tables/columns/indexes, debugging migrations, or writing
  embedded-Postgres fixtures.
  Trigger paths: `packages/db/src/schema/`, `packages/db/src/migrations/`, `packages/db/src/client.ts`.
---

# Paperclip Database

PostgreSQL via Drizzle ORM. The schema in `packages/db/src/schema/` and its tests describe current
state; `doc/DATABASE.md` holds setup and the rules that apply to every schema change.

## Purpose and scope

This skill governs the data model, migration generation, client lifecycle, and database test fixtures.
It delegates HTTP shape to `paperclip-api-routes`, contract synchronization to `paperclip-core`, and
verification lanes to `paperclip-verify-release`.

## Activation and collaboration

Load this skill when a change persists anything, when a migration fails a check, or when a test needs a
database. Load `paperclip-api-routes` in the same turn whenever the new state is exposed over HTTP, and
`paperclip-governance` when the state carries authority (permissions, budgets, approvals, secrets).

Read [references/schema-and-migrations.md](references/schema-and-migrations.md) for schema conventions,
compatibility classes, snapshot retention, and backfill rules. Read
[references/client-and-testing.md](references/client-and-testing.md) for pool/client behavior, embedded
Postgres, and test harnesses.

## Verified source map

```text
packages/db/src/schema/                 203 table modules; one family per file
packages/db/src/schema/index.ts         every exported table; add new exports here
packages/db/src/migrations/             generated SQL + meta/_journal.json + snapshots
packages/db/src/client.ts               createDb, pools, migration inspection/apply
packages/db/src/migrate.ts              pnpm db:migrate entry point
packages/db/drizzle.config.ts           schema from dist/schema/*.js, out src/migrations
packages/db/src/check-migration-numbering.ts
packages/db/src/check-migration-safety.ts
packages/db/src/migration-compatibility.ts
packages/db/src/test-embedded-postgres.ts
packages/db/src/backup-lib.ts
rules/database-migration-snapshots.mdc
doc/DATABASE.md
```

## Verified commands

```bash
pnpm db:generate                                         # compile db + drizzle-kit generate + prune snapshots
pnpm db:migrate                                          # apply pending migrations
pnpm --filter @paperclipai/db check:migrations           # numbering + safety + compatibility
pnpm --filter @paperclipai/db prune:snapshots            # keep the five newest snapshots
pnpm --filter @paperclipai/db generate                   # underlying package script
pnpm --filter @paperclipai/db typecheck                  # checks + tsc
pnpm -r typecheck                                        # repo-wide contract check
pnpm db:backup                                           # ./scripts/backup-db.sh
```

`pnpm db:generate` compiles `packages/db` first because `drizzle.config.ts` reads compiled
`dist/schema/*.js`. It writes SQL to `packages/db/src/migrations/` and prunes old snapshots itself.

## Execution workflow

1. Edit the owning schema file in `packages/db/src/schema/`. Reuse an existing table family before
   creating a new file.
2. Export every new table (and new inferred types) from `packages/db/src/schema/index.ts`.
3. Run `pnpm db:generate` from the repo root. Inspect the generated SQL; drizzle may emit constructs
   that need hand edits for online compatibility (see below).
4. Update the contract layers that consume the schema: `packages/shared` validators/types, server
   services/routes, UI API clients and pages.
5. Run `pnpm --filter @paperclipai/db check:migrations`, then `pnpm -r typecheck`.
6. Add a focused test at the owning layer. For route/service behavior, use the embedded-Postgres
   harnesses in `server/src/__tests__/helpers/`.
7. Run `pnpm verify` for the selected test set.

## Guardrails and verification

- **Company scope.** New domain tables carry `company_id` with a foreign key and company indexes, unless
  the table is one of the documented instance-wide exceptions in `rules/company-scope-exceptions.mdc`.
- **Contracts.** A schema change without matching `packages/shared` and server updates is incomplete
  (`AGENTS.md` §5.2).
- **Snapshot retention.** Keep only the five newest `*_snapshot.json` files. Pruning removes snapshots
  only — never historical SQL migrations or `_journal.json` entries
  (`rules/database-migration-snapshots.mdc`).
- **Online compatibility.** Every migration is classified `online_compatible`, `requires_staging`, or
  `unknown` by `packages/db/src/migration-compatibility.ts`. Cloud serves two releases against one
  database. Prefer expand/contract: add nullable/constant-default columns and `NOT VALID` constraints
  first; contract in a later release.
- **Backfills.** Create the support index for the batch predicate before a loop, batch keyset-style, and
  split schema, index, and data phases (`doc/DATABASE.md`). Unindexed backfill loops have caused
  O(n²) migrations (migration 0126).
- **No destructive local shortcuts.** Do not edit applied migrations to fix a local database; delete the
  embedded data directory to reset local dev (`~/.paperclip/instances/default/db/`) or add a new
  migration.
- **Tests.** Do not point tests at a developer's `DATABASE_URL`; use
  `startEmbeddedPostgresTestDatabase`, `PAPERCLIP_TEST_POSTGRES_ADMIN_URL`, or the harnesses.
- **Secrets.** Database URLs and passwords are secrets; never paste real values into code, docs, or
  skill files.
