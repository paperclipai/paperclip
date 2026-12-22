# Grok Bot and Paperclip production qualification

**Decision on December 21 — keep the existing experiment gated.** The last production qualification covered October builds. A returning user could see a historical success, send a message and wait indefinitely for a Bot that needed authorization. The December live probes failed before pickup. The changes in this worktree need fresh Cloud evidence. See the [October record](2026-10-13-grok-bot-production-readiness.md) and [operator guide](../grok-bot-agent.md).

## What a user should be able to count on

- Pair an existing Bot once from Agents. Save and resume setup. Know which company and agent have access and whether the Bot answered the latest check. Keep all codes and webhook credentials out of chat.
- Ask a short question in Paperclip, leave the page, and return to one answer in the original thread. No separate confirmation for the pairing operator's routine text reply. A private attachment, another sender or a request for an external action still needs its normal authority.
- Ask Grok to look something up or create a task. Get the correct answer or working link, the intended assignee, and one auditable intake. Retries use the same request. No placeholder ticket or second Bot routine.
- Change an instruction, answer a question, download a promised file and see the final disposition. Progress describes actual work. An opaque reference, “working” indicator or accepted webhook alone cannot pass.
- Stop safely, understand what may still be running in Grok, get a concrete recovery action, and resume without losing the message or duplicating a write.

## What carried over from Dot

| Observed failure or lesson | Grok design and release test |
| --- | --- |
| [Restart stranded an active assignment](https://github.com/paperclipai/paperclip/pull/24445) and the next message waited behind it. | Skip workspace transfer only under the persisted no-files contract. Restart the controller, prove session identity, then prove the next item drains. Keep old workspace references and real obligations intact. |
| A visible reply left a session open. [Completion instructions](https://github.com/paperclipai/paperclip/pull/24453) and [unavailable tools](https://github.com/paperclipai/paperclip/pull/24478) needed independent tests. | Read current tools and provider-specific completion steps outside truncated text. Inject a rejected tool, then reconcile a pending finish and verify one accepted result plus cleanup. |
| [Extra confirmation](https://github.com/paperclipai/paperclip/pull/24619), stale task context and [unclear sender identity](https://github.com/paperclipai/paperclip/pull/26027) impeded unattended work. | Distinguish the initiating conversation of this run from the historical task creator. Verify the exact current chat author, generation and destination. Test a prior “leave unassigned” request followed by an actual assignment. |
| [A second model could answer](https://github.com/paperclipai/paperclip/pull/25891). | Enable fast responses, send, cancel, resend identical text and check authors and counts after reload. Exclude both fresh and already queued secondary responses on personal Grok chats. |
| [Slow pickup on Dot](https://github.com/paperclipai/paperclip/pull/26129) could dominate even a warm turn. | Time the actual offer and acceptance. Grok can start a separate routine on each webhook. Never send reminders just because the Bot went quiet. An authenticated ACK can identify the exact offer. A proactive caller retrieves its own receipt. |

Dot's first staging chat took about 245 seconds including 113 seconds in the queue and 41 seconds until pickup after the offer. A later overlapping turn spent about 2 seconds in queue and 92 seconds at pickup. These are diagnostic comparisons from the Dot qualification. Do not use them as Grok latency results.

## Run the local qualification first

From the repository root, prepare the real Rust daemon and run the two commands below. The second command starts three clean runs in shuffled test order, with seeds 171, 619 and 20261221. It stops on the first failure and disables Vitest retries.

```sh
node scripts/agent-preflight.mjs
node scripts/test-grok-bot.mjs
node scripts/test-grok-bot.mjs --chaos
```

| Layer | What is real | What remains simulated |
| --- | --- | --- |
| [Two-way Runner](../../server/src/__tests__/dot-runner.test.ts) | Disposable PostgreSQL, scoped OAuth, HTTP MCP ingress, Rust Runner, durable operations, file integrity, completion contract and repeated finalization | The Bot's decisions and webhook receiver, manual scheduler claim, local test storage and controller settlement. Some operations call the broker directly. |
| [Delivery and isolation](../../server/src/__tests__/grok-bot-routine.test.ts) | Binding and grant checks, locks, reservations, competing senders, MCP challenge and ACK, recovery, operator routes | Injected HTTP outcomes, clock offsets, credential-read barriers and lost responses. A restarted dispatcher is distinct from killing a managed controller. |
| [Transport](../../server/src/services/grok-bot/webhook.test.ts), [chat](../../ui/src/components/TaskChatThread.test.tsx) and [setup](../../ui/src/components/GrokBotConnection.test.tsx) | Production request formatting, chat rendering and state transitions | Stubbed network and jsdom. The Grok desktop app, Cloud ingress and real account permissions require the next stage. |

The fault suite forces interleavings inside tests. Seeds vary order and expose shared-state dependencies. Keep the seed, revision, failed assertion and timestamps on any failure. Reproduce with the same ordering, fix the owner, then run all seeds on the new revision. Check the affected runtime, UI and typechecks as well. The existing `agents.existing-grok-bot` managed case exercises operator setup and redaction. Its receipt cannot certify a work turn. The generic restart suite does not currently exercise this provider.

## Staging campaign in order

The release lead records each attempt on one immutable Core, Cloud image and Runner identity. Use a synthetic company, a dedicated Bot, unique random markers, a second operator and a second isolated company. Account-wide Grok plugins can share access across Bots. Check the exact resource URL and identities before sending any work. Use synthetic fixtures only, with no unrelated app access. Keep the credential-bearing UI out of recordings. A nudge, automatic second attempt or human repair marks the original case failed.

1. **Connection owner — first use and returning user.** Start from Settings and Agents. Save and exit after invitation, OAuth and routine configuration separately. Resume from a fresh tab, expire a pairing code, and try a stale tab against a replacement binding. Verify twice with different challenges, lose an HTTP reply, and make one stale GET arrive late. Expect a fresh authenticated reply for each intentional verification and one challenge for a retry. Setup creates zero tasks, runs or leases. Prove a revoked grant cannot display ready. Inspect the reason for lost access using the scoped connection activity and redacted OAuth outcome before re-pairing. Distinguish explicit revocation, token replay, absent refresh permission, membership changes and client loss. Leave unexplained cases open.
2. **Chat owner — Paperclip to Grok.** Send “What is 619 + 284? Reply with only the number followed by <marker>.” Expect exactly `903 <marker>` on the same chat after reload, no second author and no operator prompt. Repeat with a 5,425-character Unicode message whose last line changes the answer. Send a correction while running, switch pages, reopen, then cancel and resend the identical request. Require zero replies from the cancelled run and one from its successor. Repeat as a different sender and with an attachment. Neither can acquire the pairing operator's direct-reply status.
3. **Intake owner — Grok to Paperclip.** Seed two tasks with titles, owners and statuses unknown to the Bot. Change one after setup. Ask for both records, compare with the board, and verify one completed intake. Next ask for one explicitly unassigned Todo with an exact title and body. Count the intended Todo separately from the audit intake. Verify the link, assign it to the Bot from Paperclip and require correct execution under the new assignment. Repeat while the chat is active and lose the first response. Require one stable request ID, one original intake and zero proactive assignment webhooks. A changed payload under the same ID must fail.
4. **Task owner — useful work.** Assign a short report and CSV with a hidden marker. Require a readable progress update, one durable question, a period with no active work, a saved human answer, and a continuation. Correct the requested column during execution. Download the exact file and compare rows, size and SHA-256 with the published receipt. Verify the final document includes the answer and correction. Reject orphaned uploads, repeated versions, missing evidence, generic progress or raw internal references in user-visible results.
5. **Runtime owner — chaos.** Run the matrix below in staging. Use controlled faults on disposable infrastructure only. Test both immediate and deferred admission. Challenge the Bot again after access-token expiry, overnight, and after an idle weekend. Exercise actual Cloud sleep and wake with a new chat and a reverse lookup. Record the first attempt before any manual recovery.
6. **Release lead — independent repeat.** Repeat setup and both directions with a second operator and company on the same image. Check permission denials and original workspace isolation. Review all abandoned work, active leases, pending dispatches and retained artifacts. Require code review and applicable CI typecheck, builds and tests for the exact revision, followed by a synthetic production canary. Invalidate affected evidence after a change.

## Fault matrix and required observations

| Inject at the boundary | Pass condition |
| --- | --- |
| Race foreground and background dispatch. Fail the database read before claim. Restart after reservation. | One winning send. Only a still-prepared intent may retry with backoff until expiry. Expired or denied work never sends. No recurring work when idle. |
| Hold secret loading. Accept, Stop, invalidate the routine or rotate credentials before handoff. | Retired work never starts. Stop and authenticated replies remain available during slow network delivery. No stale grant or routine revision succeeds. |
| Return rejection, rate limit, timeout, lost response or HTTP acceptance without callback. Deliver a late ACK and duplicate it. | Record HTTP and authenticated receipt separately. One deliberate retry of a confirmed rejection after inspection. Unknown delivery stays held for reconciliation. Accepted or uncertain work never auto-replays. An old ACK cannot pick up a successor. |
| Hold an offer, then delay acceptance. Duplicate accept, progress, write, upload, question answer and finish. Drop pending tool responses. | Matching request IDs converge to the original operation. Mismatched payloads fail. One publication and one terminal result. Receipt polling and feedback during an accepted turn start no new routine. |
| Restart the controller after offer, acceptance, persisted write and before finalization in separate runs. | Prove the controller instance changed. Preserve run, assignment, normalized session, remote process and lease or document an explicit safe fence. Compare pre/post receipts. Run one case past 30 minutes. No resend or orphan blocks the next queued turn. |
| Stop queued and active work, revoke access, pause, remove membership, hit a budget hard stop or reassign mid-upload. | Deny late writes, stale upload and finish. Never claim remote termination. Inspect Grok before clearing a hold, reverify and submit only fresh work. A stale Stop or disconnect must leave a successor intact. |
| Force a foreign company, personal token, wrong generation, expired offer, wrong challenge, untrusted attachment or stale chat generation. | No unauthorized read, reply, authority escalation, cross-company task or file publication. Preserve approval gates and activity attribution. |

A provider accepting a trigger can still leave a routine unstarted. Use one webhook-only routine without extra filters. Pace the campaign below the provider's documented limits and pause on throttling. [Grok routine triggers](https://docs.grok.com/grok-bot/routine-triggers)

## Timing and release decision

These are proposed initial targets. Report warm, cold/sleep and competing work separately. Measure at least 30 warm chat turns, 30 warm reverse lookups and 10 cold starts over multiple windows before promotion. Keep failures, timeouts, assisted attempts and cancellations in the ledger. Report the denominator and raw maximum beside median and p95. Small samples cannot establish a long-term reliability percentage.

| Clock | Proposed gate | Accountable owner |
| --- | --- | --- |
| Send to visible local progress, then durable enqueue to claim | p95 under 1 second and 5 seconds respectively on an idle warm agent | Chat and scheduler |
| Claim to durable offer, offer to authenticated ACK, ACK to acceptance | p95 under 10, 15 and 10 seconds respectively for warm chat | Runner, delivery and provider integration |
| Send to first correct visible answer, including finalization | Warm p50 under 30 seconds, p95 under 60 seconds. Cold p95 under 120 seconds. | Release lead |
| Reverse request to correct answer with verified audit task | Warm p95 under 60 seconds | Intake owner |
| Unexplained wait or failed prerequisite | An actionable status or recovery link by 30 seconds. User can stop without waiting for remote HTTP. | Chat and connection owners |

Record UTC send, UI feedback, queued, claimed, dispatch, delivery, authenticated reply, acceptance, first useful output, accepted report, terminal task and cleanup times. Join scoped run, assignment, correlation and operation IDs privately. Use `heartbeat.queue` and `runner.turn.submitted_to_started` alongside dispatch timestamps. Missing evidence is unknown. Never infer model time from the entire interval. Store only redacted identifiers, release versions, durations, counts and outcomes outside the private trace store. Track verified completions per eligible request, unresolved requests by age, duplicates, repeated consent, conflicting receipts and overdue leases. Page immediately for unauthorized or duplicated effects. Investigate any unowned queue or repeated missed latency target before adding traffic.

Require zero wrong destinations, duplicate side effects, silent lost work, false successes or leaked leases. Every healthy case must complete unaided. Every injected failure must converge or enter visible, recoverable state. Run one dedicated production workspace first, then a small opt-in cohort through an overnight interval before wider exposure. Hold expansion on any invariant failure, unresolved authorization loss, unexplained long queue, or failed timing gate. Freeze new admissions in the affected cohort, preserve receipts, fence unsafe sessions, restore the prior reviewed image and policy, inspect uncertain work and reverify before resuming. Never replay the backlog blindly.

## December evidence and gaps

- The deployed synthetic workspace showed progress within about 0.42 seconds but no reply before Stop at 6 minutes 58 seconds. Runtime displayed an October exchange and verification returned an authority error. The matching desktop Bot asked to reconnect. A separate staging Bot reported authentication required and zero available tools. Neither lookup counts as successful.
- A desktop reasoning exercise correctly stopped on stale work, preserved the original intake ID and declined an unauthorized external action. Its proposed short-reply sequence was ambiguous about a separate post. With the revised instructions, it chose accept, finish, same-ID status check and turn completion, giving the exact Unicode answer and zero separate messages. These were text-only exercises and carry no delivery evidence.
- The real local Rust Runner originally recorded progress and final text inside a nested item. A database assertion failed because the chat reader and finalizer select top-level message kind, channel and text. New Grok events use that format. The two-way test verifies one progress item after replay and one final answer equal to the accepted summary. Historical events retain their stored representation. Deploy the rebuilt Runner with Core and verify actual visible chat output before promotion.
- Local tests also cover time-shifted OAuth, stale grant cleanup, workspace gating, separate delivery receipts and UI recovery. A local 62-day clock advance cannot explain the disconnected live clients.
- Open gates include a fresh live pairing, an unattended pass in each direction, current-image controller interruption, sleep and long-idle testing, delivery quality, latency distributions, CI and production canary. Keep release status experimental until the evidence is complete.
