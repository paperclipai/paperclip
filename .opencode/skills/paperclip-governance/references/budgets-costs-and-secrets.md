# Budgets, costs, secrets, tool access

## 1. Budget policies

`budget_policies`:

| Column | Meaning |
| --- | --- |
| `scopeType`, `scopeId` | `company` or `agent` (per-agent policies); scope is explicit |
| `metric` | `billed_cents` |
| `windowKind` | budget window (monthly, etc.) |
| `amount` | limit in cents |
| `reservationCents` | held reservation for admitted work |
| `warnPercent` | soft-threshold percentage (default 80) |
| `hardStopEnabled` | whether the limit stops provider work |
| `unpricedUsagePolicy` | `block` or `allow` when cost cannot be priced |
| `notifyEnabled` | soft-threshold notifications |
| `isActive` | enforcement on/off |
| `enforcementVersion` / `evaluationVersion` | optimistic concurrency for enforcement |

`BudgetPolicy` types and validators live in `packages/shared/src/types/budget.ts` and
`packages/shared/src/validators/budget.ts`. Do not write budget rows directly; use
`services/budgets.ts`.

### Admission and enforcement

1. Admission asks the budget service for permission before provider work
   (`budget-admission-controls.ts` locks controls transactionally).
2. A reservation is placed (`budget-reservations.ts`) so concurrent runs cannot exceed the limit.
3. Actual cost events settle the reservation; unpriced usage follows `unpricedUsagePolicy`.
4. `budget-enforcement-worker.ts` and `budget-evaluation-work.ts` run durable evaluation and open
   incidents.
5. At the hard stop the run is paused/stopped and an incident is opened; `budget-resume-continuation.ts`
   and `budget-resume-claims.ts` resume only after resolution.

`budget_incidents`:

- `thresholdType` (`soft`/`hard_stop`), `amountLimit`, `amountObserved`, `windowStart`/`windowEnd`.
- `status`: `open`, `resolved`, `dismissed`.
- Resolution actions: `keep_paused`, `raise_budget_and_resume`.
- `approvalId` links a `budget_override_required` approval.

Never delete or update incident spend to "clear" a block. Resolve through the service, with the actor
recorded.

## 2. Costs and finance

`cost_events` is the append-only usage ledger:

```text
companyId, agentId, usageKind, responsibleUserId, issueId, projectId, goalId,
heartbeatRunId, subscriptionId, billingCode, idempotencyKey, receiptHash,
providerRequestId, reportedCostCents, reportedUsageJson, pricingProvenance,
provider, biller, billingType, costStatus, model,
inputTokens, cachedInputTokens, outputTokens, costCents, occurredAt, createdAt
```

`billingType`: `metered_api`, `subscription_included`, `subscription_overage`, `credits`, `fixed`,
`unknown`. `costStatus`: `reported`, `estimated`, `unpriced`.

Rules:

- Events are append-only and idempotent by receipt/idempotency key.
- `costCents` may be fractional (numeric 24,7); format with the money helpers, never floats.
- Unpriced usage is visible; it is not silently zero.
- `finance_events` (`inference_charge`, `platform_fee`, `credit_purchase`, `credit_refund`,
  `credit_expiry`, `byok_fee`, `gateway_overhead`, …) are a separate ledger from usage costs.
- Subscriptions (`ai_subscriptions`) reconcile included/overage billing; merging or re-pricing goes
  through the costs routes.
- Aggregates: summary, by-agent, by-agent-model, by-provider, by-biller, by-project, issue summary,
  window spend, data quality, retry accounting.

## 3. Secrets

| Table | Purpose |
| --- | --- |
| `company_secrets` | Secret identity: company, scope, owner (user/agent/project/plugin), key, provider, status, latest version |
| `company_secret_versions` | Encrypted/versioned values; never exposed |
| `company_secret_bindings` | Secret → config path bindings (`targetType`, `targetId`, `configPath`, `versionSelector`, `required`) |
| `company_secret_provider_configs` | Provider configuration (`local_encrypted`, `aws_secrets_manager`, `gcp_secret_manager`, `vault`) |
| `company_secret_proposals` | Proposals awaiting board approval |
| `secret_access_events` | Audited resolution events |
| `user_secret_declarations` / `user_secret_definitions` | User-declared secret metadata |

Rules:

- Bindings, not values, are what agents and plugins reference (`secrets.read-ref` for plugins).
- Resolution happens server-side at execution time, scoped to company and owner.
- No API returns a secret value. If you can read one, that is a security bug.
- `secrets doctor` / provider test operations verify connectivity without revealing values.
- Rotation creates a new version; consumers use the binding's `versionSelector`.
- Proposals require authorization (`secret-proposal-authorization.ts`) and expire.
- Exposure investigation: read `secret_access_events`; never reproduce the value in the report.

## 4. Tool access

Tables: `tool_catalog_entries`, `tool_connections`, `tool_applications`, `tool_profiles`,
`tool_profile_entries`, `tool_profile_bindings`, `tool_policies`, `tool_action_requests`,
`tool_invocations`, `tool_call_events`, `tool_access_audit_events`, `tool_mcp_gateways`,
`tool_mcp_gateway_tokens`, `tool_rate_limit_counters`.

Decision pipeline (`services/tool-access-policy.ts` → `tool-access.ts`):

1. Resolve actor (agent/run/project/routine/issue/gateway/token), company boundary, and connection.
2. Compile policies by selector; evaluate trust rules, profiles, explicit grants, then policy.
3. Return a decision with `allowed`, `requiresApproval`, `requiresReview`, reason code, and redacted
   argument summary.
4. Enforce rate limits and approval claims before dispatch.
5. Audit the decision and, if invoked, the call (`tool_invocations`, `tool_call_events`).

Reason codes (`ToolAccessReasonCode`): `allow_trust_rule`, `allow_profile`, `allow_explicit_grant`,
`allow_policy`, `requires_review_changed_tool`, `requires_approval_policy`, `deny_default`,
`deny_company_boundary`, `deny_disabled_connection`, `deny_connection_not_installed`,
`deny_disabled_application`, `deny_archived_application`, `deny_missing_tool`, `deny_policy_block`,
`deny_run_context_mismatch`, `deny_missing_agent`, `github_repo_outside_app_installations`,
`rate_limited`.

Rules:

- Default is deny.
- Trust rules are narrowly scoped and argument-filtered (`toolTrustRuleArgumentFilters`). Never widen a
  rule to unblock a single call.
- Profiles bind ordered policy sets; precedence is explicit
  (`tool-profile-binding-precedence.ts`).
- Changed tool definitions require review (`requires_review_changed_tool`); quarantine is a feature.
- Risk levels: `low`, `medium`, `high`, `critical`, `read`, `write`, `destructive`.

## 5. Trust policy and prompt-injection defense

`packages/shared/src/trust-policy.ts`:

- Presets: `standard`, `low_trust_review`.
- Low-trust review: raw output disposition `quarantine`, low-trust tool classes, promotion targets, and a
  versioned policy (`LOW_TRUST_REVIEW_PRESET_VERSION`).
- Source trust metadata marks artifacts `quarantined` or `promoted`; promoting is an explicit act.

`packages/shared/src/prompt-injection-prevention.ts` holds the company setting for screening tool
results (model, deadline, max bytes/tokens, policy version, verdict/fallback enums). The detector is a
defense layer, never a substitute for authorization: a "safe" verdict does not grant access.

## 6. Review checklist for governance changes

- [ ] The gate changed is the gate that blocked; no guard removed.
- [ ] Grants are scoped, minimal, and time-bounded where supported.
- [ ] Board-only operations remain board-only; agents cannot self-approve.
- [ ] Budget changes preserve `hardStopEnabled` and unpriced policy unless explicitly approved.
- [ ] Incidents are resolved, not deleted.
- [ ] No secret value is read, logged, returned, or committed.
- [ ] Tool trust rules stay argument-filtered; changed tools still require review.
- [ ] Audit/activity records are written for the change.
- [ ] Focused tests plus `pnpm verify` pass (record anything not run).
