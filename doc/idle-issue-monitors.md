# Issue monitor scheduling

Paperclip reconstructs monitor deadlines from saved issue rows at server startup.
While running, supported issue, execution, company, and native-run services
notify the monitor worker when their database transactions commit. The worker
uses those notifications to re-read durable state. It does not depend on a
process-local queue count for correctness.

Notifications are batched for up to the configured heartbeat interval (normally
30 seconds). This bounds global monitor scans during frequent task edits. An
already-known monitor deadline can fire earlier than the batching window.
After all work settles, no periodic monitor scan remains. Pending claims and
failed or deferred admissions retain their bounded deadlines.

A monitor deadline is the earliest time for a check. An active native run or an
unfinished finalization holds the check until the prior work settles. The task
banner and composer monitor notice stay hidden while a task-linked run is queued
or running. A saved follow-up schedule does not mean the active agent is waiting.
Once the run clears, a retained monitor shows its countdown and Check now again.
Finalization notifications restore monitor scheduling from the saved rows; they
do not bypass execution admission.

Both idle drains and ordinary maintenance drains pause monitor dispatch. The
worker retains its pending request without repeatedly reading monitor tables.
After an explicit drain stop or TTL expiry, a bounded in-memory retry resumes
that request. Shutdown cancels local timers; restart reconstructs durable work.

## Supported writers

Use Paperclip's API and services to create or change monitor work. These writers
share the serving process's database-work notification scope, including nested
transactions and uncertain commit reconciliation. Supported import paths also
use these service boundaries or startup reconstruction.

Independent SQL clients, other service processes, and additional server replicas
do not publish into that process-local scope. Their direct writes are not
supported live monitor producers. Restart reconstructs saved rows, but that is
not a live cross-process delivery guarantee. Such integrations need an explicit
ingress or durable notification contract before they can rely on monitor wakes.
There is no unconditional recovery poll for unsupported writers.

## Scope of the sleep claim

An idle monitor worker can stop its SQL activity. This alone does not prove that
the host or database will suspend. Cloud's existing external alarm and sleep
safety checks remain in place; an in-process timer cannot wake a suspended host.

## Change gate

A monitor can list the pull or merge requests it watches in
`executionPolicy.monitor.targets`, up to 20 of them:

```json
{ "forge": "github", "repo": "owner/name", "pr": 42 }
{ "forge": "gitlab", "repo": "group/sub/project", "pr": 7 }
{ "forge": "forgejo", "repo": "owner/name", "pr": 3 }
```

A target names only the forge, the repository path and the PR number. It cannot
name a host. The server reads each forge only at the origin the operator
configured, so an agent cannot point the server at another address. `repo`
segments may contain only letters, digits, `_`, `.` and `-`.

### What a check reads

On a scheduled tick, the server reads each target's head SHA, state, combined CI
result, review and comment count, and base branch SHA:

- GitHub CI combines every page of check runs with the commit statuses
  (`/commits/{sha}/status`). A skipped check run does not count.
- Forgejo CI reads every page of the commit status.
- GitLab CI reads the head pipeline status.

A list with more than 10 pages fails the read. Each request has a 10 second
timeout and never follows a redirect.

The server reads the targets of all due monitors before it dispatches them, at
most 4 monitors at a time. The reads share one 30 second limit. A read that has
not finished, or has not started, at that limit fails. A slow forge therefore
delays a tick by at most 30 seconds. In one tick the server reads each
`{forge, repo, pr}` only once. Monitors that list the same target, or a monitor
that lists it twice, share that one read.

### When a check is skipped

The server skips the wake when nothing changed since the last run that woke the
agent. A skip starts no run, uses no attempt, and records
`issue.monitor_skipped_unchanged` with the new `skipCount`.

The agent still wakes:

- on the first check of a new monitor or a new target,
- on the last allowed attempt,
- at `timeoutAt`,
- while an open target's CI fails,
- when the base moved while CI is not pending,
- when every target is merged or closed (`targets_closed`),
- after 24 consecutive skips (`skip_limit`),
- when a forge read fails or does not finish in time.

"Check now" is never gated, and waits at most 5 seconds for the forge before it
wakes the agent. Monitors without targets behave as before.

### Stop condition and backoff

Each skip doubles the interval to the next check, up to 1 hour. The first skip
doubles the interval the agent armed; an interval shorter than 1 minute counts
as 1 minute, and a check with no armed interval counts as 15 minutes. An armed
interval longer than 1 hour does not change. The next check is never later than
`timeoutAt`.

A watch on an unchanged PR therefore ends with a wake after at most 24 skips,
about one day at the 1 hour cap. A watch on a merged or closed PR ends at its
next check. When the agent arms a new check, `skipCount` starts again at 0.

Skips do not poll. Each one registers its next deadline with the monitor
scheduler, and the worker stays idle between deadlines. A host can sleep
between checks; a check that was due while it slept runs when the scheduler
reconstructs it.

The fingerprints from the last wake are stored in
`executionState.monitor.changeSnapshot`, and the skip count in
`executionState.monitor.skipCount`.

### Server configuration

| Variable | Use |
| --- | --- |
| `PAPERCLIP_MONITOR_GITHUB_BASE_URL` | GitHub API origin. Default `https://api.github.com`. |
| `PAPERCLIP_MONITOR_GITLAB_BASE_URL` | GitLab origin. Default `https://gitlab.com`. |
| `PAPERCLIP_MONITOR_FORGEJO_BASE_URL` | Forgejo origin. No default: Forgejo targets fail, and so wake the agent, until it is set. |
| `PAPERCLIP_MONITOR_GITHUB_TOKEN` | GitHub token, sent as `Authorization: Bearer` |
| `PAPERCLIP_MONITOR_GITLAB_TOKEN` | GitLab token, sent as `PRIVATE-TOKEN` |
| `PAPERCLIP_MONITOR_FORGEJO_TOKEN` | Forgejo token, sent as `Authorization: token` |
| `PAPERCLIP_MONITOR_GITHUB_REPOS` | GitHub repos the server may read |
| `PAPERCLIP_MONITOR_GITLAB_REPOS` | GitLab projects the server may read |
| `PAPERCLIP_MONITOR_FORGEJO_REPOS` | Forgejo repos the server may read |

A base URL must use `http` or `https` and must not contain credentials, a query
or a fragment. A forge with no token set is read unauthenticated.

A repo list holds entries separated by commas or spaces. An entry is a full
repo path (`acme/app`) or a namespace followed by `/*` (`acme/*`, which also
covers `acme/sub/app`). Matching ignores case. The server reads a target only
when its repo matches an entry for its forge. For any other target it sends no
request, and the check wakes the agent. With no list set, every target of that
forge wakes the agent. So a person or agent who can edit a task cannot use the
server's forge token to read a repo that the operator did not list.
