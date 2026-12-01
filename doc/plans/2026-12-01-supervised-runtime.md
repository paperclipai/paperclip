# Plan: compiled, supervised Paperclip runtime

Status: plan only. Nothing here is done yet, and each step that restarts the live
server waits for a go-ahead.

## Why

Today the live server on Little-Macbook runs from source:
`tsx cli/src/index.ts run --data-dir "~/Library/Application Support/PPC" --bind loopback`,
started by launchd (`com.tryveto.ppc`). On Dec 1 that cost us in three ways:

- **Restarts are slow and frequent.** tsx compiles on every start. On a Mac
  with a load average of 25 to 85 that takes minutes. Six restarts between
  08:55 and 09:28 PT each killed the Chief of Staff's running chat run.
- **Whatever is checked out is what runs.** A merge left in progress in
  `~/code/PPC`, or a half-edited file, goes live at the next restart.
- **Heavy jobs compete with the server.** Typechecks, vitest runs and cargo
  builds from several worktrees run at the same time as agent runs.

## Target

1. **Build once, run the build.** `pnpm build` produces `server/dist` and
   `cli/dist`. A release is a folder `~/Library/Application Support/PPC/releases/<git-sha>/`
   holding the built output and its `node_modules` (`pnpm deploy --prod`).
   `current` is a symlink to the release that runs. launchd runs
   `node current/cli/dist/index.js run ...`, with no tsx.
2. **Release script** (`scripts/release-local.sh`):
   - refuses a dirty tree, an unmerged index or a branch other than `master`
   - builds into a new release folder under `nice -n 10`
   - runs `check:migrations` and the module-boundary check
   - smoke-starts the release on a spare port and waits for its health check.
     It must not apply migrations to the live DB from there, so this needs a
     flag that skips migrations at startup (add one if none exists).
   - only then waits for a quiet moment and swaps `current`
3. **Quiet-moment restart.** The swap waits until no heartbeat run is
   `running` and the time is outside routine windows (today 9:40 to 10:05 PT
   for the Chief of Staff). It drains first: stop new claims, wait up to 5
   minutes for running runs to finish, then restart. Runs still running are
   marked so the recovery from this branch requeues them, not left
   "accepted".
4. **Rollback.** Keep the last 3 releases. `release-local.sh rollback` points
   `current` at the previous one and restarts. Migrations stay
   forward-only, so a rollback is only safe when the new release added no
   migration; the script says so before it rolls back.
5. **Supervision.** launchd keeps `KeepAlive` with `ThrottleInterval` 30s.
   The new Sentry heartbeat (`paperclip-server-heartbeat`, every 5 minutes)
   alerts when the server stops checking in, once a DSN is set.
6. **Concurrency cap of 1 to 2.**
   - Agent runs: cap concurrent heartbeat runs at 2 (1 per agent), using the
     existing scheduler limit if it has one or adding one, so a burst of
     routines cannot pile up and time out together.
   - Heavy jobs on the Mac: one shared lock (an atomic `mkdir ~/.ppc-heavy.lock`,
     since macOS has no `flock`) around typecheck, vitest, cargo and
     `pnpm build`, used by every worktree and by the release script, so at
     most one runs at a time.

## Order

1. Release script and folder layout, tried on a spare port. No restart.
2. Heavy-job lock, adopted by the worktrees that agents use.
3. Concurrency setting for agent runs.
4. Switch launchd to the built release at a quiet moment (needs a go-ahead).
5. After a week: drop the tsx path from the launchd plist.

## Out of scope

Approvals and gateway policy, the model, skill and intake routers, and the
Chief of Staff's routines themselves.
