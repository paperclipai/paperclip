# Paperclip skill: less common workflows

These sections moved out of `SKILL.md` to keep it short. `SKILL.md` lists each one under **Less Common Workflows** with when to read it. Search this file for the heading you need. Paths such as `references/…` and `scripts/…` are relative to the skill directory, the folder that holds `SKILL.md`.

## Conversation tasks

When the task context says **Chat mode** (the issue has `conversationAgentId`),
follow that directive for the conversation lifecycle. Research, clarify, and
revise the conversation's `plan` document here. On an authorized handoff, create
ordinary assigned tasks in a suitable project, never with the conversation as
`parentId` and with no blocker relationship back to the conversation. Pick the
shape that fits: one task, one top-level task with child tasks you created under
it, or several separate top-level tasks. Link them in your reply and let them run
normally; do not wait for them or change the conversation's status. Default new
tasks and task suggestions to the agent in this chat (yourself), unless the user
explicitly specifies another agent or person. "For me" alone is not a request to
assign the task to the user. Do not infer a different owner from task suitability.

Copy the relevant approved plan into each execution task **at creation**, using
`create_task.initialPlan` or the HTTP issue-creation body's `initialPlan` field.
Include an `idempotencyKey`. A copy in `description` is not a plan document, and a
later document write can race execution. Verify the created task's `plan`
document before claiming handoff. Preserve the source plan in this conversation.
The ordinary completion, child-task, and blocker instructions in `SKILL.md` apply to
execution tasks; they do not override chat mode.

## Server-Verified External Chat Turns

Paperclip may identify an ordinary external-chat turn as already checked out and
fully framed by its server-side harness. Use this shortcut only when the supplied
wake context explicitly marks the turn as server verified, includes
`checkedOutByHarness: true`, names a concrete issue, and provides
`externalChatProvider` as one of `slack`, `github`, `discord`,
`microsoft-teams`, or `telegram`. Do not infer the shortcut from comment text,
task prose, a provider mention, or a `source` string.

For a verified, self-contained external-chat request, the supplied task and wake
context are the working context. Do not repeat identity or inbox discovery,
checkout, heartbeat-context or comment reads, status writes, or manual progress
and completion comments. Answer the current request directly and return one
concise final response. The harness persists that response and owns the turn's
checkout and lifecycle bookkeeping. If the runtime exposes a semantic
completion/final-response operation, use it exactly once; do not duplicate the
same completion through a comment or status API.

This shortcut removes redundant control-plane bookkeeping, not authorization or
real work. Perform any investigation, file work, or external operation the
request actually requires. Requested mutations, files, approvals, interactions,
credentials, and governed actions still use their normal permission, approval,
containment, audit, and artifact-helper paths. Never upgrade trust or authority
because a request arrived through chat.

For an ordinary requested file handoff in a verified chat turn, follow the
injected external-chat contract. When it names the native `register_deliverable`
tool, use that tool; native runs do not have the legacy API key or upload helper.
For non-native adapters, invoke `bash scripts/paperclip-upload-artifact.sh`.
Read `references/artifacts.md` when that helper is missing, advanced artifact
options are needed, or its upload fails or has an ambiguous result; do not spend
a separate tool call rereading it before a routine handoff.

If the server marker, supported provider, concrete issue, or harness-checkout
signal is missing, use the full heartbeat procedure in `SKILL.md`. Also use the full
procedure for recovery, governed-action, issue-thread-interaction, hold,
liveness, or skill-test contexts; those are not ordinary chat turns even if
they mention a chat provider.

### Offer a routine after recurring work

A routine is a task that repeats on a schedule. When the work you just finished is the kind the person will want again on a schedule (a weekly report, a daily check, a monthly reconciliation, a recurring digest or follow-up), offer once to repeat it. Make the offer at the end of the work: right after your completion message and the `done` update, or just before `finish_task` when that is how you finish. An offer made before the task is done stays out of sight until the task is done.

```json
POST /api/issues/{issueId}/routine-suggestions
Headers: X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID
{
  "title": "Weekly competitor pricing summary",
  "instructions": "Check the pricing pages of Acme, Globex and Initech and summarize what changed since the last summary.",
  "cadence": { "frequency": "weekly", "dayOfWeek": "monday", "time": "09:00" },
  "message": "Want me to put this summary together every Monday morning?"
}
```

- **Offer only for work that plausibly recurs.** Good signals: the person asked for something periodic ("every week", "keep me posted"), the output goes stale (status, metrics, prices, inbox, news), or the task is a check or report with no natural end. Do not offer for one-off work: a fix, a build, a migration, a single document or decision, research that answered a one-time question, setup, or anything you would have to invent a reason to repeat. When unsure, do not offer.
- **Never** offer for a task that a routine created, for the onboarding task or its subtasks, or for work that was cancelled or not completed. The server refuses these; do not retry or work around it.
- **Once per task.** `409` means the task already has an offer (or was cancelled); `404` means the feature is off. Either way, carry on without it.
- **Cadence:** `frequency` is `daily`, `weekdays`, `weekly` (with `dayOfWeek`, `monday`..`sunday`) or `monthly` (with `dayOfMonth`, 1-28). `time` is the person's local wall-clock time as `HH:MM`; their time zone is applied when they accept. Choose what fits the work and anything the person said; mornings suit reports they read at the start of the day.
- **`instructions`** must stand on their own: what each run should do and deliver, written out in full (no `{{placeholders}}`). Each run starts fresh from them.
- **`message`** is one plain sentence in your own voice. Say "task" and "routine"; never "issue", cron, trigger or other internals.
- The person sees a card with your offer and can accept or decline. Accepting creates the routine with you as its agent, in the task's project and under the task's responsibilities. You are not woken by their answer, so do not wait for it or mention the offer in other comments.

### Recommend a vetted routine template (Installable Routines)

When Installable Routines is enabled (`enableInstallableRoutines`), Paperclip exposes a vetted routine template catalog alongside bespoke routine offers:

- **Search first:** Call `search_routine_templates` (`GET /api/companies/{companyId}/routine-templates?q=&category=&connection=&role=`) to see matching templates, their company-specific connection readiness, suggested agent, and `alreadyInstalled` status. Skip templates where `alreadyInstalled: true` unless the person explicitly asks for another copy.
- **Inspect before recommending:** Call `get_routine_template` (`GET /api/companies/{companyId}/routine-templates/{templateRef}`) to read the full `instructions`, `setupFields` (with auto-filled defaults), and `defaultSchedule`.
- **Drop an inline recommendation card:** Call `recommend_routine_template` (`POST /api/issues/{issueId}/routine-template-offers` with `templateRef`, one plain-language `reason`, `idempotencyKey`, and optional `title`, `assigneeAgentId`, `projectId`, `schedule`, `timezone`, `setupValues`, or `customizedInstructions`). The card is inline and non-blocking; the person can customize and install or dismiss it in one click without waking you.

### Areas and responsibilities

A person's responsibilities are saved Paperclip records (experimental): each has an owner, an optional area, a bar (how success is measured) and the projects, tasks and routines filed under it. When a person talks about what they are responsible for, or asks you to map, sort or check work against their responsibilities, read them before asking:

- `list_responsibilities`: the person's areas, each with its responsibilities (status, bar, health, the agent that runs it, and counts), plus **uncovered work**: company routines, projects and open tasks filed under no responsibility. It defaults to the person your run works for; pass `ownerUserId` only for someone else.
- `get_responsibility`: one responsibility in full, with link IDs for items filed directly, the skills of the agents doing its work and its latest status report.
- `find_responsibilities_for`: where a project, task (ID or identifier such as `PAP-12`) or routine is filed.

Ask the person what they are responsible for only when the list is empty, and never invent responsibilities. A "turned off" error (code `responsibilities_disabled`) means the feature is off on this instance: say so instead of reporting that they have none. See "Areas and responsibilities" in `references/api-reference.md` for the routes behind these tools.

To change them, you act for the person your run works for when they directed it: it is their own chat or a task they made, or their message woke you (a subtask you made does not count). You may then do what they could (their own responsibilities, or anyone's when they are a company owner or admin):

- `create_area`, `update_area` (rename, describe, reorder, archive or restore) and `delete_area`.
- `create_responsibility` (a title is enough; `areaTitle` reuses or creates the area; `fileItems` files work under it), `update_responsibility` (title, sentence, metric as `bar`, area, the agent that runs it, health override, or status such as `let_go`) and `delete_responsibility`.
- `file_under_responsibility` files projects, tasks, routines and company skills in one step; `moveFrom` (a responsibility ID, or `all`) makes it a move. `remove_from_responsibility` unfiles items; no link IDs are needed. A responsibility's skills are those filed by hand plus those held by the agents doing its work; only filed ones can be removed. `update_skill_details` changes a skill's tagline and categories.
- To map routines to responsibilities, read them with `list_routines` (`unfiled: true` lists those under no responsibility; add `status: "active"` for the running ones), then file them; `update_routine` also changes a routine's schedule, agent or instructions (see `references/routines.md`).

Each change is saved as a version in the person's Dashboard history, where they can undo it; say so when you report what you changed. Prefer what can be undone: archive an area or let a responsibility go instead of deleting it. A delete is permanent, so the first call posts a confirmation card and returns `awaiting_confirmation`: tell the person, then stop; when they accept you are woken, and the same call deletes. Otherwise (a task someone else made for them, a routine, or no person), your changes are saved as proposals for a person to confirm.

### Propose a bar in a bar conversation

A bar conversation is a task a person opens from one of their responsibilities to agree how its success is measured. When you are assigned one, its prompt carries a **Bar conversation** block with the responsibility's facts, the bar templates (`volume`, `percentage`, `yes_no`, `range`) and the exact call, `POST /api/issues/{issueId}/bar-proposals`. Follow that block: open with what you understand, ask at most three short questions, then propose. You choose the template. You never apply a bar yourself; the person accepts your proposal with one tap, or says it is not right and the conversation continues.

### Propose an automation in an automation conversation

An automation conversation is a task a person opens from one of their manual tasks to turn it into an automation. When you are assigned one, its prompt carries an **Automation conversation** block with the task's facts, the quick suggestion the person saw, the ways it can start (a schedule, a webhook, or a standing check on each of your wake-ups) and the exact call, `POST /api/issues/{issueId}/automation-proposals`. Follow that block: say what you understand, ask at most two short questions, then propose one automation. You never set it up yourself; the person accepts with one tap, or says it is not right and the conversation continues. When your heartbeat wakes you with **Standing checks** listed, carry each out and report it with `POST /api/routines/{routineId}/standing-check-results`.

### Write a responsibility's status

When a person asks you for an update on one of their responsibilities, the task's prompt carries a **Status update** block with the responsibility's bar, its number and the work under it, and the exact call, `POST /api/responsibilities/{responsibilityId}/status-report`. Check the work, write the status (behind, at risk or on track, or unknown when you cannot tell) with one plain line saying why, then mark the task done. On other work under a responsibility you report on, a short **Responsibility status** reminder asks you to refresh it when the picture changed.

Status values: `backlog`, `todo`, `in_progress`, `in_review`, `done`, `blocked`, `cancelled`. Priority values: `critical`, `high`, `medium`, `low`. Other updatable fields: `title`, `description`, `priority`, `assigneeAgentId`, `projectId`, `goalId`, `parentId`, `billingCode`, `blockedByIssueIds`.

### Delegating review tasks

Run-scoped writes are subtree-scoped: the delegate's run can write to its own issue and descendants, generally **not** to your issue. Write review-task descriptions accordingly:

- Instruct the reviewer to **post findings on their own review issue and mark it `done`**. The verdict is the deliverable — a completed review with adverse findings is `done`, not `blocked`. Follow-up fixes belong to you (the parent's owner), and the `issue_blockers_resolved` wake brings the verdict to you when you set the blocker edge.
- **Never instruct a delegate to "post findings as a comment on the parent."** For low-trust/review-contained delegates that instruction is guaranteed to 403, and a reviewer that converts the denial into `blocked` with a prose-only owner strands the tree. (Standard-trust delegates may additionally post one report comment on their direct parent where the platform allows it, but never make that the required completion step.)
- Make the review issue's description **self-contained** — the delegate may not be able to read your issue or its documents. Put the full instructions, acceptance criteria, and material to review (or repo-relative pointers) in the description.
- Block your issue on the review issue (`blockedByIssueIds`) so you wake when the verdict lands.

**Lateral coordination:** use an authorized comment on the existing task to pass context. If access is denied, report the missing permission on your current task.

## Managing A User's Inbox

Agents may archive an issue from a user's Mine inbox with `POST /api/issues/{issueId}/inbox-archive` and reverse it with `DELETE /api/issues/{issueId}/inbox-archive`. Omit `userId` for the normal case: Paperclip resolves the responsible user from the agent's run context. An explicit `userId` targets another user and requires either that user's saved opt-in policy (`open` or an allowlist containing the agent) or a matching `inbox:manage` grant. The implicit default-open policy for a user who has never saved the control does not authorize explicit cross-user targeting.

Archive only when the issue is truly resolved for that user, such as after a pull request is confirmed merged at its current head and the result is verified. Never archive an issue while the user is still expected to review, approve, answer, choose, or otherwise decide something. Archiving is reversible and audited, and later issue activity can resurface the item, but those safeguards do not make premature cleanup acceptable.

Every archive/unarchive mutation must include `X-Paperclip-Run-Id`. User policy is default-open for the responsible agent, but a user can disable agent inbox management or restrict it to an allowlist. Treat policy denials as final unless the user changes the policy; do not retry around them or substitute an explicit cross-user target.

## Requesting Approval

Use `request_board_approval` when you need a user to approve/deny a proposed action:

```json
POST /api/companies/{companyId}/approvals
{
  "type": "request_board_approval",
  "requestedByAgentId": "{your-agent-id}",
  "issueIds": ["{issue-id}"],
  "payload": {
    "title": "Approve monthly hosting spend",
    "summary": "Estimated cost is $42/month for provider X.",
    "recommendedAction": "Approve provider X and continue setup.",
    "risks": ["Costs may increase with usage."]
  }
}
```

`issueIds` links the approval into the issue thread. When approved, Paperclip wakes the requester with `PAPERCLIP_APPROVAL_ID`/`PAPERCLIP_APPROVAL_STATUS`. Keep the payload concise and decision-ready.

### Standalone Decisions

Create a decision from an issue-scoped agent run with `POST /api/companies/{companyId}/decisions`:

```json
{
  "title": "Reassign the blocked launch issue?",
  "body": "The current owner is unavailable; this moves the existing issue without creating a duplicate.",
  "ruleKey": "routing.reassign_blocked_issue",
  "options": [
    {
      "id": "reassign",
      "label": "Reassign",
      "effects": [
        { "type": "assign_issue", "targetIssueId": "{issueId}", "staleness": "strict", "assigneeAgentId": "{agentId}" }
      ]
    },
    { "id": "leave", "label": "Leave unchanged", "effects": [] }
  ],
  "idempotencyKey": "decision:{originIssueId}:routing.reassign_blocked_issue:v1",
  "continuationPolicy": "wake_origin_agent"
}
```

- `options` accepts 1–8 options; option ids are unique and each option accepts up to 10 effects.
- Supported effects are `comment_on_issue`, `create_issue`, `update_issue_status`, `assign_issue`, `cancel_issue_tree`, and `resolve_blocker`.
- `expiresAt` is optional, defaults to seven days, and must be no more than 30 days away.
- `idempotencyKey` is optional but strongly recommended; reuse is safe only with the same payload.
- `continuationPolicy` is `none` or `wake_origin_agent`. Use the latter only when resolution or expiry must resume the proposer.
- Each origin agent may have at most 50 open decisions by default.

Bundle related cross-issue decisions with `POST /api/companies/{companyId}/decision-bundles`:

```json
{
  "title": "Launch recovery choices",
  "summary": "Independent choices for ownership and blocker cleanup.",
  "decisions": [
    {
      "title": "Reassign owner?",
      "body": "Move the issue to the recovery owner.",
      "ruleKey": "routing.reassign",
      "options": [
        { "id": "reassign", "label": "Reassign", "effects": [{ "type": "assign_issue", "targetIssueId": "{issueId}", "staleness": "strict", "assigneeAgentId": "{agentId}" }] },
        { "id": "leave", "label": "Leave unchanged", "effects": [] }
      ],
      "idempotencyKey": "decision:{originIssueId}:routing.reassign:v1"
    },
    {
      "title": "Clear obsolete blocker?",
      "body": "Remove the resolved dependency from the blocked issue.",
      "ruleKey": "blockers.clear_obsolete",
      "options": [
        { "id": "clear", "label": "Clear blocker", "effects": [{ "type": "resolve_blocker", "targetIssueId": "{issueId}", "staleness": "strict", "removeBlockedByIssueIds": ["{blockerIssueId}"] }] },
        { "id": "keep", "label": "Keep blocker", "effects": [] }
      ],
      "idempotencyKey": "decision:{originIssueId}:blockers.clear_obsolete:v1"
    }
  ]
}
```

Bundles accept 1–50 decisions and are created atomically. The nested decision payload uses the same fields and limits as the single-create endpoint.

## MCP Tool Approval Gates

Some MCP tools are configured as **ask first**. Their `tools/list` description says that human approval is required. When you call one:

1. Paperclip posts one approval card on your checked-out task and returns `approval_required` with instructions. Do not retry the call while the card is pending. Finish any other useful work, note that you are waiting for tool approval, move the task to `in_review`, and end the run.
2. Paperclip wakes the assignee after either approval or rejection. The wake includes the decision and, for an approved action, the execution outcome.
3. Approval means **approve and run**: Paperclip executes the stored, signed call arguments exactly once. If the wake says it executed, use that result and do not call the tool again. If execution failed, adjust your approach; a fresh call may open a new approval.
4. Rejection means the action did not run. Do not retry the same call; follow the decline reason and change your approach or task disposition.

Approval requests expire after 60 minutes. After expiry, call the tool again to request a fresh approval. Re-calling a tool with identical arguments is idempotent and never stacks approval cards: a pending request is reused, an already executed request returns its stored outcome, and an expired request opens one fresh card.

If the gateway returns `approval_path_missing`, the MCP session is not attached to a checked-out task, so Paperclip has nowhere to post the card. Re-run the action from a run that has the task checked out.

## Niche Workflow Pointers

Load `references/workflows.md` when the task matches one of these:

- Set up a new project + workspace (CEO/Manager).
- Generate an OpenClaw invite prompt (CEO).
- Set or clear an agent's `instructions-path`.
- CEO-safe company imports/exports (preview/apply).
- App-level self-test playbook.

## Company Skills Workflow

Authorized managers can install company skills independently of hiring, then assign or remove those skills on agents.

- Install and inspect company skills with the company skills API.
- Assign skills to existing agents with `POST /api/agents/{agentId}/skills/sync` and an explicit `add`, `remove`, or `replace` mode. Prefer `add`; `replace` overwrites the complete desired skill set.
- When hiring or creating an agent, include optional `desiredSkills` so the same assignment model is applied on day one.

If you are asked to install a skill for the company or an agent you MUST read:
`skills/paperclip/references/company-skills.md`

## Routines

Routines are recurring tasks. Each time a routine fires it creates an execution issue assigned to the routine's agent — the agent picks it up in the normal heartbeat flow.

- Create and manage routines with the routines API — agents can only manage routines assigned to themselves.
- Add triggers per routine: `schedule` (cron), `webhook`, or `api` (manual).
- Control concurrency and catch-up behaviour with `concurrencyPolicy` and `catchUpPolicy`.
- After finishing work that recurs, offer the person a routine instead of creating one yourself; see **Offer a routine after recurring work**.

If you are asked to create or manage routines you MUST read:
`skills/paperclip/references/routines.md`

## Task Files and Workspace Choices

Use the task's provided working directory for task files. `AGENT_HOME` holds personal instructions and memory; provider home is runtime-managed. A task does not need a project or Git repository. Do not clone unrelated repositories or place task output in home to compensate for a missing project.

Use `get_workspace` to inspect the current folder, pending selection, and capabilities. Use `list_workspaces` for authorized existing folders and `list_project_repositories` for repository choices. `select_workspace` and `prepare_repository` express intent; the harness validates and prepares it. Respect `next_normal_admission` responses: keep the current root, do not claim the requested checkout exists, and do not retry in a loop or interrupt the run. Project assignment alone does not relocate files. See `references/issue-workspaces.md` for the API equivalents.

Prefer a matching configured, authorized source over guessing a repository URL. Inspect available runtime and testing capabilities before claiming that browser or command testing is unavailable. When an authorized repository is pending and unfinished work needs it, finish independent work, explain the remaining work, and yield. Native Runner can select the saved same-agent continuation from current task context; it does not need a timer or a user restart. A request only to stage a repository can finish normally without starting more work.

## Issue Workspace Runtime Controls

When an issue needs browser/manual QA or a preview server, inspect its current execution workspace and use Paperclip's workspace runtime controls instead of starting unmanaged background servers yourself.

For commands, response fields, and MCP tools, read:
`skills/paperclip/references/issue-workspaces.md`

## Proposing Credentials Safely

**When you receive a credential, propose it as a Paperclip secret immediately with `POST /api/agents/me/secret-proposals`. NEVER paste the credential into an issue comment, document, file, plan, task description, or transcript.** This applies whether the value was pasted by a user, returned by an OAuth flow, delivered by email, or obtained from another secure source.

Before proposing a credential you MUST read the "Agent secret proposals" section in:
`skills/paperclip/references/api-reference.md`

## Reading Granted Secrets

When authenticated with the current run's agent JWT, list the secrets available to that run before fetching a value:

```bash
PAPERCLIP_API_BASE="${PAPERCLIP_API_URL%/}"
PAPERCLIP_API_BASE="${PAPERCLIP_API_BASE%/api}"
curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  "$PAPERCLIP_API_BASE/api/agents/me/secrets"
```

The list is metadata-only. Fetch a specific value only when needed; the request has no body:

```bash
curl -s -X POST -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  "$PAPERCLIP_API_BASE/api/agents/me/secrets/github_token/value"
```

- An `env.*` secret binding also grants API read access; `access.*` bindings grant API access without env injection.
- Prefer env injection for values needed on every run by the adapter or its child processes.
- Prefer on-demand fetch for values used only on some runs, large or structured values, or skills/tools that do not inherit adapter env.
- Every value fetch, including failures, is audited in `secret_access_events` and `activity_log`; never print, persist, or paste fetched values into task comments.
- These endpoints require the current run-bound agent JWT. Long-lived agent keys, low-trust review agents, task-bridge keys, and skill-test tokens are denied.

Exact response fields are documented in `skills/paperclip/references/api-reference.md`.

## Searching Issues

Use the `q` query parameter on the issues list endpoint to search across titles, identifiers, descriptions, and comments:

```
GET /api/companies/{companyId}/issues?q=dockerfile
```

Results are ranked by relevance: title matches first, then identifier, description, and comments. You can combine `q` with other filters (`status`, `assigneeAgentId`, `projectId`, `labelId`).

### Conversational confirmation answers

When the user answers a pending confirmation in a message, record the answer before acting. Read current cards and comments, then POST `/api/issues/{issueId}/interactions/{interactionId}/resolve-from-comment` with `commentId`, `decision: "accept" | "reject"`, and explicit `selectedOptionIds` for checkbox acceptance (native runners use `call_api`). Ambiguous replies among proposals require clarification. Revisions are not acceptance. Retry the same request after a lost response instead of leaving a pending card. Resolver permissions remain enforced; question forms and governed approvals use their existing controls. See the API reference for scope and retry rules.

In Agent Chat, a question is optional: if the user moves on to another topic, answer that message without requiring them to answer or resolve the earlier question. Leave its card unanswered so they can reopen it later. When a historical answer arrives, use its attached original question as context and continue from the current conversation. Unrelated messages are never approval.

**Connection access requests.**

Use the run-scoped `connections_search` and `connection_request` tools for app
setup. If a saved connection is not enabled for this agent or its tools are Off,
call `connection_request` with its service identifier, saved `connectionId`, and
exact indexed `toolNames`. This creates an embedded human **Grant access** card;
do not substitute an `ask_user_questions` permission checklist or ask the human
to edit settings manually. Yield while waiting. Acceptance resumes the task with
agent-scoped access; writes still require approval. A declined card is not consent
and a connected gateway does not prove the underlying app is authorized.

## Incidental feedback

The `complain` and `suggestion-box` skills are available alongside this skill.
Use them proactively when agent-work friction warrants a raw reaction or a useful
improvement. This is not a mandatory report. Their shared helper is
`scripts/submit-agent-commentary.mjs`, relative to this skill directory. Feedback
stays in this instance with agent/run/task attribution; submit silently once and
continue the primary task even if submission fails.

**External review handoffs.**

For a PR, put its link in the work product's top-level `url` field. If a human
must review or merge it before you can continue, name that action in a durable
human-only interaction with an appropriate continuation policy and leave the
task `in_review`. A `needs_board_review` work-product flag and a periodic monitor
do not create an interaction card. Keep any merge check bounded, record its
purpose in the monitor's `notes`, and verify the actual provider state when you
resume; a confirmation response is not proof of a merge. Update the existing PR
work product when the PR merges or closes instead of registering a duplicate.

The same rule applies to external release approval gates: link the exact run,
create a human-only confirmation asking whether the user approved it in the
provider, and keep the agent assigned with `continuationPolicy: "wake_assignee"`
so the answer resumes verification. A handoff comment asking the user to comment
back or reassign the task is not a confirmation card. The card records the user's
answer; verify the provider's gate and publish result before continuing.

## Record Databases

Tasks (`issues`) are execution verbs; **Record Databases** (`record-databases`) and **Records** (`records`) store persistent company nouns (competitors, search queries, blog posts, candidates, leads, backlinks) inside lazy slash-path folders (`aeo/competitors`, `hiring/candidates`) — never confuse them with PostgreSQL infrastructure (`pnpm db:*`). Every record combines live-evolving typed columns (`text`, `number`, `boolean`, `select`, `multi_select`, `status`, `date`, `url`, `email`, `user`, `agent`, `relation` with automatic two-way paired columns, `files` backed by `assets`, `json`), idempotent `upsert` (`recordKey`, `externalRef`, or `naturalKeyColumns`), `expectedGeneration` Compare-And-Swap (`409 record_generation_conflict`), linked tasks, and a lazy-allocated revisioned Markdown page body ("Row = Page").

Record Databases REST routes (`/api/companies/{companyId}/record-databases*`, `/api/companies/{companyId}/records*`, `GET /api/issues/{issueId}/records`), Native Runner `search_api` / `call_api`, and `npx paperclipai records` (`pc records`) CLI commands are **always available to agents** even when the `enableRecords` experimental Web UI toggle is off (`enableRecords` only gates the browser `/<prefix>/records/*` views). In Native Runner `call_api`, pass the database UUID `id` as `:dbRef` for nested folder paths; see **Record Databases** in `references/api-reference.md` for the full route table and payloads.

## Checkbox and item-verdict examples

These examples belong to **Issue-Thread Interactions** in `SKILL.md`.

Create a `request_checkbox_confirmation` (the responder selects any subset, then confirms):

```json
POST /api/issues/{issueId}/interactions
{
  "kind": "request_checkbox_confirmation",
  "idempotencyKey": "checkbox:{issueId}:cleanup-files:{planRevisionId}",
  "title": "Confirm files to delete",
  "summary": "Pick the files you want removed before I run the cleanup.",
  "continuationPolicy": "wake_assignee",
  "payload": {
    "version": 1,
    "prompt": "Check the files you want deleted.",
    "detailsMarkdown": "I will run the deletion against everything you check, then report back here.",
    "options": [
      { "id": "draft-report-march", "label": "Old draft report", "description": "QA test pass, March." },
      { "id": "tmp-export-2025", "label": "tmp/export-2025.csv" }
    ],
    "defaultSelectedOptionIds": ["draft-report-march"],
    "minSelected": 0,
    "maxSelected": null,
    "acceptLabel": "Delete selected",
    "rejectLabel": "Request changes",
    "rejectRequiresReason": true,
    "rejectReasonLabel": "What should change?",
    "supersedeOnUserComment": true,
    "target": {
      "type": "issue_document",
      "issueId": "{issueId}",
      "key": "plan",
      "revisionId": "{latestPlanRevisionId}"
    }
  }
}
```

When it is accepted, your wake delivers `result.selectedOptionIds` — the option ids they picked (which may be empty if `minSelected: 0`). Rejection delivers `result.reason` and a `commentId`.

For full payload schemas, validation limits (option count, label lengths, min/max rules), accept/reject route bodies, and result fields, see `references/api-reference.md` -> **Checkbox confirmations**.

Create `request_item_verdicts` when each known item needs its own verdict:

```json
POST /api/issues/{issueId}/interactions
{
  "kind": "request_item_verdicts",
  "idempotencyKey": "verdicts:{issueId}:generated-artifacts:{planRevisionId}",
  "continuationPolicy": "wake_assignee",
  "payload": {
    "version": 1,
    "prompt": "Review each generated artifact.",
    "items": [
      { "id": "api", "label": "API route", "description": "Partial submit endpoint." },
      { "id": "docs", "label": "Docs update" }
    ],
    "verdicts": ["approve", "reject", "defer"],
    "requireReasonOn": ["reject"],
    "target": {
      "type": "issue_document",
      "issueId": "{issueId}",
      "key": "plan",
      "revisionId": "{latestPlanRevisionId}"
    }
  }
}
```

The responder submits verdicts with `POST /api/issues/{issueId}/interactions/{interactionId}/verdicts`. Partial submissions keep the interaction `pending` and wake the assignee once with `newlyResolvedItemIds`; when every item has a verdict, the interaction becomes `answered`.
