# Telegram agent chat setup

Telegram lets you connect individual Paperclip agents to dedicated Telegram bots for full two-way work in direct messages, groups, and supergroup forum topics.

## Transport modes

Paperclip selects the Telegram update transport automatically from the instance's configured webhook origin (`PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL`, falling back to `PAPERCLIP_PUBLIC_URL`):

| Instance URL configuration | Transport selected | Behavior |
| --- | --- | --- |
| Public HTTPS URL on port `443`, `80`, `88`, or `8443` | `webhook` | Registers `setWebhook` with a per-endpoint `secret_token` and `allowed_updates`. Non-polling and sleep-safe for Cloud deployments. |
| Unset or local loopback (`http://localhost:...`, `http://127.0.0.1:...`) | `long_polling` | Clears any prior webhook via `deleteWebhook` and runs a lease-guarded `getUpdates` loop with durable post-admission offset persistence in `chat_sdk_state`. Works out of the box for local development and NAT self-hosted installs without a public tunnel. |
| Non-loopback HTTP or unsupported port (for example `:10000` or `:3100`) | Rejected (`422 chat_telegram_webhook_url_unsupported`) | Rejected before provider calls or secret writes so existing credentials remain intact. |

On first setup, Paperclip drops stale pre-existing updates (`drop_pending_updates=true`). On reconnect, Paperclip preserves queued updates (`drop_pending_updates=false`) so messages sent during an outage or URL rotation are not lost.

## Setup wizard (4 steps with automatic avatar sync, 5-step manual fallback)

Opening **Apps → Telegram → Connect** launches the dedicated Telegram wizard (`ui/src/pages/apps/chat/telegram/TelegramSetup.tsx`):

1. **Choose agent** — select the Paperclip agent that owns this bot.
2. **Create bot & connect** — create a bot in `@BotFather` with `/newbot`, paste the HTTP API token (validated locally without echoing secrets), and connect. Paperclip verifies `getMe` (including `can_read_all_group_messages`), vaults the token, configures webhook or long-polling transport, registers the 6-command menu (`connect`, `task`, `status`, `stop`, `new`, `close`), and uploads the agent's 512×512 PNG avatar via `setMyProfilePhoto` (best-effort, non-blocking).
3. **Bot avatar (manual fallback only)** — skipped automatically when `setMyProfilePhoto` succeeds (`avatarSyncedAt` is set). Shown only when automatic avatar upload did not succeed, offering a 512×512 PNG download for `@BotFather` `/setuserpic`. Settings always keeps both **"Sync avatar to Telegram"** and the manual PNG download fallback.
4. **Connect your Telegram account** — open the deep link `https://t.me/<bot>?start=connect` (or send `/connect` in a DM). The wizard polls for the discovered Telegram account and offers a one-click **"This is my Telegram account"** confirmation.
5. **Try it (optional)** — open a DM with the bot and send a test message, or click **Finish setup** once your account is linked. In **Settings**, you can also click **Send me a test message** to send a one-off DM to your linked Telegram account without starting agent work.

## Identity linking and team onboarding

- **Direct messages:** sending `/connect` or `/start connect` discovers the Telegram account without starting an agent task, issues a 15-minute single-use link to `/chat-identity/confirm?token=...`, and posts a DM confirmation once confirmed.
- **Shared groups:** sending `/connect` in a group **never** posts a personal confirmation link to the group. Instead, the bot replies with the private deep link `https://t.me/<bot>?start=connect`.
- **Inviting teammates:** the **Access** tab includes an **Invite people** dialog with copyable bot DM link and `/connect` instructions, plus **Approve** / **Revoke** management for discovered principals.

## Conversations, groups, and forum topics

- **Direct messages (`telegram:<chatId>`):** message the bot directly; use `/status`, `/stop`, `/new`, and `/close` to manage active runs and linear task generations. Deep links open `https://t.me/<botUsername>`.
- **Groups and supergroups (`telegram:<chatId>`):** add the bot to the group and enable the group under **Allowed Chats & Groups**. Under Telegram's default privacy mode, address the agent with `/task@<bot> <request>` or by replying directly to a bot message. When Group Privacy is disabled in `@BotFather` (`can_read_all_group_messages: true`) or the bot is a group admin, ordinary `@<bot>` mentions are also admitted directly while unaddressed group chatter remains ignored.
- **Forum supergroup topics (`telegram:<chatId>:<topicId>`):** each forum topic binds cleanly to its own Paperclip task thread without cross-topic collisions, with clickable deep links (`https://t.me/<username>/<topicId>/<messageId>` for public groups, `https://t.me/c/<channel>/<topicId>/<messageId>` or `https://t.me/c/<channel>/<topicId>` for private supergroups).

## Two-way questions and approvals (Q01–Q11)

All Telegram inline-keyboard callback payloads use compact opaque `pcq:` tokens strictly within Telegram's 64-byte `callback_data` limit.

| Experience | Telegram behavior |
| --- | --- |
| Q01 / Q06 text & validated text | Native prompt card; user replies directly to the bot message (`reply_to_message`). Validation errors keep the question open with inline retry guidance. |
| Q02 short single-select (≤8 options) | Direct inline choice buttons; settles in place to the selected label. |
| Q03 long single-select (>8 options) | Paginated inline keyboard (6 options/page) with `‹ Prev` / `Next ›` controls persisted in `chat_sdk_state`. |
| Q04 multi-select | Stateful `☐` / `☑` toggle buttons + explicit submit button; empty required submissions send a callback alert without resolving. |
| Q05 single-select with `Other…` | Choice buttons plus an **Other…** button that prompts a direct reply (`reply_to_message`) captured as custom text. |
| Q07 confirmation | Native inline **Accept** / **Reject** buttons (governed or reason-required confirmations retain the Paperclip review link). |
| Q08 checklist confirmation | Stateful `☐` / `☑` toggles with default selections, min/max bounds validation, and **Save checks** / **Reject**. |
| Q09 item verdicts | Published handoff card with exact **Review decisions in Paperclip** link (never silently omitted) and in-place settlement on resolution. |
| Q10 suggested tasks | Single-task **Create task** or multi-task `☐` / `☑` toggles + **Create selected** + **Dismiss**; settled card links created tasks. |
| Q11 connection intent | Authenticated **Review connection** link plus native **Not now** decline button that declines without granting access. |

## Code locations

- Backend Telegram modules: `server/src/services/chat-channels/telegram/` (`polling.ts`, `setup.ts`, `commands.ts`, `identity-links.ts`, `interactions.ts`, `interaction-cards.ts`, `maintenance.ts`, `credentials.ts`, `resources.ts`)
- Communication guidance: `server/src/services/chat-communication-guidance.ts`
- Frontend wizard & settings: `ui/src/pages/apps/chat/telegram/` (`TelegramSetup.tsx`, `TelegramIdentityStep.tsx`, `TelegramAvatarStep.tsx`, `setup-state.ts`) and `ui/src/pages/apps/chat/ChatEndpointDetail.tsx`
- Integration tests: `server/src/__tests__/chat-channels/telegram-*.integration.test.ts`
- Live Desktop Q01–Q11 qualification baseline: [`CHAT-QUESTION-COVERAGE.md`](./CHAT-QUESTION-COVERAGE.md#telegram-december-10-2026)
