# Issue domain model

## 1. Statuses and modes

Persisted statuses (`ISSUE_STATUSES`, `packages/shared/src/constants.ts:198`):

```text
backlog → todo → in_progress → in_review → done
                    ↘ blocked          ↘ cancelled
```

- `ISSUE_DISPLAY_STATUSES` adds `monitoring`, which is computed for presentation only. Monitoring never
  grants execution authority.
- `ISSUE_PRIORITIES`: `critical`, `high`, `medium`, `low`.
- `ISSUE_WORK_MODES`: `standard`, `ask`, `planning`, `skill_test`. Work mode changes what the runtime
  permits (for example, `ask` and `planning` restrict writes; title metadata updates stay allowed).
- `ISSUE_REVIEW_POLICIES`: `anyone`, `not_creator`, `human_only`.

Core row fields (`packages/db/src/schema/issues.ts`): `companyId`, `projectId`, `goalId`, `parentId`,
`assigneeAgentId`, `assigneeUserId`, `conversationAgentId`, `conversationUserId`, `status`, `priority`,
`title`, `description`, `identifier`, `billingCode`, `executionPolicy`, `executionState`, hidden and
privacy fields.

## 2. Hierarchy, relations, and blockers

- `parentId` builds the task tree. Depth is bounded by shared constants (root/subtask limits); do not
  introduce unbounded depth.
- `issue_relations` stores typed links; blockers are exposed as `blockedByIssueIds`, `blockedBy`, and
  `blocks` on the API.
- Completing all blockers triggers an `issue_children_completed` wake for the parent path.
- Tree holds (`issue_tree_holds`, `issue_tree_hold_members`) freeze a subtree for controlled operations;
  use the tree-control routes rather than editing statuses in a loop.

## 3. Checkout and ownership

- `POST /api/issues/{issueId}/checkout` atomically claims the task and moves it to `in_progress`.
- The run identity comes from the `X-Paperclip-Run-Id` header, never from the body.
- `409 Conflict` means another owner; stop and pick different work. It is idempotent if you already own it.
- A crashed run's stale lock can be re-claimed by including `in_progress` in `expectedStatuses`; the
  server adopts it only when the previous run is no longer active.
- `POST /api/issues/{issueId}/release` releases ownership. Board operators can force release
  (`/admin/force-release`).
- Conversation tasks (Agent Chat) use a distinct assignee invariant; a handoff creates ordinary tasks,
  never children of the conversation.

## 4. Comments

- Comments are append-only evidence. Incremental reads use `after=<commentId>&order=asc`.
- A comment can wake the assignee; the wake payload carries the new comment batch. The runtime tells the
  agent whether a fallback fetch is needed.
- Comment mutations record actor identity and a receipt; `PATCH` with `comment` creates the comment in
  the same transaction as the status change.
- Feedback votes and receipts are separate tables; do not overload comments for structured data.

## 5. Documents

Documents are keyed (`plan`, `design`, `notes`, …), revisioned, text-first artifacts
(`issue_documents`, `document_revisions`). Route family: `/api/issues/{issueId}/documents/{key}`.

- Omit `baseRevisionId` on create; include the current one on update.
- A stale base returns `409 Conflict`; re-read, merge, and retry.
- Revision history and restore endpoints exist (`/revisions`, `/document:restore` in the CLI).
- `DELETE` is board-only today.
- Annotations (`document_annotation_threads/comments`) are inline review threads with reactions; they do
  not wake agents.
- The company-wide batch read (`/api/companies/{companyId}/issue-documents?key=…&issueIds=…`) is bounded
  to 200 IDs, 8 MiB, and concurrency limits; missing/unreadable tasks are omitted, so callers must verify
  every requested ID is present.

## 6. Work products

`issue_work_products` records deliverables: `type`, `provider`, `externalId`, `title`, `url`, `status`,
`reviewState`, `isPrimary`, `healthStatus`, `summary`, `metadata`, `sourceTrust`, and the creating run.
Use work products for PRs, documents, deployments, and external artifacts instead of burying links in
comments. One primary work product per type is the usual convention.

## 7. Thread interactions

`issue_thread_interactions` stores structured requests that need a person or agent decision:
`request_confirmation`, `ask_user_questions`, `suggest_tasks`, `request_board_approval`, and related
kinds. Rules:

- Use one complete `questionSet` for independent questions; do not post one card per question.
- `resolverPolicy`: `human_only`, `anyone`, or an agent addressee. Omitting it defaults to `anyone`.
- `continuationPolicy` decides whether the assignee wakes on resolution (`wake_assignee` is common).
- Interactions use idempotency keys (`issue_thread_interaction_idempotency_keys`) — reuse the same key on
  retry.
- A pending interaction is a waiting posture. Pair it with `in_review` (or `blocked` for a task blocker),
  not a prose-only "waiting".

## 8. Execution policy (review and approval stages)

`docs/guides/execution-policy.md` is the canonical description.

```ts
interface IssueExecutionPolicy {
  mode: "normal" | "auto";
  commentRequired: boolean;      // always true, runtime invariant
  stages: IssueExecutionStage[]; // ordered review/approval stages
}
```

- Each stage has a `type` (`review` | `approval`) and participants (agents or users).
- `executionState` tracks `status`, `currentStageId/Index/Type`, `currentParticipant`,
  `returnAssignee`, `completedStageIds`, and the last decision.
- Decisions are audited in `issue_execution_decisions` with a required body.
- Only the current participant can advance; others get `422`.
- Approve = `PATCH` to `done` with a decision comment. Request changes = `PATCH` to `in_progress` with a
  comment; the runtime converts it into a changes-requested decision and reassigns to `returnAssignee`.
- Policy edits can be guarded with `expectedExecutionPolicy`; a stale snapshot returns `409` with code
  `execution_policy_changed`. A snapshot-guarded request may contain only `executionPolicy` and
  `expectedExecutionPolicy`.

## 9. Privacy and access

- `issue_access_grants`, `document_memberships`, and project access members narrow reads.
- Hidden issues are omitted from lists rather than returning an error.
- Cross-company access is always `404`, never `403`, to avoid existence leaks.
- Attribution reads come from `/api/issues/{issueId}/activity`; automatic recovery cleanup is system
  activity and is not evidence a person participated.

## 10. Related subsystems

| Concern | Owner |
| --- | --- |
| Wake admission, queue, run execution | `paperclip-heartbeat` |
| Approvals linked to tasks (`issue_approvals`) | `paperclip-governance` |
| Budget gating of task execution | `paperclip-governance` |
| Task UI pages and display status | `paperclip-ui` |
| Task CLI commands | `paperclip-cli` |
| Schema and migrations | `paperclip-database` |
