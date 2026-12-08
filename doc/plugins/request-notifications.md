# Plugin request notifications

The Plugins request form creates a backlog task. When the requester supplies a plugin name and opts in with an email address, the same transaction records the subscription for that company. An issue creation retry reuses the original subscription. Requests created before the subscription table existed have only a task description. The worker does not infer consent from editable task text.

Run one worker per company on a trusted host with access to that tenant database. Set `DATABASE_URL`, `PAPERCLIP_NOTIFICATION_COMPANY_ID`, and `PAPERCLIP_NOTIFICATION_SENDER` (an executable path). From a source checkout run `pnpm --filter @paperclipai/server plugin-notifications`. For a single reconciliation append `--once`. The long-running command checks on startup and every minute thereafter.

The worker compares the requested name with catalog names, slugs and published aggregator aliases, ignoring capitalization. When a match is available it writes `{ "issueId", "pluginName", "email" }` as JSON on the sender's standard input. The sender must return exit code zero only after accepting the email and use the issue ID as its provider idempotency key. The worker marks the subscription delivered after acceptance. Concurrent checks skip locked rows. Failed deliveries remain pending for retry. Deleting the company or task also deletes the subscription.
