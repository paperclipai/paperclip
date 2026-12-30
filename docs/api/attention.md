---
title: Attention inbox
summary: Personal request routing, close actions, and decision history
---

The attention API projects pending requests and operational alerts into an inbox.
Read endpoints support board users with access to the company as well as
permitted company agents reading a target user's inbox (defaulting to the
agent's `onBehalfOfUserId`, or an explicit `userId` authorized by
`inbox:manage` / `user_inbox_agent_policies`). Task, approval, decision-target,
join-request, and private-agent privacy checks apply to cards, counts,
prioritization digests, history, and receipts. All mutation endpoints (`claim`,
`transfer`, `close`) remain board-only.

## Read the inbox

```text
GET /api/companies/{companyId}/attention
GET /api/companies/{companyId}/attention/summary
GET /api/companies/{companyId}/attention/tasks
GET /api/companies/{companyId}/attention/prioritization
```

The feed accepts these query parameters:

| Parameter | Meaning |
| --- | --- |
| `userId` | Optional target user ID for authorized agents reading a user's inbox. Board callers may only pass their own user ID. |
| `view` | `mine`, `unassigned`, `company`, `waiting`, `archived`, or `all`. The API default is `all`. |
| `includeDismissed` | Include personally hidden cards. Default: `false`. |
| `archived` | Read retained source archives instead of current sources. This differs from personal `view=archived`. |
| `all` | Return a complete snapshot instead of a page. |
| `limit`, `cursor` | Page size and opaque continuation cursor. Default size: 50; maximum: 100. |
| `sort` | `activity` or `decide`. |
| `activitySince`, `activityUntil` | Inclusive activity bounds in ISO date-time format. |
| `queue` | Filter by a decision queue key. |

The response includes `items`, `totalCount`, `countsBySourceKind`, `viewCounts`,
`deskBadgeCount`, and `nextCursor`. Related evidence shares one obligation lead
and counts once. `deskBadgeCount` counts requests assigned to the viewer.
Summary returns the same current counts without card bodies. Tasks also returns
unique `taskIds` for visible requests. Neither endpoint returns card bodies.

`view=waiting` returns automatic provider retries visible to the caller and
cards the caller has snoozed. The optional `waitingCount` counts waiting cards.
The optional `nextSnoozeAt` gives the earliest active snooze expiry.
A provider-limit card carries `providerLimit`. Its `grouping` is
`account_window` for a verified account and reset, or `retry_chain` for
linked attempts on one task. Its `state` is `scheduled`, `retry_requested`,
or `needs_retry`. The provider's `resetAt` and Paperclip's scheduled
`retryAt` can each be null.

Routing uses explicit recipients, chat ownership, review participants, task
assignees, human instigators, and configured decision owners. A card with no
owner enters Unassigned. After seven days it moves to Company. A required
request that waits 30 days escalates to the configured decision owner or Company.
Task privacy still applies. Escalation keeps the request pending and its gate closed.

`view=mine` also includes receipts when someone else handles the viewer's request.
Receipts expire after seven days. They do not count as decisions or in the badge.
Every approval-linked task and decision-target task must remain readable to
return a receipt.

## Prioritization profile

```text
GET /api/companies/{companyId}/attention/prioritization
```

Returns `{ userId, status, profile }` for the target user (board caller, or
authorized agent via `onBehalfOfUserId` / `?userId=`). `status` reports
`{ active, experimentalEnabled, decisionModelReady }`. Board callers receive
their stored learned profile when present. Agent callers never receive the
unfiltered user-wide profile; instead, they receive a deterministic digest
(`profileSource: "scoped"`) built solely from behavior events on sources the
calling agent is permitted to read.

## Claim or transfer

Board-only.

```text
POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/claim
POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/transfer
```

Claim has no body. Transfer takes `{ "userId": "<user ID>", "reason": "optional" }`.
These operations support `issue_thread_interaction` sources. Claim assigns an
ownerless request to the caller. Changing an addressed request requires its current
addressee or an active company owner/administrator (or an instance administrator).
Transfer assigns it to a writer who can read the task and satisfy the interaction
creator exclusions and the task review policy. Viewers cannot claim or transfer
requests. A chat question stays with its chat owner. A request to an agent that
can still answer stays with that agent.

The addressee is part of resolution authorization, so routing validates authority
and the recipient under task and interaction row locks before updating it. Inbox
view placement alone grants no authority. Concurrent claims and transfers retain
their compare-and-set checks. An identical repeated assignment returns
`alreadyClaimed` or `alreadyTransferred`. Changes record `attention.claimed` or
`attention.transferred` activity.

## Close a card

Board-only.

```text
POST /api/companies/{companyId}/attention/{sourceKind}/{sourceId}/close
```

Use one of these bodies:

```json
{ "mode": "archive", "fingerprint": "<changeFingerprint from the card>" }
```

```json
{ "mode": "snooze", "until": "2099-01-01T12:00:00.000Z", "fingerprint": "<changeFingerprint>" }
```

```json
{ "mode": "withdraw", "reason": "The proposal is no longer needed" }
```

Archive and snooze affect only the caller. The source stays pending. Hiding
obligation evidence hides its lead and all related evidence. The returned
`itemKey` identifies the personal dismissal. Restore it through the existing
inbox-dismissal restore endpoint. A content change or a new assignment to the
viewer can make a hidden card return. A snoozed card also returns when time expires.

Withdrawal affects everyone. It cancels an interaction, approval, or decision
through that source's existing lifecycle. Review policy and execution checks
still apply. A hire request must be rejected through approvals instead.
The card's `closeModes` lists its supported actions. A successful close records
`attention.closed` activity and returns the source, mode, dismissal key, and time.

A `mention` card is created when an issue comment mentions the viewer. Its
`sourceId` uses the `<commentId>:<recipientUserId>` form instead of a single
UUID, and each mentioned recipient has its own card. Mentions support only
`archive` and `snooze`, which hide the card for that recipient. A mention
card leaves the feed after 30 days or when dismissed.

## Decision history

```text
GET /api/companies/{companyId}/attention/history
```

History includes resolved interactions, decisions, and approvals. Supports
board callers and authorized agents (`?userId=` optional for agents). `scope=mine`
shows work handled by or for the target user. `scope=all`
shows accessible company history. `handledForMe=true` narrows it to work handled
for the target user. Filters include `search`, `outcome`, `agentId`, `projectId`,
`since`, `sort=newest|oldest`, `limit` (maximum 100), and `cursor`.
Withdrawn requests, expired requests, and requests closed with their task have
separate outcomes. Personal archive and snooze do not record consent.

## Recent run history

```text
GET /api/companies/{companyId}/attention/run-history
```

Returns a JSON array of up to 100 failed, timed-out, or provider-held runs
on tasks the caller can read. Supports board callers and authorized agents
(`?userId=` optional for agents). Each entry includes `runId`, `agentId`,
`agentName`, `taskId`, `taskTitle`, `identifier`, `recordedAt`, `reason`,
and `outcome`. Rows are ordered by run creation time, newest first, then by
run ID descending when times match.

Omit query parameters for the first page. For the next page, pass the last
row’s exact `recordedAt` string as `at` and its `runId` as `id`. Keep the
timestamp’s fractional seconds. The next page starts after that row. A page
with fewer than 100 rows is the last page. A partial or invalid cursor returns
HTTP 400. Each company and caller can make up to 60 run-history
requests per minute. HTTP 429 includes a `Retry-After` header in seconds.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | Invalid source kind, source ID (UUID, or `<commentId>:<recipientUserId>` for `mention`), filters, cursor, or request body; a snooze needs a future time. |
| `403` | No company access, no board user context, read-only membership, or a denied review policy. |
| `404` | Missing source or a source the caller cannot read. |
| `409` | Another person claimed, routed, or answered first; the request is already closed; or execution prevents withdrawal. |
| `422` | Unsupported operation, unavailable recipient, recipient without task access, or a chat ownership constraint. |

A closed-source conflict includes `code: attention_already_closed` and the
recorded resolver when known. Clients should refresh the feed and show that
outcome instead of retrying a decision automatically.
