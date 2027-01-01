# Microsoft Teams tools for connected agents

A linked person can mention the Microsoft Teams bot in an allowed channel, group
chat, or 1:1 DM and ask it to read shared discussions, summarize decisions, and
coordinate follow-up work. Task creation, assignment, approvals, routines, and
completion remain standard Paperclip operations. Microsoft Teams contributes
task-bound provider tools (`MICROSOFT_TEAMS_TOOLS`) and a bundled runtime skill
([`skills/microsoft-teams/SKILL.md`](../../skills/microsoft-teams/SKILL.md));
it does not introduce a separate task lifecycle.

## Authority, identity, and conversation access

The controller resolves company, endpoint, assigned agent, task, run, and
accepted linked requester from either the admitted Teams event or the current
Paperclip task/run identity:

- **Teams-origin work** stays bound to its originating endpoint and revalidates
  inbound wakeup authority on every tool call.
- **Ordinary Paperclip tasks and routines** receive only active Microsoft Teams
  connections assigned to that agent, bound strictly to the task or routine's
  accepted responsible user via `chat_identity_links` (`status = "linked"`), a
  canonical Microsoft Entra `aadObjectId`, and active non-viewer company
  membership. They never borrow the connection owner's identity or an earlier
  Teams sender.
- Read-only authority checks follow `#23924` canonical `FOR SHARE` lock ordering
  (`chat_endpoints` → `issues` → `chat_identity_links` → `company_memberships`)
  so concurrent webhooks, reach toggles, and agent runs serialize without
  PostgreSQL deadlocks.
- Assignment and tool discovery prepare at most two Microsoft Teams endpoints at
  a time, preserving candidate order and stopping before the next pair on fatal
  errors. Client credentials remain server-side; OAuth2 tokens are minted lazily
  against `login.microsoftonline.com/{tenantId}/oauth2/v2.0/token` only when a
  tool or capability probe executes.

Every conversation access check paginates Bot Framework Connector
`GET /v3/conversations/{conversationId}/pagedmembers` against the conversation's
verified regional `serviceUrl` (`trustedTeamsServiceUrl`):

- Both the bot and the linked requester (`aadObjectId` matched
  case-insensitively + matching Entra `tenantId`) must currently belong to the
  conversation.
- Anonymous participants, mismatched Entra tenants, guest accounts on
  cross-tenant shared channels, unjoined private/shared channels, and other
  people's 1:1 bot DMs fail closed (`403`).
- **Allowed Channels (`chat_endpoint_resources.enabled`), `allowGroupChats`, and
  `allowDirectMessages` control responses and writes, not reads.** Disabling a
  channel in Allowed Channels stops bot responses and tool writes (`403`) while
  preserving read access where both bot and requester remain members.

## Private-source taint boundary

Reading from any `groupChat`, `personal` 1:1 DM, or non-standard (`private` /
`shared` / unconfirmed) channel commits a durable `teams_private_source` marker
in `chat_actions` **before** returning retrieved content:

- Cross-conversation private reads from a shared channel-origin task are refused
  up front (`403`, `teams_cross_channel_private_research_forbidden`); ask the
  user to move to a 1:1 DM with the bot for cross-channel private research.
- Once private material is read (or present in a private originating
  conversation), `teamsPublicationAllowed` restricts **both** explicit write
  tools (`teams_post_message`, `teams_update_message`, `teams_upload_file`) and
  automatic `chat_publications` (`server/src/services/chat-channels/publications/authorization.ts`)
  to that exact source conversation or the linked requester's 1:1 DM.

## Reviewed tool matrix and API permissions

The strict 16-tool schema and permission matrix lives in
[`packages/shared/src/microsoft-teams-tools.ts`](../../packages/shared/src/microsoft-teams-tools.ts).
Every tool enforces `.strict()` Zod validation (rejecting forged properties) and
accepts an optional UUID `endpointId` selector:

- **Bot Framework Connector (`https://api.botframework.com/.default`, zero Graph
  or Entra admin consent)**:
  - `teams_conversations`, `teams_conversation_info`, `teams_members`,
    `teams_user`
  - `teams_open_dm` (opens or resumes ONLY the linked responsible user's 1:1 DM)
  - `teams_post_message`, `teams_update_message` (bot-authored messages only)
  - `teams_upload_file` (delivers a Paperclip task attachment to the linked
    requester's 1:1 DM via native Teams file-consent card; fails closed on
    channels and group chats)
  - `teams_delete_message` (`risk: "approval"` — deletes a bot-authored message
    only after Paperclip human approval)
- **Microsoft Graph v1.0 with Teams Manifest RSC (`https://graph.microsoft.com/.default`,
  consented at team/chat install without tenant-wide Entra admin consent)**:
  - `ChannelMessage.Read.Group` & `ChannelSettings.Read.Group` for team channels
  - `ChatMessage.Read.Chat` for installed `groupChat` conversations
  - Powers `teams_history`, `teams_thread`, `teams_message`, `teams_permalink`,
    `teams_file`, and bounded `teams_search` (1–5 conversations, ≤20 matches per
    conversation, explicit scan coverage).
- **Fail-closed boundaries**:
  - Missing Graph RSC permissions on a channel or group chat fail closed with
    `teams_rsc_permission_missing` and manifest `.zip` update guidance.
  - 1:1 personal DM reads use Paperclip's admitted DM transcript (because Graph
    `ChatMessage.Read.Chat` RSC applies to group chats, whereas arbitrary 1:1 DM
    Graph history requires tenant-wide `Chat.Read.All` admin consent).
  - SharePoint and OneDrive attachment URLs in channels and group chats are
    never fetched externally; `teams_file` returns metadata plus an explicit
    `"Metadata only... do not claim to have read its contents"` limitation.
  - Admin-consent-only or delegated-only mutations (emoji reaction writes,
    message pins, channel creation, member invitations) are omitted.

## Durable writes, approvals, Retry-After, and sleep safety

All native and CLI calls pass through `tool-gateway.ts`
(`paperclip_microsoft_teams_chat`):

- Catalog provisioning (`syncMicrosoftTeamsBotTools`) uses transaction-scoped
  advisory locking (`teams-catalog:<endpointId>`) to register `teams_bot:*`
  entries and `teams-bot:<endpointId>` profiles once without ever restoring
  operator-disabled (`Off` / `Ask first`) policies.
- Write tools require `workMode === "standard"` and a UUID `idempotencyKey`.
  Durable `teams_tool_write` receipts in `chat_actions` replay identical calls
  idempotently and reject argument mismatches with `409`.
- Definite preflight denials (`403`) do not fence run recovery, whereas
  mid-flight transport failures record `uncertain` receipts that fence
  `unresolvedRecoveryToolInvocation` against blind resends. `teams_delivery`
  reconciles stamped channel/groupChat sends read-only when Graph RSC is
  available.
- HTTP `429` responses parse `Retry-After` (delta-seconds or HTTP-date) and
  allow atomic keyed retry via `claimMicrosoftTeamsRateLimitRetry` once the
  retry window elapses under unchanged authorization revision.
- Governed `teams_delete_message` approvals snapshot endpoint, requester,
  identity context, and authorization revision; any post-approval credential,
  link, or permission drift fails closed with `409 approved_tool_target_changed`.
- Explicit `teams_post_message` sends to the originating Teams conversation hold
  or suppress identical automatic final replies, and settled `teams_tool_write`
  / `teams_private_source` rows satisfy `microsoft-teams/idle-history-proof.ts`
  with zero background polling.

## Native and CLI / sandbox execution

Connected agents receive `teams_*` tools automatically on native runtimes, and
CLI/sandbox adapters receive [`skills/microsoft-teams/SKILL.md`](../../skills/microsoft-teams/SKILL.md)
with adjacent `TOOLS.json` plus the allowlisted sandbox callback bridge route:

```text
POST /api/companies/:companyId/microsoft-teams/tasks/:issueId/tools
Authorization: Bearer <agent run key>
X-Paperclip-Run-Id: <run ID>

{"endpointId":"<assigned endpoint ID>","tool":"teams_history","arguments":{"conversation":"19:general@thread.tacv2","limit":25}}
```
