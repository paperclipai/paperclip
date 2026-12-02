# PPC deploy queue

After merging to TryVeto/PPC master, enqueue the full merged SHA from any checkout:

```sh
~/code/PPC/scripts/deploy/enqueue.sh <merged-sha> <job>
~/code/PPC/scripts/deploy/status.sh
```

Enqueue returns after saving the request and waking the detached screen worker.
The worker fetches fork master and deploys its head once for all requests it
contains. Old invocations of the updated `scripts/request-hot-restart.ts` enqueue
as well. For a blocked deploy, resolve the reason in
`~/.paperclip/deploy-queue/ALERT`, then enqueue the same SHA again to wake the
worker. The deployer log is in the same directory. The worker skips a failed
head until a newer master is queued. Status also shows the latest alert,
including persistent live-run probe errors or a long drain.

The local worker uses the existing instance-admin CLI credential for
`http://127.0.0.1:3200`. It closes admission with the task-drain API, waits for
running executions and in-flight wakes to settle. If only restartable
preparations remain, admission stays open so Paperclip can recover them. The
worker closes admission again, checks persisted running rows
using the restart script, then sends SIGTERM to the verified server listener.
It waits for the listener and CLI wrapper to exit before asking launchd to start
the next release. It verifies both health endpoints, the exact build SHA, and
the restart report when there was a previous listener.

## Mac setup

The `com.tryveto.ppc` job still runs `ppc start`. In that action, before
`cd "$DIR"`, the local launcher reads the deployment pointer:

```sh
if [[ -s "$DATA/deploy-source" ]]; then
  IFS= read -r DIR < "$DATA/deploy-source"
  [[ "$DIR" == "$DATA"/deploy-releases/* && -f "$DIR/.deploy-ready" ]] || exit 1
  export PAPERCLIP_MIGRATION_AUTO_APPLY=true PAPERCLIP_UI_DEV_MIDDLEWARE=false
fi
```

Keep the existing data path, port, and launcher arguments. The first deploy
seeds a rollback release from the currently healthy build. Release exports and
artifacts live under `~/Library/Application Support/PPC/deploy-releases`.
Master must be on a clean fast-forward path. Launchd starts the selected
release export and Paperclip applies pending migrations at startup. Keep
migrations compatible with the prior release during rollout. Rollback selects
the prepared last-good application build while keeping applied database
migrations and the master checkout in place.
