# Chat sharing

Chat sharing lets a person select messages in a task chat or a direct agent chat, copy them, or share
them with people and agents. It is an experimental setting (`enableChatSharing`, Settings > Experimental >
Chat sharing) and is off by default. With the setting off, the thread renders as before, the routes
answer 404, and no share data is read.

## What a person can do

- **Start selection.** The share icon sits to the left of the copy icon on a message. It starts selection
  with that message selected. A pinned bar shows Cancel, the count and Select all. Shift-click selects a
  range.
- **Select.** Saved messages, documents, work products and files can be selected. Tool activity, live
  output and a message that is still sending cannot.
- **Copy.** Copy writes the selected messages as text. A file or artifact cannot travel with copied text,
  so each one is written as a line in parentheses with its name and type, for example
  `(Attachment: Print cost sheet.csv, CSV)`.
- **Share.** The share step takes recipients and an optional note, and can preview the excerpt.

## What a recipient gets

- **A person** gets a share in the Inbox. It counts toward the Inbox badge until it is opened. Opening it
  shows the sender, the note, a link to the source task and the shared items. A person can archive a
  share or mark it unread again.
- **An agent** gets a message in the sender's direct chat with that agent: the note and the quoted
  excerpt. It is an ordinary chat message from the sender and wakes the agent. The sender's client posts
  it. The share record names the agent as a recipient, so the share appears on the sender's Sent shares
  page as "Sent to its chat". An agent has no read state and gets no conversation message from the server.

The sender finds what they shared at `/shares`, with each recipient's read state.

## Access rules

- A recipient must be able to open the source task. The share step names anyone who cannot and does not
  send to them. The server refuses the share too.
- An agent chat is visible to the whole company. Messages from a task that the whole company cannot read
  are never posted to one.
- A share stores a copy of the selected items as they were when it was sent. A later edit or delete in
  the task does not change the copy. The same text redaction as the chat applies to it.
- A person who loses access to the source task no longer sees the share.

## Data and API

Tables: `chat_shares`, `chat_share_items` (one row per item, with its snapshot) and
`chat_share_recipients` (one row per recipient, with `read_at`).

Routes, all under `/api/companies/:companyId/chat-shares` and for signed-in people only:

| Route | Purpose |
| --- | --- |
| `POST /check-recipients` | Says which recipients cannot be sent a task's messages, and why |
| `POST /` | Creates a share. With a `clientRequestId`, a repeat from the same sender returns the first share with status 200 and makes no second one |
| `GET /received` | One page of the caller's received shares, without the shared content |
| `GET /sent` | One page of the shares the caller sent, with each recipient's read state |
| `GET /:shareId` | One share with its items, for its sender or a recipient |
| `POST /:shareId/read`, `DELETE /:shareId/read` | Marks the caller's copy read or unread |

The two lists take `before` and `limit` and return `nextBefore`. Creating a share and changing its read
state write activity entries (`chat_share.created`, `chat_share.read`, `chat_share.unread`). The live
event for them reaches only the sender and the people the share names.

## Limits

A share holds up to 100 items and 25 recipients, and a note of up to 4,000 characters. The classic task
interface does not have Chat sharing.

## Conversations between people

A share sent to a person also appears in the conversation between the sender
and that person. The Inbox row for a received share opens that conversation at
the share.

- A conversation is between two people of one company. It is stored in
  `direct_chats` and `direct_chat_messages`, not as a task, so no agent, run,
  project or plugin event can reach it.
- A message holds text, a share, or both. The share is stored once in
  `chat_shares`; the message points to it. A reader who can no longer open the
  source task sees that something was shared, without its content.
- Only the two people can read or write a conversation. Agents get `403`.
  The other person must be an active member to start a conversation or to
  receive a message. Past conversations stay readable.
- Reading a conversation marks it read and marks every share in it that was
  sent to the reader as read, so the Inbox and the conversation agree.
- The activity log records identifiers only, never message text. The live
  event goes only to the two people.
- People appear above the agents in the Chat list while Chat sharing is on.

Routes, all under `/api/companies/:companyId`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/direct-chats` | The caller's conversations, with the last message and unread count |
| `GET` | `/direct-chats/:userId` | One page of the conversation with a person |
| `POST` | `/direct-chats/:userId/messages` | Send a text message; `clientRequestId` makes a retry safe |
| `POST` | `/direct-chats/:userId/read` | Mark the conversation and its shares read |

A text message from a person is announced in three places. The Inbox shows one
row for each conversation that holds unread text, with the number of messages
and the newest one; the row opens the conversation and leaves the Inbox when
the conversation is read. The Inbox badge counts each such conversation once
(`directChats` in the sidebar badges). A toast names the person who wrote, but
not in that person's own tabs and not in a tab that has the conversation open.
The live event carries the author and no text. A share in a conversation is
not counted as a text message, because it has its own Inbox row.

A share to a person also shows a toast with the name of the sender and a link
to the conversation at that share. Live events for shares and conversations
name who acted and carry no content.

Not built: attachments and mentions in a conversation, and group conversations.
