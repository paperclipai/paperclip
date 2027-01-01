# Live documents

People who open the same document share its text and see each other's cursors.
This applies to task documents, artifact documents and record notes. The saved
Markdown revision stays the source of truth. The live text is a shared draft in
memory between two saves.

## Room

`/api/companies/:companyId/documents/:documentId/live` is a WebSocket. The
server checks access to the company and to the task or record that owns the
document. It checks again after a change of members or permissions, and at least
every 10 seconds while messages arrive. Messages wait until the check is done.
A person without write access receives the text but cannot send steps.
Such a person can comment and suggest on record notes. They can change, withdraw
or resolve their own open threads, and nobody else's.
For a locked document the room does not ask for a first text, so people see the
saved document until it is unlocked. A locked room also takes no
shortened copy of its text from a window.

Each open document has one room in the server process. The room does not read
the document. It puts ProseMirror steps in one order and keeps a log for windows
that are behind. A window that sends steps for an older version gets a
rejection, applies the steps that it missed, and sends its own steps again. A
window that was too late has the next turn for a short time, so many writers do
not block each other.

The room ends its live text when the last person who can write leaves. Readers
then see the saved document, because nobody can merge new revisions into the
live text. It starts again with the next writer. The room closes after its last
window leaves. An open socket does not prevent
idle sleep.

## Saving

One window saves for all. The room selects the window of a person who types.
A save names the room and the version of the text. The server uses this to store
the people who typed in `document_revisions.contributor_user_ids`. The feed,
the revision list and the record history show the revisions of one editing
session as one entry.

When the server is away, each window keeps the shared text and its place in it,
and waits. It saves nothing on its own, because two windows that save the same
unsaved words would store them twice. A window saves without the live text only
when the server answers but the live connection fails.

A page that closes sends its unsaved text at once. Browsers limit such a request
to 64 KB, so a longer text can stay in that browser's stored draft until someone
opens the document there again.

When an agent or another client saves the document, the window that saves merges
that revision into the live text.

An agent needs some seconds between reading and writing, and people save new
revisions in that time. While people have the document open, the server merges
the agent's change line by line into the latest revision. The answer then has a
notice, and its document holds the merged text. If both changed the same lines
or both renamed the document, the agent gets the usual 409.

If the server refuses an accepted suggestion, the window takes its text out of
the live text again.

## Reconnect and restart

The server makes the id of each window from the signed-in person and the id that
the window sends. So a window can return to its place, and nobody can take the
place of another person.

When a window closes, its last save can hold letters that the room did not get.
That save names the window and the live version under the text. The room ends that
window and tells the others this version, so they merge only the letters that are
missing. The draft in the browser keeps the same information for a page that
opens again before the save is done.

A window that loses its connection keeps its text and its unsent steps. After it
connects again, it takes the steps that it missed.

After a server restart the room is empty. The window with the newest version
gives its text and its recent steps to the new room. The other windows continue
from there. If a window cannot continue from the steps, it merges its text.

A window that closes or reloads before the others are back saves text that
belongs to the room before the restart. That save names the old room and its
version. The new room keeps this, so the other windows know which letters they
already have. The server also tells a window that comes back which of its steps
it received. So a merge knows which letters are copies, and it keeps all words.
If a window reloads while letters are on the way, a word can in rare cases show
twice.

Each typed letter is one step. Before a window sends more than 100 waiting
steps, it joins letters that follow each other into one step. Otherwise a long
outage would give every window thousands of steps at once, and the page would
not react for some seconds. Deletions are never joined, because text that
another person wrote between them must stay.

## Limits

- Rooms are not shared between server processes. Windows on different processes
  do not see each other's typing. They still save and merge through revisions.
- Suggesting mode is not live. A suggestion shows to others after it is saved.
