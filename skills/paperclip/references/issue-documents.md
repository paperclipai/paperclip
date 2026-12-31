# Issue documents through the API

Use this procedure for requested Paperclip task documents in API-based runtimes.
Honor a destination explicitly chosen by the requester. Native Runner runtimes
use their document tool and its contract. Downloadable files follow
[artifacts.md](artifacts.md).

## Create a document

Use the injected `PAPERCLIP_API_URL` and bearer `PAPERCLIP_API_KEY`. Include
`X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` on the write and send JSON with
`Content-Type: application/json`.

Choose a descriptive document key such as `report`; keys use lowercase letters,
numbers, underscores, or hyphens and are at most 64 characters. Plans use `plan`.

```text
PUT /api/issues/{issueId}/documents/{key}
```

```json
{
  "title": "Task report",
  "format": "markdown",
  "body": "# Task report\n\nThe requested findings.",
  "baseRevisionId": null
}
```

A successful write returns HTTP `201` for creation or `200` for an update,
with the saved document JSON. Check its `key`, `body`, and `latestRevisionId`
before claiming delivery. This receipt is sufficient; another GET is unnecessary
when it confirms the intended content and a saved revision.

Construct a clickable Markdown link from the current issue and successful write
receipt, then add it to the completion comment or response:

```javascript
const issuePath = issue.identifier
  ? `/${issue.identifier.split("-")[0]}/issues/${issue.identifier}`
  : `/issues/${issue.id}`;
const documentUrl = `${issuePath}#document-${saved.key}`;
const comment = `Saved [Task report](${documentUrl}).`;
```

Use the returned key: a locked document can redirect an agent's write to a new
document. Unnumbered issues use their ID; the board resolves their company.

## Update or resolve an unclear write

For an existing document, first `GET /api/issues/{issueId}/documents/{key}`
and read its body and `latestRevisionId`. Send the updated body with
`baseRevisionId` set to that revision. On `409`, fetch the latest document and
reconcile changes before retrying; preserve the skill's bounded-write retry rule.

If a write's status or receipt is unclear, GET the document to check the saved
content and revision before retrying. If delivery cannot be confirmed, report
that limitation instead of claiming the requested document was saved.

## Comments and suggestions

People comment on documents and suggest edits in the document editor. Read open
threads with `GET /api/issues/{issueId}/documents/{key}/annotations?includeComments=true`.
A thread with `kind: "suggestion"` proposes replacing `suggestion.original` with
`suggestion.replacement`.

When a comment asks for a change, update the document, then answer in the same
thread with `POST .../annotations/{threadId}/comments` and `{ "body": "..." }`.
Say what changed. Resolve the thread with `PATCH .../annotations/{threadId}` and
`{ "status": "resolved" }` only when nothing is left to discuss.

An answer to a question in a comment does not finish the task, so do not mark an
open task as done for it. Ask anything back in the same thread, not in a question
card. In the task chat, only say that you replied.

When the requester wants to review edits first, propose them instead of saving
them. Create one suggestion for each separate change:

```json
{
  "kind": "suggestion",
  "baseRevisionId": "<latestRevisionId>",
  "baseRevisionNumber": 4,
  "suggestion": { "original": "Ship on Monday", "replacement": "Ship on Tuesday" },
  "body": "Optional reason."
}
```

`POST` it to `/api/issues/{issueId}/documents/{key}/annotations`. `original` must be
exact Markdown from the current revision and appear once; otherwise add `prefix`
or `suffix`. To insert, send an empty `original` and the preceding text as `prefix`.

## Document formatting

Documents stay Markdown. Besides GitHub Flavored Markdown, the editor reads and
writes the forms below. Keep them when you rewrite a document.

| Feature | Markdown |
| --- | --- |
| Callout | `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` |
| Toggle | `<details>`, `<summary>Title</summary>`, a blank line, content, a blank line, `</details>` |
| Footnote | `[^1]` in the text and `[^1]: Note` at the end |
| Table of contents | `<!-- toc -->` |
| Date | `<time datetime="2030-01-15">Jan 15, 2030</time>` |
| Dropdown | `<span data-dropdown="Draft|In review|Done">Draft</span>` |
| Underline, highlight, colour | `<u>text</u>`, `<mark data-color="yellow">text</mark>`, `<span data-color="red">text</span>` |
| Alignment and spacing of the next block | `<!-- doc: align=center -->` |
| Diagram, formula, data grid | fenced code blocks with `mermaid`, `latex` or `csv` |
