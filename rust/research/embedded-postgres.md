# Research: `embedded-postgres` (npm) → `postgresql_embedded` (Rust)

Date: 2026-12-05. Scope: ADR-005 (drop-in compatible) and ADR-008 (sqlx + `postgresql_embedded`),
`rust/DECISIONS.md:49-80`. Question: can an existing Paperclip instance's data directory be opened by
the Rust app unchanged, and can the Rust migration runner continue the Node app's migration history?

Source abbreviations:
- **PE** = `theseus-rs/postgresql-embedded` at commit `5d93f1a` (HEAD on 2026-12-05), crate version
  0.22.0 (`Cargo.toml:25`; crates.io `max_version` 0.22.0, published 2026-10-21).
  Base URL: `https://github.com/theseus-rs/postgresql-embedded/blob/5d93f1a31e55bd761967416f84fcd2a73799bac7/`
- **PB** = `theseus-rs/postgresql-binaries` at commit `3089775`.
  Base URL: `https://github.com/theseus-rs/postgresql-binaries/blob/308977531539e5732afee8ad67f6e51056ff7413/`
- **NP** = `node_modules/.pnpm/embedded-postgres@18.1.0-beta.16_patch_hash=55uhvnotpqyiy37rn3pqpukhei/node_modules/embedded-postgres/`
- **NB** = `node_modules/.pnpm/@embedded-postgres+linux-x64@18.1.0-beta.16/node_modules/@embedded-postgres/linux-x64/`
- **DZ** = `node_modules/.pnpm/drizzle-orm@0.45.2_…/node_modules/drizzle-orm/`
- **SQLX** = `launchbadge/sqlx` at commit `8d44fea` (`https://github.com/launchbadge/sqlx/blob/8d44fea7e6dc80c91b4b7811f269bd38818b19e3/`)

---

## 1. How Paperclip uses it

### Where it is started
Embedded Postgres is started from four places, all using the same constructor options:
- Server: `server/src/index.ts:553-761`, the main path.
- `pnpm db:migrate`: `packages/db/src/migration-runtime.ts:91-183`, entry point `packages/db/src/migrate.ts:4-27`.
- CLI worktree seeding: `cli/src/commands/worktree.ts:1105-1175`.
- CLI routines: `cli/src/commands/routines.ts:110-145`.

Tests use a separate helper with the same initdb flags (`packages/db/src/test-embedded-postgres.ts:128`).

The package is declared in `packages/db/package.json:53`, `server/package.json:105` and `cli/package.json:67`. The patch is wired in `package.json:117` and `pnpm-workspace.yaml:20`.

### Data directory location and layout
- **Mode selection.** The app uses embedded mode unless a connection string is set. It checks, in order:
  1. the `DATABASE_URL` env var,
  2. `DATABASE_URL` in the instance `.env`,
  3. `config.database.mode == "postgres"` with a `connectionString`.

  See `packages/db/src/runtime-config.ts:184-221` and `server/src/index.ts:544-553`.
- **Default data directory:** `<PAPERCLIP_HOME or ~/.paperclip>/instances/<PAPERCLIP_INSTANCE_ID or "default">/db`
  (`packages/shared/src/home-paths.ts:16-35,55-60`). `config.database.embeddedPostgresDataDir` overrides it, with `~` expanded (`packages/db/src/runtime-config.ts:224-227`, `server/src/config.ts:391-394`). A legacy `pglite` mode is renamed to embedded-postgres (`runtime-config.ts:104-134`).
- **Layout:** a standard PostgreSQL 18 cluster created by initdb. Paperclip treats the directory as initialised when `PG_VERSION` exists (`server/src/index.ts:613-614`). It reads the `postmaster.pid` fields: line 1 is the pid, line 2 the data dir, line 4 the port (`server/src/embedded-postgres-owner.ts:5-11`).

  A fresh initdb from the bundled binary produces `PG_VERSION` = `18`, plus `base global pg_wal pg_xact … postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf`. I verified this by running `NB/native/bin/initdb` with Paperclip's flags in a temp dir, which I then deleted.

### Postgres version
- PostgreSQL **18.1**: `NB/native/bin/postgres --version` prints `postgres (PostgreSQL) 18.1`. The npm version is 18.1.0-beta.16 (NP `package.json`).

### Port selection
- The configured port is `config.database.embeddedPostgresPort`, default **54329** (`packages/db/src/runtime-config.ts:224`, `server/src/config.ts:394`).
- **Server:**
  - If `postmaster.pid` names a live pid, the server reuses that cluster. It takes the port from line 4 of the pid file and verifies the data dir both in the file and through `SHOW data_directory`.
  - Otherwise, if a Postgres server is reachable on the configured port and reports this data dir, the server adopts it.
  - Otherwise it calls `detect-port(configuredPort)` (`server/src/index.ts:638-666`). detect-port tries `port … port+9` against several hosts and then falls back to a **random** port (`node_modules/.pnpm/detect-port@2.1.0/node_modules/detect-port/dist/commonjs/detect-port.js:31-50`).
- **`migration-runtime.ts` and the CLI:** these use their own `findAvailablePort`. It walks `port … port+19` on 127.0.0.1 and then throws (`packages/db/src/migration-runtime.ts:55-78`, `cli/src/commands/worktree.ts:1138`).
- No `listen_addresses` is passed, so the cluster uses the `postgresql.conf` default (`localhost`). Clients always connect to `127.0.0.1` (`server/src/index.ts:740,746`).

### initdb flags (new clusters only)
Paperclip passes these options (`server/src/index.ts:667-676`):
- `user: "paperclip"`, `password: "paperclip"`
- `initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"]`

The library prepends its own arguments (NP `dist/index.js:129-136`): `--pgdata=<dir> --auth=password --username=paperclip --pwfile=<tmp file containing "paperclip\n"> --lc-messages=C`. The default `authMethod` is `'password'` (NP `dist/index.js:33`).

A fresh cluster made with these flags has:
- `pg_hba.conf` set to `password` for local, 127.0.0.1/32 and ::1/128 (including replication)
- `lc_messages`, `lc_monetary`, `lc_numeric` and `lc_time` = C
- `timezone` = the host timezone at initdb time
- `data_checksums=on`, `block_size=8192`, `wal_segment_size=16MB`

I observed all of this on the temp cluster. PG18 initdb turns checksums on by default (https://www.postgresql.org/docs/18/release-18.html).

**The only role is `paperclip`. There is no `postgres` role.**

The `paperclip` database is created on demand with
`create database "paperclip" encoding 'UTF8' lc_collate 'C' lc_ctype 'C' template template0`
(`packages/db/src/client.ts:1648-1668`, called from `server/src/index.ts:740-744`).

### postgres flags and process lifecycle
- `postgresFlags` is never set (`server/src/index.ts:667-676`). The library runs `postgres -D <dir> -p <port>` directly as a **child process**, with `LC_MESSAGES=C`. It resolves `start()` when stderr contains `database system is ready to accept connections`, with no timeout (NP `dist/index.js:161-196`).
- `stop()` sends `SIGINT` to the child, which is PostgreSQL's fast shutdown (NP `dist/index.js:204-237`).
- The library registers an `async-exit-hook` that stops every instance on exit (NP `dist/index.js:352-366`). Paperclip suppresses that hook and stops Postgres itself, in order, from its shutdown path (`server/src/index.ts:559-566`, `server/src/shutdown.ts:241-306`).
- **Stale lock file:** before `start()`, Paperclip deletes a stale `postmaster.pid` whose pid is no longer alive (`server/src/index.ts:693-696`).
- **Supervisor:** the server watches the child's `exit` event and restarts it up to 3 times, after 0, 250 and 1000 ms. Before each restart it refuses if a live pid is recorded. When recovery is exhausted it sends SIGTERM to the server (`server/src/embedded-postgres-supervisor.ts:29-92`, `server/src/index.ts:707-736`).
- **Root:** when running as root, the library runs Postgres as the `postgres` OS user or refuses to start (NP `dist/index.js:296-329`).
- **Linux library path:** Paperclip prepends `NB/native/lib` to `LD_LIBRARY_PATH` and creates `libX.so.N` symlink aliases there (`packages/db/src/embedded-postgres-native.ts:51-85`).

### The patch (`patches/embedded-postgres@18.1.0-beta.16.patch`)
1. **`LC_MESSAGES_LOCALE`** changes from `'en_US.UTF-8'` to `'C'` (patch hunk 1, NP `dist/index.js:26`). The value is passed to initdb as `--lc-messages`. Clusters therefore never depend on an `en_US.UTF-8` OS locale, and server messages stay in English/C.
2. **initdb and postgres environment.** Both are spawned with `{...process.env, LC_MESSAGES: 'C'}` instead of an environment containing only `LC_MESSAGES` (hunks 2-3, NP `dist/index.js:136,180`). As a result `PATH`, `LD_LIBRARY_PATH` (needed for the native lib aliases above), `TZ` and similar variables reach the Postgres processes.

### Migration runner (summary; details in section 4)
- Paperclip **does not use drizzle's `migrate()`**. It runs its own per-file executor over drizzle's files and drizzle's history table (`packages/db/src/client.ts:931-1047, 1568-1610`).
- **Server startup** (`server/src/index.ts:383-439, 747-753`):
  1. `inspectMigrations`
  2. `reconcilePendingMigrationHistory`
  3. if migrations are pending, they are applied automatically on first run. Otherwise the user is prompted, or `PAPERCLIP_MIGRATION_AUTO_APPLY=true` applies them; if neither happens, startup is refused.

---

## 2. Binary provenance

| | npm `embedded-postgres` (today) | `postgresql_embedded` (theseus) |
|---|---|---|
| Wrapper | leinelissen/embedded-postgres (NP `package.json` `repository`) | theseus-rs/postgresql-embedded |
| Binary source | Per-platform npm packages `@embedded-postgres/{darwin-arm64,darwin-x64,linux-arm,linux-arm64,linux-ia32,linux-ppc64,linux-x64,windows-x64}` (NP `package.json` `optionalDependencies`; selection in NP `dist/binary.js:2-40`). Repackaged from **zonky** embedded-postgres-binaries (NB `README.md`, "Credits and Licensing"). | GitHub releases of **theseus-rs/postgresql-binaries**, built from source (PB `README.md:7-31`). PE's default `releases_url` is the theseus URL (PE `postgresql_embedded/src/settings.rs`, `Settings::new`). In PE 0.22 there is **no zonky feature**: features are `bundled`, `theseus`, TLS flavours, `blocking`, `tokio`, `indicatif` (PE `postgresql_embedded/Cargo.toml [features]`, `postgresql_archive/Cargo.toml [features]`). |
| Contents | Only `initdb`, `pg_ctl` and `postgres` (NB `native/bin`), plus bundled `libicu*.so.60`, `libssl/libcrypto.so.1.1`, `libxml2`, `libz`, `liblzma` (NB `native/lib`; `ldd` of `postgres`). Contrib is included: `pg_trgm.control`, `fuzzystrmatch.control` (NB `native/share/postgresql/extension`). | Full `install-world-bin` plus `make -C contrib install`. Built with `--with-icu --with-openssl --with-libxml --with-libxslt --with-lz4 --with-zstd --with-uuid=ossp --with-python --enable-integer-datetimes`, default block and segment sizes (PB `dockerfiles/Dockerfile.linux-gnu:62-81`). |
| PG 18 | 18.1 only (beta.16) | 18.0.1 to **18.7.0** published. Assets: `postgresql-18.7.0-{aarch64,x86_64}-{unknown-linux-gnu,unknown-linux-musl,apple-darwin}` and `…-pc-windows-msvc.tar.gz` (GitHub API `repos/theseus-rs/postgresql-binaries/releases`, queried 2026-12-05). |
| Linux host requirement | Built against an old base: bundled ICU 60 and OpenSSL 1.1 point to an Ubuntu 18.04-era image (NB `native/lib`) | **glibc ≥ 2.36** (Debian 12 base) for GNU targets. musl archives are *dynamically linked* against musl 1.2.4 (PB `docs/support-policy.md:8-11`, `README.md:9`). |
| macOS requirement | darwin-arm64 / darwin-x64 npm packages | Deployment target macOS 15.0; "older macOS is not certified" (PB `docs/support-policy.md:12`) |
| Fetch mode | Installed by npm at install time | Downloaded at **runtime** into `~/.theseus/postgresql/<version>` unless built with feature `bundled`, which downloads at build time for `POSTGRESQL_VERSION` (e.g. `=18.7.0`) and embeds the archive in the binary (PE `postgresql_embedded/src/settings.rs:108`; PE `postgresql_embedded/README.md:124-126,151,165-167`; PE `postgresql_embedded/build/bundle.rs:22-80`; PE `postgresql_embedded/src/postgresql.rs:197-200`). |

**On-disk compatibility.** Both builds are PostgreSQL 18 with default `BLCKSZ` and WAL segment size and 64-bit integer datetimes, so `pg_control` is compatible. PostgreSQL guarantees that minor releases do not change the internal storage format, so 18.1 ↔ 18.7 can be swapped in both directions (https://www.postgresql.org/support/versioning/).

Locale is `C` both for the cluster and for the `paperclip` database (`client.ts:1663`), and no migration uses a `COLLATE` clause or an ICU collation (grep of `packages/db/src/migrations`). So the zonky ICU 60 vs theseus ICU difference, and glibc collation versions, do not affect existing indexes.

Migrations need only the `pg_trgm` and `fuzzystrmatch` extensions (the only two `CREATE EXTENSION` statements in `packages/db/src/migrations`, with 60 uses of `gin_trgm_ops`). The theseus builds include both, because they install contrib (PB `Dockerfile.linux-gnu:81`).

---

## 3. `postgresql_embedded` fit

API surface (PE `postgresql_embedded/src/postgresql.rs`):
- `new` (line 67), `status` (90), `settings` (104), `setup` (175), `start` (292), `stop` (364), `create_database` (402), `database_exists` (435), `drop_database` (463).
- `install` (197) and `initialize` (254) are **private**.

`Settings` has these public fields: `releases_url, version, installation_dir, password_file, data_dir, host, port, username, password, temporary, timeout, configuration, trust_installation_dir, socket_dir` (https://docs.rs/postgresql_embedded/latest/postgresql_embedded/struct.Settings.html).

| Requirement | Supported? | Evidence |
|---|---|---|
| Point at an existing data dir | Yes, via `data_dir` | docs.rs `Settings` |
| Skip initdb for an existing cluster | Yes. `setup()` runs `initialize()` only when `data_dir/postgresql.conf` is missing (Paperclip checks `PG_VERSION` instead) | PE `postgresql.rs:157-159,184-186` |
| PG 18 | Yes. `version: VersionReq` with any published 18.x; pin with `=18.x.y` | docs.rs `Settings`; PB releases |
| Configurable port | Yes. `port`; `0` means a random free port found by binding `0.0.0.0:0` | PE `postgresql.rs:293-296`; PE `settings.rs:112` |
| Port collision walk (54329 → +N) | **No.** The caller must do it | PE `postgresql.rs:292-356` |
| Configurable user/password | Only partly: `username`/`password` are used to build connection URLs, but **initdb always uses `postgres`** and `get_pool()` (used by `create_database`, `database_exists`, `drop_database`) **forces `postgres`** | PE `postgresql.rs:265-270, 388-394`; PE `settings.rs:31` |
| Configurable initdb args | **No.** Hard-coded `--username=postgres --auth=password --pwfile --encoding=UTF8`; no locale and no lc-messages | PE `postgresql.rs:265-270` |
| Server flags | `configuration` map → `-c key=value`, appended **after** a hard-coded `-F -p <port>` | PE `postgresql.rs:319-329` |
| Process model | `pg_ctl start -w -l <data_dir>/start.log -o "<opts>"`, so the server is daemonised and is not a child process; stop is `pg_ctl stop -m fast -w` | PE `postgresql.rs:330-336, 369-373` |
| Platforms | linux x86_64/aarch64 (gnu, musl), macOS aarch64/x86_64, Windows x64/arm64 | PB `README.md:20-31` |
| Bundled vs download | Both, via feature `bundled` + `POSTGRESQL_VERSION` | PE `README.md:124-126,165-167` |

**Conclusion.** For *opening an existing cluster*, `postgresql_embedded` works when configured with:
- `data_dir` set to the instance db dir
- `temporary=false`
- `username`/`password` = `paperclip`
- `configuration{"fsync":"on"}`
- a long `timeout`
- the `bundled` feature

Even then, the crate's defaults and helpers are wrong for Paperclip. For *creating a new cluster* that is identical to what the Node app creates, `setup()` cannot be used, because it creates the `postgres` superuser with no `--locale=C`.

---

## 4. Migration bookkeeping

### What drizzle itself does (for reference)
- **Reading migrations:** `readMigrationFiles` reads `meta/_journal.json`. For each entry it reads `<tag>.sql`, splits it on `--> statement-breakpoint`, takes `folderMillis = entry.when`, and computes `hash = sha256(file contents as UTF-8 string)` in hex (DZ `migrator.js:3-29`).
- **History table:** `drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)` (DZ `pg-core/dialect.js:44-53`).
- **Deciding what to apply:** drizzle applies every migration whose `folderMillis` is greater than the **latest `created_at`**. It applies all of them in **one transaction** and inserts `(hash, folderMillis)` for each (DZ `pg-core/dialect.js:56-70`).

### What Paperclip actually does (the contract the Rust runner must reproduce)
Source: `packages/db/src/client.ts`.

**History table and files**
- **Table:** `__drizzle_migrations`. Paperclip looks for it in schema `drizzle` first, then `public`, then any other schema (`1480-1497`). If missing, it creates `drizzle.__drizzle_migrations(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)` (`788-804`). The column set is discovered at run time, and an optional `name` column is honoured (`806-857, 1066-1079, 1331-1334`).
- **Available migrations:** every `*.sql` file in `migrations/`, sorted by `localeCompare` (`694-700`). Today that is 513 files. `_journal.json` has 513 entries with `idx` 0..514; idx 126, 130 and 177 are missing (computed from `packages/db/src/migrations/meta/_journal.json`).

**Applied, pending and ordering**
- **Applied-set detection** (`1322-1378`). Paperclip computes the **sha256 hex of each file's contents** and maps hashes to file names (`1049-1064`). Applied = file names whose hash appears in the table. There is one alias: `0355_agent_tool_definition_hooks.sql` also matches the legacy hash `7ac76adac0220da522c78e51da20490aeb0f90512b4370a05af9f8dd0f75eda6` (`1057-1059`). Fallbacks when no hash resolves: compare `created_at` against journal `when`, then `id` against journal position.
- **Pending** = available minus applied (`1543`). It is **not** "created_at > last". That distinction matters: journal `when` values are **not monotonic**. There are 19 inversions, e.g. 0007→0008, 0016→0017 and 0511→0512 (computed from `_journal.json`). Stock drizzle `migrate()` would therefore silently skip migrations on these databases.
- **Order of application:** journal `idx` order, with ties and unknown files falling back to name order (`739-751`).

**Applying a migration**
- **Locking:** session advisory lock `pg_try_advisory_lock(hashtextextended('paperclip:migrations', 0))`, polled every 100 ms on one reserved connection (`943-955, 1035-1042`).
- **Per file** (`959-1034`):
  - Split on `--> statement-breakpoint`, trim each part, drop empty parts (`121-126`).
  - **Statement rewrite:** any `ALTER TABLE "x" DROP CONSTRAINT <name>` without `IF EXISTS` gets `IF EXISTS` added. This is done at run time only; the file and its hash are unchanged (`989-995`).
  - Run each statement with `sql.unsafe`, i.e. postgres.js simple query.
  - **Transaction scope:** each file runs in **its own transaction** (`runInTransaction`, `755-768`), except the files in `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS` (65 names, `861-929`), which run without a wrapping transaction because they use `CREATE INDEX CONCURRENTLY` or batch commits.
  - **Index repair:** for those files, before each `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS "<name>"`, an existing **invalid** `public.<name>` index is dropped concurrently (`973-988`).
  - **Special pair:** `0466_drop_project_environment.sql` and `0467_fair_human_torch.sql` are verified by fixed sha256 values (`15-20`). They are applied together in one transaction with `LOCK TABLE projects`, a temp-table snapshot of `environment_id`, and a restore (`1007-1028`).
  - **History row:** after each file, Paperclip inserts `hash` (and `name` if that column exists) and `created_at = max(latest created_at + 1, journal when)` (`824-857`).

**Reconciliation and edge cases**
- **History reconciliation** (`1385-1478`, called from `server/src/index.ts:391` and `client.ts:1592`). For each pending file in order, if every statement's postcondition already holds, Paperclip inserts or bumps the history row without executing anything. Postconditions cover table, column, column type, index, constraint, function and trigger, plus two specific heartbeat data repairs (`1230-1320`). The pass stops at the first file it cannot prove.
- **Empty database with no table:** bootstraps with the same per-file executor (`1572-1581`).
- **Non-empty database with no table:** refuses (`1583-1587`).

### Is `sqlx::migrate` compatible? No.
- sqlx records migrations in `_sqlx_migrations(version BIGINT PRIMARY KEY, description, installed_on, success, checksum BYTEA, execution_time)` (SQLX `sqlx-postgres/src/migrate.rs:130-136`). The checksum is SHA-384 (SQLX `sqlx-core/src/migrate/migration.rs:1,86`).
- sqlx parses `<version>_<description>.sql` (SQLX `sqlx-core/src/migrate/source.rs:219`) and uses only a whole-file `-- no-transaction` marker (`source.rs:274`).
- It knows nothing about `__drizzle_migrations`, sha256 hashes, statement-breakpoints, the per-file exceptions, the 0466/0467 pair, the advisory lock or reconciliation. On an existing instance it would try to re-run all 513 files.
- **Do not use `sqlx::migrate!`.**

### What a compatible Rust runner must do
1. Embed the same `migrations/*.sql` and `meta/_journal.json`, byte for byte.
   - **Hash the raw file bytes** with sha256 → lowercase hex. This equals Node's `createHash('sha256').update(utf8String)` for every current file: all 513 files are valid UTF-8 with no BOM and no CRLF, checked with Node over the directory. Keep a CI check that the files stay valid UTF-8.
2. Discover the table the way `discoverMigrationTableSchema` does, and the column set, then compute applied and pending sets by **hash membership**, including the 0355 legacy-hash alias. Reuse the `created_at`/`id` fallbacks only if they are needed for parity.
3. Take the same advisory lock key `hashtextextended('paperclip:migrations', 0)` on one dedicated connection. This also lets a Node and a Rust process exclude each other.
4. For each file:
   - Split exactly as `splitMigrationStatements` does.
   - Apply the `DROP CONSTRAINT` → `DROP CONSTRAINT IF EXISTS` rewrite.
   - Execute each part as a **simple query** (sqlx `raw_sql`/`Executor::execute` on `&str` without binds). Parts may contain several statements.
   - Wrap the file in a transaction unless it is on the top-level list.
   - Apply the invalid-index pre-drop and the 0466/0467 special case.
   - Insert the history row with the same `created_at` rule.
5. Port `reconcilePendingMigrationHistory` and its postcondition checks. Otherwise a restored or drifted database that the Node app would repair will be refused.
6. Port the `ensureMigrations` policy: auto-apply on first run, prompt or `PAPERCLIP_MIGRATION_AUTO_APPLY` otherwise, and refuse a non-empty database that has no history table.
7. Move `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS` and `PROJECT_ENVIRONMENT_OVERLAP` into data shared by both runners. Better still, generate them from one source, so that a migration added to the Node app is not applied differently by Rust.

---

## 5. Semantic traps

1. **`temporary` defaults to `true`, and `Drop` then runs `remove_dir_all(data_dir)`.** Forgetting `temporary=false` deletes the user's database (PE `settings.rs:115`; PE `postgresql.rs:534-540`).
2. **`-F` (fsync off) is always passed.** The Node app never disables fsync. It must be overridden with `configuration{"fsync":"on"}`. I verified that a later `-c fsync=on` wins: `postgres -F -c fsync=on -C fsync` → `on`, but `-c fsync=on -F` → `off`, using NB's postgres 18.1. PE puts `-F` first (PE `postgresql.rs:320-329`). Add a startup assertion `SHOW fsync = on`.
3. **The superuser is hard-coded to `postgres`** for initdb and for `create_database`, `database_exists` and `drop_database` (PE `postgresql.rs:265-270,388-394`). Paperclip clusters have only the `paperclip` role, so these helpers fail on existing instances. Use our own sqlx code instead, with the same `CREATE DATABASE … lc_collate 'C' lc_ctype 'C' template template0` (`client.ts:1663`).
4. **New-cluster parity.** PE's initdb omits `--locale=C` and `--lc-messages=C` and uses the `postgres` user. A new instance created through `setup()` would differ from one created by Node: it would inherit the host locale (e.g. `en_US.UTF-8` collation for `template1`/`postgres`) and have no `paperclip` role. `install()` and `initialize()` are private (PE `postgresql.rs:197,254`). So initdb must be run directly, either via the binary dir (`Settings::binary_dir()`) or via `postgresql_commands::InitDbBuilder`, with Paperclip's exact flags *before* calling `setup()`.
5. **Initialised check differs.** PE checks `postgresql.conf` (PE `postgresql.rs:157-159`); Paperclip checks `PG_VERSION`. A half-initialised directory is handled differently. Check `PG_VERSION` ourselves first.
6. **`status()` returns `Started` whenever `postmaster.pid` exists**, even a stale one (PE `postgresql.rs:90-100,161-165`). Combined with `Drop` (PE `postgresql.rs:523-532`), a `PostgreSQL` value that represents an *adopted* server would `pg_ctl stop` that server when dropped. The Node app never stops a server it did not start (`server/src/index.ts:639-645`, `stop: async () => {}` in `migration-runtime.ts:121,135`). Never construct a `PostgreSQL` value for an adopted cluster, or hold it in `ManuallyDrop`.
7. **Process model.** PE uses `pg_ctl start`, which daemonises Postgres, so there is no child `exit` event. The supervisor's restart-on-exit (`server/src/embedded-postgres-supervisor.ts`) needs to be rebuilt by polling the `postmaster.pid` pid or a connection. Alternatively, spawn `postgres` as a child as the Node library does, using PE only for binaries. Server log output goes to `<data_dir>/start.log`, a new file in the data dir, instead of the in-memory log buffer used for error messages (`server/src/index.ts:577-607`).
8. **Startup timeout.** PE's default timeout is 5 s for every command (PE `settings.rs:116`). Node waits without limit for "ready to accept connections" (NP `dist/index.js:187-194`). Crash recovery on a large cluster can exceed 5 s. Set `timeout: None` or a large value.
9. **Port behaviour.** PE does not walk ports, and `port: 0` binds `0.0.0.0` to choose one (PE `postgresql.rs:293-296`). Keep Paperclip's own logic:
   - reuse via the `postmaster.pid` port plus a `data_directory` check
   - adopt a reachable server
   - otherwise `detect-port` semantics on the server (port..port+9, then random) and port..port+19 then error in migrate/CLI

   The configured port is not rewritten when a different port is chosen.
10. **Stale `postmaster.pid`.** Paperclip deletes it when the pid is dead before starting (`server/src/index.ts:693-696`). Keep that behaviour, or `pg_ctl` may refuse to start or `status()` may report incorrectly.
11. **Runtime download.** Without `bundled`, the first start downloads from GitHub into `~/.theseus/postgresql` (PE `settings.rs:108`; `postgresql.rs:197-200`). That is a new network dependency and a new directory outside `~/.paperclip`. Use `bundled` with a pinned `POSTGRESQL_VERSION=18.x.y`.
12. **Host ABI.** theseus Linux GNU builds need **glibc ≥ 2.36** (PB `support-policy.md:10`). Ubuntu 22.04 (2.35), Debian 11 and RHEL 9 (2.34) would not run them. The musl builds are dynamically linked against musl (PB `README.md:9`), so they do not work around this. The zonky binaries ship their own old ICU/OpenSSL and run on older hosts. On macOS, theseus certifies only 15.0+ (PB `support-policy.md:12`).
13. **Minor version drift.** Rust would run 18.x (e.g. 18.7) and Node runs 18.1 on the same directory. Minor-version swaps are supported by PostgreSQL, but some minor releases require post-upgrade steps such as REINDEX of specific index types. Check the 18.2–18.7 release notes before pinning. Switching back to Node (ADR-005) would run an *older* minor version against the directory.
14. **Environment and locale.** The patch makes Postgres inherit the full environment with `LC_MESSAGES=C`. PE's `PgCtlBuilder` sets `PGDATABASE=""` (PE `postgresql.rs:331`) and otherwise inherits the environment. Set `LC_MESSAGES=C` explicitly to keep server messages in C, since Paperclip's error formatting reads them (`packages/db/src/embedded-postgres-error.ts`).
15. **Root.** Node runs Postgres as the `postgres` OS user when started as root (NP `dist/index.js:296-329`). `pg_ctl` simply refuses to run as root. Decide whether root support is needed (e.g. containers).
16. **`LD_LIBRARY_PATH` alias hack.** `embedded-postgres-native.ts` is specific to the zonky packaging. Do not port it; theseus archives bundle their runtime (PB `scripts/bundle-runtime.sh`).
17. **Migrations: hash, not timestamp.** Because journal `when` is non-monotonic, any `created_at`-based "applied" logic, including stock drizzle or a naive port, will skip migrations (section 4).

---

## 6. Recommendation

**Drop-in: YES, with conditions.** An existing PG 18 data directory created by the Node app opens unchanged with theseus 18.x binaries:
- the on-disk format is the same major version, with default block/segment sizes and integer datetimes
- the `C` locale avoids collation drift
- contrib provides `pg_trgm` and `fuzzystrmatch`

`postgresql_embedded` is acceptable for **binary provisioning and start/stop of an owned cluster**, but not as the full lifecycle manager. Conditions:

1. `Settings { data_dir: <instance>/db, temporary: false, username/password: "paperclip", port: <Paperclip-selected>, timeout: None (or ≥ 60 s), configuration: {"fsync": "on"}, version: "=18.x.y" }`, feature `bundled` with `POSTGRESQL_VERSION` pinned. Assert `SHOW fsync` = on and `SHOW data_directory` = the expected path after start.
2. Paperclip-owned code keeps the existing behaviour:
   - the `PG_VERSION` check
   - adopting or reusing a running cluster via `postmaster.pid` and `data_directory`
   - port walking
   - stale pid removal
   - `ensurePostgresDatabase` through sqlx
   - the supervisor
3. For new clusters, run `initdb` directly with `--auth=password --username=paperclip --pwfile --encoding=UTF8 --locale=C --lc-messages=C`. Never let `setup()` initialise a cluster.
4. Never let a `PostgreSQL` value for an adopted cluster be dropped normally.
5. Write a hand-written migration runner that reproduces `client.ts` exactly (section 4). `sqlx::migrate` is out.
6. **Gate test before ADR-008 is final:**
   - Create a cluster with the Node app (zonky 18.1), apply all 513 migrations and seed data.
   - Stop it, open it with the Rust/theseus binary, and check that `inspectMigrations` is up to date and the data matches.
   - Then reopen it with Node.
   - Run this on linux x64, linux arm64 and macOS arm64.

If condition 7 of section 5 (process model) or the glibc floor is unacceptable, a simpler alternative is to use only `postgresql_archive` (extraction) and `postgresql_commands` from the same project, or zonky binaries, and to spawn `postgres` as a child, mirroring the Node library's ~100 lines (NP `dist/index.js:85-237`).

**Blocker to resolve:** the glibc ≥ 2.36 floor of theseus Linux binaries (PB `docs/support-policy.md:10`). If Paperclip must run on Ubuntu 22.04, RHEL 9 or Debian 11 hosts, theseus binaries cannot be the default there. The alternatives are bundling zonky 18.x binaries (the source the Node app uses), building our own, or using a container.

### Open questions for the user
1. **Minimum host OS.** Is glibc 2.36+ (Debian 12 / Ubuntu 24.04+) and macOS 15+ acceptable? If not, which binary source should be used (zonky repackaged vs a self-built theseus fork)?
2. **Which 18.x minor version to pin?** Staying on 18.1 (zonky parity, but behind on security fixes) or moving to 18.7 (theseus)? Moving means Node and Rust run different minor versions against the same directory during the transition.
3. **Bundle or download at runtime?** Bundling makes the binary roughly tens of MB larger per target; a runtime download from GitHub needs network access on first run.
4. **Is running as root (e.g. in Docker) a supported case** that needs the `postgres` OS-user fallback?
5. **Older data directories.** Do any existing instances still have a data dir from an earlier major version (e.g. PG 17 from an older embedded-postgres)? Neither the Node app nor this plan checks the `PG_VERSION` major or runs `pg_upgrade`. I found no major-version check in `server/src` or `packages/db/src`.
6. **Should the migration special cases be extracted** (the top-level-statement list, the 0466/0467 pair, the 0355 alias) into a shared data file, so that the Node and Rust runners cannot diverge while both exist?
