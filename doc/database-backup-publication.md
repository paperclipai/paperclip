# Database backup publication and deadlines

`runDatabaseBackup` writes each attempt into a private, exclusive staging directory in the target filesystem. SQL and gzip files use exclusive creation and mode 0600. The runner closes the source and output streams, runs the optional verifier, and syncs the archive before it publishes a unique final `.sql.gz` name with a no-clobber hard link. It then syncs the destination directory. On Windows only, unsupported directory open/sync errors (`EACCES`, `EINVAL`, `EISDIR`, `ENOTSUP`, `EPERM`) are tolerated, matching the config-store persistence policy. The archive is always flushed first through a write-capable handle. File flush errors, directory close errors, other I/O errors, and all POSIX directory errors remain fatal. Windows filesystems without directory sync cannot provide the same directory-entry crash-durability guarantee as POSIX; atomic no-clobber publication still applies. Existing names are never replaced. A filesystem without hard-link support fails closed.

Only the current attempt's staging directory is removed on success or failure. A process crash can leave a hidden staging directory; it is not a completed backup and is not eligible for retention. The runner never sweeps old staging directories. A failure during retention keeps the already published archive. Set `preserveExisting: true` to bypass all retention pruning during incident recovery.

The JavaScript engine reads catalog and table data on one connection in a read-only `REPEATABLE READ` transaction. Both explicit JavaScript operation and automatic fallback use bounded cursors. Date and timestamp columns, including arrays, retain PostgreSQL text instead of passing through JavaScript Date. This preserves microseconds, array bounds, BC dates and infinities. Source and restore transactions use ISO/YMD DateStyle; timestamptz text retains its offset. Sequence counters have PostgreSQL's usual non-MVCC semantics. A logical archive does not include instance files, and this change does not promise a filesystem backup.

`timeoutMs` sets a whole-operation deadline (default 30 minutes). `signal` permits caller cancellation. The deadline covers source reads, `pg_dump`, compression, and verification. Cancellation stops streams, kills and reaps the owned dump child, closes the source client, and uses a short-lived control connection to terminate only sessions with this invocation's random application name and current database user. The source and control identities are enforced in the connection URL, replacing caller-supplied `application_name` values (including duplicates). The control statement timeout also overrides URL startup parameters; driver-level pool/connect limits take precedence over URL settings. The control connection has a two-second connect timeout, three-second statement timeout, and five-second cleanup bound. A termination failure is retained as the error cause. These operations require the backup role to terminate its own sessions. Network or server failure can prevent confirmation of remote termination; that is a failed run, never a published backup.

The optional `verifyBeforePrune(archive, signal)` hook now receives the staged path and cancellation signal. Hooks must honor cancellation and settle only after their own resources stop. The runner waits for settlement; it does not abandon a hook with a promise race. The built-in idle verifier passes the signal to its gzip pipeline. Synchronous filesystem calls and kernel I/O cannot be preempted by a JavaScript timer; expiry is checked again before publication and pruning. The server retains its existing in-flight guard until the runner settles.

## Focused verification

Run the focused Vitest files after installing workspace dependencies:

```sh
pnpm exec vitest run packages/db/src/backup-publication.test.ts server/src/__tests__/database-backup-cleanup.test.ts
```

The qualification supervisor creates one synthetic PostgreSQL cluster, chooses a loopback port outside the usual production ports, and launches a separate workload process. The parent owns a 60-second deadline, handles SIGTERM/SIGINT, and kills the workload process group and awaits child closure on cancellation. It attempts shutdown even when cluster startup fails. Shutdown uses bounded `pg_ctl` fast/immediate attempts and confirms status 3 before deleting cluster files. Failed shutdown confirmation retains the files and reports their path. Like any user-space cleanup, this cannot survive SIGKILL or host loss. It accepts no source database URL and does not read runtime configuration. It verifies unpublished failures, locked-backend cancellation for explicit JavaScript and missing-dump fallback with a configured application name, survival of unrelated sessions with that name, child cancellation, missing `pg_dump`, next-run success, concurrent snapshot consistency, restored row counts, distinct microsecond timestamp unique keys, temporal arrays and special values under differing session settings, foreign keys, migration history, indexes, exclusive filenames, private permissions, and preservation of historical files. The dump success-path test uses a protocol fixture; an installed real `pg_dump` is not required.

Portable publication tests exercise real host filesystem publication, Windows unsupported directory errors, fatal I/O and POSIX errors, handle closure, and existing-name protection without requiring PostgreSQL. POSIX lifecycle regressions exercise worker timeout, startup failure, SIGTERM, and retention when shutdown cannot be confirmed; each uses only its own synthetic cluster.

For a standalone metadata-only report, set `PAPERCLIP_RUN_SCRATCH_DIR` to an owned scratch directory and run:

```sh
pnpm --filter @paperclipai/db exec tsx scripts/backup-publication.mts
```

`PAPERCLIP_TEST_POSTGRES_BIN` can select an existing disposable-test binary directory. The fixture otherwise discovers the installed embedded PostgreSQL binaries. Root and Windows hosts skip the POSIX fixture test; they do not count as a PostgreSQL qualification pass.

Source review and CI do not deploy this code or establish the identity of an already running backup writer. Production recovery still requires the authorized operator, release gates, a fresh backup, an isolated restore, and independent operational validation.
