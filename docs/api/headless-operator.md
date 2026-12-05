---
title: Headless operator
summary: Guide for external clients and sidecars using shipped company APIs
---

Paperclip is the control plane for AI-agent companies. This guide is for
external clients and colocated sidecars that call **existing** company APIs.
It documents **shipped** routes only. Multi-operator production hardening is
out of scope for this page. **No plugin is required.**

For machine-first channels, queues, and scoped headless primitives, see
[Headless Board, Channels, Queues & Events](headless.md).

## What this is

Auth today:

- **`local_trusted` loopback:** no key. This is the solo board path in
  [DEVELOPING](https://github.com/paperclipai/paperclip/blob/master/doc/DEVELOPING.md).
- **Authenticated board:** session cookie **or** board API keys
  (`GET` / `POST /api/board-api-keys`, `DELETE /api/board-api-keys/{keyId}`).
- **Agent keys** (`POST /api/agents/{id}/keys`) are agent identity. They are not
  a substitute for board-operator sidecar auth.
- Company-bound key limits (clamp to one company, mint flags) may already
  appear on some keys and may evolve. External clients use session or today’s
  board API keys and must not expose non-loopback `local_trusted`.

## Route table

Exact OpenAPI paths. One-line purpose each:

| Path | Purpose |
| --- | --- |
| `GET /api/companies/{companyId}/org` | Read company org chart |
| `GET` / `POST /api/companies/{companyId}/goals` | List or create goals |
| `GET` / `PATCH` / `DELETE /api/goals/{id}` | Goal CRUD |
| `GET` / `POST /api/companies/{companyId}/issues` | List or create goal-linked issues |
| `POST /api/issues/{id}/checkout` | Atomic single-assignee checkout |
| `POST /api/issues/{id}/comments` | Create a comment |
| `POST /api/issues/{id}/queued-comments/{commentId}/steer` | Steer a queued comment |
| `GET /api/companies/{companyId}/live-runs` | Company live runs |
| `GET /api/issues/{issueId}/live-runs` | Issue live runs |
| `GET /api/companies/{companyId}/attention` | Attention inbox (see [Attention](attention.md)) |
| `GET /api/companies/{companyId}/attention/summary` | Attention counts without card bodies |
| `GET /api/companies/{companyId}/attention/tasks` | Attention task ids |
| `POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/claim` | Claim a request |
| `POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/transfer` | Transfer a request |
| `POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/close` | Close a card |
| `POST /api/agents/{id}/pause` | Pause an agent |
| `POST /api/agents/{id}/resume` | Resume a paused agent |
| `POST /api/approvals/{id}/approve` | Approve a governed action |
| `POST /api/companies/{companyId}/budget-incidents/{incidentId}/resolve` | Resolve a budget hard-stop incident |
| `GET` / `POST /api/board-api-keys` | List or create board API keys |
| `DELETE /api/board-api-keys/{keyId}` | Revoke a board API key |

**Hire / advanced agent config:** forbidden for headless operator clients on
this path. Hire the agent in the board UI before these API steps (or use an
agent that is already present). Do not mint advanced agent config from the
sidecar.

Attention `view=mine|unassigned|company`, claim, transfer, and close details live
in [Attention](attention.md).

## API path (post-hire)

Prerequisite: board hire already done. Follow
[Solo board checklist](https://github.com/paperclipai/paperclip/blob/master/doc/DEVELOPING.md)
in DEVELOPING, then continue here.

1. Resolve company context.
2. Create or select a company goal.
3. Use an existing hired agent.
4. Create a goal-linked issue and check it out or assign it.
5. Steer queued comments or approve governed actions as needed.

### Worked example (5 calls, hired agent)

Assume `local_trusted` loopback on `http://127.0.0.1:3100`, a known
`companyId`, and a board-hired `agentId`. Replace UUIDs with your values.
Auth for authenticated mode: session cookie or
`Authorization: Bearer <board_api_key>`.

```bash
BASE=http://127.0.0.1:3100
COMPANY_ID=00000000-0000-0000-0000-000000000001
AGENT_ID=00000000-0000-0000-0000-0000000000a1

# 1) List goals
curl -sS "$BASE/api/companies/$COMPANY_ID/goals"

# 2) Create a goal (skip if you already have goalId)
GOAL_ID=$(curl -sS -X POST "$BASE/api/companies/$COMPANY_ID/goals" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Ship operator sidecar"}' | jq -r '.id')

# 3) Create a goal-linked issue as backlog (assigned backlog does not wake yet)
ISSUE_ID=$(curl -sS -X POST "$BASE/api/companies/$COMPANY_ID/issues" \
  -H 'Content-Type: application/json' \
  -d "{\"title\":\"List issues from sidecar\",\"goalId\":\"$GOAL_ID\",\"assigneeAgentId\":\"$AGENT_ID\",\"status\":\"backlog\"}" \
  | jq -r '.id')

# 4) Page issues (limit/offset; follow X-Paperclip-Has-More / X-Paperclip-Next-Offset)
curl -sS -D - "$BASE/api/companies/$COMPANY_ID/issues?view=rows&limit=10&offset=0" -o /tmp/issues-page.json

# 5) Checkout starts work (todo+assignee would wake before this and can 409)
curl -sS -X POST "$BASE/api/issues/$ISSUE_ID/checkout" \
  -H 'Content-Type: application/json' \
  -d "{\"agentId\":\"$AGENT_ID\",\"expectedStatuses\":[\"backlog\",\"todo\"]}"
```

Use `backlog` on create so assignment does not enqueue a wake before checkout.
An assigned `todo` can start a run and hold `executionRunId`, so a later board
checkout returns `409`. After call 4, the new goal-linked issue should appear in
the page JSON. A second user or company membership sees only their company;
another company is invisible. No plugin.

Issue list paging details: [Issues](issues.md). Goal and issue field shapes:
[Goals](goals-and-projects.md) and [Issues](issues.md).

## Hard-stop on the API path

When budget hard-stop fires (`hardStopEnabled`, spend at the limit):

1. The scope pauses with pause reason `budget`. New runs are refused.
2. Open a budget incident; Attention / budget overview shows the next action.
   See [Costs](costs.md) (`GET /api/companies/{companyId}/budgets/overview`).
3. Board operator recovery (API):
   - Raise and resume:
     `POST /api/companies/{companyId}/budget-incidents/{incidentId}/resolve`
     with `{ "action": "raise_budget_and_resume", "amount": <cents_above_spend> }`
   - Or keep paused: same route with `{ "action": "keep_paused" }`
   - Resume a manually paused agent: `POST /api/agents/{id}/resume`
     ([Agents](agents.md))

Mirror the board path in DEVELOPING’s Solo board checklist: recover from the
board / Attention UI when you are not driving the API.

## Mode matrix

| Mode | Exposure | Sidecar checklist |
| --- | --- | --- |
| `local_trusted` | loopback / private | Solo board path; do not publish |
| `local_trusted` | non-loopback public | **Forbidden** |
| `authenticated` | private | Session or board API key; membership gates |
| `authenticated` | public / shared host | **Authenticated required** before any public sidecar |

See [DEPLOYMENT-MODES.md](https://github.com/paperclipai/paperclip/blob/master/doc/DEPLOYMENT-MODES.md).
Routine HTTPS webhooks are already shipped
(`POST /api/routine-triggers/public/{publicId}/fire` with bearer or HMAC).
See [Routines](routines.md). Plugin-host auth beyond that remains out of scope
for this page.

## Solo board checklist (mirror)

Canonical checklist lives in DEVELOPING under **Solo board checklist**. This
section does not replace it. Link back there for the board path; use this page
for the API path after hire.

## Errors

- Surface `401` / `403` clearly.
- `304` is not an error.
- Missing presence = unknown (when presence exists later).
- `companyId` mismatch = client bug.
- `409` / `interaction_already_resolved` = someone else won.

## Redaction

Summary surfaces that exclude run transcripts — `live-runs` list payloads and
Attention summary/expand excerpts — omit secret refs and tool-argument dumps.
They are not a full privacy guarantee for every live channel.

Live WebSocket / event-stream traffic can still deliver run output. In
particular, `heartbeat.run.log` events carry `payload.chunk` to callers allowed
to read that run. Sidecars must not forward transcript events (or other raw run
chunks) as “safe summaries.” Treat transcript streams as sensitive run content
even when known secrets are redacted in some paths.

## Upgrade-stranded (shipped only)

`runner_revision_mismatch` is a shipped environment-task error: the installed
Runner revision does not match what the plugin expects. Core retries a run that
has not started provider work for up to 10 minutes; agent verification rechecks
about once a minute; the task is not blocked during that wait. Details:
[Plugin environment tasks](https://github.com/paperclipai/paperclip/blob/master/doc/plugins/PLUGIN_ENVIRONMENT_TASKS.md#error-codes).
Do not invent or reserve unshipped error codes in this Core doc.

## Who can approve / claim (today’s APIs)

Membership and approver lists gate governed actions. Viewers cannot approve
governed actions. Local vs cloud membership still applies.

Attention claim/transfer/close: see [Attention](attention.md). Concurrent claim
races settle with compare-and-set. No silent steal of an addressed request.
`409` / already-claimed semantics match that page. Further headless multi-operator
production hardening remains out of scope for this guide; this page does not
change product behavior.

## Board API key lifecycle (today)

```text
GET    /api/board-api-keys
POST   /api/board-api-keys
DELETE /api/board-api-keys/{keyId}
```

Create, list, and revoke board API keys via these routes. After revoke, the next
request must fail closed (`401`/`403`). Membership still gates company access for
session and `board_key` actors. Document what today’s keys **do not** yet
guarantee for your deployment (company-bound key limits and mint flags evolve).
No cross-company rows. Poll attention at most **1 Hz**.

## Responsible-user attribution (shipped)

Mutating actions write activity log rows. See [Activity](activity.md). Rows
include `actor` (`actorType` / actor ids) and `responsible_user_id` when present
(schema field `responsible_user_id`). Board session and `board_key` mutations
attribute to the human operator (key owner for board keys). Shared-agent
heartbeats and runs that mutate under a human-initiated path must remain
attributable via activity list filters. This guide documents that shipped
contract.

## Authenticated isolation walk (doc + verification)

Invite or add a second user (or second company membership). That principal sees
only their company; the other company is invisible. Apply the same check with a
board API key scoped to the operator. This is a verification step, not
solo-only.
