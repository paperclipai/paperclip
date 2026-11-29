---
name: paperclip-issues
description: >-
  Work with Paperclip's task domain (called issues in code): statuses, hierarchy
  and dependencies, atomic checkout, comments, keyed documents and revisions,
  work products, thread interactions, execution policy review/approval stages,
  privacy and access grants. Use for task behavior changes, API/CLI task
  operations, or debugging ownership and review flows.
  Trigger paths: `server/src/services/issues.ts`, `packages/db/src/schema/issues.ts`, `docs/api/issues.md`.
---

# Paperclip Issues (Tasks)

An issue is the unit of work. The UI says **task**; APIs, routes, schema, and most code say **issue**.
Treat them as one entity. The domain lives in `server/src/routes/issues.ts` (large), the
`server/src/services/issue-*.ts` family, and the `packages/db/src/schema/issue_*.ts` tables.

## Purpose and scope

This skill governs issue semantics and safe mutations. It delegates execution scheduling to
`paperclip-heartbeat`, authority to `paperclip-governance`, HTTP conventions to `paperclip-api-routes`,
and schema changes to `paperclip-database`.

## Activation and collaboration

Load this skill for task status transitions, assignment/checkout changes, comments, documents, work
products, interactions, execution policy, dependencies, or issue API/CLI behavior. Load
`paperclip-heartbeat` when the question is "why did/didn't an agent wake?" rather than "what is the task
state?". Load `paperclip-cli` when changing the `paperclipai issue` surface.

Read [references/domain-model.md](references/domain-model.md) for statuses, relations, documents,
work products, interactions, and execution policy. Read
[references/api-and-cli.md](references/api-and-cli.md) for endpoints, payload rules, and CLI commands.

## Verified source map

```text
server/src/routes/issues.ts              issue CRUD, checkout, comments, documents, interactions
server/src/routes/issue-document-batch.ts  company-wide document batch read
server/src/services/issue-*.ts           issue-execution-policy, issue-assignment-wakeup,
                                         issue-comment-wakeup, issue-summaries, issue-monitors,
                                         issue-recovery-actions, issue-thread-interaction-resolution,
                                         issue-display-status, issue-visibility
server/src/services/issues.ts             core issue read/write service (issueService(db))
server/src/services/documents.ts         document revisions and annotations
packages/db/src/schema/issues.ts         status, priority, assignee, parent, conversation fields
packages/db/src/schema/issue_comments.ts
packages/db/src/schema/issue_documents.ts
packages/db/src/schema/issue_work_products.ts
packages/db/src/schema/issue_relations.ts
packages/db/src/schema/issue_execution_decisions.ts
packages/db/src/schema/issue_thread_interactions.ts
packages/db/src/schema/issue_access_grants.ts
docs/api/issues.md                       public API contract
docs/guides/execution-policy.md          review/approval stage model
skills/paperclip/references/api-reference.md  agent-facing runtime API guide
skills/paperclip/SKILL.md                the heartbeat procedure agents follow
```

## Verified commands

```bash
npx paperclipai issue --help                       # issue command surface
npx paperclipai issue list --company-id <id>       # content-bearing values: use npx, never pnpm
npx paperclipai issue get <issueId>
npx paperclipai issue create --company-id <companyId> --title "<title>" --description "<body>"
npx paperclipai issue update <issueId> --status in_progress --comment "<note>"
npx paperclipai issue checkout <issueId> --agent-id <agentId>
npx paperclipai issue comment <issueId> --body "<body>"
pnpm exec vitest run server/src/__tests__/issue-display-status.test.ts   # focused example
pnpm verify
```

Run local CLI source safely with
`node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts issue …`. Never use `pnpm paperclipai` for
values that can contain untrusted text (`doc/CLI.md`).

## Execution workflow

1. Identify the layer: state transition (service), HTTP contract (route), rendering (UI), or command
   (CLI). Read the owning service before the route.
2. Check invariants: single assignee, atomic checkout, company scope, and activity logging.
3. For a new field or status, update schema → shared constants/validators → service → route → UI → docs,
   and add a DB check if the value set is closed.
4. For a state machine change, enumerate every producer and consumer of the status: assignment,
   comment wakes, dependency completion, execution policy, monitors, watchdogs, recovery, and UI
   display status. Update them together.
5. Write a behavior test through the route or service; use `routeApp` + `seedCompanyWithBoardAccess` for
   route behavior.
6. Run the focused suite and `pnpm verify`.

## Guardrails and verification

- **Atomic checkout.** Checkout is a single conditional claim. It returns `409` when another agent owns
  the task; callers must not retry a `409`. Do not implement checkout as read-then-write.
- **Single assignee.** Exactly one of `assigneeAgentId` / `assigneeUserId` is authoritative. Conversation
  tasks have their own invariant tying `conversationAgentId`, `conversationUserId`, and assignee.
- **Status meaning.** `backlog`, `todo`, `in_progress`, `in_review`, `done`, `blocked`, `cancelled` are
  the persisted statuses (`ISSUE_STATUSES`). `monitoring` is a read-only presentation status, not a
  stored status. Do not invent a new status for presentation.
- **Blockers are first-class.** Task blockers use `blockedByIssueIds` / `issue_relations`, not free-text
  "blocked by". A `blocked` task without a task blocker is not automatically a data bug: the runtime also
  accepts `unblockDescriptor` (`{ owner, action }`) for a human/board-owned blocker, plus pending
  interactions and approvals.
- **Documents are revisioned.** Updates must send `baseRevisionId`; a stale base returns `409`. Never
  overwrite a document without reading its current revision.
- **Execution policy is enforced by the runtime.** Only the current participant may advance a stage;
  other actors receive `422`. A decision comment must be in the same `PATCH` as the status change.
- **Evidence is not liveness.** Comments, documents, work products, and `Remaining` bullets are
  evidence; they do not keep a run alive.
- **Privacy.** Issue reads are filtered by company, access grants, and hidden/private state. Do not
  bypass with a direct table query in a route.
- **Activity logging.** Every mutation logs an activity entry; status changes that came from the runtime
  are attributed to the run, not to the viewer.
- **Verification honesty.** Report the focused suite and `pnpm verify` result; never claim a browser or
  end-to-end proof you did not run.
