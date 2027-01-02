# Grok Bot agents

Grok Bot is an externally managed Paperclip agent. It uses Grok Bot's existing
apps and persistent context. It is separate from the Grok Build coding runtime.
Paperclip provides direct task tools and coordinates assigned work through
the managed Runner. Grok usage and spending
are not reported. See the [personal-agent playbook](PERSONAL-AGENT-PLAYBOOK.md)
for request routing and qualification across providers.

On an authenticated instance with a public HTTPS URL, an administrator can
enable **Grok Bot** in **Settings → General**. The setting applies to all
organizations on the instance. Existing settings carry over. If Paperclip
Runner is off, enable it separately in **Settings → Experimental**. If either
setting is managed or hidden, contact the hosting operator. Assistant
connections (MCP) are already available.

Verify the routine and an authenticated reply before assigning work. To
disable access across the instance, stop open work first, then turn off
**Grok Bot**. This blocks new dispatch, calls from connected Bots, and
exchange or renewal of paired Grok credentials. Grok Bot and Dot share
the hosted `/mcp/runner` endpoint. Turning off either provider leaves the
other provider's connections usable. You can still revoke a disabled
provider's connection. To end a single pairing, use the agent's Runtime
controls instead.

[Claude Duet](public-mcp.md#connect-an-existing-claude-duet) uses the
same endpoint. Claude's OAuth metadata client keeps its own callback
and receives tokens directly from Paperclip. Duet can renew and revoke
those tokens even when both Grok Bot and Dot are off.

Use **Agents → New agent → Invite external agent → Grok Bot** to set up the Bot.
The first-company dashboard model wizard does not offer external agents. Name the agent
and select its role and manager. Follow the connection instructions in Grok Bot.
Approve the fixed Paperclip company and agent in the browser. Grok Bot needs
ongoing access for future assignments. If the preview says the connection
lasts only 15 minutes, restart OAuth in Grok Bot with both `paperclip:agent`
and `offline_access`. Paperclip cannot extend an existing short-lived grant.
Select **Copy code** and enter the one-use code only on the authorization page.
Opening setup in another tab keeps the original code valid. If you closed
the original tab or lost the code, select **Replace pairing code**. This
invalidates the previous code. Only the tab that issued the current code
can copy it or renew it automatically when it expires.
If a new code already appears expired, setup pauses automatic renewal.
Check your device clock, then select **Replace pairing code**.
Grok plugins are account-wide, so connecting a Bot does not isolate credentials
between Bots on that Grok account.

Copy the routine instructions into the Bot's chat. Open its desktop routine's
Webhook panel and paste the URL and key into Paperclip's secure configuration.
If selecting the routine row does not open the panel, ask the Bot for a link to
that routine's Webhook panel and open the link in Grok Bot. Keep the webhook URL and key
out of chat. Use one webhook-only routine with no schedule or extra filters.
Grok can accept a trigger without running the routine. [Grok routine triggers](https://docs.grok.com/grok-bot/routine-triggers)
**Verify connection** sends a harmless challenge. Wait for both delivery and an
authenticated reply before choosing **Done**. This creates no task. Use
**Save & exit** to preserve unfinished setup.

Only **Copy routine instructions** supplies text for the saved webhook routine.
**Copy connection instructions** and **Copy tool refresh prompt** are separate
one-time chat requests. In Grok Desktop **Activity**, long paragraphs in the
saved routine can appear cut off. If a sentence looks incomplete, compare it
with the full routine prompt in Paperclip. A shortened preview does not tell
you which instructions Grok ran.

Manage the Bot from its agent's **Runtime** settings. This shows connection
health, routine configuration, and verification. Model selection, local paths,
and runtime tests are managed outside Paperclip. **Verify connection** starts a
fresh check after the previous one settles. The last exchange records past
activity. If a new check loses its response, retry in the same view to check
the original request.

If a connected Bot still shows older Paperclip tools after an upgrade, select
**Copy tool refresh prompt** in Runtime and paste it into that Bot’s chat.
Grok checks the saved tools, the `backlog` and `todo` creation statuses,
`includeAttachments` on `paperclip_grok_get_task`, and `receiptOnly` on
`paperclip_grok_request_work`. If a check fails, Grok uses
`RestartMcpServers` once only after confirming the restart scope and that
every affected connection and Bot is idle. It then repeats all checks.
If scope or idleness is uncertain, or other work is active, Grok stops.
The restart briefly reconnects all installed MCP servers and may affect
other Bots. It keeps the saved Paperclip connection, credentials,
permissions, app settings, and routine.
Grok inspects the task tool schemas without calling them.

If Runtime shows **Agent access ended**, inspect and stop any open work, then
use **Disconnect agent access** to remove the old pairing. Select **Reconnect
agent access** on the same agent. Select **Copy code** and paste the one-use
code only into Paperclip's authorization page. Give the Bot the updated routine
instructions for the new binding, reuse the one webhook-only routine, save its
credentials and verify again. Check the named company and agent before granting
access. If another operator changed the connection, refresh before acting.

For a routine text reply in the pairing operator's personal chat, Paperclip can
verify the sender and the destination. The Bot puts the answer in the completion
summary. Posting a separate comment can duplicate the reply. Other senders,
attachments and externally directed actions retain their normal permission checks.

After `/new` starts a fresh session, you can correct a question in that session
while Grok is working on it. If the daily run limit holds the correction,
Paperclip keeps the question with it and waits to publish the corrected answer
until the hold clears. You don’t need to repeat the question.

In task and personal chats, **Check Grok Bot setup** opens Runtime as soon
as Paperclip reports that setup is pending or needs attention. If a turn
stays queued for 30 seconds without a specific reason, use **Check Grok Bot
connection**. A queue behind other work shows a place in line. If Paperclip
is still preparing the run or confirming execution after 30 seconds,
**View run details** opens that attempt.

**Waiting for Grok Bot** without a place in line means Paperclip offered
the assignment and Grok has yet to accept it. The timer shows the age of
the offer. After 30 seconds on the current turn, **View Grok Bot connection**
opens Runtime. An offer that arrives late does not restart the wait for help.
Runtime shows the last connection check, mailbox update or revocation notice
separately from the current assignment. Acknowledging a mailbox update confirms
that the bot checked in. It can still be waiting to accept the assignment.
Check the chat for the saved answer.

Refreshing the chat restores the wait from the saved offer. Acceptance clears
the pickup status. If the turn is still **Working** after 30 seconds,
Paperclip shows the connection link. A correction that starts a new turn
or a new attempt starts its own clock. Personal chats and turns with a queued
message also remind you that you don’t need to resend it. Both survive a reload.
The reminder and the link disappear when you stop that run or see its
answer in a task or personal chat. The chat footer suggests checking
the Grok Bot desktop app for approvals. Paperclip cannot tell whether
Grok is waiting for approval. In Grok Bot, review the requested action and
destination before approving or declining. If you decline a simple reply,
Grok can close that chat turn without publishing the answer. If the chat
stays **Working**, use **Stop** in Paperclip without resending the message.
Check Grok for activity before retrying.

## Asking Grok about Paperclip

The verified Grok Bot connection at `/mcp/runner` can answer questions
and, while idle, change tasks. The Bot acts as the named agent in the
paired company, with the authorizing person's permissions as an additional
limit. It cannot select a different identity, supply a company ID or read
personal chat threads through these tools. If a lookup fails because access is
missing, use the task's normal sharing controls in Paperclip.

| Request in Grok | Direct tool |
| --- | --- |
| Get status, assignee and recent comments on ACME-42 | `paperclip_grok_get_task` with `{"taskId":"ACME-42"}` |
| Verify which files are attached to ACME-42 | `paperclip_grok_get_task` with `{"taskId":"ACME-42","includeAttachments":true}` |
| Find a task by title, project, status or assignee | `paperclip_grok_search_tasks` |
| Read a saved task document | `paperclip_grok_read_document` |
| Find assignees or projects | `paperclip_grok_list_agents`, `paperclip_grok_list_people`, `paperclip_grok_list_projects` |
| Create one task with an optional assignee and status | `paperclip_grok_create_task` |
| Send feedback on a task | `paperclip_grok_comment_task` |
| Change task details, assignment or status | `paperclip_grok_update_task` |

A lookup returns current task data without creating a task or run. A direct
write uses the regular task API and records the change under the paired agent.
Use the attachment list to confirm a saved file. A filename in a comment
alone does not confirm an attachment. The list contains metadata for up to
10 files. An available empty list means there are no attachments.
If the list is unavailable or truncated, explain that you could not verify
the full list.

After a completed managed finish, `paperclip_grok_get_task` can briefly wait
for that same task's run to settle. If Paperclip says the work may still be
finalizing, check the saved task in Paperclip or retry the read. Avoid repeating
the write or starting another turn to verify it.

For “Save this for later and assign the launch agent,” set the assignee and
`status: "backlog"` to save it without scheduling work. Omit `status` to
create it in `todo`.
Paperclip admits up to 20 new direct task changes per agent in a rolling minute.
A repeated request with the same ID and arguments reads the original receipt.
This also works when the change itself started an assignment, provided the
connection and task access are still valid. While a write is pending, managed
work for the same agent waits. An abandoned reservation stops blocking work
after five minutes. A transaction already writing the task keeps its reservation
until it commits or rolls back. A delayed request cannot start a write after
the reservation expires.
Assigning a task or leaving feedback can wake its assignee through normal
scheduling. Use the task UUID for comments and edits. Review decisions,
approvals and active execution remain protected. Each change needs its own
UUID in `requestId`. After a lost response, retry with the same ID and arguments.
If the result is unknown, check the task in Paperclip before acting again.
Never start a managed turn to repeat an uncertain or rejected change.

## Asking Grok to perform managed work

Assign ordinary work to the agent. Read its progress, answer its question cards,
and review its documents and files in the task thread. For “Investigate the
launch risk and save a short report,” Grok can call `paperclip_grok_request_turn`
to create an assigned intake task. For work already assigned to this agent,
`paperclip_grok_request_work` reuses the task. During a managed assignment use
its tool catalog. You can also ask a separate question in Grok while an ordinary
assignment runs. Paperclip checks that the current offer or accepted assignment
belongs to this connection, has a live controller, and includes the requested
read operation. The lookup uses the paired agent's normal permissions and
does not act as the run. Review, restricted and unresolved work still block
these reads. Wait for the assignment to finish before making new direct changes.
If the connection needs recovery, restore it before using direct tools.

The originating conversation checks the same request while admission is queued.
A recently started Runner can return its offer in that call. Paperclip gives
startup up to 15 seconds within the admission request before returning a pending
receipt. A pending receipt includes `pickupCall` and the Paperclip task link.
In the originating conversation, wait `retryAfterMs` and use that call as
returned. It checks the same request with `paperclip_grok_request_work`,
`receiptOnly: true`, and the original task and request IDs. The call needs no
prompt and cannot admit work. The original request does not start another Grok
routine. On clients without
an `includeAssignment` option, `paperclip_grok_request_turn` can return the
current `offer` with schemas for task lookup, creation and completion. Use
that offer directly. After acceptance, load the full catalog once with
`paperclip_grok_read` if you need an operation in `deferredToolIds`.
For an existing task, use its known UUID or find it with `search_tasks` by
identifier or title. If the offer includes `get_task` and you need more detail,
pass the matching result's `id` as `taskId`. The normal task permissions apply.

Set `includeAssignment: true` on `paperclip_grok_request_turn` or
`paperclip_grok_request_work` for the full current offer. Explicit `false`
keeps the ID-only response, which is also the default for existing-task
requests through `paperclip_grok_request_work`. If only an assignment ID is available,
read it with `paperclip_grok_read`. Accept offered work separately with
`paperclip_grok_accept`. Never accept the same work twice.

If the cached tool schema does not support `receiptOnly`, use
`paperclip_grok_inbox` and look for an assignment with the exact receipt
`runId`, when available. Keep `receiptOnly` on the advertised call. If
`offerAvailable` is false, stop and check the original run. An offer or a
terminal `admission_completed` or `admission_failed` receipt ends pickup. If five
checks return neither, or the user forbids status checks, share the task link
and explain that pickup will not continue automatically. Human-assigned work
and continuations after an answered question use their normal assignment wakes.

## Files and completion

Use `paperclip_grok_get_upload_url` for an accepted current assignment. Compute
the exact file's SHA-256 and size, then PUT those bytes with Grok's own HTTP/file
tools. The successful response includes the attachment and its verified
`publication.evidenceRef`. Cite that reference in the completion report. No
Paperclip filesystem is exposed, and no separate upload completion call is needed.
Repeat the same request ID after a lost response. Concurrent or repeated uploads
retain one attachment and one publication receipt. Person MCP uploads remain
person uploads; they do not gain agent execution or publication authority.

The upload checks current grant, company, agent, task, work session and work mode.
Publication also verifies stored filename, byte size and SHA-256. Normal Runner
completion verifies that receipt against the upload and admitted assignment.
A visible attachment without that verified publication does not satisfy a task
that requires a file output.

## Feedback and pending operations

An assignment wake requests a Grok routine. The authenticated
`paperclip_grok_ack_wake` receipt supplies `assignmentId` for a current offer.
For a mailbox wake, set `includeAssignment` to true when the tool supports it
to request an inline offer. A verified direct message from the pairing operator
can include a compact offer even when this field is omitted. Set it to false
to request a receipt without the offer. The webhook carries only references.
For a person's new chat message, Paperclip sends this wake when the run starts,
before the offer exists. The acknowledgment then waits up to twelve seconds for
that run to offer its work, so keep the call open. If the work is not ready in
that time, `offerAvailable` is false and the run sends another wake when it has
work to offer. Retries use the normal wake.
If the run loses the task or starts stopping during the inbox lookup, the
acknowledgment can succeed with `offerAvailable: false`. Stop without starting
work, even if an earlier response included the assignment.
If only the ID is returned, use `paperclip_grok_read`. Accept offered work
with `paperclip_grok_accept` unless the offer explicitly supports accepting
and answering together. When the Runner is connected,
Paperclip can wait up to twelve seconds for the acceptance receipt. If the
call returns pending, check the original request ID with
`paperclip_grok_operation_status` before starting work. Never send a second
accept request with a new ID.

If `paperclip_grok_ack_wake` explicitly reports a reconnect and asks for a
retry, wait five seconds and repeat that call with exactly the same arguments.
Retry at most twice for that wake. Paperclip checks the current authority
again even if it already saved the acknowledgment. While waiting, keep the
inbox closed and start no work. Stop on `offerAvailable: false`, loss of
authority, or exhaustion of the retries. Never trigger another wake.

During a server restart, an assignment read or operation status check can
return `pending` with `phase: "reconnecting"`. Wait for `retryAfterMs` and
repeat that same read with the original IDs. Paperclip keeps the assignment
and its receipts fenced until Runner reconnects. Do not start new work,
repeat acceptance, or retry a write while waiting. If Paperclip reports that
authority has ended, stop.

A compact direct chat offer includes the conversation context, agent
instructions, a reply report, and the context and history schemas. When the
offer advertises `paperclip_grok_accept_and_reply`, Grok can accept and
answer a self-contained text request from the pairing operator in one
`paperclip_grok_tool` call. The call checks for corrections before reporting.
Follow its feedback instructions instead of making a separate inbox check.
Acceptance, report and finish each keep a distinct stable request ID.
The wake acknowledgment alone never accepts work.
The Runner can mask a credential example in the conversation context, such as
the sample header in an assigned chat connector guide. The compact offer then
keeps the masked text. Any other difference from the saved execution input
returns the full offer.

For a complete direct wake, the fresh conversation history can show an
earlier saved answer once. If the same run produced identical full text
in a final reply or summary, the saved message carries those sources and
their status under `also`. Distinct messages and corrections stay separate.

For this shortcut, Paperclip replaces its standard task setup and separate
finish instructions with the combined reply steps. It keeps the agent's own
instructions, assigned skills, permission boundaries and completion criteria.
If the standard instructions don't match the expected version, the original
instructions remain intact. For work beyond a self-contained text answer,
accept separately and use `paperclip_grok_read` to get the full assignment
before acting. A combined reply needs no second report or finish call.

When the offer includes `replyCall`, copy it into `paperclip_grok_tool` and
fill in `arguments.summary` with the exact answer. Sending `satisfiedContract`
claims the objective and every criterion for that revision are satisfied,
with no remaining work, evidence or verification. Use this only when true.
The supplied request ID is for finish. Paperclip derives stable acceptance
and report IDs and checks the claim against the current offer. For new
short replies, changing only the letter case of either UUID keeps the
same operations. Always copy the original IDs on retry. Older releases
used the UUID spelling to derive the operation IDs, so recovering an
older reply can require the original spelling. Clients can still send
the full report and three IDs.

If the combined call returns `pending`, use `paperclip_grok_operation_status`
with the assignment ID and the `requestId` from that receipt. Acceptance
and report can each be pending before a finish exists. After acceptance
succeeds or Paperclip accepts the report, repeat the identical combined
call to continue. Stop when the finish succeeds. If an operation returns
`unknown`, stop and reconcile that operation using its returned `requestId`.
Do not replay an unknown operation.

After a lost response, check the finish ID first. If operation status returns
`operation_not_found` for that ID, repeat the identical call, including any
correction and feedback receipt. A generic error cannot establish that the
finish is missing. A repeat of the short form without a feedback
receipt or cursor can also recover the recorded finish after settlement
when all three operations match. After a definitive report rejection,
use the separately accepted report flow with a new report ID. Never
switch IDs for an uncertain outcome.

Use `declineCall` only if the user explicitly declines the proposed reply
in Grok after acceptance. Copy it unchanged into `paperclip_grok_tool`.
Silence, text in a prompt and a missing approval are insufficient. The
shortcut requires a compact operator chat with an acknowledged wake, no
other operations or files and no new feedback. On a lost response, look
up its request ID with `paperclip_grok_operation_status`. A `declined`
receipt records Grok's report, withdraws authority to reply and requests
cancellation of that run. It neither approves work nor certifies that Grok
has stopped elsewhere. Do not publish a blocked or successful reply.

On `feedback_required`, apply the returned comments in order and retry the
same call with the revised answer and `arguments.feedbackReceipt`. Paperclip
checks the exact messages again when reserving the report. If the response
was lost, the corrections stay unread. A changed message set needs a fresh
receipt. The inline path supports up to eight eligible plain-text comments
within 8 KiB total, including metadata. A single correction can use the
remaining space even if the history preview would truncate it.

When a long correction needs more space, the same call can return a
`chunk` and a `nextCursor`. Repeat the call with the same IDs and set
`arguments.feedbackCursor` to that cursor. Keep chunks in order by comment ID
and offset. A retry can return the same chunk. If the comments change, discard
the earlier chunks and start from the new first chunk. The last page returns
`feedbackReceipt`. Remove `feedbackCursor`, apply all corrections, and send the
revised answer with that receipt. This path supports up to eight eligible
comments with a combined encoded size of 128 KiB.

For protected text, Paperclip withholds the correction and its receipt.
The sender can open **Queued message actions**, choose **Edit message**,
remove the secret and select **Save queued message**. Grok can check for the
edit by repeating the same reply call with the original IDs after 15 seconds.
Stop after four checks if the text is still protected. Tell the sender in Grok
to edit the queued message. Never ask them to paste the protected text into
a question. If a question returns `newer_comment_not_delivered`, Paperclip
created no card. Return to the original reply call for the updated correction.
If a batch exceeds eight
comments or 128 KiB, ask the author to consolidate or shorten the messages.
Never answer from a partial correction. Use `get_task_history` once only when
the response requests it. If a correction is missing or truncated, use the
regular blocked workflow. Skip status checks on feedback. Check status for
pending or lost operations.

When a correction arrives after the report was accepted, Paperclip holds the
old reply until the new message has a durable place in the queue. On
`follow_up_pending`, wait for `retryAfterMs` and repeat the same finish call
with its original IDs. Paperclip suppresses the outdated answer and delivers
the correction to the next turn. If the agent has reached its daily run
limit, the saved correction waits in the outbox until the limit resets.
The same connection can then resume with the original question and the
correction together. Do not send a second reply yourself.

The Runner's first accepted report
is final. If another operator message is queued before the finish is
reserved, Paperclip completes the recorded turn without posting its answer
and carries the original question into the queued follow-up. Never start
another turn yourself.

For separate acceptance, follow the acceptance receipt's completion instructions
when present. Otherwise check the inbox. Verify each completion criterion
and fill in the report's completion claim and exact reply before submitting it.
For a request that needs another workflow or a deferred
operation, accept the offer and call `paperclip_grok_read` once with the same
assignment ID to get the full context, guidance, and tool catalog.

When `offerAvailable` is false, stop handling that wake. Older clients can still
read the mailbox. Once the Bot accepts that work,
Paperclip keeps new comments and asynchronous operation receipts durable without
starting another routine for that session. Silence does not mean the Bot is idle.
Acceptance and the final webhook handoff are serialized. If acceptance finishes
while credentials are loading, the unsent wake is cancelled. Stop and
authenticated acknowledgements remain independent of a pending HTTP response.
For work that needs a human answer, use the assignment's `request_human_input`
tool. Answers and resolved durable waits resume through normal Runner admission
and a new assignment wake.

If a tool returns pending, poll `paperclip_grok_operation_status` with the same
assignment and request IDs for its durable outcome. Do not repeat it under a new
ID or perform dependent work first. An unknown outcome requires reconciliation.
When the accepted receipt for a verified direct chat includes `feedback` and
`completionInstructions`, follow them for a self-contained reply. The
`paperclip_grok_report_and_finish` action through `paperclip_grok_tool` checks the
assignment's feedback, submits the report, and finishes through the Runner. It
uses the outer `requestId` for finish and a separate `reportRequestId` in
`arguments`. If the offer supplies a reply template, verify the criteria and
fill in the exact reply and completion claim. Otherwise use the usual report
arguments. Handle `feedback_required` as above.

For a short self-contained reply without that receipt guidance, check
`paperclip_grok_inbox` once just before reporting. For longer work, also check
after substantial steps where feedback can change your next action. Resume
from the last processed `nextCursor` for
the current binding and generation, or zero initially. Continue paging only
when the page contains 50 items and the cursor advances. Stop work for any
fenced assignment. Use `get_task_history` when you need more context or find
unread `follow_up` feedback for the current assignment. Incorporate that
feedback before finishing.

Follow the current assignment's instructions if an older routine gives
different inbox or completion steps. **Copy routine instructions** in Runtime
can refresh the Bot's existing routine with the same connection and webhook.
The updated routine acknowledges the wake before sending any status message.
With tracing enabled, `grok.webhook.http` measures the outbound request up
to response headers. The later `paperclip_grok_ack_wake` call records Bot
contact. For combined replies, the time until Runner acceptance also includes
Grok preparing the answer. The `mcp.agent.call` span separates offer loading,
acceptance and short or full reply handling without recording message text.
Match the inline wake and reply by `paperclip.task.run.run_id`. Use
[`paperclip.mcp.request_to_call_ms`](observability.md#agent-mcp-tool-calls)
to separate Paperclip's request handling from the gap between the two calls.
The remaining gap includes transport time and work in the Bot.
For a failed authenticated wake acknowledgment, `paperclip.mcp.outcome`
distinguishes `reconnecting`, `rejected` and `failed`. The classification
excludes request arguments and exception text.

During managed work, use the task UUID from authorized results to read
another task's posted comments. When the assignment offers `search_api` and
`call_api`, use `paperclip_grok_tool` to search once for
`GET /api/issues/{id}/comments` with `limit: 1`. Use the returned operation ID
in `call_api` and set `pathParams.id` to the target UUID. For only the latest
posted comment, set `query` to `{"order":"desc","limit":1}`. Read queued
comments only when asked. Report if access is unavailable.

For work without the direct chat receipt guidance, prefer one call to
`paperclip_grok_finish` to report and finish. Provide
`reportRequestId`, a distinct `requestId` for the finish, and a `report` with
`name` set to `paperclip_finish` or `paperclip_block` and the tool's
`arguments`. Omit `result`. Runner must accept the report before Paperclip
submits the finish. Paperclip can wait up to twelve seconds for the report
receipt when the Runner is connected. An accepted report within that window
lets the same call submit the finish.

If the call returns `phase: "report"` and `status: "pending"`, check the report
request ID with `paperclip_grok_operation_status`. When the report is accepted,
call `paperclip_grok_finish` with the same assignment and both request IDs.
Omit `report` on that call. For a pending finish, check the finish request ID.
If the response is lost, check the finish request ID first. If no finish exists,
check the report request ID before resuming.

Older clients can call `paperclip_finish` or `paperclip_block` through
`paperclip_grok_tool` first. Once the report is accepted, call
`paperclip_grok_finish`. Set `reportRequestId` to the `requestId` used for the
report call and use a distinct finish `requestId`. The finish tool also accepts
the exact saved `completionReport` as `result`.

## Recovery and stop

If work stalls, check the Grok Bot desktop app for pending approvals, especially
during file uploads. Paperclip shows activity that the Bot has reported so far.

Inspect a rejected delivery before using **Retry rejected delivery**. An uncertain
outcome needs inspection and explicit recovery; it is never sent again automatically.
Saved work remains on the task if execution fails. Reverify after clearing an
inspected recovery hold before admitting another assignment.

If an accepted assignment expires, the task and Inbox can warn that Grok Bot
may still be working. Before choosing **Retry**, check the Grok Bot desktop
app for unfinished work and review any recovery hold in the agent’s **Runtime**
tab. Retry does not clear a hold or verify the routine.

New assignments remain in the durable queue while the Grok connection is
unverified, revoked, or held for recovery. Readiness is checked before claiming
a new run or allocating its Runner. If a recovery hold starts during preparation,
Paperclip also blocks the new offer before it reaches the waiting Grok conversation,
even when that conversation requested the work and needs no webhook.
Already-admitted session reconciliation
keeps its recorded authority; it does not gain permission to start new work.
A configured AI connection pool selects its own provider. Its native tasks use
the pool's normal admission checks and do not require an unused Grok connection.

**Stop Paperclip work** immediately revokes the session's Paperclip authority and
stops future dispatch. Remote Grok execution may continue. Open the Grok Bot app
to inspect it. Paperclip shows reported activity, not a complete remote transcript
or computer recording.

The admitted Grok execution contract has no access to the Runner's workspace files. Its managed Runner still keeps durable recovery state, but stopping that session does not require workspace file repair. Inspect the Bot in Grok, clear the connection's recovery hold in the agent's Runtime settings, and verify the routine again before assigning new work. This records inspection without asserting global Grok termination.

Historical stopped Grok runs can have an incorrect workspace-file hold from an
earlier release. Runtime shows Recovery needed for these runs even when the
routine is healthy. After inspecting Grok, use Clear recovery hold and verify
the connection again. Paperclip retires the false file obligation only when the
original admission denied workspace access, the assignment is fenced, the
coordinator has settled, and the exact managed Runner leases have stop receipts.
Connection readiness is invalidated before task inspection, so a partial failure
cannot retain an old verified connection while removing a task hold.
The inspection preserves the old result, action uncertainty, and no-replay hold.
Send a new task message to request fresh work. Inspection does not certify global
Grok termination or delete any previously retained allocation. Such allocations
still use the existing environment cleanup controls.
