# Require a native wait for blocked tasks

Set `PAPERCLIP_BLOCKED_REQUIRES_NATIVE_WAIT_COMPANY_IDS` to a comma-separated list of company UUIDs. Unlisted companies keep their current behavior. The default is empty.

For selected companies, creation and every issue-service update whose final status is `blocked` require an unresolved native dependency or a linked same-company pending approval. A descriptor, pending question, monitor or recovery action alone does not qualify. The PATCH route checks before ownership-stop side effects. The service repeats validation inside its update transaction under the source issue row lock, including dependency replacement and updates that retain blocked status.

A refusal returns HTTP422 with code `blocked_requires_native_wait` and the choices `todo`, link an unresolved blocker through `blockedByIssueIds`, or `in_review` for review or approval. Leave an invalid blocked state with `todo` or another appropriate status; do not remove its last dependency while keeping blocked.

Bounded owner-disposition repair with no qualifying wait returns the source to `todo`, preserves its assignee and attempt evidence, and resolves its recovery action. Existing run admission, Stop, budget and pause controls still apply. The change does not create another retry or reset its attempt count.

When the last blocker resolves (including workspace finalization), persist the blocked dependent as `todo` before trying a wake. The recovery backstop makes the same repair even after an earlier skipped wake. An off owner or null wake result does not leave it blocked. Recheck dependency readiness under the task row lock and keep linked pending approvals blocked; normal execution admission and Stop remain unchanged.

Deploy the setting with the application through the existing deployment path. Retain the previous image and environment. Rollback restores that image and environment together; no schema or data migration is required. Removing the setting disables enforcement but does not rewrite task state.
