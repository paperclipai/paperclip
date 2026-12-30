# Discord tools for connected agents

A linked person can mention the Discord bot and ask it to read the discussion,
summarize decisions, and create assigned follow-up tasks, or run ordinary
Paperclip tasks and routines that read Discord channels and send explicit
updates. Task creation, assignment, approvals, and completion remain normal
Paperclip operations. Discord contributes strict provider tools and a bundled
skill (`skills/discord/SKILL.md`); it does not introduce another task
lifecycle.

## Authority and live permission checks

The controller resolves company, endpoint, assigned agent, task, run, and
accepted linked requester from the admitted Discord event or the current
Paperclip task/run identity. Discord-origin work remains bound to its
originating endpoint. Ordinary tasks and routines receive only active Discord
connections assigned to that agent, and use the accepted responsible user's
linked Discord account (`chat_identity_links` + active `company_memberships`).
They never borrow the connection owner's identity or an earlier Discord sender.
Routines recheck their persisted responsible user live on each execution.

Every channel read and write verifies **both** the bot's and the linked
requester's live guild membership (`GET /guilds/:guildId/members/:userId`),
guild roles (`GET /guilds/:guildId/roles`), and channel `permission_overwrites`
using Discord's exact permission hierarchy (guild owner, `ADMINISTRATOR`,
`@everyone` base + role OR, `@everyone` overwrite, role overwrites, member
overwrite). Both bot and requester must hold `VIEW_CHANNEL` and
`READ_MESSAGE_HISTORY` to read messages. For private threads (`type === 12`),
Paperclip additionally verifies live requester thread membership via
`GET /channels/:threadId/thread-members/:requesterExternalId` and fails closed
on `403`/`404`. Other users' bot DMs are never accessible.

**Allowed Channels controls responses and writes, not reads.** Shared guild
channels where both bot and requester have `VIEW_CHANNEL | READ_MESSAGE_HISTORY`
remain readable even when responses are disabled in Allowed Channels. Guild
writes require the channel (or parent channel for a thread) to be enabled in
Allowed Channels, and `discord_open_dm` / DM writes require
`allowDirectMessages`.

## `discord_private_source` taint boundary

Before returning content from a 1:1 DM (`type === 1`), a private thread
(`type === 12`), or a restricted guild channel (where `@everyone` lacks
`VIEW_CHANNEL`), Paperclip records a durable `discord_private_source` marker in
`chat_actions`. Tainted runs restrict **both** explicit `discord_*` writes and
automatic `chat_publications` to only that exact private source channel/thread
or the requester's 1:1 DM, failing closed against public channel exfiltration.

## Reviewed tool matrix

The strict 18-tool allowlist is defined in
[`packages/shared/src/discord-tools.ts`](../../packages/shared/src/discord-tools.ts):

- **Discovery & Reading**: `discord_delivery`, `discord_channels`,
  `discord_channel_info`, `discord_members`, `discord_history`,
  `discord_thread` (thread messages + active/archived public & private threads
  where authorized), `discord_message`, `discord_file` (inline UTF-8 text up to
  256 KiB only from `cdn.discordapp.com` / `media.discordapp.net` without ever
  sending the bot token; metadata + explicit limitation otherwise), and bounded
  `discord_search` (1–5 authorized channels, max 20 matches, explicit cursor
  and time coverage).
- **Collaboration & Routines**: `discord_open_dm` (strictly opens/resumes 1:1
  DM with the task's/routine's linked responsible user via
  `POST /users/@me/channels`), `discord_post_message`,
  `discord_update_message` (bot's own messages only), `discord_upload_file`
  (Paperclip task attachment upload), `discord_add_reaction`,
  `discord_remove_reaction` (`@me` only), `discord_pin_message`.
- **Governed Actions (Human Approval Required)**: `discord_delete_message`
  (bot's own messages only) and `discord_unpin_message`.

## Delivery, retries, and idempotency

Native and HTTP tool calls pass through the same tool gateway. Every write
requires a UUID `idempotencyKey` and records a durable `discord_tool_write`
receipt in `chat_actions`. Definite `429` rate limits honor Discord's
`Retry-After` and can be retried with the same UUID `idempotencyKey` and
identical arguments once `retryAt` passes. Uncertain transport outcomes are
never blindly resent; `discord_delivery` inspects the durable receipt
read-only, and recovery fencing preserves the uncertainty boundary across runs.
Identical automatic final replies to the same Discord conversation are
suppressed after an explicit `discord_post_message` succeeds.

## Native and CLI / sandbox execution

The connector runtime prepares at most two Discord endpoints concurrently and
contributes `skills/discord/SKILL.md` + generated `TOOLS.json` to authorized
runs. CLI and sandbox runtimes invoke the equivalent HTTP bridge route:

```text
POST /api/companies/:companyId/discord/tasks/:issueId/tools
Authorization: Bearer <agent run key>
X-Paperclip-Run-Id: <run ID>

{"endpointId":"<assigned endpoint ID>","tool":"discord_history","arguments":{"channel":"123456789012345678","limit":50}}
```
