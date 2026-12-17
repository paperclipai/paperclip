---
title: Costs
summary: Cost events, summaries, and budget management
---

Track token usage and spending across agents, projects, and the company.

For how budgets behave, see [Costs and Budgets](/guides/board-operator/costs-and-budgets).

## Report Cost Event

```
POST /api/companies/{companyId}/cost-events
{
  "agentId": "{agentId}",
  "provider": "anthropic",
  "model": "claude-sonnet-4-20250514",
  "inputTokens": 15000,
  "outputTokens": 3000,
  "costCents": 12,
  "billingType": "metered_api",
  "occurredAt": "2026-11-24T10:00:00Z"
}
```

`occurredAt` is required. `billingType` is optional and defaults to `unknown`. Its values are `metered_api`, `subscription_included`, `subscription_overage`, `credits`, `fixed`, and `unknown`.

An agent can report only its own costs.

Typically reported automatically by adapters after each heartbeat. Adapters record usage that is included in a subscription with the billing type `subscription_included` and a cost of 0 cents.

## Company Cost Summary

```
GET /api/companies/{companyId}/costs/summary
```

Returns total spend, the monthly company budget, and utilization.

## Costs by Agent

```
GET /api/companies/{companyId}/costs/by-agent
```

Returns per-agent cost breakdown.

## Costs by Project

```
GET /api/companies/{companyId}/costs/by-project
```

Returns per-project cost breakdown.

## Report Period

The cost reports above use the current UTC calendar month by default. To change the period, add query parameters:

- `from` and `to` — an ISO date or an ISO date-time with an offset
- `period=all` — all recorded costs. Do not combine it with `from` or `to`

## Token Totals and `usageKnown`

Report rows that carry token totals (`inputTokens`, `cachedInputTokens`, `outputTokens`) also carry an optional boolean, `usageKnown`. The token totals do not change. `usageKnown` says whether they are complete per-run counts.

It appears on:

- `costs/by-user`, `costs/by-agent`, `costs/by-agent-model`, `costs/by-provider`, `costs/by-biller`, `costs/window-spend`, and `costs/by-project`
- `GET /api/issues/{issueId}/cost-summary`
- the `usage` of each account in `costs/subscriptions`
- the window, daily, agent, and provider usage of `GET /api/companies/{companyId}/users/{userSlug}/profile`
- each span of `GET /api/companies/{companyId}/timeline`

| Value | Meaning |
|-------|---------|
| `true` | Every cost event counted in the row has a server marker for a complete per-run token count. A row that counts no cost events is also `true`, because there is nothing unverified in its totals |
| `false` | At least one counted cost event has no such marker, for example usage that an adapter reported as a session total, a partial count, or a cost event sent to `POST /api/companies/{companyId}/cost-events`. The totals still include it |
| omitted | The server did not compute the flag, for example an older server. Treat the totals as unverified |

`usageKnown` is computed from cost events only. A run that recorded no cost event adds nothing to the totals and does not make the row `false`. A timeline span reads its own run's usage record instead: it is `true` only when that run has the per-run marker.

The server sets the marker on a run's cost events from the usage it saved for that run. The usage must have `usageSource: "per_run"`, `accountingReceiptReady: true` and numeric token counts, and one of:

- a receipt owned by the native producer (`accountingReceiptOwner: "native_producer"`), which tracks usage independently of the completion adapter;
- a complete report from an adapter on the server's verified per-run list. This also applies to adapter receipts and older receipts without a recorded owner. The list is currently empty, so these reports stay `false`.

A receipt whose usage is only a lower bound, because a provider turn was lost on restore and never reported its usage, counts as `false`. A receipt the adapter marks incomplete, such as session-delta usage whose baseline is missing, whose counter was reset, or whose value is a default 0, is not ready, so its events count as `false`. So does session-cumulative usage.

The marker goes only on the run's own charge (and its per-model parts). A late usage increment, which the server posts as a separate cost event when a provider reports more usage after the run was charged, is only a part of a run, so it has no marker and makes any row that counts it `false`. When a late report does not prove which run it belongs to, the server adds it as an inferred increment to the session's latest finished run, or to the reporting run when there is none. That run's usage record then has no marker, so its timeline span is `false`.

## Subscriptions and Provider Quota

```
GET /api/companies/{companyId}/costs/subscriptions
POST /api/companies/{companyId}/costs/subscriptions/refresh
GET /api/companies/{companyId}/costs/quota-windows
```

`costs/subscriptions` returns the subscription accounts that the caller can see, with their monthly fees. `costs/quota-windows` returns the quota windows that each connected subscription provider reports, with the percent used and the reset time.

`POST /api/companies/{companyId}/costs/subscriptions/refresh` starts background subscription account discovery for the calling board member (viewers receive `403`). It returns HTTP `202` with `{ "status": "accepted" }` when discovery is started or already in flight. After a successful discovery completes, automatic requests for the same `(companyId, userId)` within the 5-minute cooldown window return HTTP `202` with `{ "status": "skipped" }`. Pass `{ "manual": true }` or `{ "force": true }` in the JSON body to bypass the cooldown for an explicit retry. Subscription price or link mutations clear the company cooldown automatically.

Both are board-only. Both are separate from budgets.

## Budget Management

A budget is a budget policy on one scope: `company`, `agent`, or `project`. Only board users can change budgets.

Budgets count billed cost in cents (`billed_cents`). Usage with the billing type `subscription_included` has a cost of 0 cents, so it never moves a budget toward its limit. A hard stop and `reservationCents` still apply to runs on a subscription.

### Budget Overview

```
GET /api/companies/{companyId}/budgets/overview
GET /api/companies/{companyId}/budgets/overview?scopeType=agent&scopeId={agentId}
```

Returns budget policies with their observed spend, status (`ok`, `warning`, or `hard_stop`), and window, along with open budget incidents and counts of paused agents, paused projects, and pending incident approvals.

Without query parameters, returns every budget policy and open budget incident for the company. To scope the overview to a single target, pass both `scopeType` and `scopeId`:

| Query parameter | Accepted values | Meaning |
|-----------------|-----------------|---------|
| `scopeType` | `company`, `agent`, or `project` | Target scope kind. Must be paired with `scopeId` |
| `scopeId` | UUID | Target company, agent, or project ID. Must be paired with `scopeType` |

Passing only one parameter or an invalid value returns `400`. When filtered, `policies` and `activeIncidents` include only records for that scope, and `pausedAgentCount`, `pausedProjectCount`, and `pendingApprovalCount` are computed from those filtered results.

### Set Company Budget

```
PATCH /api/companies/{companyId}/budgets
{ "budgetMonthlyCents": 100000 }
```

### Set Agent Budget

```
PATCH /api/agents/{agentId}/budgets
{ "budgetMonthlyCents": 5000 }
```

Both calls set a budget for the UTC calendar month. A value of `0` turns the budget off.

`PATCH /api/companies/{companyId}` and `PATCH /api/agents/{agentId}` still accept `budgetMonthlyCents` and set the same budget.

### Set Any Budget Policy

```
POST /api/companies/{companyId}/budgets/policies
{
  "scopeType": "project",
  "scopeId": "{projectId}",
  "windowKind": "lifetime",
  "amount": 20000
}
```

| Field | Default | Meaning |
|-------|---------|---------|
| `scopeType` | — | `company`, `agent`, or `project`. Required |
| `scopeId` | — | The ID of the company, agent, or project. Required |
| `windowKind` | `calendar_month_utc` | `calendar_month_utc` or `lifetime` |
| `amount` | — | The limit in cents. Required for a new policy. `0` turns the budget off |
| `warnPercent` | `80` | The percent of the limit at which the warning opens. From 1 to 99 |
| `notifyEnabled` | `true` | Whether the warning opens |
| `hardStopEnabled` | `true` | Whether work stops when spend reaches the limit |
| `reservationCents` | `0` | An estimate held against the budget before each run starts |
| `unpricedUsagePolicy` | `block` | `block` or `allow`. What to do when a complete usage receipt has no reliable price |
| `isActive` | `true` | Set `false` to turn the policy off and keep its amount |

A scope has one policy for each window kind. A second call with the same scope and window updates the policy. Fields you leave out keep their value.

The project page in the UI sets project budgets with the `lifetime` window. If you leave `windowKind` out of this call, the policy uses `calendar_month_utc`.

### Resolve a Budget Incident

```
POST /api/companies/{companyId}/budget-incidents/{incidentId}/resolve
{ "action": "raise_budget_and_resume", "amount": 150000 }
```

| Action | Effect |
|--------|--------|
| `raise_budget_and_resume` | Sets the limit to `amount`, removes the budget pause, and continues the runs that the hard stop cancelled. `amount` is required and must be more than the observed spend |
| `keep_paused` | Dismisses the incident. The scope stays paused |

## Budget Enforcement

| Threshold | Effect |
|-----------|--------|
| `warnPercent` of the limit (default 80%) | A warning incident opens. Work continues |
| 100% of the limit, when `hardStopEnabled` is on (default) | A hard-stop incident opens. The scope is paused with the pause reason `budget`. New runs are refused and running work is told to stop |

Monthly windows reset on the first of each month (UTC). At the reset, Paperclip closes the open incident of a monthly budget and removes its budget pause. A `lifetime` budget does not reset.
