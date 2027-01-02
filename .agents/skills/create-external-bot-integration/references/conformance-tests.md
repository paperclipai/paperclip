# External-bot conformance and qualification

## Contents

- [Keep the evidence levels explicit](#keep-the-evidence-levels-explicit)
- [Minimum real-provider journeys](#minimum-real-provider-journeys)
- [Personal agent requests and mixed work](#personal-agent-requests-and-mixed-work)
- [Select additional rows from the capability contract](#select-additional-rows-from-the-capability-contract)
- [Record evidence that survives a handoff](#record-evidence-that-survives-a-handoff)
- [Measure each delivery stage](#measure-each-delivery-stage)
- [Historical Paperclip test entry point](#historical-paperclip-test-entry-point)

## Keep the evidence levels explicit

| Level | What it proves | What it does not prove |
| --- | --- | --- |
| Unit / contract tests | Schema, policy, state transitions, selected races | Real provider or deployed routing |
| Scripted client + actual Rust/DB | End-to-end protocol and ordinary tool/finalizer integration | Provider tool loading, wake behavior, browser setup |
| Scripted client + managed sandbox | Remote artifact/transport, placement, cleanup | Actual external bot or Cloud tenant ingress |
| Actual bot + test drive | Provider behavior, real event/tool loop | Published app image or fresh tenant behavior |
| Actual bot + deployed tenant | Named deployed candidate and selected journeys | All accounts, long-duration reliability, public distribution |

For UI, a Storybook fixture proves a rendered state, not that the backend reaches
that state. A deep link that bypasses onboarding does not prove discoverability.

Use the current repo's `paperclip-evals`, `add-runner-eval`, and
`add-product-e2e-eval` procedures when relevant and available. Locate an existing
case before adding a new fixture. The recipes below specify outcomes; adapt their
tool calls to the actual provider. Do not infer live success from this document.

## Minimum real-provider journeys

### C01 — first connection from a fresh invitation

Start with a synthetic company and no binding for the new agent. Enter through
ordinary agent creation, not its runtime deep link. Generate the prompt and give
it to the real bot. Use only the human actions agreed in the release contract.

Verify the scoped grant and a real read. Test the provider's wake path
(subscription, routine or detector) and match the authenticated reply to its
readiness challenge. Finish setup and reload to confirm the saved binding
and ready agent. Do not create a work
task or allocate a sandbox for the readiness challenge. Save the action log and
final screenshot. Record app attachment, reboot, manual consent, or inbox nudges
as interventions. A repaired setup can pass functionally while failing first-try UX.

### C02 — Paperclip assigns useful work with no chat nudge

Create an ordinary task with a fresh synthetic nonce. Example:

```text
Calculate 17 + 25. Write a task document named integration-proof containing
“17 + 25 = 42” and the nonce <RANDOM_NONCE>. Read it back and finish using the
assignment's completion contract. Use no workspace or attachment access.
```

Assign through the normal UI/API and wait for the supported event path. Verify
explicit acceptance, agent/run attribution, document contents and revision count,
canonical completion receipt, run success, task disposition, and cleanup. A
nonce-specific artifact proves the correct task was processed. Do not submit its
result through a connector yourself and describe that as the bot's execution.

### C03 — bot accepts delegated work while idle

With no active assignment, tell the real bot:

```text
Compare the conclusions in <TASK_A> and <TASK_B>. Save the differences and the
source links as a Paperclip task document. Send me the link to your finished work.
```

Require one visible bot-authored intake, ordinary admission, one accepted run, the
correct saved document, a working link, completion and cleanup. Repeat the intake
request with the same stable request ID before and after completion. Require the
original receipt and unchanged task and run counts. A changed payload under the
same ID must fail. Send a second request for work already assigned to that bot
and verify it reuses the existing task. Simulate admission failure and require an
actionable terminal result. Where the provider returns the proactive offer to the
originating conversation, verify that delivery starts no extra wake or routine.

### C04 — use native capabilities and bring back the result

Use a user-authorized synthetic source in a native tool already connected to the
bot, deliberately absent from the Paperclip assigned-app catalog. Ask a question
whose answer requires that source. Require the actual native read and a useful
result persisted on the Paperclip task. Keep data/destination authority explicit;
do not create a new third-party grant solely to make this test pass.

Run once after a narrowly scoped qualification test ends. Failure if the bot says
it lacks the tool merely because Paperclip does not list it. Also verify the
bot cannot substitute another Paperclip identity to bypass a denied operation.

### C05 — follow-up plus a real controller restart

Have the bot accept a task and report readiness once, then wait for a normal task
comment. Capture run/assignment/session, sandbox lease, Runner marker/PID/birth
fingerprint, and controller identity. Restart the owned controller and verify
that it actually changed. Wait through a realistic bounded reconnect gap.

Post the resume instruction as an ordinary Paperclip comment. Require the same
assignment/session/Runner, read of that exact comment, one document result, one
finalization, one task run, and released resources. A dev supervisor that kept
the controller alive invalidates the experiment. A new run completing the task
is retry evidence, not recovery evidence.

Separately force the comment to arrive at completion: unread comments survive
for the next turn; comments read by the active assignment do not run twice.

### C06 — stop and revoked authority

Cancel a synthetic active assignment, then attempt an effect using its old
authority. Verify rejection, fence delivery/acknowledgment, terminal run/assignment
reconciliation, and resource release. Repeat protocol tests for pause, reassignment,
membership loss, revoked grant, refresh replay, and budget stop as applicable.
Do not report global provider termination without provider-level evidence.

## Personal agent requests and mixed work

Select the direct cases whose operations the provider actually supports. Record
missing coverage explicitly. Use synthetic tasks, names and contents that the bot
has yet to see, and change a fact after pairing to test live access.

### C11 — personal agent answers from current Paperclip records

From an idle provider conversation ask “Who owns <TASK_ID>, what is its status,
and what did its latest posted comment say?” Verify the actual answer, task link,
authority and absence of any new task, run, lease or outbound wake. For providers
with task search and document reads, repeat by title and ask for a fact available
only in the current document revision. Verify that the same request for a foreign
company or private chat returns no protected data.

### C12 — personal agent makes the exact requested change

Ask for one task with an exact title and body. Include a status and human
assignee where supported. For an unassigned-only provider, verify the saved
task is unassigned. Request an edit where supported, then one comment. Verify the original
task identifier, correct changes, one comment, named-agent attribution, and zero
intakes. Lose the response to each operation after commit and resend with its
original request ID and arguments. Require the original receipt with no duplicate
effect. Try changed arguments with the same ID and expect a conflict. Give a new
authorized correction its own ID once the original outcome is known.

If supported, create an assigned backlog task and check for zero wakes. Then
perform a change that ordinarily schedules work, such as assigning a ready task
to the connected agent. Require one normal assignee wake. After pickup, retrieve
the original receipt with the same request ID and arguments while the connection
and task access are valid. Verify zero additional wakes.

### C13 — separate question and correction during assigned work

Hold a live ordinary assignment open. Ask a separate question in the bot's own
conversation about another permitted task. Where supported, require the right
answer with unchanged task and run counts and no cross-talk with the assignment.
Attempt a fresh direct write while the same agent is active. Check the fence and
confirm the requested effect is absent. Race direct-write reservation against
assignment claim and verify whichever wins settles without overlapping effects.

Post a correction through the Paperclip task thread while the assignment is active.
Verify the running agent consumes the exact correction and saves the corrected
result once. Where inline feedback is supported, test an eligible correction with
its exact receipt and an overflow or truncated correction that requires a bounded
read. Send two corrections to the same chat, one before acceptance and one
after acceptance but before the report. Confirm the actual event order.
Replay delivery after completion and require exactly one run and reply when
both messages were consumed. Separately confirm an unread correction remains
eligible for the next turn. Test a review or recovery hold and require the applicable direct
reads and writes to respect it.

### C14 — approval and human-input holds

Use a delegated task with one required approval and a question whose answer is
needed in the deliverable. Verify the durable requests, visible blockers and no
gated effect while waiting. Have the authorized person respond and check that the
saved work resumes and publishes one result. In a separate run deny or stop the
request and verify zero gated effects. From idle, try an approval-controlled task
change through a direct tool and confirm that the normal approval rule applies.
Record any provider approval prompt and intervention separately from the
Paperclip decision.

### C15 — Paperclip chat receives one persisted answer

Where supported, send a short synthetic question from the verified pairing
operator in their Paperclip chat. Reload and verify one answer in the same thread
from the connected agent, no second reply and no routine confirmation prompt.
Send a correction while active. Check the final answer uses the latest effective
instructions. Cancel and resend identical text, then require no late reply from
the cancelled run and one reply from its successor. Repeat with a second
authorized sender and separately with a synthetic attachment. Both cases must
follow their normal permission checks.

## Select additional rows from the capability contract

| ID / boundary | Stimulus | Required observation |
| --- | --- | --- |
| O01 pending renewal | Expire code while dialog open; reopen after refresh | Fresh usable prompt, same agent, no error-as-normal-flow. |
| O02 race | Pair while another tab renews | Completed binding preserved; no two active grants or renewal loop. |
| O03 lifecycle | Preparing, verifying, manually paused, awaiting approval | Setup allowed only in legitimate setup states; Done waits for readiness. |
| O04 provider runtime | Install/update plugin while bot conversation active | Actual new action usable; catalog refresh/attachment instructions truthful. |
| O05 lifetime | Rotate refresh token; replay old token; simulate long inactivity | Policy-specific renewal works; replay/revocation deny access; expired grants not revived. |
| O06 optional avatar | Same upload twice, other agent/company, restricted token, export/import | Self-scoped, normalized, idempotent; no private asset ID portability leak. |
| D01 event duplication | Duplicate and reorder signed event deliveries | Same mailbox/assignment processed; no duplicate effects. |
| D02 event delay | Deliver after acceptance deadline or during reconnect | Stale offer rejected/reconciled; no new authority from an old event. |
| D03 resubscribe | Subscription expires with outstanding work | Reverification and fresh reference to existing work; no replayed effects. |
| D04 cursor concurrency | Commit two mailbox writers around an inbox read | Cursor cannot skip a later-committed result. |
| D05 callback authority | Failed ownership challenge, wrong signature, replay where applicable | No unverified subscription or unauthorized state transition; correct signing material stays secret. |
| D06 callback egress | Private-address destination, redirect escape, timeout, repeated failure | Destination policy enforced; bounded attempts and visible failure; no internal-network access. |
| R01 response loss | Drop response after a document mutation | Same ID retrieves same effect/receipt; revision count stays one. |
| R02 ambiguity | Kill controller after external mutation starts | Unknown outcome surfaced; no automatic second effect. |
| R03 definite error | Read a nonexistent file/skill | Terminal bounded error; later tools and finish still work. |
| R04 stale controller | Late callback after ownership generation changes | Cannot overwrite newer state; late effect evidence retained. |
| R05 missing checkpoint | Remove/mismatch recovery evidence after dispatch | Reconciliation required; no replacement assignment disguised as resume. |
| R06 completion order | Finish with pending tools or changed report | Rejected until contract satisfied; canonical result retained. |
| R07 shutdown | Acknowledged shutdown before monitor's next poll; absent exit code | Clean exit recognized only with authenticated terminal evidence. |
| A01 identity | Cross-company IDs, wrong agent/resource, invalid pairing hint | Denied by server; no authority selected by caller fields. |
| A02 review/people | Review another agent's task; assign to a human | Legitimate mode-specific access works without granting unrelated task writes. |
| A03 live grant loss | Revoke setting/grant during a protected read | No new protected response after revocation. |
| A04 API fallback | Try file download/upload through generic API tool | Same attachment/workspace rules apply; no alternate-path bypass. |
| S01 skills/apps | Pinned synthetic skill; assigned gateway tool; tool revocation | Correct version/digest and normal gateway auth/receipts; stale catalog can't override authority. |
| F01 attachment | Answer only on page two; corrupt/hash-changed/oversized files | Correct bounded paging and integrity errors; no data from another task. |
| F02 artifact | Produce and register output | Downloaded bytes and SHA-256 match; task links the usable work product. |
| W01 workspace | Traversal, symlink, instance config, credential access | Confined or denied across every file and upload path. |
| W02 commands | Detached descendants, timeout, cancellation | Supervisor and descendants contained/terminated; unavailable platforms fail closed. |
| W03 concurrent edits | Two writes with same observed hash | At most one commits; second sees conflict. |
| C07 placement | Idle reads; many tools/messages in one active task | No idle compute; same admitted Runner/lease reused. |
| C08 artifact mismatch | Managed image contains pre-provider Runner | Capability/digest check rejects before advertising work. |
| C09 terminal failure | Allocation timeout, failed admission, orphan offer | Clear terminal receipt, no blocked future work, tracked cleanup. |
| C10 deploy | Fresh tenant and shipped images through real ingress | OAuth, anonymous consent, both work directions, and cleanup pass. |

Long-duration subscription/refresh tests need real provider time as well as fake
clock unit tests. Select a duration consistent with the release claim; a five-minute
demo does not establish multi-day availability. Do not leave a paid soak running
without authorization, ownership, limits, and a supported monitoring mechanism.

## Record evidence that survives a handoff

Use one row per case and candidate; do not combine incompatible partial runs into
one green campaign. A useful record is:

```yaml
case: C05
candidate:
  appCommit: <sha>
  ingressCommit: <sha-or-not-applicable>
  appImageDigest: <digest>
  runnerArtifactDigest: <digest>
environment: <tenant-or-isolated-instance>
client: actual-provider # or scripted
startingState: <fresh/connected/accepted/etc>
identities:
  run: <id>
  assignment: <id>
  session: <id>
  lease: <id>
  controllerBefore: <id>
  controllerAfter: <id>
  processFingerprintBefore: <redacted-reference>
  processFingerprintAfter: <redacted-reference>
interventions: []
observed: <receipts, document revisions, task state>
evidence: <log/screenshot/artifact links>
cleanup: <released/destroyed/pending with provider receipt>
outcome: PASS # FAIL / BLOCKED / UNVERIFIED / NOT_APPLICABLE
limits: <which release claims this does not establish>
```

Keep secrets, callback signing keys, access/refresh tokens, pairing codes, and
private source data out of reports and public PRs. Internal IDs may belong in a
private qualification record; follow the repo's public issue/PR rules.

## Measure each delivery stage

Record UTC times for user send, enqueue, claim, durable offer, outbound wake HTTP
start and response, first authenticated provider call for that offer, managed
acceptance, first useful output, saved result verification, terminal disposition
and cleanup. Join the exact case, binding generation, assignment and request IDs
in private evidence. Use the equivalent provider contact signal for native
receivers. A webhook success, authenticated wake acknowledgment and accepted
assignment attest to different stages. Check the final answer after reload or
download the artifact and compare its contents and receipt.

For direct questions and changes, measure authenticated call and verified saved
result or answer. Mark unused assignment stages inapplicable. Mark missing
observations unknown. Report warm, cold and competing cases separately, including
failed, timed-out and assisted attempts. Set release thresholds in the candidate's
qualification plan. Local evidence and proposed thresholds carry no production
latency guarantee. [Grok Bot qualification plan](../../../../doc/plans/2026-12-21-grok-bot-production-qualification.md)

## Historical Paperclip test entry point

The October 9 integration used `server/src/__tests__/dot-runner.test.ts` for
actual Rust/PostgreSQL tests and an opt-in private Daytona case:

```sh
pnpm exec vitest run server/src/__tests__/dot-runner-part-5.test.ts -t 'private Daytona Rust'
```

That candidate read `PAPERCLIP_DOT_DAYTONA_LIVE=1`, `DAYTONA_API_KEY`, an immutable
`PAPERCLIP_DOT_DAYTONA_IMAGE`, optional `PAPERCLIP_DOT_DAYTONA_RUNNER_BINARY`, and
`PAPERCLIP_DOT_DAYTONA_EVIDENCE`. Locate the current fixture and inspect its flags,
cost bounds, dependencies, and `finally` cleanup before running. Do not print
credentials. This case used a scripted MCP client; it never replaced real Dot
qualification. The command/flags are historical anchors, not a guaranteed current CLI.

Run the smallest decisive tests while iterating, then the repository-required
typecheck/test/build and review gates on the final candidate. A stale broad suite
running across source edits is not evidence for the final revision. Separate
unrelated infrastructure failures from product regressions, retain failed attempts,
and re-run affected cases after fixes.
