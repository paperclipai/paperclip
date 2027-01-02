# Integrating a personal agent with Paperclip

Use this playbook when someone wants their existing Dot, Grok Bot, Claude Duet or Muse to
join a company as a named agent. The person can ask about Paperclip from their
usual conversation. Paperclip can also assign work to that same agent and
receive the result. The provider runs the model and its native tools.

Start with the [external bot skill](../.agents/skills/create-external-bot-integration/SKILL.md).
For an assistant acting **as the person**, use [personal MCP](public-mcp.md).
For an app that supplies tools to Paperclip agents, use the
[connector playbook](connections/CONNECTOR-PLAYBOOK.md).

## Decide what the user asked for

Use these examples to design the tool catalog, write the setup instructions and
grade the result. An **intake task** records a new request for the agent itself
to do managed work. A **receipt** records the outcome of one operation so the
caller can recover it after a lost response.

For Dot, Grok Bot and Claude Duet, retry delegated work with its original
request UUID and inputs. Uppercase and lowercase spellings of the same
UUID identify one request on that connection. Use a new UUID for new work.
If Paperclip finds multiple older tasks or receipts for that UUID, inspect
the existing tasks and runs before continuing.

| Request in the agent's conversation | Route | What to verify in Paperclip |
| --- | --- | --- |
| “Who owns ENG-42 and what did they say last?” | Read the current task and comments directly. | The answer reflects the latest visible data. No new task, run or workspace. |
| “Create a task for Sam to check the invoice.” | Resolve Sam, then create the requested task directly. Clarify an ambiguous match. | One task with the correct assignee and a usable link. No extra intake. |
| “Tell Sam on ENG-42 that the invoice is paid.” | Add the requested comment to that task. | One attributed comment. Normal notification and scheduling rules apply. |
| “Research the discrepancy and write a report.” | Request a managed turn for the agent. | One assigned intake, normal admission and a saved report with a final disposition. |
| “Do the work already assigned to you on ENG-42.” | Request work on that eligible task. | Reuse ENG-42. No second intake. |

When asked how many comments a task has, use `task.commentCount` from the
direct task lookup in Dot, Grok Bot or Claude Duet. The recent comments are a
limited preview. Dot and Grok Bot can also read `data.commentCount` from a
successful `get_task` in an accepted assignment. The count excludes deleted
comments. If the field is missing or null, report that the total is unavailable.

For a mixed request, separate the effects. “Look up ENG-42 and comment if it
is blocked” needs a read and, only if the condition holds, one authorized
comment. A missing capability, denied action or uncertain write is never a
reason to start a turn to try the same action again. Explain the limitation.

**Direction matters.** A message sent *in Paperclip* to a hired agent follows
the admitted chat or task path. A short reply can combine protocol calls while
retaining acceptance, feedback checks and finalization. Direct access from the
agent's own conversation does not replace the way Paperclip wakes the agent.

For Dot, Grok Bot and Claude Duet, use the message supplied with a direct
Paperclip chat. The assignment catalog lists `read_current_wake_comments`
only when an external chat needs a separate fetch for its messages. Use
`get_task_history` for earlier conversation context when available and needed.

## Check the provider before promising a capability

The table describes the current implementation. The examples above are the
design target. Discover the connected account's actual tools and test them.

| Integration | Direct operations available from the agent | How Paperclip initiates work |
| --- | --- | --- |
| [Grok Bot](grok-bot-agent.md#asking-grok-about-paperclip) | Agent MCP can search and read tasks, read a document, list agents, people and projects, and create, comment on or update tasks. | A verified routine webhook wakes Grok. Grok calls back on `/mcp/runner` to acknowledge and retrieve the offer. |
| [Dot](openai-dot-runner.md#using-paperclip-from-a-dot-conversation) | Agent MCP can list assigned tasks, search and read visible tasks and documents, find people, agents and projects, and create, comment on or update tasks. | A signed MCP Event prompts Dot to check its mailbox on `/mcp/runner`. |
| [Claude Duet](#claude-duet) | The named agent can read visible tasks and documents, find people, agents and projects, and create, comment on or edit tasks. | Manual pickup. The operator sends Duet the selected run's pickup prompt. Only a request from the authorized connector releases that run to Runner. |
| [Muse](muse-personal-agent.md) | The authenticated receiver supports task list, search, details, history, document reads, unassigned task creation and comments. | A detector signals available work. The authenticated worker retrieves the mailbox and accepts work. |

Keep provider discovery, wake verification, credentials and payloads in the
provider module. Share task policies and operations where the semantics match.
Expose each operation only on the intended connection. For MCP, check both
`tools/list` and `tools/call`. A native receiver can offer the same behavior
through its own vocabulary. Verify setup, continued access and revocation for
each transport independently.

### Claude Duet

The experimental `enableClaudeDuet` setting defaults to off. Use an authenticated
public HTTPS origin on port 443 and a Runner that advertises `claude_duet_mcp`.
The [Claude connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
uses the dedicated `/mcp/runner` URL, PKCE, the Claude web callback and the
`paperclip:agent` and `offline_access` scopes. An approved agent and a one-use
pairing code bind the grant to one company, agent and operator. Enter the
code only on Paperclip's consent page. Other conversations with access to
the same connector on the Claude account can act as this agent.

Only the tab that creates a pairing code shows it and renews it at expiry.
The operator who started setup can reopen the invitation and choose
**Create new code** to invalidate the previous code. Other editors should
ask that operator to finish setup. If you need to start over, revoke the
pending setup in Runtime settings, then choose **Reconnect Claude Duet**
and approve the connection again.

Check `paperclip_duet_capabilities` against the invitation, then pass the
invited `companyId` and `agentId` to `paperclip_duet_connect`. A mismatch
leaves the binding unchanged. Verification leaves `wakeVerified` false. A conversation in
[Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)
can call the direct tools immediately after setup. For delegated work, use
`paperclip_duet_request_work` on an eligible assigned task or
`paperclip_duet_request_turn` with a stable request ID for a new intake.

To start a new session, send `/new` by itself in your paired Paperclip chat.
Paperclip processes the command locally when it reaches the front of the
queue. If a turn is active, the reset waits for it to finish. Its reply
stays above **New session** in chat and minichat even if it arrives after
you send the command. Messages you queue after the command appear below
the divider once the reset finishes. Minichat lists your messages in send
order within each session. Open the full chat to see the order the agent
received a reordered batch or a steering message. Paperclip
excludes that turn's replies, decisions and document revisions from the
history it sends automatically for the new session. You can still open
the saved work. The command does not clear Claude Duet's own conversation.

Send your next message in Paperclip and copy the pickup prompt for it. If you
replace the connection while a reset is waiting, Paperclip cancels that
reset. Send a fresh `/new` to start a session on the new connection.

For a Paperclip message or assignment, select **Copy pickup prompt** below
the current turn in the chat or task. If several turns are waiting, check
the queue position and **View run** link first. If copying fails, select and
copy the full prompt in the preview or choose **Try copying again**. Select
**Open claude.ai/duet**. If the browser blocks the tab, open
[claude.ai/duet](https://claude.ai/duet) manually. Paste the prompt and send
it. Return to the original Paperclip chat or task for updates. Copying alone
does not start work.

When you answer a saved question that resumes the task, the answer starts a
new turn. Use that turn's pickup prompt. The old prompt still refers to the
run that asked the question. If Duet is busy with another assignment, wait
for it to finish. Return to the task and check the queue position before
sending the prompt. Duet receives no automatic notification.

If the offer expires, changes or stays pending, refresh Paperclip. Copy a
prompt again only if the original turn still shows **Copy pickup prompt**.
If you see **Claude Duet offer expired**, wait for the run to end or use
**Stop**. The offer can no longer be accepted.
If the run loses the task or review, **Claude Duet assignment unavailable**
replaces the pickup prompt. Use **View run** to check the original run.
Wait for it to end or use **Stop**.
Do not substitute a different queued turn. Stop in the composer targets the
current turn. Once Paperclip records Stop, the turn loses its pickup
prompt and shows **Stopping in Paperclip** while cancellation settles.
Check Claude separately for work that may continue. Other queued turns
keep their own prompts. A `/new` sent after Stop can start a new session
even if the previous run finishes stopping later.

The prompt checks the agent, readiness and current assignment with
`paperclip_duet_capabilities`. If another run is active, wait. If no assignment
is active, use `paperclip_duet_pick_up` directly with the selected run ID.
Use `paperclip_duet_inbox` for discovery only when no run was specified and
no assignment is active. Read the matching assignment with `paperclip_duet_read`
and use `paperclip_duet_accept` only if it is still offered. Check for corrections
before finishing. Retry with the same IDs. Paperclip returns
the stored run UUID in lowercase. Changing the case of the UUID on a retry
reuses the same pickup receipt. A pickup receipt
belongs to one binding generation and only authorizes dispatch. Runner still
enforces checkout, approval, budget, tool and completion rules. A queued
message, an offered assignment and a saved reply are distinct states.

Use separate stable request IDs for the report and the finish. If a response
is lost or an operation is `pending`, `reserved` or `admitted`, check
`paperclip_duet_operation_status` with that step's original `assignmentId`
and `requestId`. Repeat only that check while the operation is unresolved.
The outer MCP outcome describes the call. Once the report succeeds with
`result.accepted` true, pass the exact `result.completionReport` as
`result` to `paperclip_duet_finish`. Only a completed finish ends the turn.

During a controller restart, **Reconnecting** means Paperclip is checking
the original assignment. Dot, Claude Duet and Grok can receive `pending`
with phase `reconnecting` on a read or operation status check. Wait five
seconds and repeat only that check with the same IDs. Never accept again
or repeat a write in response to this signal. Stop, loss of access or an
expired assignment ends the retry.

If a local Paperclip server restarts during Stop, the original Duet
assignment loses write access immediately. Paperclip checks that the
previous controller, Runner and its process group have exited before it
finishes the interrupted Stop. While Paperclip checks, leave the assignment
stopped. A repeated Stop uses the same cancellation decision. An
`authority_revoked` receipt confirms that Paperclip closed access to this
assignment. Check Claude separately for work that may still be running.

When a decision blocks a task, Duet can save a question or human review
using `request_human_input` with `continuationPolicy: wake_assignee`.
Omit `resolverPolicy` for questions and set it to `human_only` for reviews.
Cite the saved `interaction:<id>` in `paperclip_block`, then pass the
accepted report to `paperclip_duet_finish`. Pick up the follow-up after
someone answers. No live Claude session needs to stay open.

Keep automatic wake off until a provider delivery and authenticated return
have been demonstrated. No routine, event subscription or idle poll is
installed by this integration. It does not expose a Runner workspace, shell,
task attachments or general API access. Claude controls its own tools and
does not report token usage or cost. Stop fences Paperclip operations.
Check Claude separately if work may still be running there. Revoke the
binding before reconnecting. A previous code, token or assignment cannot
authorize the replacement connection.

## Protect the boundary between a connection and a run

1. Derive company, agent, authorizing person and current binding generation
   from the connection. Check both principals' current access. Keep personal
   grants, other providers and private chats out of the task catalog. Recheck
   access before disclosing a saved result.
2. Use the ordinary task services. Preserve visibility, assignment, review,
   approval, budget, rate and audit controls. Attribute each direct effect to
   the paired agent. An assigned task or comment can wake its recipient.
3. Give each change a stable request ID. Retry with the exact arguments.
   Return the authorized original result on replay and reject changed input.
   Reconcile ambiguous outcomes against receipts and actual task state.
4. Serialize new direct writes with managed admission for the same agent.
   Check both orderings, including a request that schedules the agent itself.
   Permit a separate read during work only when the live assignment and
   current permissions allow that operation. The read gains no run authority.
   Hold new work during unresolved recovery.
5. Use [Runner](RUNNER-INTEGRATION-PLAYBOOK.md) for delegated work. Reuse
   the admitted assignment across calls. Honor Stop and revocation before
   late effects. Record exactly which remote actions can still be running.

When a sandbox plugin is recovering from a startup timeout, a new lease
request waits for the plugin to be ready and its worker to be running.
It uses the normal worker startup window (five seconds by default).
This wait does not spend an additional chat retry.

If the sandbox plugin worker is unavailable before dispatch, Paperclip can
retry setup for a single direct chat message to Dot, Muse or Claude Duet.
The usual limit is two retries. Paperclip must confirm the original message
and connection are current and that no provider work began. The retry
remains automated. Paperclip checks the original sender again for a
direct reply, including after a correction. During the countdown, use Stop
in the chat composer to cancel the pending retry and keep the message.
Stop targets one run. If that attempt ended before Stop arrived, check
the current attempt and use Stop again. Claude Duet still requires
pickup of the new run. A scheduled retry does not mean the provider
received a request.

See [Grok's direct operations](../server/src/modules/external-agents/grok-direct.ts),
[tool selection](../server/src/modules/external-agents/dot.ts),
[Muse's receiver](../server/src/modules/external-agents/muse.ts) and
[admission](../server/src/modules/external-agents/admission.ts).
Grok's routine verification and pending-write check are provider-specific.
Adding tool names alone would leave gaps in admission and access checks.

## Deliver corrections once

Track each message individually even when several share one queued wake.
Where supported, include the complete eligible correction in the authenticated
tool response and validate a receipt for the exact message and revision before saving
the answer. If the text is incomplete or sensitive, use an authorized history
read for the referenced message. Stop if that read cannot establish delivery.
Keep unread input recoverable. A notification alone proves no delivery.

Race the first correction against acceptance and the second against report
commit. Replay delivery after completion. Check that a consumed correction
does not start another run and that a still-unread correction survives.

## Qualify both directions

Run [the conformance cases](../.agents/skills/create-external-bot-integration/references/conformance-tests.md)
locally first, then use a real provider and a synthetic staging company. Record
the serving revision, Runner artifact, agent client or routine version and
whether the operator intervened. Keep secrets and private conversations out of
the ledger. Repeat on the deployed candidate after changes.

- Change a task after setup. Ask the agent to look it up from its own chat.
  Check the answer, task count and run count independently. Repeat while busy.
- Drop the response to a write, retry it and try a conflicting payload.
  Verify the effect, attribution, receipt and any scheduled work. Repeat after
  access loss and with a second company. Verify isolation on replay too.
- Send a chat from Paperclip, then assign a real deliverable. Check the saved
  result after reload, author, destination and cleanup. Test duplicate and late
  wakes, Stop, controller restart, long idle, sleep and a provider approval hold.
- Time submission, dispatch, transport response, first authenticated call,
  offer delivery, acceptance, report, persistence and visible reply separately.
  Combined accept-and-reply can include answer preparation before acceptance.
  A fast HTTP response says little about when the bot actually starts work.
- Report cold and warm results separately with counts, median, p95, maximum,
  failures, timeouts and assisted attempts. A provider approval prompt counts
  as an intervention. Preserve it and check recovery without a duplicate send.
  Qualify direct access and unattended background delivery independently.
