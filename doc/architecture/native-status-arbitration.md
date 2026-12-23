# Native status arbitration

Native runner results do not directly mutate an issue's status. The model may
report that work is done, blocked, ready for review, or yielded, but Paperclip's
server remains the authority that decides and commits the resulting workflow
state.

The native status pipeline is:

```text
structured runner result
        |
        v
schema and terminal validation
        |
        v
evidence classification
        |
        v
pure status arbitration
        |
        v
transactional decision commit
        |
        +--> issue status/version
        +--> durable side effects
        +--> audit and recovery records
```

This separation prevents model prose from acting as a privileged status
command, protects newer issue state from stale runs, and makes every decision
replayable and auditable.

## Inputs to finalization

The runner returns a `paperclip.run_result.v1` result and a matching terminal
record. Important result fields include:

- `reportedWorkDisposition`: `done`, `blocked`, `needs_review`, or `yielded`;
- `completionClaim`, including the contract revision, criterion claims, and
  remaining work;
- `verification` claims;
- evidence references;
- an optional blocker; and
- an optional continuation.

The server also owns facts the runner cannot choose:

- the persisted completion contract;
- the run's actual terminal state;
- whether workspace finalization succeeded;
- the issue's current status and status version;
- pending approvals, interactions, and execution-policy stages; and
- the completion-authority policy recorded on the contract.

## Evidence classification

`classifyNativeEvidence()` compares model claims with durable Paperclip
records. It recognizes these evidence families:

- run events with an authoritative control-plane evidence verdict;
- issue work products;
- approvals;
- issue-thread interactions; and
- attachments.

Each evidence reference becomes one of:

| Outcome | Meaning |
| --- | --- |
| `accepted` | A matching durable record exists and authoritatively supports the claim. |
| `missing` | The required claim or referenced record does not exist or is still pending. |
| `rejected` | The record or claim explicitly contradicts completion. |
| `unverifiable` | A record exists, or a string was supplied, but it is not authoritative evidence. |

For example, a model-authored reference such as `task-response` is not trusted
merely because it looks descriptive. Likewise, the model's own
`run.result.proposed` event is a claim, not independent proof.

The classifier produces a `NativeEvidenceAssessment` containing:

- contract-revision validity;
- criterion claim and evidence outcomes;
- verification claim and evidence outcomes;
- accepted, missing, rejected, and unverifiable references;
- blocking remaining work;
- normalized blocker or continuation data; and
- pending attention requests.

The classifier does not update the issue.

### Human unblock owners

A human blocker keeps its explicit user ID through status arbitration and
transactional commit. An API-bound user on the current issue is preserved when
the provider gives a generic human name. A provider-supplied `owner.userId`
takes precedence and must identify an active user member of the same company.
Without either ID, `owner.name` must match exactly one active company member by
ID, full name, or email; name and email matching ignore case. Unknown, inactive,
cross-company, or ambiguous references fall back to the board. They never select
the task creator merely because that person created the work.

Membership is rechecked and locked with the assessment evidence during commit.
Board fallback decisions are rechecked too, so a person bound after assessment
cannot be replaced by a stale board owner. Each status retry rebuilds the
assessment against current ownership and membership before it decides again.
The saved user owner supplies the existing personal blocker-attention card;
binding it does not queue another run of the blocked worker. Existing generic
board/agent decisions remain readable, and committed historical decisions are
not rewritten. No result-schema or database migration is required.
Human binding uses the existing assignment permission check. An agent whose
`canAssignTasksToHumans` interaction permission is false cannot bind a user
owner; the transaction is refused without creating that person's blocker card.

## Completion authority

The persisted completion contract controls how a `done` claim may be accepted.

### Durable-evidence completion

The strongest completion path requires all of the following:

- the runner reports `done`;
- the objective is satisfied;
- every contract criterion has accepted durable evidence;
- every verification has accepted durable evidence; and
- no remaining work blocks completion.

This produces `completion_contract_satisfied`.

### Low-risk claim-policy completion

Ordinary issue completion changes Paperclip workflow state, but it does not by
itself authorize deployments, spending, secret access, approvals, or arbitrary
API calls. Default native completion contracts therefore use low-risk
`agent_claim_policy` authority.

Under that policy, a result can complete the issue when:

- it reports `done`;
- its contract revision matches;
- every contract criterion is claimed `satisfied`;
- every verification is claimed `passed`; and
- no remaining work blocks completion.

This produces `completion_claim_policy_accepted`. Independently governed tools
and effects still enforce their own authorization and approval rules.

### Pull request deliverables

For repository implementation work, native task contracts retain delivery
obligations across follow-up comments. Agents register their delivery PR as a
`pull_request` work product and cite it in result `artifacts` with kind
`pull_request`. The `ref` accepts a GitHub PR URL or a reference in the form
`work_product:<id>`, `work-product:<id>`, or `artifact:<id>`. The referenced
record must be a non-archived PR work product on the same task and company
with one verifiable GitHub identity. If the record gives conflicting identities,
correct its URL and metadata so they identify the same PR. Creating a local
commit or opening a PR does not complete that delivery.

Before accepting Done, the server verifies each non-archived PR work product and
GitHub PR artifact with the company-scoped GitHub resolver. Only a verified merge
passes. Agent-written `status` and `metadata.state` values cannot prove a merge.
Open, draft, closed without merge, unavailable, and malformed PR deliverables
keep the task open. The finish tool returns corrective feedback; finalization
uses its existing bounded incomplete-work continuation. The agent can fix review
or CI failures, use the existing monitor for an external wait, or report a
concrete blocker. This creates no generic human completion approval.

Reassessment uses the same bounded incomplete-delivery continuation as initial
finalization. A stable unmerged PR does not create a status-race retry deadline.
The proposed server status controls delivery validation, including when new
evidence completes a result that previously reported another disposition.
The transactional commit also checks these outputs, including reassessment
paths. Human and agent work-product updates lock their source and destination
tasks in a stable order before changing status or identity. Provider reads occur
before the transaction, with at most twenty PRs and a shared ten-second abort
signal for GitHub requests. The locked transaction requires merge proof
for every current deliverable, so a changed output requires a new assessment.
There is no new polling worker or schema. Existing saved contracts remain valid;
new contracts include the delivery guidance and existing unfinished results use
the server guard. Already terminal tasks are preserved.

Entering a configured review stage keeps the task open and does not require a
merge first. Conversation responses and server-assigned completion-review runs retain their
own lifecycle. PR URLs mentioned only in prose as review input or background
are not declared deliverables and do not create a merge obligation.

## Decision order

`arbitrateNativeStatus()` is a pure function. It evaluates higher-authority
conditions before model disposition:

| Condition | Status decision | Important effects/reason |
| --- | --- | --- |
| Issue is already `done` or `cancelled` | Preserve | `terminal_status_preserved` |
| Workspace finalization failed | Preserve | Record a retryable finalization error |
| Run performs a named native completion review | Preserve | The recorded review decision controls the child; unresolved review records a reviewer recovery action |
| Run was cancelled | Preserve | Release run resources |
| Run failed | Preserve | Schedule recovery |
| Approval, interaction, or execution stage is pending | `in_review` | Materialize/bind the governance gate and notify its owner |
| Completion satisfies its authority policy | `done` | Release checkout |
| Runner reports a concrete attention request with a reviewer and decision | `in_review` | Bind the requested reviewer |
| Runner reports `needs_review` without a decision, or an incomplete completion claim | Keep work with the agent | No automatic human approval; at most one corrective continuation, then a visible recovery action |
| Runner reports a task-wide blocker | `blocked` | Persist blocker owner and unblock action |
| Runner reports a current-track blocker | `in_progress` | Enqueue another productive track |
| Runner reports `yielded` / `response_wake` with no admitted response source | `in_progress` | `response_wake_waiting_for_input`: no wake; the task shows "Waiting for a reply" until a comment, answer or status change wakes it |
| Runner reports `yielded` with another valid continuation | `in_progress` | Enqueue the declared continuation |
| Ordinary task reports `response_wake` and blocking remaining work, without a real wait | `in_progress` | Use the bounded incomplete-work continuation, then a visible recovery error if repair was already used |
| Completion evidence is incomplete and continuation is forbidden | Preserve | Record a finalization error and named next action |
| Completion evidence is otherwise incomplete | `in_progress` | Enqueue a bounded, idempotent continuation |

The output is a `NativeStatusDecision` containing:

- the arbiter policy version;
- `statusAction` and `toStatus`;
- a stable reason code;
- an optional unblock descriptor; and
- declarative side effects.

The pure arbiter performs no database or network writes.

A response to a Board comment does not by itself justify parking unfinished
work. When a `yielded` / `response_wake` result contains
`remainingWork[].blocksCompletion: true`, `paperclip_finish` rejects the report
unless a real wait owns the next action. The agent can correct it in the same
turn. Finalization also checks accepted reports and uses the existing
`native-completion-incomplete` one-follow-up budget. Model-selected retry keys
cannot reset that budget. Pending interactions, approvals, dependencies, pause
holds, and conversation lifecycles retain their authority.

The current Board source is rechecked in the status transaction before a repair
is queued. Edited, deleted, or superseded comments do not authorize replay of an
old response. Recovery no longer treats an old committed passive wait as healthy
when its report admits blocking work and its Board source is still current.
Existing recovery gates continue to protect pauses, budgets, and ownership.

A `response_wake` asks for the next response; it is never a request to run
again now. Only a directly admitted Board comment, an authorized external chat,
an accepted plan or a governance gate gives it a specific wait record. Every
other `response_wake` parks the task as `response_wake_waiting_for_input`.
Recovery treats that applied decision as a durable wait while it is the issue's
latest decision and no user comment arrived after the run started. A comment,
an interaction answer or a status change by someone else wakes the agent through
its normal path.

Declared continuations that do enqueue a wake (`issue_status_changed` with a
`continuationKind`) are throttle candidates in the issue rewake throttle. After
two consecutive successful runs with no issue-visible progress, the wake waits
for the escalating cooldown. The native status dispatcher keeps the intent
queued and dispatches it again at the cooldown deadline; it is never dropped.
The native status committer's own `issue.updated` record does not count as
progress or new input. The "Waiting for a reply" execution label shows only
while the parked decision is still the issue's latest decision and the issue
is `in_progress`.

A completion claim stays `in_progress` as `native_child_completion_pending`
while an undelivered child-completion wake for the same issue and agent is
queued, claimed or deferred. Only a child result saved after the finishing run
started counts as undelivered. A result saved before that run started was
already visible to it, so the claim completes the task and the deferred wake
is cancelled at release instead of starting another turn. A run with no
recorded start keeps every such wake pending.

## Transactional decision commit

`commitNativeStatusDecision()` applies the decision against authoritative issue
state. It uses the issue's prior status, status version, and prior decision ID
as compare-and-swap inputs. If another actor changed the issue first, the commit
raises `NativeStatusRaceError`; finalization reloads current state, reassesses,
and retries a bounded number of times.

Within the transaction, the committer:

1. validates that the assessment and issue bindings still match;
2. records the status decision and reason;
3. updates the issue status and increments its version when required;
4. materializes declared effects;
5. writes an effect ledger with deterministic idempotency keys;
6. updates the native-finalization coordinator; and
7. persists audit activity.

After commit, activity publications are emitted. Reconciliation may redeliver a
pending effect, but it resumes the recorded ledger decision; it does not ask the
model or arbiter to invent a new decision.

## Durable side effects

Depending on the decision, materialized effects may include:

- an idempotent agent wake request;
- an issue-thread interaction;
- a reviewer binding or owner notification;
- a persisted blocker and unblock action;
- a scheduled retry or recovery action;
- a delegated child issue;
- checkout/resource release; or
- finalization/reconciliation records.

Effect rows bind company, issue, decision, target, ordinal, delivery state, and
idempotency key. This is what makes a status transition with follow-up work
recoverable after a process crash.

## Governance precedence

A model cannot bypass a pending governance gate by reporting `done`. Before
completion is considered, finalization checks:

- an active execution-policy stage;
- a pending issue-thread interaction; and
- a pending or revision-requested approval linked to the issue.

If one exists, the issue goes to `in_review` and the durable gate remains the
path forward.

## Failure and recovery behavior

Status finalization is coordinated by `native_run_finalizations`. Important
phases include observation, workspace finalization, assessment, arbitration,
commit, and retryable or terminal failure.

Examples:

- an unsafe workspace archive triggers one automatic export of confined entries,
  omitting unsafe links; if it remains unsafe, discard the export and settle the saved
  result with an informational run-log entry and no task warning or repair action;
- other workspace-finalization failures preserve the claim and record a retryable
  error rather than falsely completing the issue;
- a failed provider run preserves partial evidence and schedules recovery;
- a status-version race causes bounded reassessment against current issue
  state; and
- a materialization failure records the failed phase and next retry time rather
  than silently dropping the side effect.

## Policy upgrades

The policy version on an assessment is audit metadata. New runs use the current
rules. A version change alone does not reassess an old run, change task status,
or ask a person to review completion. New evidence and explicit status changes
still use the existing reconciliation paths.

Reconciliation also withdraws pending review cards created solely by the old
policy-version check. It restores the previous status only if that exact decision
and status version are still current and no other review gate is pending. A later
user or agent decision takes precedence. The old assessments and decisions remain
in the audit history; cleanup does not accept or reject the agent's work.

## Diagnosing an unexpected status

Start with the terminal heartbeat run and inspect:

1. `resultJson.nativeResult.reportedWorkDisposition`;
2. completion-claim contract revision and criterion statuses;
3. verification statuses and evidence references;
4. `resultJson.assessmentId` and `decisionId`;
5. `resultJson.authoritativeDecision`;
6. `resultJson.issueStatusBefore` and `issueStatusAfter`;
7. `finalizationPhase` and `workspaceFinalizeStatus`; and
8. pending approvals, interactions, execution stages, blockers, or
   continuations on the issue.

Common patterns:

- `done` claim + `in_progress` decision: evidence/claim policy did not accept
  completion, or blocking work remained;
- `done` claim + `in_review`: a governance gate took precedence;
- successful run + unchanged status + retryable finalization: workspace or
  status-effect commit failed;
- repeated `issue_continuation_needed` runs: the issue remains open without a
  converging completion or durable wait path; and
- terminal issue unchanged by a stale run: terminal-state preservation or
  status-version race protection worked as designed.

## Primary implementation locations

- `server/src/services/native-runtime/evidence-classifier.ts` — validates
  claims against durable records.
- `server/src/services/native-runtime/status-arbiter.ts` — pure policy and
  decision table.
- `server/src/services/native-runtime/status-decision-committer.ts` — CAS
  commit, effect materialization, ledger, and audit.
- `server/src/services/native-runtime/native-run-finalizer.ts` — orchestrates
  assessment, governance checks, arbitration, bounded race retry, and result
  projection.
- `server/src/services/native-runtime/completion-contracts.ts` — creates and
  versions default native completion contracts.
- `server/src/services/native-runtime/native-finalization-reconciler.ts` —
  resumes interrupted finalization without re-inventing committed decisions.
- `server/src/services/recovery/service.ts` — repairs open issues that finish
  without a live or durable wait path.

See also
[`durable-continuation-scheduler.md`](./durable-continuation-scheduler.md) for
the scheduler and recovery behavior that follows an `in_progress` decision.

## Explicit completion reviews

Ordinary task completion uses the agent's structured `done` claim under the
contract's low-risk claim policy. Unknown evidence references remain diagnostic
information; they do not create human approval requirements. Cancellation,
newer task state, unresolved dependencies, and explicit governance still win.

Paperclip no longer creates a generic "Native completion review" because a
report is incomplete, verification failed, or the agent says `needs_review`.
A new review interaction requires an explicit attention request naming the
reviewer's responsibility and the decision. The card displays that request.
Waiting for CI remains agent work, not a human completion approval.

The native runner returns current approval/dependency constraints to the agent
when it calls `paperclip_finish`. An empty `needs_review` report without an
existing gate is rejected with instructions to correct it. The final reply must
explain any required user action and link to the relevant task or approval.
The tool acknowledges receipt, not a premature status commit: final status is
committed only after the provider turn and workspace finalization settle.

On upgrade, bounded cleanup withdraws only unanswered, system-created fallback
cards proven by their decision/effect ledger, original prompt/target, empty
attention request list, and low-risk claim policy. Explicit or answered reviews
and stronger completion policies are preserved. Withdrawal has audit history
and retires chat actions. Reconciliation reassesses only the current successful
run's result, with the same task status/version and completion contract and no
newer execution owner. It applies normal governance and dependency checks and
appends a decision; it never marks every affected task done blindly. A persisted
withdrawal marker makes restart between cleanup and reassessment retryable.


### Agent review handoff

A review request and its next action must be saved together. For a native
completion review addressed to an agent, the status transaction saves both the
review card and one durable wake for that agent. The wake identifies the card
and the status decision. Retrying the transaction does not create another wake.

The reviewer runs on the child task, even when the reviewer's own parent task
is blocked on that child. The worker remains the child task's assignee. This
review role gives access to the child context, history, and documents, plus
`resolve_review`. It does not give access to ordinary task mutation tools.
The usual company, invokability, budget, and workspace gates still apply.
Human-only requests and governed actions do not acquire this review role.

This restriction applies to Paperclip tools. It is not a read-only filesystem
boundary. The reviewer retains the configured agent and environment permissions,
including the ability to run tests and create temporary files. An operator who
needs filesystem isolation must configure it in the execution environment.
The review role does not raise the provider permission mode or bypass a sandbox.

Admission claims the reviewer run, its wake, and the child execution lock in
one transaction. If another run holds the lock, the reviewer stays queued.
The provider does not start without this claim.

`resolve_review` accepts or rejects the one card assigned to the run. Rejection
requires specific requested changes. The server checks the reviewer, report,
and current task version again before it accepts a decision. It also checks that
the acting run is running, holds the execution lock, and names this exact card
and decision. Another run for the same agent cannot resolve the card. An old or
reassigned review does not grant access to newer work.

For an agent, the accept and reject routes require a signed agent JWT for the
review run. An agent API key with a run ID header is not a signed run credential.
The server also enforces the existing company, audience, run, and reviewer checks.
Board users and other interaction types retain their existing authorization.

The final required acceptance completes the child through the existing review
resolution path and makes its blocked dependents eligible to run. Rejection
returns the requested changes to the worker. A reviewer must record that decision
before calling `paperclip_finish`. Finishing the review run cannot turn rejected
work into Done. If the reviewer cannot act, `paperclip_block` preserves the task
and records a recovery action for the reviewer without an automatic retry loop.

Both Codex and ACPX providers wait for server completion feedback before their
terminal tool call succeeds. A rejected completion report stays correctable in
the same provider turn. The runner does not latch it as an accepted result.

## Completed runs with saved monitors

A successful accepted result can report a monitor wait after the run has
already released execution and checkout. Finalization can preserve that wait
when the same agent still owns a valid ordinary task monitor and the completed
run has a server-recorded `set_task_monitor` receipt for the task. The current
monitor can have a later deadline; finalization does not restore an older timer.

The server rechecks the accepted source, current monitor, empty execution and
checkout slots, and governance under the coordinator and task locks. The
`scheduled_monitor_preserved` decision keeps task status and has no task effects.
It records the completed result without dispatching another provider turn.
The existing monitor scheduler receives a transaction-aware notification when
this finalization blocker clears. Replaying the committed decision sends no
second notification.
Live response selection and committed response repair retain the accepted
monitor explanation under the existing reply and publication authorization rules.

Missing receipts, changed ownership, cancellation intents, cleared or quota
monitors, and unfinished workspace finalization retain their recovery paths.
Due and exhausted monitors still belong to the scheduler. This does not change
their deadlines or attempts, clear unrelated recovery holds, or relax the
Cloud sleep and wake contract.
