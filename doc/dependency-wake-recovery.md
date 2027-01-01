# Dependency wakes and deliberate stops

A task can remain blocked after all recorded dependencies finish. Its assignee
may be waiting for an external action. Blocking its own task does not request
another dependency wake. The periodic recovery sweep preserves this decision,
including native status decisions attributed to the assignee's bound run.

Title, monitor, and other unrelated edits do not change this wait. A later
assignment, status, or blocker-set update permits reconciliation again. A blocker
that completes or finishes workspace export after the wait also permits a wake.
The export must name the blocker issue. An export from the waiting task or an
unattributed operation in the same shared workspace does not remove its wait.
Normal readiness, duplicate-wake, interaction, pause, and execution gates still
apply. A board transition into blocked keeps the existing recovery behavior.

A dependency completion can arrive while the assignee answers a question about
the blocked task. Its saved wake waits behind that turn. Deferred-receipt recovery
reconstructs these dependency wakes after the turn and its cleanup finish, even
when they contain no comment or interaction response. It uses the existing
release and dispatch checks; task cancellation, agent pause, and pending cleanup
still prevent execution.

Cancelling a run or pausing its agent suppresses immediate stranded-work recovery.
A queued user message remains a separate continuation request. The release path
still preserves independently authorized deferred input; stopping the old run
does not discard that input or grant permission to replay its old tools.

## Resolved recorded waits

The existing recovery backstop also reassesses an explicit recorded wait when
all named prerequisites are done or cancelled, or an absolute wait time has
passed. Text clauses use `Blocked by: PREFIX-123` and `Wait until:` with an ISO
8601 timestamp. Ambiguous prose, unknown task identifiers and future times do
not authorize execution. Native dependencies must still be terminal. All-done
native dependency sets remain on the existing dependency-wake path.

The new wake targets the current assignee. Admission locks the waiting task and
rechecks company scope, pending input, approvals, pause, Stop, active execution,
finalization and environment cleanup. A durable wake receipt identifies the
blocked episode, owner and wait. Concurrent admission and restart reuse that
receipt. Queue claim and final dispatch recheck the receipt and current wait.
Cancelled prerequisites authorize reassessment only; their dependency edges and
findings remain. They do not assert successful implementation.
