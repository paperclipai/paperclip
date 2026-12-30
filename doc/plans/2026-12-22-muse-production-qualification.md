# Personal Muse in Paperclip

**December 22, 2026. The goal is production-level performance and reliability. This work leaves deployment and rollout settings unchanged.**
The December 22 baseline used client 10. The next candidate needs a verified client 11 installation, a rebuilt Runner and a fresh personal Muse account journey on the same Cloud image. The [operator guide](../muse-personal-agent.md) describes setup, the bounded probe and teardown. This plan covers the product decision.

See the [personal-agent playbook](../PERSONAL-AGENT-PLAYBOOK.md) for the shared
request and verification journeys.

## What a user should be able to rely on

- **Set up once.** Hire a named agent from Agents, approve the indicated scope, leave and resume setup. Know which company and operator are connected. A returning user can tell whether Muse can answer now and what to repair if it cannot.
- **Get one reply.** Send an ordinary message, leave the page and come back to the right answer in the original chat. See honest progress or a recovery action while waiting. A routine reply to the verified sender needs no second confirmation. Tool use and governed actions keep their own approvals.
- **Start from either side.** In a fresh Muse conversation, look up current Paperclip work, create one unassigned task and comment on it. Open it in Paperclip, assign it to Muse and get the requested work back. Repeating a request after a network failure must preserve its original identity.
- **Change course.** Answer a question in Paperclip, correct the brief during execution, then verify the saved document and the task’s final status. A correction must reach the current turn or remain visible for the next one.
- **Retain control.** Stop without waiting on a remote call. Understand when private work might still be running. Reconnect only within the correct company and never silently duplicate an effect.

## Lessons that set the acceptance bar

| Prior observation | Consequence for Muse |
| --- | --- |
| Dot’s first staging reply took about 245 seconds, including 113 queued and 41 from offer to pickup. Another turn moved the delay to pickup. | Time each stage independently. Show a connection link after 30 seconds in the queue or awaiting pickup. A five-second detector alone says little about completion latency. |
| [A stale workspace blocked the next assignment](https://github.com/paperclipai/paperclip/pull/24445). A reply could arrive while the original run still held the session. | Preserve controller and lease ownership. Skip empty workspace transfer only for a verified no-files contract. Require finalization and a successful successor after restart. |
| [Duplicate replies](https://github.com/paperclipai/paperclip/pull/25891), [ambiguous sender identity](https://github.com/paperclipai/paperclip/pull/26027) and [unavailable tools](https://github.com/paperclipai/paperclip/pull/24478) broke ordinary Dot conversations. | Give the verified current operator one reply path. Check long messages, blocked tools, same-text resends, attachments and current permissions. Compare both the stored result and the reloaded UI. |
| [Grok](2026-12-21-grok-bot-production-qualification.md) showed an old successful connection while the Bot needed authorization. One attempt waited 6m58s until Stop. The Runner’s old nested message shape also hid completed answers. | Verify background replies on new and returning installations. Separate pairing, contact, authenticated pickup, native acceptance, visible text and release of the run. Test the actual Rust event stream after replay. |
| [October Muse evidence](2026-10-13-muse-production-readiness.md) showed 317 short intervals on client 7 and an unanswered structured question. The previous stopped probe used a different cadence. | Start fresh. Exercise the real answer control promptly, verify consumption and require the promised report. Count neither historical window toward the new 24 hours. |

## December 22 staging findings

One returning personal account reconnected on a staging build that predates this candidate. The installed client was version 9. Its independent reply arrived 71 seconds after authorization. Use these observations to prioritize the next tests. Keep the private trace and tenant details outside this repository.

| Observed journey | Result and next owner |
| --- | --- |
| Short arithmetic chat | One correct reply survived reload. The run took 130 seconds, including 63 seconds from dispatch to native start. The chat sometimes showed startup after acceptance. **Chat and Runner** should compare event publication, execution projection and actual render timestamps on the rebuilt image. |
| Fresh Muse conversation | One unassigned task appeared on the board within 23 seconds. The exact Unicode comment and correct link were verified within 30 seconds. **Intake** should repeat with cold starts and a lost response. |
| Assigned task | Dispatch to acceptance took 69 seconds. The original run consumed the structured answer 29 seconds after resolution. It used a correction that changed the winning option, saved the correct document, finished in 233 seconds and cleared the queue without an extra run. **Receiver** should split this delay into detector, wake, first authenticated read, claim, acceptance and publication. |
| Stop and successor | The synthetic chat stopped during startup. The next chat waited over three minutes. Personal Muse reported a cleanup inspection denial and a safety notice on a new offer. Paperclip showed a healthy connection. The operator stopped the waiting turn. **Control plane and UX** should exercise these failures independently. The timing establishes neither causation nor a diagnosis from contact alone. |
| Independent work after Stop | A follow-up reopened the existing decision task. Native start took another 92 seconds after dispatch. The run finished in 210 seconds. Revision 2 preserved the answer and corrected data and added the requested backup sentence once. A reload showed no late replies from the cancelled chats. **Reliability** should repeat with cancellation after acceptance and a controller restart. |

Treat stalled acceptance as a release blocker. The current protocol cannot convey a private safety decision before acceptance. The candidate points to the personal main chat after 30 seconds. As a follow-up, evaluate an authenticated, idempotent refusal scoped to the exact offer, generation and operator. It must preserve safety checks, contain no private prompt or model output, prevent stale workers from settling newer tasks and leave an explicit user action. Test simultaneous Stop, refusal and acceptance, delivery loss and delayed receipts. Never attempt automatic resubmission to get past a safety decision.

Investigate the three successful handoffs first. All took over a minute between dispatch and native acceptance. Compare their timestamps against first authenticated read and claim before changing the polling interval. The local test for cancelling an unclaimed offer also reproduced a 403 on cleanup inspection with valid OAuth, no hold and successful subsequent work. Compare the original assignment’s actual claim and boundary records before classifying a live denial. Never attest worker shutdown from a status code.

## December 23–24 receiver qualification

The 24-hour receiver probe passed 3 of 21 eligible hourly
slots. Three attempts failed before pickup and 15 slots were missed. The
detector gap reached 5 hours 35 minutes, the post-idle attempt failed, and
the deployed build changed during the window. The probe failed qualification.

## Bottlenecks and regression checks

| Bottleneck | Candidate behavior | How to verify |
| --- | --- | --- |
| A stale offer or old result could hide a correction until the 30-second reminder. | Select the newest eligible wake while preserving ordered mailbox delivery. Ignore expired offers. | Put a correction behind an acknowledged offer and an unacknowledged result. Check the new wake on the next poll, stable deduplication, and rearm of a still-live lost offer. |
| One temporary server error suppressed six five-second polls. | Retry on the next tick with increasing backoff during an outage. | Inject a 503, then recover. Verify that 429 and denied requests still back off and that only 410 requests removal. |
| The model received every tool schema before accepting. | Keep the full assignment privately. Show tool names, the message, agent instructions and completion requirements at pickup. Show the completion tool when native acceptance succeeds. | Compare UTF-8 bytes and exact content in both task turns. Repeat with long text in the real provider and check for clipping. |
| Direct chat loaded general reference material even for a short answer. | Check the pairing operator, destination and standard chat directive before shortening the preview. Preserve the full offer and show the exact acceptance and completion commands. | Compare a third, direct chat turn with the saved offer. Check the entire question, one answer and no duplicate commands. Keep the full text for ambiguous or edited directives. |
| Local receipt reads waited for the next poll. | Wake the matching waiters after the result commits. Recheck durable state and authority. | Suppress the fallback timer and require one accepted native command, including replay. Check handoff with the fallback enabled. |
| A request on a different replica could return pending before the two-second owner check. | Send a scoped commit notification through the existing database listener. Allow a full fallback cycle with fewer receipt reads. | Compare delivered, duplicated and dropped notifications using independent broker instances. Require one native send. |
| The chat could stay in startup after native acceptance. | Publish a refresh after each committed offer and acceptance. | Verify one event per transition under replay. Measure the rendered state on the deployed build. |
| The worker had to copy a canonical report between tool calls. | The completion helper checks the mailbox, journals both requests, waits briefly for unsettled results and forwards only the accepted report. | Lose each acknowledgement separately. Inject Stop and a correction before proposing completion. Require one final reply after helper replay. |

## Candidate changes and the next timing comparison

- **Connection.** Commit the first eligible public check immediately. Confirm that a separate authenticated wake still proves readiness. Repeat with verification unavailable, with a membership downgrade and with Pause between contact commit and verification. One restored connection should issue one challenge without another contact. Background polling must remain quiet during a hold.
- **Receiver.** Compare the current version 9 client with a new version 10 installation on the same candidate server. Publish all four exact version 10 asset paths in the Cloud ingress manifest before issuing the new setup prompt. Keep the older paths working. Compare single-offer pickup and mixed control batches. The single-offer path saves one authenticated request. Require the same task authority and a separate native acceptance on both clients.
- **Runner.** Check that replaying a command returns the existing receipt without replacing an unchanged checkpoint. Normal state changes must still survive restart. The shared checkpoint writer handles all external providers, so include Dot and Grok replay checks.
- **Evidence.** Preserve database timestamp precision when checking human comments and edits at the end of the window. Count a deleted comment just before the deadline. Exclude a comment after it. A private nudge still requires a manual entry.

With operator-configured OpenTelemetry, group `muse.handoff.signal`, `muse.handoff.mailbox`, `muse.handoff.inline`, `muse.handoff.read`, `muse.handoff.claim`, `muse.handoff.accepted` and `muse.handoff.result` by the existing hashed `paperclip.task.run.run_id`. Compare the earliest timestamp of each phase with the qualification record. The signal marks a committed public wake reference. Repeated polls for the same reference add no signal span. A subsequent attempt means the reference rearmed. Mailbox marks an authenticated page with an assignment reference. Inline or read marks a successful projection. Claim marks a new persisted acceptance request. Accepted marks the native acceptance receipt. Result marks the native finish receipt. Replaying a settled command adds no new transition. Use the first qualifying observation per run and retain retries separately. These observations cannot prove when a model saw the prompt. Join claim, native acceptance and finalization from the assignment record, then check when the user actually saw the answer. A missing observation remains unknown.

## How to reproduce the local checks

Run from the repository root in a prepared worktree. Use the pinned pnpm version. The commands below require local sockets and disposable PostgreSQL. They do not pair a personal account, deploy or send a live message.

```sh
node scripts/agent-preflight.mjs
node scripts/test-muse.mjs
node scripts/test-muse.mjs --chaos
node scripts/test-muse.mjs --recovery
node scripts/test-muse.mjs --workflow
node scripts/test-muse.mjs --performance
node scripts/test-grok-bot.mjs --chaos
```

| Owner | Evidence produced | Limits |
| --- | --- | --- |
| Client and setup | Python contract for the [installed client](../../server/src/services/scripts/v10/client.py), invitation UI, protocol manifest, synthetic probe and grader | Scripted HTTP and jsdom cannot prove a personal installation, hostname approval or background wake. |
| Runtime | [Muse Runner driver](../../packages/paperclip-runner/src/drivers/muse/runnerd-muse-driver.test.ts) with a real Rust daemon, progress and final items, continuation and receipt replay | The provider side is scripted. A daemon test alone does not prove publication in a deployed chat. |
| Control plane | [Muse control tests](../../server/src/__tests__/muse-control.test.ts) with real PostgreSQL, OAuth, HTTP, concurrent retries after a committed response is lost, cross-company denial, fencing and deadlines | Some cases call the broker directly. The simulated gateway returns 503 after commit. No real network outage or provider decision is implied. |
| Chat and scheduler | Delayed pickup, fast-response suppression, cancel controls, managed workspace selection and permissions | Component and service tests require separate browser and managed-controller acceptance. |
| Performance | Compare 30 paired warm local OAuth reads and measure cross-replica acceptance with and without a delivered notification | Excludes provider scheduling, Secure Vault, network delay to the tenant, private worker approval and rendering. |
| Recovery | The recovery command starts fresh local databases and checks the ordinary application’s failed verification retry, reconstructed owner, permission restoration and lifecycle restoration. It requires cleanup evidence for all three cases. | The app and database are real. Provider contacts are scripted. Keep the printed evidence directory private. |
| Two-way workflow | [Disposable application](../../server/scripts/muse-runner-lab.ts) and [HTTP receiver](../../server/scripts/muse-runner-smoke.ts) driving the installed Python client with a fresh hire, scoped OAuth, proactive intake, assignment back, a structured question, two report revisions, a direct chat answer and durable final messages | Requires OpenSSL and the release Runner. The operator session and receiver are synthetic. Reload the actual chat independently in staging. |

Chaos mode uses fixed fault injections inside tests, then varies order with Vitest retries disabled. Muse repeats the Runner and control suites with seeds 171, 619 and 20261222. Grok repeats its routine and Dot Runner suites with 171, 619 and 20261221. Use `node scripts/test-grok-bot.mjs` for Grok’s broader local checks. Keep the first failure, original seed, environment and source identity. Reproduce that order, repair the owning module, then rerun the affected set. A shuffled order is not a substitute for a process kill or a day of operation.

## Staging sequence and handoffs

1. **Release lead prepares the image.** Record Core and Runner commits, Linux package and Cloud image digests, exact [ingress routes](../../packages/shared/src/muse-protocol.ts), installed asset version and flags. Verify that the public host routes to the right tenant. Check that an unavailable tenant fails retryably. A connected receiver currently inhibits tenant sleep. Measure that cost and test recovery on isolated infrastructure. Keep deployment policy in Cloud.
2. **Connection owner proves first use.** Use an approved personal account, two disposable companies and two operators. Use synthetic text only. Start with a fresh hire on managed infrastructure and repeat with a returning installation. Save and resume before and after OAuth. Expire the 10-minute pairing ticket and the separate one-minute code. Race a stale tab against a replacement. Verify a single scoped install, a fresh authenticated challenge answer and zero runs from setup. Exercise refresh after 15 minutes, revocation, membership loss, pause and a weekend idle period. Verify the 30-day inactivity rule with a controlled clock separately from real elapsed observations.
3. **Chat owner proves Paperclip → Muse.** Ask “What is 619 + 284? Reply only with the number followed by <unique marker>.” Expect exactly `903 <marker>` once after reload, with the right author and thread. Repeat with 5,425+ Unicode characters where the last line changes the answer. Correct the request during execution, switch tabs, Stop, then resend identical text. Require zero late replies from the stopped run. Repeat with an attachment, different sender, old generation and batched wake. None inherit the direct operator’s reply status.
4. **Intake owner proves Muse → Paperclip.** From a fresh conversation with no incoming assignment, read two seeded tasks. Change one after pairing so cached guesses fail. Check title, status and owner. Request one specifically unassigned Todo and one exact comment. Verify the link, activity actor, responsible operator, body and counts after reload. Lose the first response, retry unchanged, then retry with a changed payload. Expect one effect and a conflict on the change. Assign that same task to Muse in Paperclip and verify the new instruction wins.
5. **Workflow owner proves useful completion.** Ask for a short report comparing two synthetic options, with a required audience choice. Observe meaningful progress and one structured question. Answer through the normal UI. Confirm the original run consumes one canonical response. Change one criterion during work. Read the final document, verify the answer, correction and marker, and compare its bytes to the retained hash. Reopen and revise it once. Verify disposition, session closure and a subsequent successful assignment.
6. **Reliability owner runs the matrix below.** Use one controlled fault per attempt before combining faults. Preserve the first attempt even after successful repair. Re-run both directions with the second operator and company. Do not touch a shared production controller or use real customer tasks.
7. **Release lead runs a dedicated soak.** Use a separate approved binding for the [24-hour probe](../muse-personal-agent.md#bounded-24-hour-probe). Its deadline revokes that binding. Do not mix drills or manual prompts into it. Review the first attempts, teardown and performance independently before any canary.

## Faults to inject and how to judge them

| Boundary | Injection and required result |
| --- | --- |
| Detector and worker | Drop, delay and duplicate signal polls. Return 429, 503 and malformed content. Empty or failed checks stay quiet. A public check never authorizes a read, marks ready or starts work. After restoration, prove a fresh authenticated reply without nudging Muse. |
| Admission and commands | Race two claimants, return a result before dispatch, lose accept or finish acknowledgements, then duplicate progress, a document write and completion. One owner and one effect must survive. Unknown outcomes remain held for receipt reconciliation. Never generate a fresh ID to escape uncertainty. |
| Correction and question | Deliver a follow-up just before and just after the final history read. Only returned comment IDs can be consumed. Unread corrections remain queued. Delay, replay and contradict the answer. One canonical input resumes one turn, including after a restart. |
| Real controller failure | Kill the isolated controller separately after offer, acceptance, document commit and accepted result. Keep one turn open past 30 minutes. Record changed controller identity plus run, assignment, session, remote process, lease and receipts before and after. Require verified continuation or an explicit safe stop. Then drain the next turn. |
| Rejection and scope | Deny a tool, revoke the operator grant, remove membership, hit the budget limit and reassign mid-run. Try a foreign company, stale generation, private task and quarantined revision. No leaked text, late write or false completion. Surface the reason and a safe recovery action. |
| Stop and teardown | Stop queued and claimed work, revoke access with a poll in flight and reconnect from an old tab. Check immediate local denial, outstanding effects, actual worker state and detector removal separately. A disabled hook or a reconnect cannot prove quiescence. |

## Next candidate after the failed unattended run

Keep the v10 failure in the release record. Qualify the v11 client and matching
Core, Runner and Cloud revisions together. Record build changes, each attempt,
operator intervention and missing observation privately. The following checks
are independent gates.

| Case | Test on a dedicated staging connection | Release evidence |
| --- | --- | --- |
| C01 and C02 | Complete setup, reload and assign a marked task without a nudge. | Exact installed versions, verified background reply, accepted assignment, one saved document and released resources. |
| C11 | Change the owner, latest comment and plan after setup. Ask about each by title and by ID, including during an accepted assignment. | Current answer and working link. No new task, run, workspace or wake. Private chats and foreign tasks remain inaccessible. |
| C12 | Create an unassigned Todo, add a comment, resolve a human and an agent, assign a Backlog item, then edit and promote it to Todo. Drop responses at task commit and queue admission. | One effect per request, no extra intake, no Backlog wake, one eligible assignment wake. Replays after access loss disclose nothing. |
| C03 and C04 | Delegate a deliverable, then request existing work. Include an authorized synthetic source accessible only through Muse. | One intake for new work, reuse for existing work, one report, saved artifact, correct attribution. |
| C05, C13 and C15 | Race direct changes against claim in both orders. Send corrections across acceptance and report, then restart the controller. | New overlapping writes fail. Each consumed ID and revision has a matching history receipt and an explicit v11 acknowledgement after a durable save. Unread input survives. Reload shows a single corrected answer. |
| C06 and C14 | Exercise Stop, consent loss, session expiry, restricted access, an approval hold, a same-turn question and an actual handoff. | No late effect or workaround. Check the remote stop and cleanup evidence separately. |
| Background delivery | Test cold pickup, sleep and expiry after all short journeys pass, then run the bounded campaign below. | Track contact, authenticated mailbox read, claim, native acceptance, result, persistence and cleanup separately. Require slot 9 after the full verified idle interval. |

## Measurement and promotion

These proposed release targets still need measurement on Muse. Collect at least 30 warm short chats, 30 warm reverse lookups and 10 cold starts across multiple windows. Report competing-work and long tasks separately. Save timestamps, request and receipt linkage, expected and actual outcome, cancellations, manual help and failures in private evidence. Publish counts, failures, p50, p95 and maximum with each denominator. An attempt with no reply remains a failed attempt even when a latency percentile cannot include it.

| Clock | Target | Escalate to |
| --- | --- | --- |
| Send to visible local acknowledgement | p95 under 1 second | Chat |
| Durable enqueue to offer, offer to claim, claim to native acceptance | Warm p95 under 15, 15 and 10 seconds respectively | Scheduler, receiver, Runner |
| Send to first correct visible short answer | Warm p50 under 30 seconds and p95 under 60 seconds. Cold p95 under 120 seconds. | Release lead |
| Reverse lookup to correct visible answer with readback | Warm p95 under 60 seconds | Intake |
| Unexplained wait | Actionable connection state by 30 seconds, Stop available | Chat and connection |

The v5 probe reports queue, pickup, acceptance, work and finalization intervals. Measure the last UI render independently. Require exactly 24 hours, at least 20 of 21 distinct eligible hourly slots, every attempted task completed unattended in one assignment with its own marker in the report, and at least two continuous verified idle hours. Reserve hours [6, 9). Require complete evidence, at least 90% of steady intervals at most seven seconds and no internal or edge gap over one minute. Require deadline enforcement within one minute, revoked authority, timely detector-removal evidence and no unresolved worker or native effects. Check reported human interventions against the private ledger. A private nudge in Muse is invisible to Paperclip.

**Stop promotion** on a missing or duplicate effect, wrong destination, leak, stale authority, unexplained intervention, orphan, timing miss or incomplete evidence. Preserve failed attempts. The probe alone cannot certify the four required live journeys. Require independent review of research, clarification, follow-up and proactive work, final-revision CI, Linux packaging and a scoped synthetic production canary before widening access. Revalidate after changes to code, assets, permissions or deployment. During rollout monitor the age of the oldest offer, acceptance and finalization waits, credential failures, unresolved holds and receiver gaps per tenant. On regression pause new admissions, keep Stop and receipt reconciliation available, revoke affected credentials as needed, restore the last verified compatible image and repeat the failed journey before resuming.
