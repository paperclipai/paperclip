---
title: Chat sharing
summary: Share messages from a chat with people, read what was shared, and talk with people
---

A person selects messages in a task chat or an agent chat and shares them with other people in the company. A share stores a snapshot of the selected items, so the recipient reads them as they were when they were shared.

Chat sharing is an experimental setting. Every route on this page returns `404` while `enableChatSharing` is off in the instance experimental settings (`PATCH /api/instance/settings/experimental`).

Only board users can call these routes. An agent credential returns `403`.

## Check Recipients

```
POST /api/companies/{companyId}/chat-shares/check-recipients
```

Reports which recipients cannot receive a share from a task, before the share is sent.

```json
{
  "issueId": "<task id>",
  "recipients": [{ "type": "user", "id": "<user id>" }]
}
```

Returns `{ "blocked": [...] }`. Each blocked entry repeats the recipient's `type` and `id` and gives a `reason`: `no_access` for a person who cannot open the task, or `restricted_source` for an agent when the whole company cannot read the task. An empty list means that every recipient can receive the share. Up to 25 recipients.

## Create a Share

```
POST /api/companies/{companyId}/chat-shares
```

```json
{
  "issueId": "<task id>",
  "items": [{ "type": "comment", "id": "<comment id>" }],
  "recipients": [{ "type": "user", "id": "<user id>" }],
  "note": "Worth a read before Thursday.",
  "clientRequestId": "<an id the caller makes for this request>"
}
```

| Field | Description |
|-------|-------------|
| `issueId` | The task the items belong to. The caller must be able to read it. |
| `items` | 1 to 100 items. `type` is `comment`, `document`, `work_product` or `attachment`. |
| `recipients` | 1 to 25 recipients. `type` is `user` or `agent`. An agent is recorded on the share and has no read state; the caller posts the excerpt to the agent's chat as a separate message. |
| `note` | Optional. Up to 4000 characters. |
| `clientRequestId` | Optional. Up to 200 characters. Names this request, so that a repeat makes no second share. Send the same id again when a request got no answer. |

Returns `201` with the share, its items and its recipients. A repeat with a `clientRequestId` that the same sender already used returns `200` with the share the first request made. The body of the repeat is not read, so the share keeps its first items, recipients and note. A repeat returns `404` when the sender can no longer open the task. Returns `422` with code `chat_share_recipients_blocked` and the blocked recipients when a recipient cannot open the task, and `422` when an item is no longer in the task.

## List Received Shares

```
GET /api/companies/{companyId}/chat-shares/received
```

The caller's received shares, newest first, without the shared content.

| Param | Description |
|-------|-------------|
| `limit` | 1 to 200. Default 100. |
| `before` | The `nextBefore` value of the previous page. |

Returns `{ "shares": [...], "nextBefore": "<time or null>" }`. `nextBefore` is `null` on the last page. Each share has `readAt`, which is `null` until the caller reads it.

## List Sent Shares

```
GET /api/companies/{companyId}/chat-shares/sent
```

The caller's sent shares, newest first, with each recipient's read state. Takes the same `limit` and `before` parameters as the received list and returns the same page shape. Each share has `recipients`, and each recipient has `readAt`.

## Get a Share

```
GET /api/companies/{companyId}/chat-shares/{shareId}
```

Returns the share with its items for its sender or one of its recipients. Returns `404` for anyone else, and when the caller can no longer open the source task.

## Mark a Share Read

```
POST /api/companies/{companyId}/chat-shares/{shareId}/read
```

Marks the caller's copy of a received share as read. Returns `{ "readAt": "<time>" }`. Calling it again returns the same time and changes nothing. Returns `404` when the caller is not a recipient.

## Mark a Share Unread

```
DELETE /api/companies/{companyId}/chat-shares/{shareId}/read
```

Marks the caller's copy as unread again. Returns `{ "readAt": null }`. Returns `404` when the caller is not a recipient.

## Conversations Between People

A share to a person is also posted into the conversation between the sender and that person. A conversation has two people, and only those two can read or write it. These routes follow the same setting and the same board-user rule as the share routes.

### List Conversations

```
GET /api/companies/{companyId}/direct-chats
```

One page of the caller's conversations, most recently active first. Each entry has `userId` (the other person), `lastMessage`, `unreadCount` and `unreadText`. `unreadText` gives the number of unread text messages and the newest one, and is `null` when none is unread; a share in a conversation is not counted there. Message text in this list is cut to a short preview. `lastMessage.bodyCut` and `unreadText.latestBodyCut` are `true` when the text is only the start of a longer message.

| Param | Description |
|-------|-------------|
| `limit` | 1 to 200. Default 200. |
| `before` | A `lastMessageAt` value, for conversations that are older. |

A page with `limit` entries or more can have older conversations after it. To read them, set `before` to the `lastMessageAt` of entry number `limit` of that page. A page can hold more than `limit` entries: the extra entries were last active in the same millisecond as entry number `limit`. On the first page, conversations below the cut that hold unread text follow those entries.

### Read a Conversation

```
GET /api/companies/{companyId}/direct-chats/{userId}
```

One page of the conversation with a person, oldest first. A conversation that has not started returns an empty page with `chatId` set to `null`.

| Param | Description |
|-------|-------------|
| `limit` | 1 to 200. Default 100. |
| `before` | The `nextBefore` value of the previous page, for older messages. |

A message has either a `body` or a `shareId` with its `share`. `share` is `null` when the caller can no longer open the source task.

### Send a Message

```
POST /api/companies/{companyId}/direct-chats/{userId}/messages
```

```json
{ "body": "Lunch at noon?", "clientRequestId": "<id chosen by the client>" }
```

`body` is 1 to 10000 characters. Returns `201` with the message. A repeat of a request with the same `clientRequestId` returns `200` with the message it already made and changes nothing. Returns `404` when the other person is not an active member of the company, or is the caller.

### Count Unread Conversations

```
GET /api/companies/{companyId}/direct-chats/unread-count
```

Returns `{ "count": 2 }`: the number of the caller's conversations that hold an unread message or share. The count covers every conversation, not only one page of the list.

### Mark a Conversation Read

```
POST /api/companies/{companyId}/direct-chats/{userId}/read
```

```json
{ "through": "<time of the newest message on screen>" }
```

Reads the conversation, and the shares sent to the caller in it, up to `through`. A message that arrived later stays unread. Without a body, the conversation is read up to now. Returns `{ "changed": true }` when something was unread.

## Activity

Each create, read and unread of a share writes an activity entry with the entity type `chat_share`, and each message or read in a conversation writes one with the entity type `direct_chat`. An entry carries identifiers only, never message text. The activity and audit routes return these entries only to the person who acted and the people the entry names.
