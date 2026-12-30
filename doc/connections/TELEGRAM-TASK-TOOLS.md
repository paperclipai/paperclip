# Telegram tools for connected agents

A linked person can message or mention the Telegram bot in an allowed group,
forum topic, or 1:1 DM and ask it to read admitted discussions, summarize
decisions, and coordinate follow-up work. Task creation, assignment, approvals,
routines, and completion remain standard Paperclip operations. Telegram
contributes task-bound provider tools (`TELEGRAM_TOOLS`) and a bundled runtime
skill ([`skills/telegram/SKILL.md`](../../skills/telegram/SKILL.md)); it does
not introduce a separate task lifecycle.

## Authority, identity, and chat access

The controller resolves company, endpoint, assigned agent, task, run, and
accepted linked requester from either the admitted Telegram event or the current
Paperclip task/run identity:

- **Telegram-origin work** stays bound to its originating endpoint and
  revalidates inbound wakeup authority on every tool call.
- **Ordinary Paperclip tasks and routines** receive only active Telegram
  connections assigned to that agent, bound strictly to the task or routine's
  accepted responsible user via `chat_identity_links` (`status = "linked"`),
  their numeric Telegram user/chat ID (`chat_external_principals.externalId`
  recorded via `/connect`), and active non-viewer `company_memberships`.
- Read-only authority checks follow `#23924` canonical `FOR SHARE` lock ordering
  (`chat_endpoints` → `issues` → `chat_identity_links` → `company_memberships`).
- Assignment and tool discovery prepare at most two Telegram endpoints at a
  time. Bot tokens remain server-side.

Every group/supergroup access check verifies live membership via Telegram Bot
API `getChat` and `getChatMember` for both the bot and the linked requester:

- 1:1 DMs require an exact `principal.externalId === chatId` match; another
  person's 1:1 bot DM always fails closed (`403 telegram_dm_access_denied`).
- **Allowed Chats & Groups (`chat_endpoint_resources.enabled`),
  `allowGroupChats`, and `allowDirectMessages` control responses and writes, not
  reads.**

## Private-source taint boundary

Reading from any 1:1 DM (`type === "private"`) or non-public group/supergroup
(no public `@username`) commits a durable `telegram_private_source` marker in
`chat_actions` **before** returning retrieved content:

- Cross-chat private reads from a shared group-origin task are refused up front
  (`403 telegram_cross_chat_private_research_forbidden`).
- Once private material is read, `telegramPublicationAllowed` restricts **both**
  explicit write tools and automatic `chat_publications`
  (`server/src/services/chat-channels/publications/authorization.ts`) to that
  exact source chat or the linked requester's 1:1 DM.

## Reviewed tool matrix

The strict tool schema and risk matrix lives in
[`packages/shared/src/telegram-tools.ts`](../../packages/shared/src/telegram-tools.ts).
Every tool enforces `.strict()` Zod validation and accepts an optional UUID
`endpointId` selector:

- **Read (`risk: "read"`)**: `telegram_delivery`, `telegram_chats`,
  `telegram_chat_info`, `telegram_chat_member`, `telegram_chat_admins`,
  `telegram_history` (admitted transcript with explicit coverage note),
  `telegram_search` (1–5 chats, ≤20 matches each, explicit scan coverage),
  `telegram_file` (inline UTF-8 up to 256 KiB; metadata + limitation for
  binary/larger files).
- **Write (`risk: "write"`, requires `workMode === "standard"` and UUID
  `idempotencyKey`)**: `telegram_open_dm`, `telegram_post_message` (auto-chunks
  messages >4,096 chars; suppresses identical automatic final replies),
  `telegram_edit_message` (bot-authored only), `telegram_upload_file`
  (`sendDocument` / `sendPhoto`, 50 MB Bot API limit), `telegram_set_reaction`,
  `telegram_create_forum_topic`.
- **Governed (`risk: "approval"`, revision-fenced human approval)**:
  `telegram_delete_message` (bot-authored only), `telegram_pin_message`,
  `telegram_unpin_message`.

## Durable writes, Retry-After, and sleep safety

All native and CLI calls pass through `tool-gateway.ts`
(`paperclip_telegram_chat`):

- Durable `telegram_tool_write` receipts in `chat_actions` replay identical
  calls idempotently and reject argument mismatches with `409`.
- Mid-flight transport failures record `uncertain` receipts to fence blind
  recovery resends.
- HTTP `429` responses parse `parameters.retry_after` / `Retry-After` and allow
  atomic keyed retry via `claimTelegramRateLimitRetry` once the retry window
  elapses under unchanged authorization revision.
- Post-approval drift returns `409 approved_tool_target_changed`.
- Settled `telegram_tool_write` and `telegram_private_source` rows satisfy
  `server/src/services/chat-channels/telegram/idle-history-proof.ts`.

## Native and CLI / sandbox execution

```text
POST /api/companies/:companyId/telegram/tasks/:issueId/tools
Authorization: Bearer <agent run key>
X-Paperclip-Run-Id: <run ID>

{"endpointId":"<assigned endpoint ID>","tool":"telegram_history","arguments":{"chatId":"-1001234567890","limit":25}}
```
