# OpenAI Dot with Paperclip Runner

OpenAI Dot is an experimental provider of `paperclip_runner`. A dedicated
agent OAuth connection and MCP Events wake an existing Dot. The Rust Runner
owns the assignment lifecycle and durable tool receipts. Dot uses Paperclip's
existing agent permissions and task tools, including document writes and
completion feedback.

Dot supports a self-hosted instance with a local Runner controller and a stable
public HTTPS origin, or a Cloud instance with a managed sandbox Runner and the
tenant Dot ingress. The feature is off by default. Cloud requires the native
Runner setting in addition to Dot. See the [personal-agent playbook](PERSONAL-AGENT-PLAYBOOK.md)
for request routing and qualification across providers.

## Enable and pair

1. Configure `PAPERCLIP_PUBLIC_URL` to the instance's stable HTTPS origin and
   enable **OpenAI Dot** in **Instance settings → Experimental**. The instance must use authenticated
   sign-in. These settings are saved and take effect without a restart; the old
   `PAPERCLIP_ENABLE_OPENAI_DOT` environment flag no longer enables the provider.
2. In **Add agent**, choose the standalone **OpenAI Dot** option.
   Acknowledge that its provider billing is external and unmetered, then save it.
   Approve the agent if company policy requires it. Dot uses the shared Runner
   internally; its own experimental toggle does not require enabling the general
   **Paperclip Runner** option and does not enable other Runner providers.
3. Follow the plugin steps in the Dot invitation. Dot usually cannot add a
   private plugin to ChatGPT, so a person does this part:
   - In ChatGPT’s **Plugins**, choose **Add → Add custom MCP server**. Name the
     plugin and paste the server URL from the invitation. Keep the other
     settings, accept the custom server warning, and create the plugin. ChatGPT
     selects OAuth with a Client ID Metadata Document by default.
   - Connect the plugin. Use **Copy pairing code** for the Paperclip page that
     opens. Entering a valid code first shows the exact company, agent,
     permissions, and ongoing revocable access duration; previewing consumes no
     code and creates no grant. Choose **Allow agent connection**. No operator
     sign-in is needed in that browser. The personal `/mcp/paperclip` connection
     cannot execute as Dot.
   - Return to the invitation and choose **Copy setup message**. Send it to Dot
     with the connected plugin attached. This one message verifies task updates,
     requests the initial avatar import, and provides instructions for future
     chat requests.

   If the clipboard is unavailable, select the visible code or message and copy
   it yourself. If your Dot can add private plugins, expand **Ask Dot to add the
   plugin instead** for a full setup prompt that includes the one-use code. Dot
   uses that code only on Paperclip’s authorization page.
   In **Harness / Runtime**, choose **Pair Dot** and expand **Set up the
   plugin manually** for the same **Copy pairing code** action. Paperclip
   checks the current operator, server, pairing and expiry before copying
   either the code or the full setup prompt. Reloading clears the code from
   the page. If you no longer have a valid code, choose **Create a new
   prompt** to replace it and reuse the same plugin.
   If you are finishing from Runtime, use **Copy verification prompt** if Dot
   still needs to confirm task updates. This action verifies event delivery and preserves the existing chat
   instructions and avatar. Only the signed-in person who paired this Dot can
   copy these prompts. Other operators can see the connection status and ask
   that person to finish verification. If Paperclip
   reports that authorization is no longer valid, open this agent’s
   **Harness / Runtime** settings. Choose **Revoke connection**, then **Pair Dot**
   to authorize a new connection before retrying any expired test event.
4. The OAuth code approval pairs Dot atomically. Attach the connected plugin
   to the Dot conversation if ChatGPT has not exposed its action tools. Dot calls
   `paperclip_dot_inbox` to verify access, then subscribes to
   `paperclip.dot.mailbox_updated` with the setup company and inbox binding IDs.
   Its callback must pass the signed webhook verification. The prompt stays
   only in page memory. The invitation that created the prompt renews it when
   its code expires and the same pairing is still pending. Reopening the invite
   keeps the pending code valid until it expires or you choose **Create a new
   prompt**. This action replaces the old code. It is also available in
   **Harness / Runtime**. If a new code already looks expired, check your device’s
   date and time before replacing it. Reuse any plugin already added for that
   agent in ChatGPT.
5. Paperclip sends a test event automatically. Dot drains `paperclip_dot_inbox`
   and confirms the readiness challenge. If it times out, choose **Retry test
   event** in the invitation or **Test event delivery** in **Harness / Runtime**.
6. Assign a task to the agent. Normal scheduling, checkout, company access,
   budgets and approval rules still determine admission.

If the default computer cannot run Dot, an invitation uses the active managed
Runner sandbox when one is available. This choice applies to the invited agent.

The setup message gives Dot standing instructions to
reply to your routine text requests in the same Paperclip chat and to check task
status, assignees, or comment counts there when asked, using its current read
access. When the pairing operator sends a text-only message directly in their
Paperclip chat with Dot, the assignment's `directChatReply` field verifies the
sender and reply destination. Dot can still ask for approval in ChatGPT for a
specific task lookup. Review that request in the connected Dot conversation.
If setup only covered routine replies, the person who paired Dot can open
**Harness / Runtime → Task lookups in chat** while the connection is ready
and idle. Choose **Copy chat instructions**, review the text and paste it into
the existing Dot conversation in ChatGPT. Dot checks that the instructions
match the current pairing. They apply to future requests and contain no
pairing code. Review any approval request in ChatGPT before sending the next
question in Paperclip.

Only the operator's one-use pairing code is displayed. OAuth tokens and callback
signing secrets stay on the server and never enter the Runner descriptor,
task prompt or saved adapter config. Pairing codes expire after 15 minutes.
Once paired, the connection has no Paperclip inactivity expiry, including existing
valid connections upgraded by migration `0319_heavy_captain_midlands.sql`. Access tokens
still last 15 minutes and are renewed with rotating, non-expiring refresh tokens;
revocation, replay detection, and current company/agent permissions still apply.
This does not control any independent OpenAI-side connection policy.

In **Invite an external agent → Dot**, the prompt preview closes automatically
as soon as Paperclip observes the connection. The footer shows **Connecting…**
while Dot subscribes, then **Confirming connection…** during the event check.
After the round trip succeeds, **Message Dot** opens the chat with your new
agent and **Done** closes the invitation dialog.

The dedicated connection uses the merged MCP gateway's PKCE browser and device
flows, including verified client metadata documents and organization hints.
Its issuer is `<origin>/mcp/runner/oauth`; the personal issuer remains `<origin>`.
The shared consent page identifies Dot agent access. A code issued by an
operator preapproves only its selected company and agent; redemption rechecks
current operator membership, agent availability, all experimental prerequisites,
expiry, revocation, and the authorization request’s organization hint. Redemption
consumes the code and attaches the grant atomically; it creates no board session.
Manual browser and device consent still require an operator role. Device codes and browser requests stay bound to their original resource
and organization. The gateway's Connections invitations remain personal
assistant invitations; use the agent's Dot connection panel for Runner pairing.

Database migration `0317_messy_famine.sql` adds only Dot tables and extensions
after the merged gateway migrations. It is safe to reapply. The earlier
prototype migration number is retired; published master migrations are intact.

Company package imports use the same independent Dot option. An unpaired imported
Dot can be saved after the external billing acknowledgement; pair it before
assigning work. The dev launcher also prepares the shared Runner binary when
Dot is enabled, even when the general Runner option is off.

## Pick up a delayed Paperclip chat

If your Paperclip chat is still waiting for Dot after 30 seconds, open your
Dot conversation in [ChatGPT](https://chatgpt.com/) first. Dot may have asked
for approval to read a task or document. A verified connection confirms event
delivery. Dot can still require a separate decision for the requested read.
Check the task, action and destination against the current request. If you
approve it, wait for the reply in Paperclip. If the assignment expired or you
stopped it, leave the old approval request unanswered.

If there is no pending decision and the offer is still active, the pairing
operator can choose **Copy Dot pickup prompt**.
Paste it into the Dot conversation that already has your Paperclip connection.
Dot checks that connection, drains the mailbox and explicitly accepts only the
matching live offer. The original chat gets the reply. You can still use
**Stop** in Paperclip.

Paperclip checks the current offer when you open or copy the prompt. If that
check fails temporarily, choose **Retry**. Copying puts the prompt on your
clipboard and keeps the same run and event delivery. Once Dot is working, the
pickup action disappears. Pausing or stopping that run also closes the
pickup prompt and cancels a copy that is still checking the offer. Once
you see the reply, the pickup and approval hints disappear even if the
run status is still updating. If the reply is delayed, check your Dot conversation
in ChatGPT for any approval request. Use **Stop** in Paperclip to end the run.
Discard a copied pickup prompt after its offer was accepted, expired, or
changed. **Test event delivery** in Runtime checks the connection.

## Troubleshoot plugin OAuth discovery

Use the exact server URL `<origin>/mcp/runner` with OAuth authentication. The
resource metadata lives at `/.well-known/oauth-protected-resource/mcp/runner`;
its authorization server is `<origin>/mcp/runner/oauth`, with discovery at
`/.well-known/oauth-authorization-server/mcp/runner/oauth`. Both metadata URLs
must return JSON without a login or redirect. An unauthenticated MCP request
returns `401` with a `WWW-Authenticate` header pointing to the resource metadata.
The server advertises both CIMD and Dynamic Client Registration; use CIMD when
ChatGPT discovers it. A manually entered client secret is not required.
ChatGPT’s CIMD prefers `private_key_jwt` but explicitly lists `none` among its
supported methods. Paperclip selects the public PKCE method it advertises and
rejects clients whose published capabilities do not include that method.

The browser authorization page must also be reachable from Dot’s computer.
Discovery and browser reachability are separate checks: a temporary tunnel may
work for ChatGPT’s MCP service while Dot’s browser blocks its hostname. If the
same instance already has another trusted public HTTPS browser ingress, set
`PAPERCLIP_MCP_AUTHORIZATION_ORIGIN` to that origin and allow its hostname in the
instance configuration. The advertised authorization endpoint, consent pages,
and device verification pages use that origin. The MCP resource, issuer, token
endpoint and PKCE validation remain on `PAPERCLIP_PUBLIC_URL`. Consent mutations
accept only these explicitly configured origins; this does not allow arbitrary
return destinations or expose another instance.

If ChatGPT times out, compare its retry with the server access log. No incoming
MCP or discovery request means that attempt did not reach Paperclip; entering
OAuth URLs manually does not repair that connection. Verify public reachability
from outside the tailnet: MagicDNS on the host can route a Tailscale URL directly
to the private tailnet address even when the same URL uses Funnel externally.
Check the public ingress separately before concluding that public access works.
The plugin builder's timeout alone does not establish a blocked port or a
missing discovery document. See [OpenAI's authentication guidance](https://developers.openai.com/plugins/build/auth).

## Assignment protocol

Each Dot event worker can send callbacks for two different bindings at once.
The worker keeps one callback in flight per binding, even if the binding has
multiple subscriptions. A slow receiver can still delay other work when both
slots are busy. The worker waits for active deliveries on shutdown and checks
the durable queue again on startup.

Events contain mailbox references. A successful webhook only records delivery.
Before sending or retrying a callback for an assignment or follow-up, Paperclip
checks that the run still owns the visible task and has not stopped. It also
filters follow-ups already consumed by the current run. Authority revocation
notices still use the verified connection so Dot can observe a Stop.
Each callback starts a turn in Dot, and Dot handles one turn at a time. A
receipt callback therefore waits five seconds and is skipped once its assignment
has settled, so a finished chat reply does not delay the next message. The
receipt stays readable in the mailbox.
Pickup normally takes up to about 80 seconds, because ChatGPT can hold an event
before it starts Dot. While a chat waits for pickup, Paperclip therefore shows
the approval hint and the pickup prompt only after 90 seconds. The hint for
accepted work still appears after 60 seconds.
Only `paperclip_dot_tool` has the open-world hint, because it can call connected
apps. The other Dot tools stay inside the private Paperclip company.
If an assignment still needs acceptance 45 seconds after delivery, Paperclip
can send one reminder with a fresh mailbox cursor for the same assignment.
If an acceptance is pending or its outcome is unknown, Paperclip waits and
checks again every ten seconds until the offer or subscription expires.
It also checks before sending or retrying a queued reminder. If Runner
rejects the acceptance, a current offer can still receive its reminder.
On each event for a new offer, Dot first calls `paperclip_dot_inbox` with `after`
set to the event's `mailboxItemId` minus 1. It does not need a saved cursor for a new offer,
because the inbox always returns the current offer. While accepted work is open,
Dot saves its cursor and drains from it instead. A later event can then recover
a correction whose own callback failed. Setup gives these steps to
the Dot listener, so that Dot does no other work before pickup. Process the mailbox
references in order, including corrections and fences. Continue with
`nextCursor` while a page contains 50 items and the cursor advances.

Check `pendingOffer` on the final page, even when `items` is empty. This
reference identifies an offer that still needs acceptance. If a controller
handoff interrupted pickup, call the inbox again after recovery.
The same assignment can reappear without a new event or a cursor change.
If the Dot inbox schema advertises `includeAssignment`, pass
`includeAssignment: true` when picking up a chat. An eligible offer includes
`pendingOffer.assignment` on the final page. If the same schema advertises
`assignmentView: "compact_direct_chat"`, pass that option too. An eligible offer
returns `offerView: "compact_direct_chat"` and a shorter version of the standard
chat guide. It retains the exact current message, history, agent and company
instructions, tools, and completion contract. The Runner can mask a credential
example in the prompt, such as the sample header in a connector guide. The
shorter view keeps that masked text. If Paperclip cannot verify the admitted
model and match the guide block, it returns the usual assignment view. A request with only `includeAssignment: true` still receives the same
authorized projection as `paperclip_dot_read`. After processing the mailbox
fences, check that its ID and revision match `pendingOffer` and its status is
`offered`.
If a live `pendingOffer` has no `assignment`, call `paperclip_dot_read` with the
offer's `assignmentId` to check the current revision and status.
If still offered, explicitly accept before `acceptByUnixMs`. Use
`paperclip_dot_accept` unless the short reply option below applies.
Reuse the same request ID for retries. Check a pending
acceptance with `paperclip_dot_operation_status` before executing tools.
On the same controller, overlapping retries of one operation wait for its
receipt without sending the command again. Background recovery can still
resend a pending command with its original ID, including after a reconnect.
During a server handoff, the server receiving a new command can notify
the controller on another server after the reservation commits. A missed
notification leaves the command available for periodic recovery. The
client can still receive a pending receipt and should reuse its request ID.
Neither a delivered webhook nor an inbox read starts work.

For a low-risk direct text message from the pairing operator, the offered
assignment places the request origin, `directChatReply` and reply instructions
before the message and tool catalog. This identifies
the verified sender and the same chat as the reply destination. It does
not grant access to other tasks or replace required approvals.
`currentMessage`, when present, is the
exact message already present in the prepared assignment text. For an
eligible offer with that exact message, Dot gets the complete prepared
context, including history and instructions, with a smaller initial tool
catalog. The offer lists `search_tasks`, `get_task`,
`list_task_documents`, and `read_task_document` first when available,
followed by read tools for context, history, identity, instructions, and
saved results. Without a verified exact message, the offer keeps its full
available catalog.
Both initial views support those same reads after acceptance. For other actions
from the shorter view, read the full assignment once after acceptance. Use the
same assignment ID and keep required approvals, corrections and Stop in effect.
If a task read returns only an assignee ID, use an authorized name lookup from
the full assignment before replying. Use the name shown in Paperclip and link
the task or agent profile as appropriate.
After explicit acceptance, pass a supplied exact task identifier such as
`ACME-42` directly to `get_task` without searching when the offered schema
accepts it. For `read_task_document`, do the same when the schema accepts the
identifier and the document key is known. Both tools also accept UUIDs and
enforce task permissions. Use `search_tasks` to find an unknown identifier or
resolve a missing UUID for a lookup that requires one. To resolve a UUID from
an exact identifier, use only the matching task's `id`. If the document key is
unclear, use `list_task_documents` with the task UUID first.
For an operation in `deferredToolIds`,
call `paperclip_dot_read` once after acceptance with the same `assignmentId`
to get the full catalog. This includes approvals, skills, progress,
human input, and separate report or block tools for clients that use the
two-call completion path. The read preserves the original permissions.

Dot invokes catalogued tools through `paperclip_dot_tool`. Every operation uses
a UUID request ID. A pending response is reconciled with
`paperclip_dot_operation_status` or retried with **the same ID and arguments**.
If the status is `reserved` or `admitted`, the operation is still pending.
Wait briefly and repeat only the status check with the same `assignmentId`
and `requestId`. The outer MCP outcome describes the call.
Changing arguments under the same ID is rejected. An unknown write must never
be retried under a new ID. Idle intake returns its assignment when available.
If admission is still pending, retry `paperclip_dot_request_turn` with the same
ID and exact prompt to inspect the same intake; no second task or human nudge
is required. Events also notify work queued behind another active assignment.

Follow `completionInstructions` for the current assignment from
`pendingOffer.assignment` or the standalone `paperclip_dot_read` response.
If both the compact operator offer and the client list
`paperclip_dot_accept_and_reply`, Dot can use it to accept a fresh offer
and send a self-contained text answer of up to 8 KiB. Use separate
acceptance for a lookup, approval, file, evidence, follow-up work or
any other action. Existing permission and approval requirements apply.

Pass the assignment ID, the completed `paperclip_finish` report for
the exact completion contract, a stable `reportRequestId` and a distinct
finish `requestId`. Paperclip binds acceptance to that exact proposal.
Runner records acceptance, the report and finish separately. These phases
share a 12-second receipt wait budget. If the server handling the request
has no local controller, it waits up to 2.5 seconds per phase within this
budget. This gives the owning server time to recover a missed notification.
After a lost response, repeat the same call with identical arguments.
If the original finishes during the retry, Paperclip checks the pairing
and returns the saved result only for the same request IDs and report.
For a pending phase, check the returned request ID with
`paperclip_dot_operation_status`. After acceptance or report success,
repeat the identical call. A successful finish ends the turn. If the
response says `feedback_required`, the assignment is already accepted.
Use `paperclip_dot_finish` with the original IDs, revised report and
feedback receipts as described below.

For an eligible short text reply in the pairing operator's Paperclip chat,
Dot can call `paperclip_dot_finish` once after explicit acceptance if the
tool schema supports `report`. Pass the
`paperclip_finish` name and arguments as `report`, a stable `reportRequestId`,
and a distinct stable finish `requestId`. Paperclip validates the report and
passes its canonical result to Runner to finish the turn. The report and
finish share the same 12-second wait budget. The 2.5-second limit per
phase applies when the server has no local controller. If a retry overlaps
completion, the same pairing, request IDs and report recover the saved result.
Use this path for simple replies that require no evidence, files, verification,
or continuation.

If the report is pending, read its receipt using `reportRequestId`, then retry
the same finish call with the same IDs and arguments. If the finish is pending,
read its receipt using the finish `requestId`. When Paperclip returns
`feedback_required` before recording the report, incorporate the exact
corrections and retry both IDs with the revised report and feedback receipts.
If a correction arrives after the report, Paperclip withholds the stale reply
and preserves the correction for the next turn.

For other work, or when the client only supports the existing `result` form,
call `paperclip_finish` or `paperclip_block` through the tool bridge and pass
the exact accepted report as `result` to `paperclip_dot_finish`.
Paperclip's ordinary result and status finalizers decide the task disposition.
Dot can discover its assigned tasks and request normal admission with
`paperclip_dot_tasks` and `paperclip_dot_request_work`.

The completion tool returns its canonical accepted report. The final turn can
repeat either that canonical report or the exact original accepted arguments;
the Runner persists and emits the canonical report. Changed reports are rejected.
Work requests use a durable admission receipt keyed by binding, generation and
request ID. Retries read that receipt, even after a task finishes, and cannot
enqueue another run or move the same request to another task. A Dot runs one
assignment at a time; competing tasks stay queued regardless of the agent's
configured concurrency. During setup the connection panel continues checking
for a verified event subscription without requiring a manual refresh.
Mailbox writers and cursor reads serialize through the binding row so a cursor
cannot skip a tool result whose transaction commits later. A paused Dot can
receive fence notices and acknowledge them, but cannot read tasks or execute
tools; those narrow inbox reads leave its task cursor unchanged.

For an accepted assignment, Paperclip records each new task comment once in the
durable mailbox and defers its wake on the existing run. Dot reads it through
`get_task_history` and incorporates it at a safe point before completing.
Only a successful history result with the exact comment ID consumes the wake.
If the assignment finishes first, unread comments remain queued for the next
turn, including after controller recovery. Fresh-session requests, interactions,
and task admission while idle follow their usual wake policy.

## Limits and recovery

- One active assignment per binding. Acceptance expires after 10 minutes;
  execution authority starts with a two-hour lease. Accepted, still-authorized assignments can renew with `paperclip_dot_renew` for up to two hours ahead, within a 24-hour total bound. Fifteen minutes without useful
  activity is shown in the connection panel as requiring attention.
- No mounted workspace, selectable model, native Dot thread identifier,
  provider usage or provider cost. Text deliverables use Paperclip documents.
  Assigned skills are read from verified pinned bundles; app tools use the assigned MCP gateway. The optional workspace bridge provides files, sandboxed commands, and verified downloadable artifacts without mounting files into OpenAI. Workspace calls serialize within the local controller, including hash checks and writes, so overlapping edits cannot both commit against the same observed hash. Definite file/skill read failures return bounded error receipts rather than leaving tool calls pending. Commands require Linux bubblewrap with a private PID namespace; there is no unrestricted fallback. macOS file tools remain available, but commands are disabled because sandbox-exec cannot contain detached descendants. Networking and injected credentials are excluded from commands; use assigned app tools for services.
- Cancel, pause, reassignment and revocation fence Paperclip authority. They do
  not confirm that Dot stopped all external activity. A fence acknowledgement
  records receipt only.
- If the task or Inbox warns that an assignment expired after Dot accepted
  it, check your Dot conversation in ChatGPT before choosing **Retry**.
  Paperclip revoked the assignment’s access. Dot may still be working in
  other apps, and retrying could repeat an action.
- Controller recovery restores the same bridge and assignment. A missing or
  invalid advertised checkpoint requires reconciliation. Automatic bounded
  retries do not create replacement Dot assignments. A tool effect still in
  flight when its controller detaches stays pending if its exact outcome was
  not durably recorded; recovery does not execute that write again.
- Keep the public origin stable. Subscriptions expire and must be renewed;
  reconnection drains current mailbox references rather than claiming event
replay. Disabling new Dot work does not grant old assignments new authority.

Resubscribing verifies the Dot callback again and publishes a fresh mailbox
reference for its existing outstanding assignment. It does not create another
assignment or replay tool effects. OAuth revocation and refresh-token replay
also revoke the matching binding, fence its assignments, and cancel waiting
Paperclip runs. Disconnecting Dot removes the matching event subscriptions and
their delivery records. The event worker also removes subscriptions left by
earlier disconnects during full reconciliation. Revoking an old grant cannot
revoke a replacement binding.

ChatGPT manages its own scheduled tasks. After **Revoke connection**, use
**ChatGPT cleanup** in the agent’s **Runtime** settings. In the ChatGPT account
used for the disconnected pairing, go to **Settings → Notifications → Manage
tasks**. If present, pause the mailbox listener and renewal tasks for that
pairing. Check the task name and details before pausing, especially after
re-pairing. These tasks can stay active even after the private plugin is
disconnected. Setup and verification prompts ask Dot to reuse the exact
pairing’s listener and renewal tasks and avoid scheduled inbox polling.

Reopening an agent form restores the binding reference from the server so a
previously completed pairing remains visible. Completing pairing also saves the exact binding reference and a configuration revision atomically; revocation clears only that matching reference. A separate form save is unnecessary.

## Checking pickup in traces

With tracing enabled, a completed, authenticated `paperclip_dot_inbox` call
records pickup details on its existing `mcp.agent.call` span.
`paperclip.mcp.include_assignment` is true only when the client requested
`includeAssignment: true`. False includes clients with an older tool schema
that omit the option. `paperclip.mcp.inbox_offer` describes the returned
`pendingOffer` even on an empty page. It is `none` for no offer, `reference`
for a reference alone, or `inline` for a reference with an assignment.

For an authorized offer, `paperclip.mcp.inbox_assignment_view` can report the
view the client requested and what Paperclip returned.

- `ordinary` when the client requested inline without the compact view.
- `compact` when the client requested both inline and the compact view, and
  Paperclip returned the compact view.
- `compact_fallback` when the client requested both options and Paperclip
  returned the ordinary inline assignment.
- `compact_reference` when the client requested both options and Paperclip
  returned only an assignment reference.

The view field is absent when there is no offer or the client did not request
the compact view and received only a reference.

An inline response shows what Paperclip returned. It cannot confirm the
client used it. On a successful `paperclip_dot_read`, check
`paperclip.mcp.read_status` for `offered` or `accepted`. An accepted read can
retrieve the deferred tool catalog even after an inline offer. These fields
exclude assignment IDs, mailbox contents and message text.

## Verification evidence

`server/src/__tests__/dot-runner.test.ts` uses an isolated PostgreSQL database,
real Rust Runner, dedicated PKCE OAuth, a signed synthetic callback, normal
semantic authority, a document write and the ordinary status finalizer. It
checks duplicate writes, changed-argument rejection, membership loss and
revocation. Runner tests cover bridge reattachment, missing checkpoints,
closed launch fields, expiry and late effect receipts after fencing.

The earlier real-Dot account experiment proved OAuth and signed wake/report
transport through the reference harness; see `dot-runner-prototype.md`. That
proof does not qualify this new dedicated endpoint against a real account.
The dedicated adapter was subsequently qualified against a real Dot account
on 2026-10-07, as recorded below.
On 2026-10-06, a hands-on browser test used a fresh authenticated instance with
synthetic account, company, and agent data through its public HTTPS origin.
It verified the experimental prerequisites, saved toggle behavior, Dot harness,
dedicated MCP URL, one-use pairing instructions, and revocation. The instance
was created with `worktree init --empty`, so it copied no private instance data
or signing keys. At that point, real Dot pairing, event delivery, and task
completion had not yet been qualified.

On 2026-10-07, the real Dot account completed the dedicated endpoint acceptance
in that empty synthetic test-drive. Dot created the private ChatGPT plugin and
reviewed the exact agent grant. The human approved the connection in Codex;
Codex submitted that actual consent through the existing plugin Connect flow.
Dot could not verify an agent relay of human approval, so this did not rely on
impersonating the human or overriding Dot's policy. Codex attached the connected
app to the Dot conversation when its tools were not initially exposed. No
human operated Dot's computer. Dot verified its inbox and enabled its signed
MCP Events subscription. A Paperclip readiness challenge woke Dot without a
manual chat message and was confirmed successfully.

The first task exposed a missing Dot descriptor in ordinary heartbeat admission.
Admission now inspects the dedicated bridge's actual capabilities without
starting a broker or provider process; it does not route Dot through the
Codex-compatible JSON-RPC facade. A normal UI retry then completed **DOT-1**:
mailbox item 2 woke Dot, which accepted the assignment, used the projected tool
catalog to write and read back `dot-runner-acceptance`, and submitted accepted
structured completion. The document contains the exact synthetic nonce and
has one revision authored by the Dot agent. The ordinary native finalizer
committed **Done**, with a succeeded run, exit code 0, no remaining work, and
no verification caveats. Provider usage and cost remained null.

The expanded catalog was also exercised by the real Dot. It created a task
assigned to the verified human owner, read a pinned skill, wrote an attributed
cross-task comment and task document, ran a sandboxed command in the earlier macOS prototype, incorporated a
follow-up comment, renewed its lease, and registered a downloadable report.
The report's downloaded bytes and SHA-256 matched its receipt. An initially
missing fixture exposed a read exception that left the operation pending and
prevented turn closure. The test operator cancelled that run; Dot acknowledged
its fence without repeating its work.

After the fix, Dot initiated a new intake with `paperclip_dot_request_turn`,
created **hello from idle** for the human owner, observed a terminal
`runner_bridge_file_not_found` error, and continued successfully. It wrote,
read, executed, and registered the 20-byte `idle-runner-verified` proof. Its
ordinary run succeeded with exit code 0 and the finalizer committed **Done**.
The offer needed a direct inbox check because no automation wake was observed
in that conversation. Intake now returns an available assignment and instructs
same-request polling while admission is pending. The earlier event-only
readiness and assignment proof remains valid; webhook delivery alone never
establishes that the external Dot has started work.

Assigned MCP gateway relay is exercised through real Rust and authenticated
Runner authority with a synthetic gateway. No live third-party app account
call is claimed. Inbound task file contents are available through an explicit attachment-reading grant; the server does not automatically stage or send files.

Inspect these persisted synthetic acceptance records in the test-drive:

- Task: `a3ecdff5-41b0-400a-8146-51317c0b864e` (DOT-1).
- Run: `9a44feeb-2779-4217-8210-092852019511`.
- Assignment: `fbee1530-5a20-41d0-8f8f-226ef45f8a58`.
- Document: `3f094689-6346-4a9c-8138-7c08df5da6b1`, revision
  `033be018-f6f6-4b6b-a10f-e892627e12e3`.

After the admission fix, 34 Runner/driver tests and 13 real Rust/broker integration
tests passed. Full workspace typecheck and build passed. The earlier full
repository test attempt remains incomplete after unrelated failures and a
workspace snapshot stress timeout. This live qualification covers the current
local-controller endpoint; it does not establish a green full suite, hosted
broker qualification, or a permanent public ingress. The temporary tunnel must
be replaced with a stable origin for continued use.

The current integration includes master through `a6306ba60`, including the
assistant configuration and tool expansion in #15380. Dot still uses its own
agent resource and cannot receive personal configuration permission. Full
workspace typecheck and build, UI token gates, and 198 focused tests passed
after this merge. The empty-worktree tests and clone-migration regression also
passed. These checks do not replace the full repository CI and review gates.

Local verification on 2026-10-03:

| Check | Result |
| --- | --- |
| `pnpm -r typecheck`, `pnpm build`, UI token gates | Passed |
| Rust workspace library tests | 312 passed |
| PRP schema tests and CI shard selection tests | 13 and 24 passed |
| Control-plane and Dot driver regression tests | 97 passed, including late callback retirement |
| Real Rust / PostgreSQL Dot integration | 2 passed |
| Agent configuration route tests | 36 passed, including unpaired create and conversion |
| Stable shared package lane | 837 passed |
| Adapter utilities and Codex adapter source tests | 1,883 passed, 12 skipped |
| Root `pnpm test:run` attempt | Server group: 744 files passed, 2 failed, 4 skipped; 14,997 tests passed. Wrapper stopped at that failed group. |

The root run's failures were a Calendar socket reset and a Git scan load
assertion (497 of 498 expected joined requests). Both failing cases passed in
isolation. A subsequent stable database lane passed 126 tests but failed one
embedded PostgreSQL startup; that test also passed in isolation. These results
do not establish a completely green repository suite or release readiness.

Gateway integration on 2026-10-06 merged master through `c365a16e3`, including
the released browser/device consent and assistant invitations (#14846 and
#14933). Initial integration verification passed full workspace typecheck and
build, token gates, 125 gateway/consent/admission tests, five Dot integration
tests, 20 consent/Connections UI tests, 318 Rust library tests, 123 Runner/Dot
recovery tests and 13 PRP schema tests.

The local root `pnpm test:run` was stopped after 2 hours 47 minutes when review
fixes made it stale; it did not complete and is not a passing result. Fresh
PR CI verifies the final branch. The review fixes cover reconnect wakeups,
OAuth disconnect and refresh replay, binding-reference restoration, board-only
OpenAPI coverage and prior protocol-version assumptions. Current results and
remaining qualification are tracked in [PR #15402](https://github.com/paperclipai/paperclip/pull/15402).

After those fixes, full workspace typecheck and token gates passed again.
Focused verification passed 89 gateway, Dot, OpenAPI, connection-instruction
and pairing UI tests, 40 protocol/runtime compatibility tests, and the real
Runner protocol-upgrade/replacement test.

PR CI exposed a clean-shutdown race: Rust could exit after the durable shutdown
receipt was acknowledged but before the Dot SDK's next poll. The adapter now
recognizes that confirmed clean exit and still requires reconciliation after
an unexpected exit. A real Rust regression reproduces the failing order and
passes with the fix. Four driver tests and 11 integration/pairing tests passed,
including a failed connection refresh after successful revocation. Revocation
clears the cached binding before refetch so that failure cannot restore it.

Visual review uses the production `DotRunnerConnection` component in the
`Assistant connections/Dot Runner` Storybook stories. Pairing, event-test
waiting and revocation were exercised in the browser with synthetic API
responses. These screenshots show preview data, not a qualified Dot account:

![Synthetic pairing preview](screenshots/openai-dot-runner/pairing.jpg)

![Synthetic connected preview](screenshots/openai-dot-runner/connected.jpg)


## Using Paperclip from a Dot conversation

Call `paperclip_dot_capabilities` to discover the bound agent, responsible person, direct tools and active assignment. A paired Dot with a verified event subscription can use these tools from its own conversation.

| User request | Tool |
| --- | --- |
| List this Dot’s open assigned tasks | `paperclip_dot_tasks` |
| Find a task by title or text | `paperclip_dot_search_tasks` |
| Read the assignee, status, recent comments or document keys | `paperclip_dot_get_task` |
| Verify which files are attached to a task | `paperclip_dot_get_task` with `includeAttachments: true` |
| Read a task document’s current revision | `paperclip_dot_read_document` |
| Find a company agent, person or project | `paperclip_dot_list_agents`, `paperclip_dot_list_people`, `paperclip_dot_list_projects` |
| Create a task, add a comment or edit a task | `paperclip_dot_create_task`, `paperclip_dot_comment_task`, `paperclip_dot_update_task` |

Direct reads leave task and run counts unchanged. Direct changes act as the paired Dot under its own permissions and the current access of the person who paired it. An assignment or comment can schedule work through the ordinary rules. Paperclip checks current checkout ownership and pending approvals before applying a direct edit, including edits to task metadata. Use one stable request ID and identical arguments on retries. Reconcile an unknown result in Paperclip. New direct writes wait for managed work to finish. Independent reads can proceed during ordinary work when the current assignment also exposes the operation. Private chats and tasks outside the connection's authority remain unavailable.

The optional attachment list contains metadata for up to 10 saved files. An
available empty list means there are no attachments. If the list is unavailable
or truncated, tell the user that only part or none of the list could be verified.

For delegated work on an existing assignment, call `paperclip_dot_request_work`. For new work that Dot should carry out, call `paperclip_dot_request_turn` with a prompt and stable UUID. Paperclip creates one visible, Dot-authored intake task and admits it through the ordinary heartbeat and Runner path. Retries reuse its task and wake receipt. If a direct tool is unavailable or denies the request, surface that result to the user. Starting managed work does not supply authority to repeat a denied operation.

Both managed entry points use a stable UUID and the same arguments on retry.
A paused company or agent, a changed grant, budget limits, task permissions and
an existing assignment can affect admission.

Read and accept the assignment, then use its catalog through `paperclip_dot_tool`.
Use `get_identity` and paginated `list_people` to identify the owner. `create_task`
accepts either `assigneeActorId` for an agent or `assigneeUserId` for an active company
person. `reassign_task` also accepts a person and checks the previous owner and
status version before changing the assignment. Tasks assigned to people stay
in their task queue. For a question or approval
handoff, follow the current catalog's `request_human_input` guidance and resume
through Paperclip's ordinary admission when the response is available.

The shared catalog adds `get_task`, `comment_on_task`, `list_task_documents`, `read_task_document`, and `write_task_document` through the existing authenticated REST authority. Company boundaries, task visibility, mode restrictions, document revisions, locks and mutation receipts still apply. `call_api` remains the discovery-based route for other authorized control-plane actions.

`list_assigned_skills` and `read_assigned_skill` read the turn's exact pinned skill versions, with manifest and file digest checks. Assigned app tools are projected by the existing MCP gateway; its permission checks, approvals, receipts and revocations remain authoritative. Credentials are kept on Paperclip. Newly granted app tools arrive in a continuation with a new pinned catalog.

Enable **Workspace files and commands** on the agent to expose `workspace_list`, `workspace_read`, `workspace_write`, and `workspace_run`. The server binds these to the admitted execution workspace. File paths reject absolute paths, traversal and symlinks. Paperclip instance state under `.paperclip` is excluded from file tools, uploads, and sandbox commands. Linux commands mask existing instance directories and the workspace root instance directory with read-only empty mounts. The command protection scan fails closed above 4,096 directories. macOS supports file tools and publishing; `workspace_run` is neither advertised nor executable there because its file sandbox cannot contain detached descendants. New writes require an absent file; overwrites require its observed SHA-256. Commands have bounded output/time and an OS sandbox, use a workspace-local home, and do not inherit credentials. Linux commands run in a private PID namespace. Command completion, timeout, or live authority loss terminates its supervisor and all descendants, including children that start a new session. Register requested files with `register_deliverable` before finishing. Workspace mutation attempts are reserved durably before effects; an interrupted attempt returns an unknown outcome instead of replaying a possible effect. Inspect state before deciding another mutation.

Mailbox `follow_up` entries reference new comments on an assignment. For an eligible direct chat, the reply report checks for current corrections. A `feedback_required` response includes bounded text and receipts or the IDs to retrieve with `paperclip_dot_read_feedback`. Follow `nextCursor` until you receive the final receipt for a longer correction. Incorporate the exact corrections and retry the same report with their receipts in `feedbackReceipts`. A reference or a targeted read alone leaves the correction pending. If Paperclip cannot send an exact correction in this assignment, or if it arrives after the report is accepted, the queued wake preserves it for the next turn and Paperclip withholds the superseded reply. Other assignments use `get_task_history` to incorporate new comments at a safe boundary.

If a correction is saved before its chat wake is queued, the report or finish call can return `follow_up_pending`. Retry the same request after Paperclip queues the correction. A pending response leaves the correction unread.

`paperclip_dot_tasks` pages by the last task ID. Each assignment allows up to 4,000 broker operations. Lower domain-specific limits still apply. A fenced assignment's control acknowledgement remains available at that limit. `hire_agent` creates a distinct unpaired Paperclip Dot teammate. The operator pairs a separate OpenAI Dot.


## Tool inventory

Alongside the direct tools above, the top-level MCP catalog contains these transport, lifecycle, and profile tools:
`paperclip_dot_capabilities`, `paperclip_dot_request_turn`, `paperclip_dot_tasks`,
`paperclip_dot_request_work`, `paperclip_dot_pair`, `paperclip_dot_inbox`,
`paperclip_dot_read`, `paperclip_dot_accept`, `paperclip_dot_accept_and_reply`, `paperclip_dot_tool`,
`paperclip_dot_progress`, `paperclip_dot_finish`, `paperclip_dot_operation_status`,
`paperclip_dot_confirm_event`, `paperclip_dot_renew`, `paperclip_dot_control_ack`,
`paperclip_dot_set_avatar`, `paperclip_dot_read_feedback`.

After accepting work, use `paperclip_dot_tool` with a name from the assignment's
actual catalog. Availability depends on work mode, permissions, assigned apps,
and workspace/attachment bindings. Advertising a tool does not bypass its
server-side authorization.

| Area | Runner tools |
| --- | --- |
| Identity and people | `get_identity`, `list_people`, `list_agents`, `get_agent` |
| Task work | `get_task_context`, `get_task_history`, `search_tasks`, `get_task`, `report_progress`, `set_task_title`, `set_task_monitor`, `create_task`, `reassign_task`, `set_dependencies`, `comment_on_task` |
| Human input and approvals | `request_human_input`, `list_approvals`, `get_approval`, `get_approval_context` |
| Documents | `list_documents`, `read_document`, `list_document_revisions`, `write_document`, `list_task_documents`, `read_task_document`, `write_task_document` |
| Agent instructions | `read_agent_instructions`, `update_agent_instructions`, `get_agent_instruction_history`, `restore_agent_instructions` |
| Skills | `create_skill`, `update_skill`, `list_assigned_skills`, `read_assigned_skill` |
| Projects | `create_project`, `list_projects`, `list_project_repositories` |
| Apps and control-plane APIs | `connections_search`, `connection_request`, `search_api`, `call_api`, `hire_agent`; use direct app actions or find additional actions with `paperclip_search_assigned_tools` and pass `name`, `ref` and `arguments` to `paperclip_call_assigned_tool` |
| Workspace and output | `workspace_list`, `workspace_read`, `workspace_write`, `workspace_run`, `register_deliverable` |
| Task attachments | `list_task_attachments`, `read_task_attachment` when **Read task attachments** is enabled |
| Bound chat inputs | `list_chat_attachments`, `reuse_chat_attachment`; `read_chat_attachment` and `read_current_wake_comments` require verified server bindings |
| Feedback | `submit_complaint`, `submit_suggestion` |
| Completion | `paperclip_finish`, `paperclip_block`; a separate review run offers its limited read catalog and `resolve_review` |

Enable **Read task attachments** on the Dot agent to expose `list_task_attachments`
and `read_task_attachment` on new assignments. This setting is off by default,
requires operator consent, and sends file contents to OpenAI. It is independent
of **Workspace files and commands** and is never inherited by a hired teammate.
Reads are restricted to the current run's assigned task and company, recheck
live run/binding/setting authority before returning, verify byte size and
SHA-256, and return at most 12,000 bytes per page from files up to 16 MiB.
Each run keeps a verified in-memory copy bounded to 16 MiB and 20 files;
subsequent pages reuse those bytes and recheck file metadata and live access.
Closing the run clears the cache. Agent configuration routes reject attempts
to change the operator-owned attachment, workspace, and pairing flags.
Text pages preserve UTF-8 boundaries; binary files use base64. Pass the returned
SHA-256 on subsequent pages to detect changes. Missing, oversized or corrupt
files return terminal errors. Read audit entries contain metadata, never file
contents. Revocation blocks further reads, but cannot withdraw bytes already
sent to OpenAI. Files and filenames remain untrusted input. There is no public
attachment URL or Paperclip credential exposed to Dot. Generic `call_api`
attachment and workspace downloads cannot bypass these settings; use the scoped
read tools. Raw asset reads and uploads are limited to API captures and output
artifacts from the current run. API uploads from workspace paths require the
workspace grant and the same confined root as workspace tools.

### Dot's own tools and task scope

Dot should use its own available tools, apps, plugins, skills, and capabilities to complete each Paperclip assignment or message, then return the result to Paperclip. For example, Dot can use a Slack connection already available in ChatGPT even when Slack is absent from the Paperclip agent's assigned app catalog. The assignment catalog governs Paperclip calls through `paperclip_dot_tool`; it does not enumerate or disable Dot's native tools. Each tool retains its own permissions and approval requirements. Paperclip company, agent, task, and denial boundaries remain in force. Native tools cannot substitute another Paperclip identity or bypass a denied Paperclip operation.

Setup and qualification restrictions are local to their stated scope. Test prompts should say, for example, "For this qualification task only, send Paperclip operations through this test connection. After this test, use your normal available tools and connections for later requests." Avoid "use only this plugin" without naming the task and duration. Do not carry a completed test's restriction into later comments or messages. The copy prompts, external-agent onboarding document, Dot event and capability instructions, and Runner assignment instructions all make this distinction.

A plugin upgraded during a running Dot conversation can retain an old top-level
tool catalog. Refresh its tools in ChatGPT plugin settings and reattach it.
Inspect the real exposed actions before claiming new idle or lease actions
are available. The assignment catalog is read on each new assignment.

## Cloud direction and external-agent invitation UX

The [2026-10-08 cloud Runner and invitation decision](plans/2026-10-08-cloud-dot-runner-and-external-invitations.md) keeps remote agents on the new Runner infrastructure. In addition to shared assignment lifecycle handling, this preserves a sandbox boundary for future tools that may access Paperclip workspaces. The first cloud version gives Dot no Paperclip workspace file or command tools; Dot works on its own computer.

The entry is **New Agent → Invite an external agent → Dot / Hermes / Other**. Dot has short plugin steps, one setup message, and live connection checks, with readiness requiring a confirmed event round trip. The same components have Storybook journeys with fixture data. Cloud assignments use the selected managed sandbox Runner; idle MCP traffic does not allocate a sandbox. Hermes continues to use the existing external-agent invitation prompt.

Personal Dot chats with attachment and workspace access disabled use the managed
sandbox to run the bridge without transferring task files. Paperclip saves the
sandbox identity so it can verify the same Runner after a controller restart.

## Agent avatar

After pairing, Dot can call `paperclip_dot_set_avatar` without an active assignment or completed event test. It changes only the Paperclip agent bound to that live connection. It requires the Dot and Assistant connections experimental flags, an active operator membership, and a non-revoked grant and binding.

Input is `{ "imageBase64": "<raw base64 image bytes>" }`. PNG, JPEG and WebP are supported, up to 512 KiB and 16 megapixels; animations and SVG are rejected. Paperclip re-encodes the image as a metadata-free PNG at most 512 pixels on either side. Sending the same image again is safe and does not create another asset. Send `{ "imageBase64": null }` to restore the existing Paperclip character and palette.

The same capability is available to agents via `PUT /api/companies/:companyId/agents/:agentId/avatar` with the same body and normal agent bearer authentication. An agent can update only itself; board users need the same `agent_config:update` permission as other agent configuration changes. Task bridge and skill test credentials cannot change avatars. Returned `appearance.customAvatarAssetId` and `avatarUrl` propagate through existing agent views. The image is a company-scoped private asset served through authenticated `/api/assets/:assetId/content`, not a public image URL for third-party embeds. Previous assets remain available for configuration history. Company exports retain the preset character and palette and warn that uploaded avatar assets must be uploaded again after import; private asset IDs are never portable. Activity records contain asset metadata, never image bytes.

Dot setup requests a one-time import of the current Dot profile picture after readiness verification. The first successful readiness confirmation also returns the import instructions so Dot can act when it handles the test event in a separate turn. Dot uses the current image it can access through its own profile tools. When the image is unavailable, the connection stays ready with its current Paperclip avatar. Rechecking an established connection leaves avatar import out of the result.


### Invite from the agent picker

A new Dot remains in hire preparation until pairing and the event check finish.
Setup can issue its prompt during preparation and verification; the compatibility
status `paused` does not require an operator resume in these states. The live
checks continue until the binding and agent lifecycle are both ready. A manual
pause or pending hire approval still blocks setup.

Enable **OpenAI Dot**, then choose **New Agent → Invite an external agent → Dot**. Add the plugin in ChatGPT, then send Dot the setup message. Paperclip creates a scoped Runner agent and watches connection, event subscription, and a harmless event round trip. If your company requires hire approval, approve the agent before copying its pairing prompt. The test event is sent automatically after the callback is verified; Retry test event remains available if confirmation times out.

Event subscriptions last up to 24 hours. Runtime and an open invitation recheck the connection when the last active subscription is due to expire. If it expires, Dot stays paired but cannot start new work. When the agent is idle, the person who paired it can choose **Copy renewal prompt** in Runtime or the open invitation. Send the prompt in the Dot conversation that uses the existing private plugin. It checks the pairing before asking Dot to renew `paperclip.dot.mailbox_updated` with the existing callback and schedules. The connection status updates automatically after renewal. If the subscription expires or stops during Runner startup, Paperclip checks it again before creating a new offer. Renew task updates and retry the saved run. Work that was already offered keeps its existing pickup deadline.

Reopen setup in the same tab after a reload to finish the same invitation, even if Dot became ready while the page was closed. The tab remembers only the agent ID for the signed-in operator and company until **Done** or **Back**. Paperclip checks that the pairing code is current before copying it. An existing code stays valid until it expires, is used, or is replaced. If setup needs hire approval and its link is missing, use **Refresh approval** in the invitation. The browser keeps the prompt only in page memory. Use a prompt you already copied or choose **Create a new prompt** to replace it. The original window renews an expired code automatically when it still owns the pending prompt. A failed renewal offers a retry. If a newly issued code is already expired, check the device clock and choose **Create a new prompt** to try again. Hermes and Other continue to use the ordinary external-agent invitation flow.

Cloud instances require a managed sandbox environment and the current Runner artifact. Dot cannot fall back to a process on the control-plane host or to the legacy session backend. The control plane retains OAuth, signed events, mailbox state, and authorization. One sandbox owns an admitted assignment, including later messages and tool operations; completion and cancellation use the existing managed lease cleanup. Dot-initiated work creates a visible task and follows the same admission path.

Managed task environments can host the external Runner for Dot, Grok Bot, and Muse. The environment driver must advertise the harness, and the admitted task must report the external bridge capability for its installed Runner. Each bridge uses a per-turn sandbox with no workspace mounts or provider credentials. A controller restart must recover the exact task and Runner checkpoint before the broker resumes the assignment.

The first managed version does not expose Paperclip workspace tools, even when the Runner itself has a sandbox directory. Keep `dotWorkspaceAccess` off. Assigned app tools still execute through their existing control-plane gateway and scoped grants. The Runner receives no OpenAI credential.

The Cloud front door must forward the dedicated `/mcp/runner` protocol endpoints, OAuth discovery/authorization/token routes, and `/dot-connect/:requestId` pairing page without requiring a browser stack session. The page uses `/api/dot-mcp/requests/:requestId` for read and one-use pairing preview/approval. These aliases reject personal assistant request IDs. Regular `/mcp-connect` consent and assistant connection management retain normal sign-in. Deploy the corresponding Cloud ingress change with the tenant app; upgrading only the UI is insufficient.

Remote startup checks `externalProviderCapabilities` for `openai_dot_mcp`, verifies the artifact digest, and uses the existing authenticated Runner transport. Before dispatch, it also requires the sandbox process marker and Linux boot/start fingerprint; a connected transport alone is insufficient. A pre-Dot artifact is rejected before dispatch. Linux controllers use their packaged Linux artifact; a development controller on another platform must set `PAPERCLIP_RUNNER_REMOTE_BINARY_PATH` to a current binary built for the sandbox platform.

Recovery reads the checkpoint from the owning execution target and validates run/session/turn authority before retaining a controller copy. Missing state after dispatch fails closed for reconciliation. It never creates a replacement OpenAI Dot thread. See [the cloud Runner plan](plans/2026-10-08-cloud-dot-runner-and-external-invitations.md).

An active managed Dot bridge allows a five-minute controller reconnect gap. Recovery must still prove the same sandbox lease, Runner process generation, durable session, and assignment; it cannot substitute a new process or Dot conversation. A verified shutdown receipt is authoritative even when the remote process monitor has no exit code. Remote process birth comes from the sandbox, never a colliding PID on the controller.

### Managed qualification

`server/src/__tests__/dot-runner.test.ts` includes an opt-in private Daytona test using the actual Rust Runner and authenticated preview ingress. It covers signed readiness, no workspace catalog, assigned app tools, task-document writes, duplicate receipts, normal completion, and sandbox deletion. The ordinary suite also covers OAuth revocation, membership loss, budget and ownership fences, admission, and local Rust recovery.

To run the live test, install/build the bundled Daytona plugin dependencies, supply `DAYTONA_API_KEY`, set `PAPERCLIP_DOT_DAYTONA_LIVE=1`, and set `PAPERCLIP_DOT_DAYTONA_IMAGE` to an immutable image digest. Optionally set `PAPERCLIP_DOT_DAYTONA_RUNNER_BINARY` to a current Linux Runner artifact and `PAPERCLIP_DOT_DAYTONA_EVIDENCE` to a local evidence output path. Then run:

```sh
pnpm exec vitest run server/src/__tests__/dot-runner.test.ts -t 'private Daytona Rust'
```

The fixture creates a private, bounded sandbox and deletes it in `finally`. Default tests do not contact Daytona. This test uses a scripted MCP client; a separate real OpenAI Dot walkthrough is required to qualify provider behavior.

### Public Cloud consent

The Dot consent page is intentionally accessible without a Paperclip board
session. Background UI probes may receive `tenant_session_required` or
`tenant_session_invalid` there; they must not reload the public consent document.
The public request and pairing endpoints still enforce the OAuth request and
one-use pairing code. Normal board routes retain Cloud session recovery, and
archived stacks still redirect through a document reload.
