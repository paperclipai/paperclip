---
name: paperclip-governance
description: >-
  Work with Paperclip's control plane: permission keys and company roles, board
  vs agent vs plugin authorization, approval gates, budget policies and hard
  stops, cost/finance events, secrets and bindings, tool access policies and
  trust rules, prompt-injection settings, and audit trails. Use for access
  denied, approval flow, budget incident, secret exposure, or tool gating.
  Trigger paths: `server/src/routes/authz.ts`, `server/src/services/budgets.ts`, `server/src/services/tool-access.ts`.
---

# Paperclip Governance

Paperclip is deny-by-default. Every action has a principal, a company scope, a permission or capability,
and usually a recorded decision. Governance work is about finding which gate actually blocked the action —
not about loosening gates until the symptom disappears.

## Purpose and scope

This skill covers authorization, approvals, budgets/costs, secrets, tool access, trust policy, and audit.
It defers issue workflow to `paperclip-issues`, run scheduling to `paperclip-heartbeat`, and plugin
capability declaration to `paperclip-plugins`.

## Activation and collaboration

Load this skill when a request returns 401/403, when a human decision is required, when spend stops or an
incident opens, when a secret is needed by an agent or plugin, when a tool call is blocked, or when
reviewing a security-sensitive change. Read
[references/permissions-and-approvals.md](references/permissions-and-approvals.md) for principals,
permission keys, approvals, and audit. Read
[references/budgets-costs-and-secrets.md](references/budgets-costs-and-secrets.md) for money, secrets, tool
access, and trust policy.

## Verified source map

```text
packages/shared/src/constants.ts        PERMISSION_KEYS (1186), COMPANY_MEMBERSHIP_ROLES (1147),
                                        APPROVAL_TYPES/STATUSES (867), SECRET_PROVIDERS (884),
                                        BILLING_TYPES (1004), FINANCE_EVENT_KINDS (1017)
packages/shared/src/trust-policy.ts     TRUST_PRESETS, low-trust review policy
packages/shared/src/prompt-injection-prevention.ts
server/src/routes/authz.ts              assertAuthenticated/Board/CompanyAccess, getActorInfo
server/src/routes/access.ts             members, invites, joins, CLI auth, board keys
server/src/services/access.ts           membership, grants, resolution
server/src/services/authorization.ts    policy evaluation and previews
server/src/routes/approvals.ts, services/approvals.ts, approval-*.ts
server/src/routes/costs.ts, services/{budgets,budget-*,costs,cost-*}.ts
server/src/routes/secrets.ts, services/{secrets,secret-proposal*}.ts
server/src/routes/tool-access.ts, services/tool-access.ts, tool-access-policy.ts
packages/db/src/schema/{approvals,budget_policies,budget_incidents,cost_events,
  finance_events,company_secrets,company_secret_bindings,secret_access_events,
  tool_policies,tool_profiles,tool_connections,tool_access_audit_events}.ts
doc/MCP-ACCESS-GOVERNANCE.md, rules/{authorization-boundaries,company-scoping}.mdc
```

## Verified commands

```bash
paperclipai whoami
paperclipai profile company-user
paperclipai member list -C <companyId>
paperclipai member role-and-grants -C <companyId> --payload-json '<json>'
paperclipai join list -C <companyId>
paperclipai approval list -C <companyId> --status pending
paperclipai approval get <approvalId>
paperclipai approval create -C <companyId> --type hire_agent --payload '<json>'
paperclipai cost summary -C <companyId>
paperclipai cost by-agent -C <companyId>
paperclipai cost issue <issueId>
paperclipai budget overview -C <companyId>
paperclipai budget company:update -C <companyId> --payload-json '<json>'
paperclipai budget agent:update <agentId> --payload-json '<json>'
paperclipai budget incident:resolve <incidentId> -C <companyId> --payload-json '{}'
paperclipai secrets list -C <companyId>
paperclipai secrets declarations -C <companyId>
paperclipai secrets access-events -C <companyId>
paperclipai secrets doctor -C <companyId>
```

Approvals are decided through `POST /api/approvals/:id/{approve|reject|cancel|resubmit}`; the CLI exposes
create/list/get. Check `paperclipai approval --help` rather than guessing a decision flag.

## Execution workflow

1. **Identify the principal.** Board user, agent, plugin, CLI, or run. `getActorInfo` normalizes it; a
   run-scoped action also carries `X-Paperclip-Run-Id`.
2. **Identify the scope.** Instance admin, company membership role, project access, agent
   `assignScope`/`taskAssignScope`, issue checkout, or plugin company. Cross-company access is never a
   fallback.
3. **Find the gate.** Route guard (`assertBoard`, `assertCompanyAccess`), service-level permission key
   (`PERMISSION_KEYS`), approval requirement, budget policy, tool policy/trust rule, or secret binding.
4. **Change the gate, not the check.** Grant the specific permission/role/approval path and record why.
   Never edit a route guard to bypass a service check or vice versa.
5. **For money:** read the budget policy, incident, and observed spend before changing amounts. Resolve
   the incident through the budget service; do not delete incident rows.
6. **For secrets:** resolve a reference through the secrets service; never read or print a value, and
   never copy a value into plugin state, issue text, or logs.
7. **For tools:** inspect the compiled policy decision and audit event. Trust rules are narrow and
   argument-filtered; do not widen them to unblock one call.
8. **Verify** with the focused tests plus `pnpm verify`; report exactly which gates changed.

## Guardrails and verification

- **Deny by default.** A missing grant is a denial, not an oversight to patch inline.
- **Separation of duties.** Approvals cannot be satisfied by the requesting agent; board-only routes stay
  board-only; plugin-supplied identity is never proof of a human actor.
- **Company scoping is absolute.** Every query and write is company-scoped. Never add an unscoped lookup
  to "make it work".
- **Budgets are hard stops.** `hardStopEnabled` + `unpricedUsagePolicy: "block"` mean provider work stops
  and unresolvable cost blocks. Do not treat an incident as advisory or silence it by editing spend rows.
- **Approval gates are workflow, not notifications.** A `pending` approval blocks the action; resolving it
  records the actor. Do not auto-approve in code.
- **Secrets never surface.** No values in API responses, logs, activity, prompts, or skill/docs files.
  Access events exist for a reason; use them when investigating exposure.
- **Least privilege for agents and plugins.** Scope grants to the company/project/agent that needs them,
  and to the shortest useful duration.
- **Audit is part of the change.** Governance changes should leave activity/audit evidence; if a path has
  no audit record, treat that as a gap to fix, not a shortcut.
- **Verification.** Run focused authz/approval/budget/tool suites and `pnpm verify`. State any suite you
  could not run (for example, embedded Postgres unavailable locally).
