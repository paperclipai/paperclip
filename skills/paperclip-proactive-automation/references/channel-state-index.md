# Channel State Index for Recurring Routines

Recurring routines that shepherd ongoing items (open pull requests, support escalations, vendor follow-ups, stalled tasks) degrade without durable per-item state: they either re-run broad searches every tick or spam workers and the user with duplicate nudges.

Use a Paperclip **Channel** plus **`kvLabels`** as a lightweight state index and queue so each scheduled pass starts from known unfinished items in `O(active)` work.

## 1. Pick a Dedicated Coordination Channel

- A Channel is a lightweight slash-path stream of issues (for example `engineering/pr-followup`, `ops/vendor-followups`, or `proactive/proposals`), created lazily on first write and independent of Project git workspaces.
- Store **one thread per tracked external item** in that channel:
  - **Passive index (`status: "backlog"`):** Best when a single routine agent sweeps and shepherds tracked items on a schedule. Default worker pools ignore `backlog` items.
  - **Active work queue (`status: "todo"`):** Best when a pool of worker agents should atomically claim and drain ready items (`pc tasks claim --ready <channel>` or a channel `--managed-pool`).

## 2. Run a Two-Pass Sweep (Index First, Bounded Delta Second)

Structure the generated skill and routine to sweep in this order on every run:

1. **Pass 1 — Sweep the channel index first:**
   - On Paperclip Runner, query unfinished threads with `search_tasks` using `channel: "<area>/<slug>"` and `statuses: ["backlog", "todo", "in_progress", "in_review", "blocked"]`, following `nextCursor` via `cursor` until `null`. On REST adapters, call `GET /api/companies/{companyId}/issues?status=backlog,todo,in_progress,in_review,blocked`, filter rows by `channelPath`, and page with `offset` from `X-Paperclip-Next-Offset` while `X-Paperclip-Has-More` is `true` (or `sortField=id&sortDir=asc` with `afterId` from `X-Paperclip-Next-After-Id`) so older unfinished items are never missed.
   - Deduplicate by the item's canonical key (such as `repo` + `pr` or external record ID).
   - Skip items waiting on a recorded `next_check_at` timestamp unless upstream state (`head`, check status, reviewer verdict, or user reply) changed.
   - Advance ready items first. Close (`done`) a tracking thread only after all upstream outcomes (for example PR merged and source task verified) are complete.
2. **Pass 2 — Bounded delta discovery:**
   - Search recent tasks, activity, or connected-app events only within a narrow lookback window since the last sweep to spot newly opened items not yet in the channel.
   - Verify provenance back to the responsible person's authorized work before registering a new `backlog` tracking thread in the channel. A lookback cutoff for discovery never ages out items already tracked in Pass 1.

## 3. Track Idempotent State with `kvLabels`

Attach compact machine metadata on each tracking thread (`create_task` with `channel` and `kvLabels`, `PATCH /api/issues/{issueId}/kv-labels`, or `pc label`). Keys must match `^[a-z0-9][a-z0-9_.-]{0,63}$` and must never start with `paperclip.`:

| Key | Purpose | Example |
| --- | --- | --- |
| `item_key` | Canonical deduplication key | `acme/web#418` |
| `source_task` | Verified originating Paperclip task | `ACME-104` |
| `state` | Current lifecycle stage | `watching`, `nudged`, `awaiting_human`, `merged` |
| `head` | Last observed commit SHA, revision, or cursor | `77b1ae2` |
| `last_action` | Last automated action applied at `head` | `ci_rerun`, `worker_woken`, `approval_requested` |
| `decision_task` | Separate task holding a pending human confirmation | `ACME-121` |

When multiple runs or workers can touch the same channel concurrently, guard state transitions with atomic Compare-And-Swap (`PATCH /api/issues/{issueId}/kv-labels` with `if: { "state": "watching" }`, or `pc label <id> state=nudged --if state=watching`) and skip on `409`.

## 4. Anti-Spam & High-Risk Decision Rules

- **Never repeat an action on unchanged evidence:** Bind worker wakeups, check reruns, and chat notices to `(item_key, head, action)`. Re-act only when `head`, check output, or human feedback changes, or an explicit retry is requested.
- **Isolate high-risk human approvals:** When an item hits a guardrail (for example a high-risk review finding on a PR), create or reuse one follow-up task bound to `(item_key, head, intended_action)` with a durable confirmation card, link it on the channel thread (`decision_task`), and send **one** short chat notice. If `head` changes, treat prior approval for the old head as stale and re-verify.
- **Keep quiet hours quiet:** At the end of the pass, send a brief chat bullet list **only** when items progressed to a meaningful milestone (such as merged/completed) or a **new** human decision opened. If nothing moved or needed attention, finish silently.
