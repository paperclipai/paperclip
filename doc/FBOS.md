# FBOS — Future Business Operating System

FBOS is the corporate operating platform of **Future Blessing Ltd**, built on the
open-source [Paperclip](https://github.com/paperclipai/paperclip) control plane.
This document records the transformation: what the base repository provides,
what FBOS adds, and what is deliberately still missing.

**Tagline:** Intelligence. Automation. Enterprise Control.
**Defaults:** currency `UGX`, timezone `Africa/Kampala` (product defaults; agent
spend is still reported in the currency the model provider bills in).

## Phase 0 — repository assessment

| Area | Finding |
| --- | --- |
| Stack | pnpm monorepo (Node ≥ 24.11). Express + TypeScript API (`server/`), React + Vite UI (`ui/`), Drizzle + PostgreSQL (`packages/db/`), shared contracts in `packages/shared/`. |
| Dev runtime | One process: the API serves the UI through Vite dev middleware on port 3100. Embedded PostgreSQL is used when `DATABASE_URL` is unset. |
| Tenancy | Every domain record is company-scoped. `companies` is the tenancy boundary; membership roles are `owner / admin / operator / viewer`, plus per-principal permission grants. |
| Auth | Better Auth session (email/password, invites, board claim). Route-level authorization lives in `server/src/routes/*` and `server/src/services/access.ts`. |
| Work model | Tasks ("issues") with single assignee (human or agent), atomic checkout, projects, goals, routines, cases. |
| Agent runtime | Adapters (Claude, Codex, Cursor, custom HTTP, etc.), heartbeat runs, run transcripts, per-agent budgets and pause/hard-stop controls. |
| Governance | Approval records, budget policies and incidents, activity log, agent action audit. |
| Existing UI | Company-scoped board: dashboard, tasks, projects, agents, approvals, activity/audit, costs, settings, integrations ("Connectors"). |
| Risks | Paperclip vocabulary (agents as workers, "issues" as tasks) differs from corporate vocabulary; no department entity; no corporate finance ledger (only agent spend); brand is not FBOS. |

**Decision:** FBOS is a corporate layer over the existing model, not a rewrite.
Companies are subsidiaries; existing tasks/projects/approvals/audit stay the
system of record. No second auth system, database or agent runtime is added.

## Phase 1 — FBOS foundation (implemented)

- **Identity**: FBOS wordmark and lockup, product title/metadata, sign-in copy,
  About page with parent company, defaults, security posture and MIT attribution.
- **Design tokens**: an FBOS tier in `ui/src/index.css` (navy foundation,
  electric-blue accent, gold reserved for executive elements), mapped into
  Tailwind via `@theme inline`.
- **Shell**: the sidebar leads with an FBOS group — Command Centre, Executive
  Office, Companies, Approvals, Finance, About FBOS — and the organisation
  group is relabelled to FBOS vocabulary (AI Workforce, Integrations, Audit Logs).
  Both the streamlined and classic sidebars are covered.
- **Home**: the company home redirects to the Command Centre.
- **CEO Command Centre** (`/:company/command-centre`): group KPIs (companies,
  active projects, open/completed tasks, active AI agents, people, pending
  approvals, monthly AI spend vs budget), subsidiary performance table, pending
  decisions, attention counters, run-activity chart, task distribution,
  budget-vs-spend bars and the recorded activity feed. Every figure comes from
  the platform API; empty states are explicit.
- **AI Executive Council** (`/:company/executive-office`): the six executive
  seats, each matched to a real agent (by `metadata.fbosExecutiveRole` or title)
  or shown as *Configuration required*. Assigning work creates a real task
  assigned to that agent; nothing is simulated. Governance is stated plainly:
  executives propose, humans decide high-impact actions.

### Data model changes

None. Phase 1 uses existing tables. Departments, corporate finance records and
reports are Phase 2/4 work and will need their own schema and migrations.

### Permissions

No new role system. The Command Centre only reads companies the user can
access and degrades honestly when a member list is not readable (shows “—”).
Server-side authorization is unchanged; hiding a control is never the control.

## Roadmap (not yet implemented)

| Phase | Scope |
| --- | --- |
| 2 | Departments, human workforce records, company reporting, approval routing, audit views per company. |
| 3 | Executive briefings, multi-agent coordination, recommendation review, AI governance controls. |
| 4 | Corporate budgets, income/expense records, budget approvals, BI reports (UGX). |
| 5 | Integrations, notification channels, scheduled reports, automation. |
| 6 | Security and permission testing, performance review, backups, deployment, acceptance. |

## Operating the preview

The app needs Node ≥ 24.11 and runs from source:

```sh
pnpm install
pnpm dev            # API + UI at http://localhost:3100
```

The Base44 preview maps host port 3000 to the dev server. If the environment
repository is not configured, setup is incomplete: run the app locally with the
commands above, or finish environment setup on Main.

## Attribution

FBOS is built on Paperclip (MIT). The Paperclip name and brand remain the
property of their respective owners; the licence notice is kept in the About
page and in `LICENSE`.
