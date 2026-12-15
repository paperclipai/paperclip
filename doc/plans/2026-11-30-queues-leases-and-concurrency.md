# Plan 03: Queues, Pool Pop, Fenced Leases, and Concurrency Semantics

**Part of:** [2026-11-30-headless-paperclip-master-plan.md](./2026-11-30-headless-paperclip-master-plan.md)  
**Sibling spec:** [2026-11-30-issue-scope-and-channels.md](./2026-11-30-issue-scope-and-channels.md)

---

## 1. Core Question: What Even *Is* a Queue in Paperclip?

> *"Within Paperclip the project itself has all these semantics around the environment that project will run in for your agents, what repos it has access to. So what is the idea of a queue? Where even is this queue? It should be kind of outside of even project..."*

### The Answer: A Queue Is **Not** a Project — and It Doesn't Need a Heavy New Container Object Either!

In Paperclip:
- **Projects** bind *execution infrastructure* (Git repos, sandboxes, secrets).
- **Org-Chart Assignment (`assigneeAgentId`)** routes work to *one specific named employee* that Paperclip wakes and runs.
- **A Queue** is simply **an ordered, pullable slice of unassigned `ready` tasks in a Company**, naturally addressed by **Channel** (`build/checkout`, `security/triage`, or `general`) and narrowed by **`key=value` Labels** (`--label role=worker`, `--label step=review`)!

Why making **Channels + Labels = Queues** (outside of Projects!) works so well:
1. **Zero setup for simple swarms:** `pc tasks create build "Fix test A"` puts an unassigned `todo` task in channel `build`. Immediately, `pc tasks claim --ready build` pops it! You never had to run `queue create` or create a `Project` or bind a Git repo.
2. **Works across 0, 1, or many Projects:**
   - **0 Projects (pure headless):** Local CLI workers or external CI jobs pop tasks from `build/` and run in their own local directories.
   - **1 Project, many stage queues:** `acme/web` tasks flow through `web/implement` -> `web/review` -> `web/qa`, or stay in `web/build` routed by `--label role=implementer` vs. `--label role=reviewer`.
   - **Many Projects, 1 specialist queue:** Security findings across `acme/web`, `acme/api`, and `acme/cloud` all land in `security/triage` (each carrying its own optional `projectId`!). A pool of security agents drains `security/triage` from one place.
3. **Company-wide queue works too:** Omitting the channel (`pc tasks claim --ready --label role=fixer`) pops the oldest ready unassigned task across all readable channels (and channelless company tasks) matching that filter.
4. **Optional Queue Governance When Needed:** Because `channels` has a `queue_config jsonb` column ([Plan 02 §4.1](./2026-11-30-issue-scope-and-channels.md#41-new-channels-table-packagesdbsrcschemachannelsts)), operators *can* attach policy to any channel queue when they graduate past minute 1:
   - `defaultLeaseSec` (default `300` = 5m; min `30`, max `3600`)
   - `maxLeaseSec` (cap on `--lease` renewals, default `3600` = 1h)
   - `maxClaimAttempts` (poison-pill guard: default `5` crashed/expired leases before moving to `blocked` for human/watchdog triage)
   - `ordering`: `"priority_fifo"` (default: `critical` -> `high` -> `medium` -> `low`, then `created_at ASC`) or `"strict_fifo"` (`created_at ASC` regardless of priority)
   - `allowedRoles` / `allowedAgentIds`: optional claim restriction so untrusted agents cannot pop sensitive queues.

---

## 2. Reconciling Push-Assignee and Pull-Pool Without Breaking Paperclip Invariants

Paperclip's #1 control-plane invariant ([AGENTS.md §5.3](../../AGENTS.md)) is **single-assignee ownership and atomic checkout**: two agents must never work the same task concurrently.

Here is how **Named Push Assignment** and **Pool Pull Leases** coexist cleanly as two mutually exclusive modes of the *same* `issues` state machine:

```mermaid
stateDiagram-v2
    [*] --> Waiting: Created with unresolved blockedByIssueIds
    [*] --> ReadyPool: Created status=todo, assignee=null (Unassigned Pool)
    [*] --> AssignedPush: Created status=todo, assigneeAgentId=AgentA (Named Employee)

    Waiting --> ReadyPool: All blockedBy reach done (assignee=null)
    Waiting --> AssignedPush: All blockedBy reach done (assigneeAgentId=AgentA -> wakes AgentA!)

    AssignedPush --> CheckedOutRun: AgentA calls /checkout with X-Paperclip-Run-Id
    ReadyPool --> LeasedClaim: Any eligible worker calls /tasks/claim (5m TTL lease + claimToken)

    LeasedClaim --> LeasedClaim: tasks renew (extends leaseExpiresAt)
    LeasedClaim --> ReadyPool: tasks release OR lease expires (claim_epoch increments)
    LeasedClaim --> InReviewPool: pc ask / confirm / tasks block (drops lease, waits for answer)
    InReviewPool --> ReadyPool: Human/Lead resolves interaction or unblocks!
    LeasedClaim --> Done: tasks complete (with valid claimToken)
    LeasedClaim --> BlockedPoison: tasks fail (no --requeue) OR attempts >= maxClaimAttempts
```

### The Four Golden Rules of Coexistence

1. **Named Assignee Wins Exclusively (Push Path Unchanged):**
   - If `issues.assignee_agent_id IS NOT NULL` or `issues.assignee_user_id IS NOT NULL`, the task is **owned** by that employee/person.
   - `tasks claim --ready` **never** steals a task assigned to another agent or user! (However, if `@worker-1` runs `pc tasks claim --ready` authenticated as `@worker-1`, it *may* prioritize `todo` tasks already assigned to `@worker-1` that have no active run, or you can target a role via `--label role=reviewer` instead of hardcoding an `agentId`.)
2. **Unassigned `todo` + Unblocked = `Ready` in the Pool:**
   - A task is **claimable from the pool** if and only if ALL of these hold in SQL (regardless of whether `scope` is `'channel'`, `'board'`, or `'agent'`, excluding `'chat'`):
     - `scope <> 'chat'` (and `conversation_agent_id IS NULL`)
     - `status = 'todo'`
     - `hidden_at IS NULL`
     - `assignee_agent_id IS NULL AND assignee_user_id IS NULL`
     - `checkout_run_id IS NULL AND execution_run_id IS NULL`
     - `claim_lease_expires_at IS NULL` (not currently leased)
     - **No unresolved blockers:** `NOT EXISTS (SELECT 1 FROM issue_relations r JOIN issues b ON b.id = r.related_issue_id WHERE r.issue_id = issues.id AND r.relation_type = 'blocked_by' AND b.status <> 'done')`
     - **No active tree hold:** `NOT EXISTS (SELECT 1 FROM issue_tree_hold_members hm JOIN issue_tree_holds h ON h.id = hm.hold_id WHERE hm.issue_id = issues.id AND h.status = 'active')`
3. **Prompt-Injection / Untrusted-Task Guard on `--ready`:**
   - Because a task's `description` becomes instructions to whichever worker claims it, tasks whose `source_trust` marks them as untrusted external ingress (e.g., public webhook/unverified external sender) are **excluded** from wildcard `--ready` claims unless explicitly promoted/triaged by a trusted company member or claimed with `--include-untrusted`. Same-company authenticated members and agents are trusted within company RBAC.
4. **Blocking / Asking a Question Frees the Pool Worker:**
   - In Paperclip's *Managed Employee* mode, an agent owns its task across turns: when it posts an `ask_user_questions` card and sets `status = 'in_review'`, `assigneeAgentId` stays set to that agent so answering the card wakes that exact agent back up.
   - In *Headless Pool* mode, workers are fungible processes (`worker-1`, `worker-2`, `worker-3` in a loop or CI matrix). Holding a claim while waiting 4 hours for a human answer would deadlock the worker slot!
   - Therefore, when a pool-claimed worker runs `pc ask`, `pc confirm`, or `pc tasks block`:
     1. Its active claim lease is **ended cleanly** (`claim_lease_expires_at = NULL`, `claim_token_hash = NULL`, `claim_epoch = claim_epoch + 1`).
     2. The task enters `in_review` (if waiting on an interaction/confirmation card) or `blocked` (if `tasks block "<reason>"` was called).
     3. When the human/lead answers the interaction card (or runs `pc tasks unblock <id>`), the server sees `continuationPolicy = 'requeue_on_resolve'` (and `assignee_agent_id IS NULL`), transitions the task right back to `status = 'todo'` (`ready`), and emits `task.ready`! The next free worker in the pool claims it, reads the thread (which now contains the question + human answer), and finishes the job!

---

## 3. Fenced Lease Schema & Atomic SQL Protocol

We take the exact fencing lesson from Paperclip's own [2026-11-09-explicit-native-lease-claim-tokens.md](./2026-11-09-explicit-native-lease-claim-tokens.md) (`epoch` + `token`, never relying on wall-clock timestamps alone to fence stale writers!).

### 3.1 New Columns on `issues` (`packages/db/src/schema/issues.ts`)

```ts
claimEpoch: bigint("claim_epoch", { mode: "number" }).notNull().default(0),
claimTokenHash: text("claim_token_hash"), // SHA-256 of opaque `clm_<random>` bearer secret
claimHolderAgentId: uuid("claim_holder_agent_id").references(() => agents.id, { onDelete: "set null" }),
claimHolderUserId: text("claim_holder_user_id"),
claimHolderProfile: text("claim_holder_profile"), // e.g. "worker-1" when under delegated/local profile
claimLeasedAt: timestamp("claim_leased_at", { withTimezone: true }),
claimLeaseExpiresAt: timestamp("claim_lease_expires_at", { withTimezone: true }),
claimAttemptCount: integer("claim_attempt_count").notNull().default(0),
```

Partial indexes for fast queue pop and zero-scan deadline lookup:
```sql
-- Fast FIFO / Priority-FIFO pool pop
CREATE INDEX issues_ready_pool_queue_idx
  ON issues (company_id, channel_id, created_at, id)
  WHERE scope <> 'chat'
    AND conversation_agent_id IS NULL
    AND status = 'todo'
    AND hidden_at IS NULL
    AND assignee_agent_id IS NULL
    AND assignee_user_id IS NULL
    AND checkout_run_id IS NULL
    AND claim_lease_expires_at IS NULL;

-- Fast next-expiry lookup for sleep-aware work-scheduler.ts
CREATE INDEX issues_active_claim_lease_due_idx
  ON issues (claim_lease_expires_at)
  WHERE status = 'in_progress' AND claim_lease_expires_at IS NOT NULL;
```

### 3.2 Atomic Pool Pop (`POST /api/companies/:companyId/tasks/claim`)

```sql
WITH candidate AS (
  SELECT i.id
  FROM issues i
  LEFT JOIN channels c ON c.id = i.channel_id
  WHERE i.company_id = $companyId
    AND i.scope <> 'chat'
    AND i.conversation_agent_id IS NULL
    AND i.status = 'todo'
    AND i.hidden_at IS NULL
    AND i.assignee_agent_id IS NULL
    AND i.assignee_user_id IS NULL
    AND i.checkout_run_id IS NULL
    AND i.execution_run_id IS NULL
    AND i.claim_lease_expires_at IS NULL
    AND (<channel_and_label_and_privacy_predicates>)
    AND NOT EXISTS (
      SELECT 1 FROM issue_relations r
      JOIN issues b ON b.id = r.related_issue_id
      WHERE r.issue_id = i.id AND r.relation_type = 'blocked_by' AND b.status <> 'done'
    )
    AND NOT EXISTS (
      SELECT 1 FROM issue_tree_hold_members hm
      JOIN issue_tree_holds h ON h.id = hm.hold_id
      WHERE hm.issue_id = i.id AND h.status = 'active'
    )
  ORDER BY
    CASE WHEN $ordering = 'strict_fifo' THEN 0
         ELSE CASE i.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END
    END ASC,
    i.created_at ASC,
    i.id ASC
  FOR UPDATE OF i SKIP LOCKED
  LIMIT 1
)
UPDATE issues t
SET status = 'in_progress',
    status_version = t.status_version + 1,
    claim_epoch = t.claim_epoch + 1,
    claim_token_hash = $tokenHash,
    claim_holder_agent_id = $agentId,
    claim_holder_user_id = $userId,
    claim_holder_profile = $profile,
    claim_leased_at = clock_timestamp(),
    claim_lease_expires_at = clock_timestamp() + ($leaseSec * interval '1 second'),
    claim_attempt_count = t.claim_attempt_count + 1,
    started_at = COALESCE(t.started_at, clock_timestamp()),
    updated_at = clock_timestamp()
FROM candidate
WHERE t.id = candidate.id
RETURNING t.*;
```

Why `FOR UPDATE OF i SKIP LOCKED` is rock-solid here:
- If 20 workers call `tasks claim --ready build/` at the exact same microsecond, **zero workers get a `409` lock collision** — Postgres hands worker 1 task #1, worker 2 task #2, ..., in parallel without serializing behind row locks!
- Only claiming a *specific* task ID (`pc tasks claim PAP-142`) returns `409 task_claimed` (or `task_waiting`, `task_blocked`, `task_assigned`, `task_finished`) when unavailable.

### 3.3 Blocking `--wait <duration>` on Empty Queue (Zero Polling!)
When `pc tasks claim --ready build/ --wait 10m` runs and the SQL above returns 0 rows:
1. The server does **not** spin in a SQL sleep loop.
2. It subscribes in-memory to `subscribeCompanyLiveEvents(companyId)` listening for `task.ready` / `task.created` / `task.unblocked` / `issue_blockers_resolved` in matching channels.
3. The instant such an event fires, the handler wakes and re-attempts the `FOR UPDATE SKIP LOCKED` pop! Whoever wins returns `200 OK` with the claimed task; any runner-up goes right back to waiting until `--wait` expires (returning `204` / CLI exit code `1` with `reason: "timeout"`).

### 3.4 Fencing Mutations & Laptop-Sleep-Safe Renewal
Every claim mutation (`renew`, `release`, `complete`, `fail`, `ask`/`block`) supplies the opaque `claimToken` (`X-Paperclip-Claim-Token` header; stored automatically by `pc` CLI in `~/.paperclip/claims/<companyId>/<issueId>.json` with `0600` permissions):

- **`renew` (`POST /api/issues/:id/claim/renew`):**
  Matches `WHERE id = $1 AND status = 'in_progress' AND claim_epoch = $epoch AND claim_token_hash = $hash`.
  Notice the deliberate lesson from [2026-11-09-explicit-native-lease-claim-tokens.md](./2026-11-09-explicit-native-lease-claim-tokens.md): if the worker's laptop slept for 6 minutes past the 5-minute `claim_lease_expires_at`, *and the expiry reconciler or another worker has NOT bumped `claim_epoch` yet*, `claim_epoch = $epoch AND claim_token_hash = $hash` STILL holds, so the waking worker cleanly re-extends its own lease instead of spuriously aborting uncontested work! Once the expiry reconciler runs, it increments `claim_epoch = claim_epoch + 1` and clears `claim_token_hash = NULL`, permanently fencing the old worker (`409 claim_lost`).
- **`complete` (`POST /api/issues/:id/claim/complete`):**
  Verifies `claim_epoch` + `claim_token_hash` (and `result_schema_ref` if configured on the task), sets `status = 'done'`, clears `claim_token_hash` and `claim_lease_expires_at`, posts the completion comment / work product in the same transaction, and fires `issue-dependency-wakeups.ts` so any downstream `--needs` tasks immediately flip from `Waiting` to `Ready` (or wake their assigned agents)!
- **`fail` (`POST /api/issues/:id/claim/fail`):**
  - Default (`pc tasks fail PAP-142 "Missing prod DB fixture"`): moves task to `status = 'blocked'` with structured `unblockDescriptor` reason, ending the lease so no other worker burns tokens hitting the same wall, and waking the Lead / Watchdog!
  - With `--requeue` (`pc tasks fail PAP-142 "Transient network error" --requeue`): returns task to `status = 'todo'` unless `claim_attempt_count >= maxClaimAttempts`, in which case it trips the poison-pill circuit breaker into `status = 'blocked'`.

---

## 4. Sleep-Aware Lease Expiry Reconciliation (`work-scheduler.ts`)

Per [sleep-aware-background-work.mdc](../../rules/sleep-aware-background-work.mdc), lease expiration MUST NOT add an idle polling interval:

1. **Source of truth:** `issues` rows where `status = 'in_progress' AND claim_lease_expires_at IS NOT NULL`.
2. **Deadline registration:** Whenever a claim is acquired or renewed, `task-queue.ts` notifies `delivery-work-coordinator.ts` / `work-scheduler.ts` with the earliest `SELECT MIN(claim_lease_expires_at) FROM issues WHERE status = 'in_progress' AND claim_lease_expires_at IS NOT NULL`.
3. **When zero leases are active:** No timer or scheduled SQL exists anywhere in the process; the database connection can release and the Cloud instance can suspend!
4. **When a deadline fires (or at server startup recovery):**
   - Atomically sweeps expired rows (`WHERE status = 'in_progress' AND claim_lease_expires_at <= clock_timestamp()`):
     - If `claim_attempt_count < maxClaimAttempts`: sets `status = 'todo'`, increments `claim_epoch = claim_epoch + 1`, clears `claim_token_hash` & `claim_lease_expires_at`, logs `task.lease_expired_requeued`, and emits `task.ready` (waking any `claim --wait` listeners!).
     - If `claim_attempt_count >= maxClaimAttempts`: sets `status = 'blocked'`, increments `claim_epoch`, clears lease, logs `task.lease_poison_blocked`, and emits `task.blocked` (waking Lead / Task Watchdog!).
   - Queries `MIN(claim_lease_expires_at)` of remaining active leases: schedules the exact next deadline if non-null, or goes completely quiet if null.

---

## 5. `pc tasks run`: The Zero-Glue Worker Wrapper

`pc tasks run` turns *any* CLI coding agent or shell command (`claude`, `codex`, `opencode`, `gemini`, `npm test`, a Python script) into a well-behaved Paperclip worker with **one line**:

```bash
pc tasks run --ready build/checkout --label role=worker --wait 10m --as worker-1 \
  -- claude -p 'Work task $PAPERCLIP_TASK_ID using pc read / pc reply.'
```

### Exact Process Lifecycle of `pc tasks run`
1. **Acquire:** Calls `POST /api/companies/:id/tasks/claim` (specific `<id>` or `--ready` with `--wait`). If `--wait` times out with nothing ready, exits `1` (`timeout`) without running `<cmd>`.
2. **Environment Injection:** Spawns `<cmd>` directly via `child_process.spawn` (no shell interpolation!) with:
   - `PAPERCLIP_TASK_ID=<identifier>` (e.g. `PAP-142`) and `PAPERCLIP_ISSUE_UUID=<uuid>`
   - `PAPERCLIP_CLAIM_TOKEN=<token>` and `PAPERCLIP_CLAIM_EPOCH=<epoch>` (so nested `pc reply`, `pc ask`, or `pc tasks complete` calls inside `<cmd>` automatically authenticate their claim!)
   - `PAPERCLIP_API_URL`, `PAPERCLIP_COMPANY_ID`, and `PAPERCLIP_PROFILE`
3. **Background Heartbeat Renewal:** Starts an in-CLI renewal timer at `leaseSec / 3` (e.g., every 100s for a 5m lease).
   - If renewal returns `409 claim_lost` (e.g., an admin force-cancelled or reassigned the task), `pc tasks run` immediately sends `SIGTERM` (followed by `SIGKILL` after 5s grace) to `<cmd>` and exits `1` so the worker stops touching files!
4. **Signal Handling (`Ctrl-C` / `SIGINT` / `SIGTERM`):** Forwards signal to `<cmd>`, awaits brief shutdown, calls `POST /api/issues/:id/claim/release` so the task immediately returns to `todo` (`ready`) instead of waiting 5 minutes for TTL expiry, and exits `130` / `143`.
5. **Exit Settlement:**
   - If `<cmd>` already settled the task itself during its run (by calling `pc tasks complete`, `pc ask`, `pc confirm`, or `pc tasks block`), `pc tasks run` detects that the claim was cleanly closed and exits with `<cmd>`'s exit code!
   - Otherwise, if `<cmd>` exits `0`: automatically calls `complete` (using `--result "..."` if provided).
   - If `<cmd>` exits non-zero: calls `fail` with `"Command exited with code N"` (or `--requeue-on-error` if configured) and propagates `<cmd>`'s exit code.

---

## 6. Seamless Graduation: Letting Paperclip Runner Drain a Queue Automatically

Because queues live on Paperclip's core `issues` + `channels` tables, a team can start on Minute 1 with local bash loops:
```bash
for i in 1 2 3; do (while pc tasks run --ready build --as "worker-$i" -- claude ...; do :; done) & done
```
And on Day 2 — **without changing how tasks or `plan.json` are created** — bind a Paperclip-managed Agent Pool (`channels.queue_config.managedPool = { agentId, maxConcurrency: 4 }`) so Paperclip's native Runner spins up isolated Daytona/local worktree sandboxes to drain `build` automatically under company budget and Task Watchdog governance!
