# Task checkout audit

The issue service owns checkout transition evidence. Both harness and HTTP
callers use this service. A successful status change writes
`issue.checkout_transition` activity in the claim transaction. Its
`details.changes.status` records the locked previous status and the new status.
`details.transitionedAt` is the claim's saved `updatedAt` timestamp. A repeated
check of an active claim does not create a status transition. The HTTP
`issue.checked_out` event remains a separate request receipt.

## First-pickup duration

Read the issue and its complete activity history. Order activity from creation
forward. Confirm that creation put the issue in `todo`. Follow the recorded
status transitions and select the first exit from that initial `todo` episode.
Subtract the issue's `createdAt` from that transition time:

- For `issue.checkout_transition`, use `details.transitionedAt`.
- For normal status updates, use the status-change activity timestamp.
- Use `changes.status.from/to` or the legacy `_previous.status` and `status`
  pair to follow the status history. Request receipts for an already active
  issue do not establish a transition.

For example, creation at 10:00 UTC and the first `todo` to `in_progress` receipt
at 10:02 UTC give a two-minute duration. If the issue returns to `todo` at
11:00 UTC and is checked out at 11:05 UTC, the duration remains two minutes.

## Historical gaps

If a record's previous status is already `in_progress` before the initial
`todo` exit is recorded, report the duration as **unknown: initial transition
missing**. Do not select an exit from a later `todo` episode. Preserve unknown
rows in review counts instead of silently excluding them or reporting zero.
A retained historical timestamp snapshot may establish a work episode without
proving it was the first episode.

The current `startedAt`, comment time, and run admission time are not first-exit
evidence. Checkout can reset `startedAt` on a later work episode. A missing
historical receipt cannot be reconstructed from these fields. This change does
not rewrite or backfill historical activity. Reviewers must state the limits of
pre-change evidence rather than assume it is complete.
