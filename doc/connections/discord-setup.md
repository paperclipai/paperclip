# Discord Setup Guide

Connect a Paperclip agent to a Discord server using a dedicated Discord bot
application over Discord's Gateway. No public HTTPS webhook URL is required.

## Prerequisites

- **One bot per agent (1:1 binding):** Each Discord bot connection permanently
  represents one Paperclip agent. Create a second Discord application and
  Paperclip connection for a second agent.
- **Message Content Intent enabled:** In the Discord Developer Portal, open
  **Bot → Privileged Gateway Intents** and turn on **Message Content Intent**.
  Paperclip verifies this flag during setup and rejects applications where it
  is disabled.
- **Server permissions (`309237763136`):** Install the bot using the least-privilege
  authorization link generated in Paperclip Step 2:
  `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&permissions=309237763136&scope=bot&guild_id=<SERVER_ID>&disable_guild_select=true`

### Exact Permissions Included in `309237763136`

| Permission | Bit | Why Paperclip needs it |
| --- | --- | --- |
| Add Reactions | `1 << 6` | Acknowledge received messages with receipt reactions |
| View Channels | `1 << 10` | Discover and read enabled server channels |
| Send Messages | `1 << 11` | Post replies and control notices |
| Embed Links | `1 << 14` | Render structured summaries and links |
| Attach Files | `1 << 15` | Deliver artifacts and long replies as attachments |
| Read Message History | `1 << 16` | Read thread context and follow-ups |
| Create Public Threads | `1 << 35` | Start a dedicated thread per Paperclip task |
| Send Messages in Threads | `1 << 38` | Continue task conversations inside threads |

## Guided 5-Step Setup

1. **Choose agent:** Select the active Paperclip agent for this Discord bot.
   This binding is permanent for the connection.
2. **Create & install bot:**
   - **Default — Copy prompt (desktop-agent setup):** Click **Copy prompt** and
     paste it into a browser-enabled desktop agent (such as Claude Code, Codex,
     OpenCode, or ChatGPT). Your desktop agent opens the Discord Developer
     Portal, creates a dedicated application named after your Paperclip agent,
     turns on **Message Content Intent**, installs the bot into your server with
     the exact `309237763136` permission integer, reports live checklist
     progress on the setup page, and delivers the encrypted credentials back to
     Paperclip (pausing only for Discord login, 2FA, CAPTCHA, or server-admin
     consent). Click **Connect bot** once credentials arrive.
   - **Advanced — enter bot credentials manually:** Expand **Advanced — enter
     bot credentials manually** (auto-opened on reconnect or connection error)
     if you prefer to configure the Developer Portal yourself:
     - Open the [Discord Developer Portal](https://discord.com/developers/applications)
       and create an application named after your agent.
     - Copy **Application ID** from **General Information** (17–20 digit numeric
       snowflake, not the 64-character Public Key).
     - Open **Bot**, turn on **Message Content Intent**, click **Reset Token**,
       and paste the **Bot Token** (three dot-separated segments, not the Public
       Key or OAuth2 Client Secret).
     - Enable **Developer Mode** in Discord (**User Settings → Advanced**),
       right-click your server icon, choose **Copy Server ID**, and paste it.
     - Click **Install bot in this server** and authorize the bot, then click
       **Connect bot**.
3. **Connect account:** Run `/paperclip connect` in any channel in your server
   or in a DM with the bot. Confirm `"This is my Discord account"` in Paperclip
   (or open the bot's private ephemeral confirmation link).
4. **Allowed channels:** New Discord channels start disabled by default so the
   bot never listens to unintended channels. Enable the `#channels` you want
   and choose whether to allow direct messages.
5. **Try it (optional):** Mention `@<bot>` (picking the bot from Discord's
   `@mention` suggestions) in an enabled channel, or click **Done** to activate
   immediately.

## Safe Defaults

New Discord connections default to:

- `allowUnlinkedPeople: false` — external Discord users must link their
  Paperclip identity via `/paperclip connect` before starting agent work.
- `requireAtMention: true` — in server channels, new tasks require an `@mention`
  of the bot; replies inside an active task thread continue automatically.
- Discovered channels default to `enabled: false` until explicitly enabled in
  Step 4 or Settings → **Allowed Channels**.

## Automatic Bot Avatar Sync

When you connect a Discord bot, Paperclip renders the assigned agent's avatar
as an opaque `512×512` PNG on Paperclip's `#171717` dark background and uploads
it to Discord (`PATCH https://discord.com/api/v10/users/@me`).

- Initial avatar sync is **non-blocking**: if Discord rate-limits or rejects
  the avatar update, bot setup still succeeds.
- In **Settings → Agent avatar**, operators can click **Sync avatar to Discord**
  (`POST /api/chat-endpoints/:endpointId/discord/avatar`) to re-sync at any
  time, or download the rendered `512×512` PNG
  (`GET /api/chat-endpoints/:endpointId/discord/avatar.png`).

## Self-Service `/paperclip connect` Identity Linking

Paperclip registers four subcommands under `/paperclip`:

- `/paperclip connect` — Discovery-only account linking. Works in any server
  channel, thread, or DM without requiring the channel to be enabled in Allowed
  Channels or the caller to be pre-linked, and never creates a task or wakes an
  agent. Replies with an ephemeral message visible only to the caller containing
  a 15-minute single-use confirmation link. Nonmembers can click **Request
  access** on the confirmation page; an organization admin must approve
  membership before linking completes.
- `/paperclip status` — Shows the current Paperclip task bound to the thread or DM.
- `/paperclip new` — Starts a new task in a DM or explains how to start a new
  thread in a channel.
- `/paperclip close` — Closes the current chat conversation.

## Paperclip Cloud Active-Gateway Sleep Behavior

Discord delivers messages and slash commands over a persistent outbound Gateway
WebSocket owned by the tenant's Paperclip runtime lease. While an active
Discord endpoint holds a Gateway connection, the tenant instance remains awake
to receive live Discord events (unlike webhook-only connectors that wake on
inbound HTTP).

Future Cloud scale-to-zero support for Discord is tracked separately as the
`discord-broker-events-v1` external Gateway handoff epic, which will terminate
Discord Gateway sockets in a shared broker and wake sleeping tenant instances
on demand.
