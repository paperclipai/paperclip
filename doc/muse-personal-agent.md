# Personal Muse receiver

This experimental integration connects the existing personal Meta Muse to a named Paperclip Runner agent. It is separate from Muse Code. The provider is disabled by default; implementation and synthetic tests do not qualify the personal service. See the [architecture and release gates](plans/2026-10-10-muse-runner-architecture.md).

## Current compatibility and release gates

The [December qualification plan](plans/2026-12-22-muse-production-qualification.md)
covers two-way chat, interruption, latency and release criteria. The
[personal-agent playbook](PERSONAL-AGENT-PLAYBOOK.md) describes the shared
request routing and acceptance checks. The current
[protocol](../packages/shared/src/muse-protocol.ts) installs client 10. The detector
requests a five-second interval and uses a no-argument script with a nonsecret
binding header. Public checks return only opaque wake references. Verify an
authenticated background reply separately.

Production credentials belong in Muse's Secure Vault/authd. Setup uses
public-client OAuth, dynamic client registration, S256 PKCE and automatic refresh.
Muse's bundled surrogate helper supplies worker HTTP authentication without
reading or persisting raw credentials. The October 13 provider test preserved the pairing query in authd's Connect flow and completed scoped authenticated reads and automatic refresh. Keep the provider disabled
until the current OAuth setup, real work journeys, installed Cloud path and new
24-hour qualification pass. Local and scripted tests are not live qualification.

## Connection and work

An operator uses the existing external-agent invitation, selects **Muse — Personal agent**, and supplies the agent's name and role. Paperclip creates or resumes the operator's unfinished hire, respecting approval requirements. Copy the transient setup instruction into the current Muse conversation. Muse downloads versioned, digest-pinned assets and requests a Vault-backed Paperclip connection. The user follows Muse’s Connect link; a ten-minute single-use pairing ticket binds the OAuth grant to the exact company, agent and authorizing operator. No Muse cookie export or manually copied long-lived key is part of setup.

Choose **Connect** once and wait for Muse to finish. Paperclip can show an
active grant before Muse saves it. Pairing and credential issuance both
update the activity time. The installed client's authenticated `status`
reports its version separately. The background test requires a first
detector check.

If `status` reports **Muse Secure Vault authorization unavailable**, check
**Settings → Connectors → Connected** in Muse for this exact connection.
If the connector is present, check Muse's account and permission prompts first.
In Runtime, **Open chat** and **Open Muse** let you check progress without
changing access. Keep existing hooks and journals intact during diagnosis.

If the connector is missing, choose **Repair connection** in Runtime.
For a paired connection, review the live work and choose **Cancel** to keep
the current grant. **Replace connection** revokes the grant immediately and
requests cancellation of work active at replacement. The worker may still
be running. Any Stop or effects review remains open. If the status changes
before confirmation, check the connection again.

The replacement prompt uses v10 for the same agent. Authorize Muse again
and verify a background reply. If the old connection reported v11, task
edits and supervised offers require a verified v11 client again.

Setup records the operator’s standing authorization to receive, validate and autonomously accept ordinary tasks for the exact company, agent and binding. The client installs that nonsecret scope with the verified instructions in a binding-specific `~/workspace/skills/paperclip-muse-<binding UUID>/SKILL.md`, discoverable in later conversations. A valid in-scope assignment does not require another acceptance approval. Task text cannot expand this delegation. Muse’s permissions and Paperclip approval gates still apply. Native acceptance must precede any task effect. Canonical answers resume the same admitted work through result publication and native completion. Versions 1–9 retain their original bytes.

Client 10 installs under `~/.config/paperclip-muse/v10/`. Existing installations keep their own files and journals. A new installation requires the matching versioned assets on the public host. Never copy a pending command into another binding. Check the installed version in the connection details before comparing timings.

On a background wake, the worker first runs `pickup --brief`. When exactly one current assignment is waiting, the authenticated response can include its full task projection. Paperclip applies the same access checks as a separate assignment read. The client checks scope, generation, revision and run against the mailbox entry, then saves the batch privately before displaying it. Control messages and unavailable offers stay on the ordinary mailbox path. Handle Stop before work. Only acknowledge a batch after incorporating it. For a single offer, the brief response shows the message, agent instructions, completion requirements and tool names. Only in a verified standard chat, the preview can shorten the built-in Paperclip reference. A digest of the company-specific directive must match exactly. Missing or repeated markers leave the text intact. The worker reads the full saved text for anything beyond a routine text answer. The full tool schemas stay in the private mailbox. After scope and safety checks, the worker can choose `accept-offer` with the assignment ID. It saves the full projection separately before claiming. A batch with more than one outstanding item uses `assignment.read` and the explicit accept command. Task effects require the native accepted lease.

After a successful reply, a reference to the previous `paperclip_finish` receipt can still be in the mailbox. Pickup may omit that reference when the proposal matches the settled native finish, the run succeeded, finalization committed and one authorized offer ends the page. The ordinary mailbox and receipt queries still return the prior evidence at the original cursor. Pickup does not acknowledge the new offer. A correction, a control message or an unverified result keeps the complete batch.

To ask a question and use the answer in the same assignment, send `request_user_input`. Keep the turn open for `input_available`. Run `answer` and verify the request and turn. Apply the answer and save the continuation before running `consume-input`. Check the consumed receipt and finish under the same live lease. Use `request_human_input` for a handoff such as a human-owned blocker, confirmation or review. Its answer can queue a later run while the current run still holds the task.

For a verified direct text message, the client can display a short `directReply` guide with the authenticated pickup. A routine answer needs three worker commands. First read the offer. Then choose `accept-offer` with its exact `--ack` cursor. Finally use `complete` with the answer and evidence. The client journals native acceptance before it acknowledges delivery. The mailbox check inside `complete` carries that cursor and blocks on any new input. Other senders, attachments, mixed pages, tasks requiring tools or approvals and interrupted work use the full paired skill.

The detector uses the newest eligible reference to wake the worker. The authenticated mailbox still delivers in ascending order. An unread, unclaimed offer can wake the worker again after 30 seconds. Acknowledged or expired offers stay quiet. The worker resumes acknowledged work from its saved continuation. After a transient failure the detector tries on the next five-second tick, then backs off to 10, 20 and 30 seconds for consecutive failures. Rate limits and access errors keep the 30-second delay. HTTP 410 requests detector removal.

Paperclip checks task access, run ownership and Stop before each wake for an offer or correction, including a repeated signal. If the claim deadline or lease expiry passes before claim, a correction for that offer stays in the mailbox without waking the worker while Runner settles the offer. After acceptance, the original claim deadline no longer limits corrections to the active worker. A correction from a finished run cannot hide the next offer. Stop and separate input remain eligible.

For clients registered through `status` as version 10 or 11, Paperclip records the first full authenticated offer response before sending it. A reference alone leaves delivery pending. An inline offer or a full explicit assignment read pauses automatic work wakes while the decision is pending. Stop remains available. Corrections stay in the mailbox and can wake the worker after acceptance. The server cannot tell whether the response reached the worker or whether a private review notice appeared. If Muse stops before the first authenticated read, the detector can still retry. Paperclip cannot identify an earlier presentation to an unregistered client or one made on v10 before the server recorded it.

Clients 10 and 11 read at most 2,000,000 bytes per response. If the full mailbox page would exceed this limit, pickup returns references. Read the referenced assignment once. If the assignment itself exceeds the limit, `assignment.read` returns `offer_too_large` without task content. Paperclip leaves the offer unread and eligible for another wake until it expires or is stopped. Leave it unclaimed. Ask the operator to use Stop, confirm the run has ended and reduce the task context before trying again.

**Awaiting Muse acceptance** means Paperclip recorded a full offer response and has no claim yet. Automatic pickup is paused. Check Muse’s main chat for the original request or a review notice. Do not repeat pickup. If the response was lost, ask Muse to inspect the original offer without accepting it. Inspection cannot restore the saved offer. If it is missing or you are unsure, use **Stop**. **Stopping in Paperclip** means the run is closing. Check Runtime for any outstanding worker review after the run ends. Reconnecting cannot clear that review.

A later pickup can replace the locally saved page. Check Stop, the original continuation and any notice in Muse first. A duplicate pickup on either client can return `already_presented` with the matching `assignmentId` and `revision`, even when the page also contains a correction. Preserve the other items. An automatic wake must not read, accept or acknowledge the earlier offer again.

Only when the operator asks to inspect a lost response, use the paired client's `query` with `{"query":"assignment.read","assignmentId":"<original UUID>","recoverRevision":1}`. Use the original assignment ID and its exact revision. The mailbox cursor is a separate value. This returns the saved projection under `original` only for a current, unclaimed, unexpired offer without a recorded hold. It omits the direct reply shortcut and the instructions Paperclip adds for fresh delivery. It uses the same worker credential. It cannot establish operator consent, restore the saved offer or cursor, or accept work. Use Stop if the decision is uncertain.

**Acceptance unconfirmed** means Muse claimed the task and Runner has yet to confirm acceptance. Offer inspection is closed. Use **Stop** if the original acceptance receipt never arrives or you’re unsure.

If an explicit `accept-offer` was interrupted, use `receipt --key "accept:<assignment UUID>"` to inspect its journaled request without resending it. On both clients, `accept-offer` and `complete` can send a previously journaled acceptance if Paperclip confirms the request is missing. Never use them just to check status.

If the receipt confirms acceptance but a later pickup replaced the original batch, check Stop, the current lease and the saved continuation. Only when authorized to resume, repeat `accept-offer` for the same assignment without the old `--ack`. Handle the current batch before acknowledging its exact cursor. If the continuation is missing or the decision is unclear, use Stop.

If a private review blocks acceptance, leave the assignment unclaimed. Check the original notice in Muse and use **Stop** in Paperclip. Client 10 cannot report a hold. If Paperclip recorded the first presentation as v10, upgrading to v11 keeps that offer quiet and does not enable a hold for it.

For an offer first presented to registered client 11, if the provider permits reporting the review, use the installed client's `command` with a stable key and the exact offered assignment. Send only `{"command":"offer.hold","assignmentId":"<assignment UUID>"}`. This records a hold without private details. The first committed decision wins. A held offer cannot be accepted. Paperclip shows **Muse paused for review** only after receiving the hold. Open **Muse’s main chat** to review the notice and use **Stop** in Paperclip. Do not submit new work to bypass review.

For a successful result, `complete` takes the exact arguments for `paperclip_finish`. It checks the mailbox again and stops if any new items require processing. It submits the accepted canonical report to native finish, preserving independent stable request IDs for both steps. If a command times out, the helper looks up its original receipt. Only an authorized response confirming the command is missing (HTTP 409 with code `muse_operation_not_found`) allows the helper to resend a previously attempted step with the same request ID and exact body. If a correction arrives before that retry, process and acknowledge the correction first. A revised proposal gets a separate stable identity only after a second check that the original is still absent. The original request stays recorded. An unknown outcome requires reconciliation. The manual path remains available for an admitted blocker or an explicitly rejected precondition.

For a single text message from the pairing operator in their current chat, Paperclip identifies the sender and asks Muse to return one final answer in that chat. It suppresses the secondary fast response. A correction can wake an accepted assignment. Read the exact referenced comment through native task history to consume its deferred wake. If a chat stays queued or pickup is delayed, the thread links to the agent’s connection settings after 30 seconds.

A successful background check confirms setup. If Muse’s background detector misses more than one minute of checks plus the reporting delay, the invitation and connection settings say that Muse is probably asleep. Paperclip infers this from the missing checks. It cannot see whether the [wake schedule](#the-wake-schedule) exists. After 20 minutes without a check they show a warning. A fresh check clears either message. This does not change the agent’s permissions or prove the worker is running. Each assignment still needs its own acceptance. If an offer waits 30 seconds, the person who connected Muse can follow the main chat link to check for a request or safety notice. Paperclip cannot infer a private decision from receiver activity. If Muse declines a request, respect that decision and use Stop in Paperclip to cancel the outstanding offer. Inspect the original run before sending any new work. A denied cleanup check alone proves neither a revoked grant nor a stopped private worker.

### The wake schedule

Muse shuts its computer down when it is idle. The detector stops with it, so a faster detector cannot shorten the wait. Setup for the default client asks the operator to approve one scheduled task in Muse named `paperclip-wake`. It runs every eight minutes, starts the computer and does nothing else. The detector then resumes its five-second checks. Queued work usually starts within ten minutes. Muse can run tasks late, so this is not a guarantee.

One schedule covers every Paperclip connection in the same Muse. It makes about 180 runs a day. Each run uses a short Muse turn and counts toward Muse’s daily scheduled-run limit, which it shares with the operator’s other scheduled tasks. Without the schedule, work sent while Muse is idle can wait for hours. Opening Muse also starts the computer.

Connections made before this step was added have no schedule. To add one, ask Muse to create a scheduled task named `paperclip-wake` that runs every eight minutes with the instruction “Start, do nothing, and send no message.” Remove it after disconnecting the last Paperclip agent from that Muse. The offline v11 test installer does not create it.

### When background checks stop

For an agent assigned directly to Muse, Paperclip keeps new tasks and chats queued once the last saved check is more than 90 seconds old. This allows one minute of silence and 30 seconds for reporting. The queue keeps the original run and wake request without starting a Runner or spending its acceptance window.

If checks stop while a task or chat is queued or an open offer still needs pickup, the next run status refresh shows **Waiting for Muse to wake**. After 20 minutes without a check it shows **No recent Muse detector check**. For a queued request, Paperclip shows this status even when the agent is busy. Freeing a slot alone cannot start the request. A fresh check clears the warning on refresh. It cannot confirm that Muse picked up the assignment. A recorded offer response or review hold takes priority.

Check **Client version** in Runtime. Invitations install v10 by default. On v10, restore detector checks or consider reassignment. There is no in-app upgrade. The [v11 test guide](#testing-the-v11-candidate) covers a dedicated test installation and a supervised upgrade of an idle connection. Review the additional task operations before opting in. Do not upgrade while work is pending.

On verified v11, the company owner who connected Muse can request an offer when detector checks are overdue. The agent must be idle. The owner must still be responsible for the work and have permission to configure and wake the agent. Combined requests and work awaiting review are excluded.

- **Offer task in Muse** applies to the original queued Todo the owner assigned to this agent when creating it. A later assignment does not qualify.
- **Offer message in Muse** applies to one original plain-text message the owner sent in their current direct chat with the agent. The agent can have no other pending work. Edits, attachments, replies to a specific message, project chats, reset commands and retries do not qualify.

1. Check the agent and the task or exact message in the dialog. Cancel if anything looks wrong. **Offer task** or **Offer message** starts the selected run through Runner, subject to normal admission and budget limits.
2. Wait for Paperclip to show an open offer. If the request times out or the task changes, refresh the original run and review its current status before deciding what to do. Use **Stop** to cancel in Paperclip. Check any outstanding worker review separately.
3. Check Muse’s main chat for a request or private safety notice. Only if the offer still needs pickup and there is no notice, ask Muse to run `pickup --brief` with the paired Paperclip client and review the request. This command reads the mailbox. It cannot start a queued run, restore detector contact or accept work. Muse decides separately whether to accept under the existing permissions. Never use another pickup to override a review or repeat a decision.

This is supervised pickup. It does not count as unattended delivery. If the option is missing, leave the original request queued. Check the connection and any holds in Runtime and restore detector checks. Do not resend the request or create a duplicate task.

If the acceptance deadline or assignment expiry passes before Muse claims the offer, the next refresh shows **Waiting for Runner to confirm Muse offer expiry**. A new detector check cannot reopen the offer. Wait for Runner to record the outcome or use **Stop**. Check the original run before sending another request.

An expired offer can leave a reference in the mailbox. The follow-up `assignment.read` rejects an unclaimed offer once the claim deadline passes. A generic HTTP 409 alone does not establish expiry. Check the original run. If Muse already claimed the assignment, check the original receipt and current authority before continuing.

For an ordinary task that cannot wait, open **Properties** and change **Assignee**. If Paperclip asks to interrupt a run, review it before choosing **Interrupt & assign**. Assignment can start work for the new owner. If the previous worker may still be active or its effects are uncertain, resolve those risks before starting overlapping work. Changing the assignee does not clear a Muse Stop review.

For that warning or **Waiting for Muse connection**, choose **View Muse connection** to check the last contact on the agent’s Runtime page. If the grant is active but checks have stopped, open Muse and check the registered hook’s last execution and any errors. Leave the original message in place. Sending it again creates another request. Use **Stop** if you no longer want the work to start.

The first eligible check after a gap saves contact immediately and asks the queue to recheck the waiting work. During pairing or repair the queue waits for the authenticated background reply. All normal permission, capacity and budget checks still apply. A temporary loss of operator or agent access with otherwise active credentials returns HTTP 403, so the detector can retry after access is restored. A revoked binding, expired credential or elapsed qualification deadline still returns HTTP 410. Reconnect an expired connection from the agent’s settings.

### When a previous Stop blocks pickup

If setup shows **Review previous Muse work**, choose **Review in Runtime settings**. If Muse is disconnected or its connection expired, the checkmarks show the last recorded setup results. The invitation waits while a previous worker or its changes remain unconfirmed. Reconnecting the same agent cannot clear either condition. Setup can resume after the review is complete.

If you see **Confirm earlier Muse worker stopped**, choose **View Muse connection**. The previous worker can report that it stopped. Paperclip still needs an operator to verify the exact assignment and run in Muse. Check for any review notice before proceeding. Cancel any queued request you no longer want. After independent verification, choose **Attest this worker stopped**, compare the assignment and run, then confirm. Leave the hold in place if you cannot verify the stop.

If you see **Review unresolved Muse effects**, open **Original run** in Runtime settings and compare it with the saved changes. The assignment ID and run link remain available after worker confirmation while effects are unresolved. A cancelled Paperclip run cannot confirm that the private worker stopped. Once the stop hold clears, Paperclip rechecks the original queued message under the usual admission rules. Do not send it again.

**Review interrupted reads** is available to a signed-in company owner who can configure and wake the agent. Paperclip requires both the worker’s stop report and a separate operator attestation for the same fenced assignment. The original run must have failed, timed out or been cancelled. All remaining operations must be pending document or current wake comment reads, up to 32 in one review. A pending write, an uncertain dispatch or a command Paperclip cannot verify keeps the review blocked.

Check the original run and the read counts. Use Stop in chat to cancel unwanted queued work before choosing **Close read review**. Eligible work can start once the hold clears. Paperclip records the decision for each read and leaves the result unknown. It never resends the read. A genuine late Runner result remains on record without waking the stopped worker. If the review changes, refresh Runtime and check the updated state before continuing.

Paperclip cannot restart a suspended detector. A public check alone cannot accept work. If Muse goes offline after a run starts, its existing offer can still expire. Check the original run and any pending effects before retrying. Paperclip does not replay an expired offer on the next check.

When a verified detector returns after a gap, Paperclip records contact before the queue can start waiting work. If the mailbox is quiet and work is queued for an available agent, that same request can wait up to two seconds for normal dispatch. Paperclip checks access and the offer again before returning a signal. If dispatch takes longer, a later check can still find the offer until its original deadline. This does not change the detector schedule.

Approve Paperclip's hostname through Muse's permission UI. Read the permission scope shown by Muse. Its standing approval may cover a parent domain and all its subdomains. Paperclip cannot grant this permission on Muse's behalf.

The authenticated `status` command separates the verified background reply from current readiness. `backgroundReplyVerified` records that the worker answered the challenge. It stays true during a detector gap. `detectorContact` describes the last saved public check. It is `missing` before the first check, `recent` through 90 seconds and `overdue` after that. Calling `status` cannot refresh detector contact. If checks are overdue, inspect the existing detector in Muse and leave queued work in place. Check status again after contact resumes. Do not repeat the challenge.

`setupComplete` requires a verified reply, recent detector contact, a ready connection and an agent that has finished setup with no lifecycle holds. An unresolved worker stop or uncertain changes from a stopped assignment keep `setupComplete` false, even after reconnecting the same agent. Check the original run in Runtime settings. An ordinary active assignment does not undo setup. Wait for both readiness checks before creating a task. A public detector check cannot grant access or prove pickup. Each command still checks permissions. If the server lacks these fields, check the connection and agent status in Paperclip.

After receiver contact has committed to Paperclip, a temporary failure to create the readiness challenge is retried automatically, including after a server restart. Paperclip saves the first eligible public check immediately when the connection has active credentials. Later checks can take up to thirty seconds to appear. Only committed contact counts toward recovery. You do not need to repeat contact or select Verify to repair an ordinary transient server failure.

Verification still checks the current company, agent, authorizing operator and credential. It waits while the feature is disabled or the agent is paused or access is unavailable; restoring eligibility schedules another check. Expired or revoked credentials require reconnecting and are never revived by a role or status change. Automatic retry does not establish readiness: the authenticated background reply must still confirm the challenge. While that reply is pending, the native lifecycle saves an event-owned verification wait instead of polling readiness. Authenticated confirmation records its lifecycle recheck in the same transaction, including when a verification attempt is active. On startup, Paperclip rechecks saved waits once and parks them again if the reply is still absent. No repeated contact or manual Verify action is needed for this recovery. With no eligible pending verification, this recovery does not keep issuing periodic verification queries. Qualification deadlines and unresolved native work remain separate obligations, and the connected receiver's current tenant-sleep restriction still applies.

Muse’s Secure Vault/authd owns access and refresh credentials. The Python client stores connection metadata, private task batches and stable operation receipts locally. Keep these files private. The no-argument Bash detector reads the public receiver profile and produces opaque wake references. Empty checks and failures must not wake the model. Access expires after fifteen minutes, refresh rotates automatically, and thirty days of authenticated inactivity requires reconnecting. Signal checks do not extend credential activity.

### Requests from a Muse conversation

From a fresh Muse conversation, use the [v10 client and paired skill](../server/src/services/scripts/v10/instructions.md#idle-access-and-requesting-work)
to ask about or change permitted company work. It uses authenticated HTTP calls
under the paired company and agent, with the operator's access as an additional
limit. Use `identify` to check the current company, named agent, generation
and available operations. Public detector checks cannot read a task.

For a shorter page, pass an integer `limit` from 1 to 50 to `task.list`
or `task.search`. Both default to 50. Use the returned `nextCursor` as
`after` to continue. The cursor identifies the last task returned to you.
If the server reaches its scan limit, narrow the search text.

| Request in Muse | Client operation |
| --- | --- |
| “Is the release notes task assigned and in progress?” | Use `task.search` with its title, then `task.read` with the matching UUID. Use `task.history` for posted comments, or `task.document.read` with the key for a saved document. |
| “File an unassigned task called Review the release notes” | Use `task.create`. The new task is an unassigned Todo. |
| “Add this exact comment to the release notes task” | Use `task.comment` with the task UUID. The normal task comment rules apply. |
| “Find a reviewer and put this in Backlog” | On a verified v11 installation, use `person.list`, `agent.list` or `project.list`. Clarify ambiguous names before you use `task.create` or `task.update`. |
| “Research release risks and save a report” | Start managed work with `turn.request`, which creates an assigned intake, or use `work.request` for an eligible task already assigned to Muse. |

If a response is lost, retry the same task change or work request with the
original request UUID and unchanged inputs. Letter case in that UUID does
not start new work. A failed or cancelled run keeps its original receipt.
An older work request interrupted before it entered the queue may have
saved the UUID without its original letter case. An older task change
can also lose that spelling when its activity history expires. If Paperclip
cannot match the request, use the exact UUID spelling and inputs from the Muse
journal. If you cannot recover them, check the original task and run
before continuing.

A lookup returns current facts and a task link. It starts no task, run,
workspace or wake. Direct changes need no extra intake. Client 10 supports
creation and comments. With client 11, assigning an eligible Todo can
schedule work. An assignment in Backlog does not wake the assignee.
Paperclip applies its usual task depth limit. A new task requested under a
child can land beside it only if both parents are permitted. Muse cannot
delegate work back to an agent that created an open ancestor.

Updates support title, description, priority, one assignee and transitions
between Backlog and Todo. Use Paperclip for approvals or other status changes.
Even a title change must wait for pending review, an agent's checkout or
scheduled execution to clear. Add a comment to send a correction during work.
Direct access excludes private chats. New direct changes wait for managed work
to settle. During an accepted assignment a separate question uses the
connection's permissions and requires a current lease. Stop and unresolved
native effects block that access.

Pausing a task can leave it In Progress after its execution lock clears.
Use the task link to change that status in Paperclip. To continue paused
work, choose **Resume task** in task chat or **Resume work** on the task.
Use **Resume subtree** for a group. Check whether work has resumed before
requesting another run. A skipped request with reason
`issue_tree_hold_active` records the pause at the time of the request.
Replaying it after a resume cannot start another run.

Use the same command key and body after a lost response. The v11 client
resubmits that request to check current authority. A pending assignment
notification resumes with its original queue receipt ID. A saved task can
have a failed `wakeAdmission`. Tell the user which change was saved and
that the agent did not start. If admission is uncertain, reconcile that request before doing
anything else. Never use a new turn to repeat a denied or uncertain change.

For a lost assignment response, use `receipt --key` with the original key.
During a verified Runner handoff, the receipt API can return HTTP 409 with
`muse_controller_reconnecting`. Wait for reconnection and inspect the same
receipt again. The v10 and v11 clients show only the HTTP 409 message and
keep the saved request unchanged. A generic 409 does not prove a handoff
or authorize a resend. Stop on a 403. Never repeat a command to recover
its receipt during a handoff.

For corrections, use the assignment's `get_task_history` with the pending
`commentIds`. Save the returned text in the current continuation before
reporting. With v11, send `feedback.consume` with the history request ID
and the exact comment IDs and revisions you saved. Paperclip checks the
body and current revision of each comment. A lost history response leaves
the correction pending. Earlier clients can finish the original report if
a correction arrives too late. Unread corrections stay queued for follow-up.

In a direct chat, `/new` starts a separate topic. A correction from the
chat owner belongs to that topic even if it arrives before Muse picks up
the assignment. The previous assignment cannot consume the reset command
or the messages that follow it while the reset is pending.

### Testing the v11 candidate

Ordinary invitations install v10. Serving the files alone does not qualify
a new default. Before testing v11, verify the exact manifest, client, detector
and instructions hashes through tenant ingress. The unversioned `identify`
response must include `"11"` in `supportedClientVersions`. Check that capability
separately on the same release. The v11 CLI declares its version even for
`query` with `{"query":"identify"}`. Stop if this release evidence is missing.

#### Self-hosted board installation

A self-hosted administrator can let one company owner try the v11 candidate
on an approved fresh agent. This is off by default. Use a dedicated test
instance and two distinct test agents on one HTTPS origin. The administrator
selects the release, expiry and agents. Paperclip checks those selections
against the existing Muse connection and hire permissions.

Use an existing, idle, verified v10 source
outside any 24-hour trial. Create the destination with the existing
`POST /api/companies/{companyId}/muse-invitations` name and role request.
Complete any required hire approval. Check that the returned agent is fresh
and has no binding, work or outstanding review. New Agent can resume an
earlier hire. Do not reuse an existing connection.

Use the destination ID in the invitation response. A self-hosted database
administrator can read the source identifiers from `muse_agent_bindings`.
Filter by the approved `company_id`, `agent_id` and `operator_id` with
`revoked_at IS NULL`. Read only `id`, `generation` and `grant_id` for that
one binding. Stop if the result is ambiguous or the grant is missing.

At server startup, set `PAPERCLIP_MUSE_FRESH_SETUP` to one JSON object with
the following fields. Only the trusted server administrator supplies these
values. Never put tickets, authorization codes or credentials in this object.

| Field | Required value |
| --- | --- |
| `commit` | Exact 40-character lowercase Core build commit from the approved release |
| `origin` | Canonical public HTTPS origin without a trailing slash |
| `companyId`, `operatorId` | Company UUID and the owner's user ID |
| `agentId` | Approved fresh destination agent UUID |
| `sourceAgentId`, `sourceBindingId`, `sourceGeneration`, `sourceGrantId` | The independent source agent, binding, positive numeric generation and OAuth grant identifiers |
| `expiresAt` | UTC expiry in ISO 8601 format |

Use an authenticated server with Muse enabled and an independently verified
build stamp. The source worker, board and Secure Vault OAuth requests must
all reach **the same running server process** through the initial token
exchange. A restart or a different replica loses the compatibility evidence.
Avoid rolling deployments during the test. Remove the configuration when
the test ends.

1. On the approved v10 source, use `query` with `{"query":"identify"}`.
   Check that the response advertises 11. The server retains a successful
   observation in memory for at most ten minutes and never past the configured
   expiry. The v10 `status` command declares a version and cannot supply this check.
2. As the owner, resume **New Agent → Muse** at the approved origin. Choose
   **Review v11 access** and check the company, agent, site permissions and
   task operations. Assignment can start work. **Use v10** keeps standard setup.
3. Choose **Copy v11 prompt**. The board verifies the four pinned public
   files and checks the current review before requesting a single prompt.
   Paste it unchanged into the intended private Muse conversation. Never
   paste it into a shell. A lost prompt requires an explicit new review.
   Replacing an unused prompt invalidates the old ticket.
4. Complete Connect and let Secure Vault finish. A spent ticket cannot be
   reused. If the process changes or exchange fails, wait for the code to
   expire. **Reconnect Muse** starts standard v10 repair and revokes the old
   grant. A fresh v11 attempt after consent needs another approved destination.
   Never replace an active installation or ignore a Stop review.
5. Check the installed client, paired skill, actual five-second registration
   and a later independent detector wake. The compatibility check does not
   verify delivery. A successfully established connection uses normal refresh
   and remains subject to existing permissions and revocation.

#### Fresh v11 installation

Use a dedicated approved test agent with no prior work, installation or
outstanding review. Verify the approved HTTPS origin and the current
invitation's company, agent and binding IDs. Read `binding.generation` from
the signed-in board at `GET /api/companies/<company-uuid>/agents/<agent-uuid>/muse-binding`.
Require the same unused, unexpired pairing. Do not guess the generation.

From an approved checkout, generate the installation instructions with
only these nonsecret values. The script reads local release files. It
does not create an invitation, verify the remote host or contact Muse.

```sh
node scripts/muse-fresh-install.mjs <https-origin> <binding-uuid> <generation> <company-uuid> <agent-uuid>
```

Keep the ticket and prompt out of the command, files and logs. Compare
the four public files under `/api/muse/v1/assets/11/` with the printed
SHA-256 values. In the private setup message, keep the original first
three paragraphs through the OAuth instructions unchanged. Replace the
entire section starting with `After consent, download the immutable asset10`
through the end with the generated text. Verify all IDs, the single original
consent request and the single v11 installation before sending. Stop on
any discrepancy. Never send both installation procedures.

The fresh client uses its own `v11/<binding-uuid>/` directory. The wrapper
takes only the binding ID. Verify authenticated status, the expanded task
operations and the actual registration. A separate wake must complete the
background test. Check a new assignment and its saved result before
qualification. A client declaration alone proves neither delivery nor readiness.

#### Upgrading a v10 installation

An upgrade keeps the existing v10 state directory, lock and journal. First
check that work, questions and uncertain operations have settled. Keep the
binding idle until both the installed client and the actual registration
agree. List hooks including disabled definitions and require one matching
hook, enabled every five seconds with no arguments. Retain its ID and
absolute path for cleanup. Leave all other hooks alone.

**File registration.** When Muse runs the client-owned private executable,
follow the [v11 instructions](../server/src/services/scripts/v11/instructions.md).
Pass the exact registered path to `upgrade --hook-script`, including any
numeric suffix. Check the returned `detectorScriptPath` against that path.
If interrupted, resume on that same path.

**Inline registration.** Some Muse installations take a `script` value and
save their own numbered copy with mode 0660. The client rejects this file as
an upgrade target. Keep its permissions intact. With an approved checkout,
generate the instruction for that specific connection on the operator's computer.

```sh
node scripts/muse-managed-upgrade.mjs <https-origin> <binding-uuid> <generation> <company-uuid> <agent-uuid>
```

The generator reads local release files and prints a prompt. Compare the
IDs with the paired scope and paste the prompt in personal Muse. Keep the
following two paths separate.

1. Muse owns the registered copy. Update it through `hooks.update` on the
   same ID with the exact two-line public v11 wrapper. Verify the listed
   copy's path, ownership, mode, hash and schedule before proceeding. An
   uncertain response requires a fresh listing. Never add a second hook.
2. The installed client owns the original 0700 source. Only after verifying
   the registered v11 copy, run the supplied upgrade on that private source.
   Check `detectorScriptPath` against the source. Both files must now have
   the same v11 hash. Record the actual registered path for removal.

If the update succeeds and local activation fails, a v11 wake can arrive
before the worker can pick up work. Keep the binding idle. Resume the same
procedure from the observed file pair. Stop on any discrepancy. A rollback
to v10 requires a new binding after outstanding effects are reconciled.
For either registration method, check the expanded catalog, end the setup
turn and verify that a new assignment wakes v11 independently and produces
the requested durable result.

After a verified background response, the agent can still be finishing setup. Wait for the agent to show ready. If an idle create or comment arrives during that transition, Paperclip allows up to one second for setup to finish before returning a retryable 503. Reuse the original request ID and payload. Paused or revoked agents cannot use this wait to regain access.

Managed work waits for normal admission and native acceptance. Progress,
questions, task documents and completion use the current assignment's authority
and durable receipts. Paperclip sees reported progress. Inspect private Muse
conversations and tool calls in Muse.

Native Muse document writes retain source trust. Higher-trust Muse readers cannot receive quarantined document bodies or revision summaries through direct reads or accepted-plan context. A later rewrite or promotion does not promote older revisions; explicit promotion applies only to the exact current revision. Historical content whose provenance cannot be verified is withheld with an explicit reason.

Stop revokes run authority immediately. Remote stopping is best effort, and unknown native effects or unconfirmed claimed work prevent overlapping dispatch. Reconnect does not clear those barriers. If you disconnect immediately after a successful reply, Paperclip checks for a committed run and an accepted result before asking you to confirm a worker stop. An unresolved operation, an unknown effect or a previous stop still requires review.

Disconnect revokes all OAuth authority immediately. A subsequent HTTP 410 from the public endpoint disables the detector. Authenticated post-disconnect cleanup is unavailable with Muse’s supported single Vault credential, so cleanup remains unconfirmed unless independently observed. Worker-reported quiescence, operator attestation, detector removal and authoritative native effects are separate evidence. Unknown Muse usage/cost remains unavailable.

## Reproducible verification

From the repository root, run these local checks with disposable data and a scripted peer. They require the native Runner and do not sign in to Muse.

```sh
node scripts/agent-preflight.mjs
node scripts/test-muse.mjs
node scripts/test-muse.mjs --chaos
node scripts/test-muse.mjs --recovery
node scripts/test-muse.mjs --workflow
node scripts/test-muse.mjs --performance
```

The first test command includes the installed client contract, report calibration, Runner, server and UI. The chaos command repeats the Runner and control-plane suites in three shuffled orders with retries disabled. Recovery exercises failed verification, restart and permission or lifecycle restoration in the normal server application. It prints a private temporary directory containing evidence and checks each suite’s cleanup record. These commands are separate from the operator-run live probe below.

The workflow command requires OpenSSL with `req -addext` support and the staged release Runner built by preflight. It starts a fresh local company, a temporary HTTPS board and the Runner callback server on loopback. A synthetic operator hires Muse through the invitation API. The scripted peer pairs, creates an unassigned task and adds one comment. It resends each command with the same request ID. The operator checks both receipts, assigns that task back, answers one question, reopens the completed task and corrects the brief. The operator then asks a simple question in a separate chat. The test checks the saved document, exactly two completed task runs, one chat run, one persisted final reply per turn and revocation. Keep the printed evidence directory private. This exercise does not measure personal Muse, a hosted controller or rendering in the browser.

The [scripted worker](../server/scripts/muse-workflow-client.py) loads the shipped Python client in a temporary home. The loopback peer supplies the decisions and HTTPS transport in place of personal Muse and Secure Vault. After the client runs `status`, the board must report version 10. All three turns must use inline pickup and an independent native acceptance. Before each acceptance the peer separately checks that reading the same assignment returns `already_presented` for the original revision without task content. These `duplicate-read-verified` checks stay outside the worker’s pickup read count. The worker uses the original saved offer.

The chat check verifies the full question survives the preview and reloads the answer from the conversation events used by the UI. Check the full and brief UTF-8 byte counts in each `client-pickup` step. Each `client-completed` step requires that repeating the entire completion helper sent no additional commands.

The performance command alternates 30 warm reads of each kind over local HTTP with scoped OAuth and PostgreSQL. It requires identical projections and zero native commands in this comparison. It also measures one cross-replica acceptance with the database notification and one with that notification deliberately dropped. Each must send one native command even after replay. A running controller uses the shared database notification listener when enabled. The durable queue check remains available on a missed notification. These measurements cover the control plane only. Measure actual wake, acceptance and visible answer time separately in the browser.

### OAuth exchange diagnostics

The agent's scoped Audit view records static `muse.oauth_code_exchange_rejected_*`
actions for a rejected exchange attributable to a persisted Muse code, grant and
binding. Each category is recorded once per binding generation, with the first
recorded attempt's handler-entry, decision, authorization and code-deadline times.
The `failedChecks` list contains observed failed predicates; overlapping checks
do not establish one exclusive cause. Public OAuth errors remain generic. A
successful exchange records `muse.oauth_code_exchange_succeeded` atomically with
code consumption and credential issuance.

Pairing precedes token issuance. An expired credential status without an observed
refresh deadline does not by itself prove revocation. Authorization codes expire
after one minute, including callback handling and admission-lock wait; the setup
ticket's ten-minute deadline is separate. Unknown codes, including expired rows
already pruned during registration, and missing historical binding linkage cannot
safely produce company activity.
Diagnostic storage failure also leaves no record. Absence of an event therefore
does not prove that no token request arrived. Activity contains no OAuth code,
verifier, token, request/client identifier, callback URL, header or secret hash.

Run the targeted protocol, Runner and UI tests before repository-wide checks. The receiver/client must remain behind the experimental feature until these real journeys are measured:

1. Pair from a current personal Muse chat, approve the hostname, then wait for an independent background reply.
2. Assign a real research task; verify a useful saved task document and native task finalization.
3. Have Muse ask a structured question, answer it in Paperclip, and verify continuation on the same authorized run.
4. Assign follow-up work and verify proactive task reading/commenting from a fresh Muse conversation without an incoming task.
5. Exercise reconnect, cancellation, stale contact and unconfirmed stop through the actual UI.

Preserve source/Runner revisions, exact environment, evidence mode, outcome receipts, interventions and latency. Record private provider behavior only when actually observed. Authenticated transport alone does not prove unseen private tool activity.

## Observed native workflow

On October 10, 2026, the scripted HTTP peer completed two ordinary native Muse
runs against integration revision `01ecffd32ab73d763c05ee0209e64d86b8ebdea6`
with smoke script revision `eb371d06673764fbdde7cc848ccf336bbd547c3a`.
The first run claimed its assignment, saved a document, received a structured
question answer through Paperclip, persisted and consumed the answer, and
finalized through the native Runner. Reopening the task produced one follow-up
run that read the new comment, revised the document and finalized. The browser
showed the answered question, task completion and document revision two.

This was a synthetic authenticated receiver, with no personal Muse model or
managed hook installed. Both runs committed native finalization; cleanup revoked
the test connection and left no uncertain work. It validates the Paperclip
workflow, not the personal Muse service or its five-second polling behavior.

## Bounded 24-hour probe

`scripts/smoke/muse-qualification.ts` is an operator-run receiver reliability probe using normal task APIs. It is not a registered Product E2E campaign and cannot substitute for the real journeys above. Authenticate through `paperclipai auth login`; the probe uses the saved operator credential and never accepts a Muse cookie or credential argument. State and retained evidence should live in a private directory outside Git.

```sh
node cli/node_modules/tsx/dist/cli.mjs scripts/smoke/muse-qualification.ts start \
  --state /absolute/private/muse-qualification.json \
  --api-base https://your-paperclip-host.example \
  --company-id COMPANY_UUID --agent-id AGENT_UUID \
  --core-revision EXACT_CORE_SHA --runner-revision EXACT_RUNNER_SHA \
  --environment self-hosted --evidence-mode live

node cli/node_modules/tsx/dist/cli.mjs scripts/smoke/muse-qualification.ts check \
  --state /absolute/private/muse-qualification.json
```

Start records a fixed server-owned deadline. Run `check` regularly during the experiment (for example every five minutes using the host's supported scheduler). Each eligible hour has one deterministic task identity. Slots 6, 7 and 8 are reserved for sustained idle. The test must show at least two continuous hours of healthy idle time during that three-hour window. The task queued in slot 9 must then succeed unattended. A lost creation response retries its original idempotency key. Pending work blocks later samples. At least twenty of twenty-one slots must succeed, and every attempted sample must pass unattended. No direct Muse chat may be used to make a sample pass.

The server's deadline fencing is independent of the watcher. `check` also performs deadline cleanup before task/document reads, so a broken sample cannot prolong the experiment. Use `stop` with the same state path to end early. `report` reads retained evidence without creating work. If a command is killed while holding its local state lock, verify it is no longer running before removing that lock; the server deadline remains authoritative.

Retain the detector's registered hook ID and exact script when installing it. After revocation and any qualification deadline, remove the detector in Muse. Use `hooks.list({ include_disabled: true })` to verify that the hook ID and script are both absent. An ordinary listing can hide a disabled definition.

In the agent's Muse connection settings, choose **Record detector removal observation**. If Muse copied the script to a numbered filename such as `paperclip-muse-<binding>-2.sh`, enter `2` for the suffix. Leave the suffix empty for the original filename. Compare the displayed path with the registered script before confirming. Enter the retained hook ID, actual UTC listing time and SHA-256 of the secret-free observation. Paperclip records the operator's observation as `operator_runtime_attestation`. This does not independently verify removal, worker quiescence or release of unknown native effects. Never replace the listing time with the submission time or force cleanup flags.

Use `--evidence-mode synthetic` for a scripted receiver. Synthetic evidence can calibrate the checker but cannot qualify personal Muse. The report independently requires full duration, native completion/document receipts, cadence coverage, sustained idle, and resolved remote uncertainty. It reports queue-to-offer, queue-to-claim, native acceptance, accepted result and full finalization latency separately. The requested interval remains five seconds; at least 90% of steady observed intervals must be at most seven seconds. Missing persisted contact evidence or any internal or boundary receiver gap longer than one minute fails qualification. Do not replace this with the prior sixty-second hook.

The v5 report matches every sample to the server’s assignment, run, issue and receipt times. Each request includes a unique marker that must appear in the first saved report read after completion. An empty or whitespace-only report fails the sample. A later correction cannot repair a failed sample. If the read fails or the response lacks a text body, the sample stays pending. Start a fresh campaign for v5. Older reports lack marker evidence.

Missing observations, recorded answers, human comments and board edits to the issue during the sample fail qualification, even after answer consumption or comment deletion. Paperclip cannot detect private nudges in Muse. Record any intervention separately and discard that campaign for qualification. Keep the underlying evidence private. The public report omits task, account and session IDs and credentials. Release also requires the independently verified product journeys. The prior stopped experiment's four replies do not count toward this probe.

Credential-free checker calibration:

```sh
node --test scripts/smoke/muse-qualification-report.test.mjs scripts/smoke/muse-qualification.test.mjs
```

Cloud must deploy the matching exact protocol manifest and preserve tenant authority. Its companion generator verifies parity with `packages/shared/src/muse-protocol.ts`. A connected receiver currently inhibits tenant sleep; unavailable ingress returns a retryable failure and never implies a delivered task.
