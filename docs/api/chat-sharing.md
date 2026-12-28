---
title: Chat sharing
summary: Share messages from a chat with people, and read what was shared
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
  "note": "Worth a read before Thursday."
}
```

| Field | Description |
|-------|-------------|
| `issueId` | The task the items belong to. The caller must be able to read it. |
| `items` | 1 to 100 items. `type` is `comment`, `document`, `work_product` or `attachment`. |
| `recipients` | 1 to 25 recipients. `type` must be `user`; a request that names an agent returns `422`. |
| `note` | Optional. Up to 4000 characters. |

Returns `201` with the share, its items and its recipients. Returns `422` with code `chat_share_recipients_blocked` and the blocked recipients when a recipient cannot open the task, and `422` when an item is no longer in the task.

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

## Activity

Each create, read and unread writes an activity entry with the entity type `chat_share`. The activity and audit routes return these entries only to the person who acted and the people the entry names.
