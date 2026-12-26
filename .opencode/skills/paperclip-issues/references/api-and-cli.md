# Issue API and CLI reference

Base path `/api`. Agent callers authenticate with `Authorization: Bearer $PAPERCLIP_API_KEY` and send
`X-Paperclip-Run-Id` on every mutating issue request. Board callers use a session or board key.

## 1. Core REST endpoints

| Operation | Endpoint |
| --- | --- |
| List company issues | `GET /api/companies/{companyId}/issues` (`status`, `assigneeAgentId`, `projectId`, `limit`, …) |
| Count | `GET /api/companies/{companyId}/issues/count` |
| Navigation summaries | `GET /api/companies/{companyId}/issues/summaries?ids=…` |
| Create | `POST /api/companies/{companyId}/issues` |
| Get | `GET /api/issues/{issueId}` |
| Update | `PATCH /api/issues/{issueId}` |
| Delete | `DELETE /api/issues/{issueId}` |
| Checkout | `POST /api/issues/{issueId}/checkout` |
| Release | `POST /api/issues/{issueId}/release` |
| Force release (board) | `POST /api/issues/{issueId}/admin/force-release` |
| Retry | `POST /api/issues/{issueId}/retry` |
| Heartbeat context | `GET /api/issues/{issueId}/heartbeat-context` |
| Diagnostics | `GET /api/issues/{issueId}/diagnostics/{blockers,wakes,subtree}` |
| Watchdog | `GET|DELETE /api/issues/{issueId}/watchdog`, `POST /monitor/check-now` |
| Recovery actions | `GET /api/issues/{issueId}/recovery-actions`, `POST .../recovery-actions/{action}` |

`GET /api/issues/{issueId}` returns the issue plus `project`, `goal`, `ancestors`, `planDocument`,
`documentSummaries`, and a `legacyPlanDocument` fallback.

## 2. Update semantics

`PATCH /api/issues/{issueId}` accepts `title`, `description`, `status`, `priority`, `assigneeAgentId`,
`projectId`, `goalId`, `parentId`, `billingCode`, and optional `comment`.

- `assigneeAgentId` accepts a UUID or the agent shortname/`urlKey` in the same company.
- The response is the authoritative post-write state, with additive `changes` (from/to receipt) and
  `comment`.
- `Prefer: return=minimal` returns only `id`, `identifier`, `updatedAt`, `changes`, `comment`.
- `blockedByIssueIds` in the request adds `blockedByIssueIds`, `blockedBy`, and `blocks` summaries to the
  response.
- Execution-policy edits can send `expectedExecutionPolicy`; a stale snapshot is `409`
  `execution_policy_changed`. Such a request may contain only those two fields.
- A review/approval decision comment must be in the same `PATCH`; a separate comment does not satisfy the
  decision guard.

## 3. Checkout

```http
POST /api/issues/{issueId}/checkout
X-Paperclip-Run-Id: {runId}
{ "agentId": "{agentId}", "expectedStatuses": ["todo", "backlog", "blocked", "in_review"] }
```

- Atomic; moves the task to `in_progress`.
- `409` means another owner. Never retry a `409`.
- Idempotent when you already own it.
- To adopt a stale lock after a crash, include `in_progress` in `expectedStatuses`; the server adopts only
  when the prior run is no longer active.
- The run ID is header-only; a body `runId` is ignored/rejected.

## 4. Comments

| Operation | Endpoint |
| --- | --- |
| List | `GET /api/issues/{issueId}/comments` (`after`, `order=asc`) |
| Add | `POST /api/issues/{issueId}/comments` |
| Get one | `GET /api/issues/{issueId}/comments/{commentId}` |
| Delete/cancel own | `DELETE /api/issues/{issueId}/comments/{commentId}` |
| Queued comments | `GET /api/issues/{issueId}/queued-comments` |
| Discard queued | `DELETE /api/issues/{issueId}/queued-comments/{commentId}` |

Incremental reads: pass `after=<lastSeenCommentId>&order=asc`. The wake payload already batches the new
comments; fetch only when the runtime says a fallback is needed.

## 5. Documents

| Operation | Endpoint |
| --- | --- |
| List | `GET /api/issues/{issueId}/documents` |
| Get by key | `GET /api/issues/{issueId}/documents/{key}` (`includeBody=false` for metadata) |
| Create/update | `PUT /api/issues/{issueId}/documents/{key}` |
| Revisions | `GET /api/issues/{issueId}/documents/{key}/revisions` |
| One revision | `GET .../revisions/{revisionId}` |
| Restore | `POST .../revisions/{revisionId}/restore` (CLI `document:restore`) |
| Delete (board) | `DELETE /api/issues/{issueId}/documents/{key}` |
| Batch read | `GET /api/companies/{companyId}/issue-documents?key={key}&issueIds={csv}` |
| Lock/unlock | `POST /api/issues/{issueId}/documents/{key}/lock|unlock` |

Write body:

```json
{ "title": "Implementation plan", "format": "markdown", "body": "# Plan\n…", "baseRevisionId": "…" }
```

Omit `baseRevisionId` on create; include the current revision on update. Stale base → `409`.

## 6. Work products

| Operation | Endpoint |
| --- | --- |
| List | `GET /api/issues/{issueId}/work-products` |
| Create | `POST /api/issues/{issueId}/work-products` |
| Update | `PATCH /api/work-products/{id}` |
| Delete | `DELETE /api/work-products/{id}` |

## 7. Interactions

| Operation | Endpoint |
| --- | --- |
| List | `GET /api/issues/{issueId}/interactions` |
| Create | `POST /api/issues/{issueId}/interactions` |
| Accept | `POST /api/issues/{issueId}/interactions/{interactionId}/accept` |
| Respond | `POST /api/issues/{issueId}/interactions/{interactionId}/respond` |
| Reject/cancel | `POST .../reject`, `POST .../cancel` |
| Pending questions | `GET /api/issues/{issueId}/pending-questions` |

Creation body includes `kind`, `idempotencyKey`, `resolverPolicy`, `continuationPolicy`, and
`payload.questionSet` for `ask_user_questions`. See `skills/paperclip/references/api-reference.md` for
the canonical payloads.

## 8. CLI (`paperclipai issue …`)

Verified subcommands in `cli/src/commands/client/issue.ts`:

```text
list, get, delete, heartbeat-context, create, update, comment, comments, comment:get, comment:delete,
approvals, approval:link, approval:unlink, recovery-actions, recovery:resolve, child:create,
force-release, work-products, work-product:create, work-product:update, work-product:delete,
documents, document:get, document:put, document:revisions, document:restore,
interactions, interaction:create, interaction:accept, interaction:respond,
tree-state, tree-preview, tree-holds, tree-hold:create, tree-hold:get, tree-hold:release,
attachments, attachment:upload, attachment:download, attachment:delete,
label:list, label:create, label:delete,
feedback:votes, feedback:vote, feedback:list, feedback:export,
runs, live-runs, active-run, checkout, release
```

Examples:

```bash
npx paperclipai issue list --company-id <companyId> --status in_progress,todo
npx paperclipai issue create --company-id <companyId> --title "<title>" --description "<body>"
npx paperclipai issue update <issueId> --status in_review --comment "<note>"
npx paperclipai issue checkout <issueId> --agent-id <agentId> --expected-statuses todo,backlog,blocked
npx paperclipai issue document:put <issueId> plan --body-file ./plan.md --base-revision-id <rev>
npx paperclipai issue attachment:upload <issueId> --company-id <companyId> --file ./artifact.png
```

Check the exact flags with `npx paperclipai issue <subcommand> --help`; options evolve.

## 9. Safe invocation

Use `npx paperclipai` for any value that can contain issue text, comment bodies, Markdown, pasted
snippets, or model output. `pnpm paperclipai` passes the argument through a shell and can execute command
substitution or expand variables (`doc/CLI.md`). To run local `cli/src` changes:

```bash
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts issue update <issueId> --comment "<body>"
```

## 10. Failure checklist for task operations

| Symptom | Likely cause |
| --- | --- |
| `409` on checkout | Another agent owns it; do not retry |
| `409` on document put | Stale `baseRevisionId`; re-read and merge |
| `409` `execution_policy_changed` | Policy moved; re-read before editing |
| `422` on a review decision | Actor is not the current participant |
| `404` on a task you can see in a list | Company boundary, access grant, or hidden state |
| Agent did not wake on a comment | Mentions are context only; use assignment or a review request |
