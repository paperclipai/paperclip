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
`executionPolicy.monitor.targets`:

```json
{ "forge": "github", "repo": "owner/name", "pr": 42 }
{ "forge": "gitlab", "repo": "group/sub/project", "pr": 7 }
{ "forge": "forgejo", "repo": "owner/name", "pr": 3, "baseUrl": "https://forge.example" }
```

`baseUrl` defaults to `https://api.github.com` (GitHub API root) and
`https://gitlab.com`. Forgejo targets must set it.

On a scheduled tick, the server reads each target's head SHA, state, combined
CI result, review/comment count and base branch SHA. It skips the wake when
nothing changed since the last run that woke the agent. A skip starts no run,
uses no attempt, records `issue.monitor_skipped_unchanged`, and reschedules the
check after the same interval the agent chose (capped at `timeoutAt`). The
agent still wakes on the first check, on the last allowed attempt, at the
timeout, while an open target's CI fails, and when the base moved while CI is
not pending. A forge read that fails wakes the agent. "Check now" is never
gated. Monitors without targets behave as before.

The fingerprints from the last wake are stored in
`executionState.monitor.changeSnapshot`.

Forge credentials come from the server environment:

| Variable | Use |
| --- | --- |
| `PAPERCLIP_MONITOR_GITHUB_TOKEN` | GitHub token, sent as `Authorization: Bearer` |
| `PAPERCLIP_MONITOR_GITLAB_TOKEN` | GitLab token, sent as `PRIVATE-TOKEN` |
| `PAPERCLIP_MONITOR_FORGEJO_TOKEN` | Forgejo token, sent as `Authorization: token` |
| `PAPERCLIP_MONITOR_<FORGE>_BASE_URL` | The only origin that forge's token is sent to. Defaults to the public GitHub/GitLab URLs; Forgejo has no default, so set it to send the Forgejo token. |

A target on any other origin, or with no token set, is read unauthenticated.
