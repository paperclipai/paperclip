# Chat channel question coverage index

This is the index of per-provider question qualification records. The
[connector playbook](./CONNECTOR-PLAYBOOK.md#question-experience-inventory) owns
the Q01–Q11 inventory, control-selection principles, and acceptance standard.
Keep that inventory and this index in sync when a channel or question experience
changes. Provider capability flags alone do not establish support for a form.

## Provider records

The provider list comes from `CHAT_PROVIDERS` in
`packages/shared/src/types/chat-channels.ts`. Add a record for a new provider;
update the affected record for a changed form. An unaudited row means this index
has no qualification record for it, not that the provider lacks controls or that
its existing implementation is broken.

| Provider | Q01–Q11 record | Scope and status |
| --- | --- | --- |
| Slack | [October 24, 2026 baseline](#slack-october-24-2026) | All eleven core experiences observed in real Slack against a local candidate; limited scope below. Later changes require affected-case remeasurement. |
| GitHub | Not yet indexed | Audit all applicable question paths, including comment replies and authenticated handoffs; no qualification claim here. |
| Discord | [December 30, 2026 qualification](#discord-december-30-2026) | All eleven core experiences (Q01–Q11) implemented via native Discord Embeds, ActionRow Buttons, inline/paginated `StringSelect` menus, and draft-preserving `pcfr:` Modals, verified deterministically against embedded PostgreSQL and pinned `@chat-adapter/discord@4.39.0`; live Discord client visual gallery capture pending live guild verification. |
| Microsoft Teams | [December 23, 2026 qualification](#microsoft-teams-december-23-2026) | All eleven core experiences (Q01–Q11) implemented via Adaptive Card v1.4 controls and `task/fetch` / `task/submit` dialogs, verified deterministically against embedded PostgreSQL and pinned `@chat-adapter/teams@4.39.0`; live Microsoft 365 tenant UI gallery capture pending live tenant verification. |
| Telegram | [December 10, 2026 baseline](#telegram-december-10-2026) | All eleven core experiences (Q01–Q11), 5-step setup wizard, `/connect` self-service linking, long-polling transport, server restart recovery, and removal cleanup observed live in Telegram Desktop against a local candidate; limited scope below. |
| Speko | Not yet indexed | Establish applicable conversational paths and equivalents for controls; no qualification claim here. |
| AgentMail | Not yet indexed | Include email reply and authenticated handoff behavior; no qualification claim here. |
| iMessage Photon | [December 12, 2026 baseline](#imessage-photon-december-12-2026) | All eleven core experiences (Q01–Q11), native iMessage polls, multi-question sequential drafts, planning + confirmation rejection reasons, inbound/outbound media (PNG, HEIC preview, PDF), >5,600-char multipart replies, two-way tapback reactions, pause/resume, offline restart catch-up, and pending-sender confirmation observed live in macOS `Messages.app` against a local candidate; limited scope below. |

Do not turn an untested native path into “unsupported” or “not applicable.”
Research provider capabilities before choosing a response path. A text/reply-only
channel can meet the standard with an understandable, correctly bound reply or
an exact authenticated handoff; it need not imitate Slack's UI.

## Provider record template

Keep the record here or in a provider-specific document linked above. Use one row
per inventory ID and relevant variant. Every row needs a state, including gaps;
never drop difficult forms from the denominator.

Record metadata once per campaign:

- Accountable owner, date, source commit and dirty-tree fingerprint if relevant,
  provider/client surface, adapter/SDK versions, and redacted configuration.
- Test scope: local serialization, real-provider local candidate, live-model
  behavior, or deployed verification. Name a deterministic fixture as such.
- Source entry points: runtime input, composer/card, legacy payload, or canonical
  question set. List applicable variants and those not exercised.
- Authorized isolated bot/channel and conversation references, reproducible
  setup, evidence location accessible to reviewers, and cleanup outcome. Keep
  private conversation links and credentials out of public repository records.

Use this row schema:

| Field | Required content |
| --- | --- |
| Inventory ID and variant | Q01–Q11 or a newly added ID, exact payload/source entry point, and required/optional/default/size variations. |
| Provider capability and treatment | Native control, structured reply, or Paperclip handoff; official capability/limit reference and installed adapter behavior. Explain why this is the best feasible path. |
| Canonical mapping and authority | How the response maps to the saved question/decision, actor and conversation, including validation and current authorization. A review-link click is navigation, not a response or grant. |
| Functional status | Pass, fail, not run, or not applicable with reason; expected versus actual saved result, canonical continuation policy/count, artifacts, and delivery receipts. |
| Experience grades | Separate ✓/✕ for good experience and best feasible experience, with a short rationale after inspecting unanswered, answering, and settled states. Missing inspection is not run. |
| Evidence and history | Actual provider captures and link-click outcomes, durable-state correlation, failed attempts, repair/retest, and exact candidate for each attempt. |
| Remaining coverage | Untested variants, boundary/negative-test coverage, provider constraints, and any live-model or deployment gap. Name the next required check. |

Prefer a browsable per-format gallery. Keep the conclusions and coverage gaps in
this durable record or the PR even if its temporary preview expires. Sensitive
evidence can stay in an access-controlled artifact with an accessible reference;
do not copy secrets or private tenant data into the index. Reuse existing test
harnesses and publication/continuation contracts instead of inventing a provider
workflow engine to fill a matrix cell.

## Slack: October 24, 2026

Reference implementation and review:
[PR #17255](https://github.com/paperclipai/paperclip/pull/17255).
The local campaign's final implementation was recorded as
`c3d458b2a06b660448940fd8cf33c5906f0058d5`; captures were collected during its
implementation, with failures and repairs retained in the campaign gallery.
This is a historical evidence summary, not a certification of later PR heads
or staging. The PR verification section records later regression fixes/checks.

**Scope:** dedicated real Slack QA conversation, local server candidate, desktop
Slack client, and a deterministic agent protocol fixture. Each core case had an
actual unanswered/answered pair, saved result, one intended continuation, and a
published final reply. Open controls and validation states were captured where
applicable. The author inspected the gallery and graded each captured experience.
The local gallery remains in the originating work chat; it is not a public or
permanent hosted acceptance artifact. Reproduce affected cases when that private
evidence is unavailable to the reviewer.

The table describes exercised paths, not every possible payload within a kind.
The playbook defines the preferred behavior and broader variant requirements.

| ID | Path exercised in Slack | Observed functional result | Good / best feasible | Scope notes |
| --- | --- | --- | --- | --- |
| Q01 | Native multiline text modal | Pass | ✓ / ✓ | Full prompt/context, editable starting text, saved answer retained. |
| Q02 | Direct choice buttons | Pass | ✓ / ✓ | Descriptions and recommendation visible; selected label retained. |
| Q03 | Inline searchable single-select | Pass | ✓ / ✓ | Selected the thirteenth option by searching; saved label remained visible. |
| Q04 | Checkboxes and explicit submit | Pass after repair | ✓ / ✓ | Empty submission feedback, two selected labels retained, and one continuation after fixing multi-selection authorization. Original failure retained. |
| Q05 | Choice buttons plus **Other…** text modal | Pass | ✓ / ✓ | Both listed and custom answers exercised; descriptions and recommendation retained. |
| Q06 | Native text modal with inline validation | Pass | ✓ / ✓ | Invalid pattern kept the draft open; corrected answer saved and continued. Not every numeric/length variant was tested live. |
| Q07 | Accept/Reject buttons | Pass | ✓ / ✓ | Ordinary acceptance exercised. Governed and required-reason variants retain the canonical review path; not all were tested live. |
| Q08 | Checklist with Save and Reject | Pass | ✓ / ✓ | Defaults and bounds visible; over-selection rejected, correction saved, exact selection retained. |
| Q09 | Native per-item radio choices and reason fields | Pass | ✓ / ✓ | Required-reason validation and atomic submission exercised; decisions and reasons readable afterward. |
| Q10 | Create task, multi-proposal selection/Create selected, and Dismiss | Pass | ✓ / ✓ | Reviewed created task title/description/parent independently; clicked review and created-task links to their correct destinations. |
| Q11 | Authenticated **Review connection** handoff and native **Not now** | Pass after repair | ✓ / ✓ | Clicked the exact review destination and exercised decline without a grant; removed a spurious error caused by the passive link callback. No OAuth/access grant attempted. |

**Remaining scope:** these eleven cases do not establish all large/mixed-form
boundaries, every terminal state, mobile behavior, other providers, live-model
judgment, or deployed staging behavior. Deterministic regressions cover additional
authorization, duplicate-response, and fallback cases. Later review identified
oversized multi-select continuation and large custom-choice fallback defects;
their failed-before tests, fixes, and final-head verification belong to the PR
record and must not be hidden by this core-case scorecard.

**Cleanup:** restored the QA app's original callbacks, closed temporary callback
and read-only preview tunnels, and removed temporary local credential copies.
The read-only preview exercised navigation, not a connection permission grant.

## Telegram: December 10, 2026

Reference implementation and review:
[PR #24217](https://github.com/paperclipai/paperclip/pull/24217) (issue `PAP-8003`).
Captures were collected live in **Telegram Desktop (Linux x86_64)** on `:99`
against a local Paperclip candidate running in `long_polling` mode (embedded
PostgreSQL, no public HTTPS tunnel, `PAPERCLIP_PUBLIC_URL=http://127.0.0.1:3142`)
with an isolated disposable `@BotFather` bot (`@paperclip_qa_pap8003_bot`) and a
deterministic local `process` agent fixture (`Maya`).

**Scope:** real Telegram Desktop DM with `@paperclip_qa_pap8003_bot`, live 5-step
Chromium setup wizard (`?resume=` persistence, client/server token validation,
512×512 bot avatar step, `/connect` live account detection + one-click link + DM
confirmation, live first-DM detection, Settings `"Allowed Chats & Groups"`, and
Access `"Invite people"` modal), `/status` / `/new` / `/close` commands, server
restart polling-offset recovery, pause/resume/remove lifecycle (`deleteMyCommands`
confirmed empty via live Telegram API), secret leakage audit across logs/API, and
all eleven Q01–Q11 interaction cases. Every Q01–Q11 case was visually inspected
across unanswered, answering/toggled/validation-error, and settled states and
correlated with persisted Paperclip DB records.

| ID | Path exercised in Telegram Desktop | Observed functional result | Good / best feasible | Scope notes |
| --- | --- | --- | --- | --- |
| Q01 | Prompt card + bound direct reply (`reply_to_message`) | Pass | ✓ / ✓ | Prompt, description, help text, and starting text shown; direct reply saved exact text and settled card in place. Also verified supersession settlement (`Expired: replaced by a newer request`). |
| Q02 | Direct inline choice buttons (3 options) | Pass | ✓ / ✓ | Descriptions and `(recommended)` visible; one-tap selection saved `optionIds` and triggered a single continuation wake; settled label retained. |
| Q03 | Paginated inline keyboard (10 options, 6/page) | Pass | ✓ / ✓ | Page 1 (`Next (2/2) →`) updated keyboard in place to Page 2 (`← Previous (1/2)`); selected option 9 (`reg_9`); settled label retained. |
| Q04 | Stateful `☐`/`☑` toggle buttons + explicit **Submit answer** | Pass | ✓ / ✓ | Empty submit rejected cleanly (remained `pending`); toggled two options in place (`☑ Web`, `☑ iOS`); saved both labels and settled in place. |
| Q05 | Choice buttons + **Other…** bound reply prompt | Pass | ✓ / ✓ | Clicking **Other…** posted a direct-reply prompt; replying `"CockroachDB"` saved `otherText` and settled the original card in place. |
| Q06 | Bound direct reply with regex validation (`^v\d+\.\d+\.\d+$`) | Pass | ✓ / ✓ | Invalid reply `"not-semver"` returned an inline validation error and kept the question open; corrected reply `"v2.5.0"` saved and settled in place. |
| Q07 | Native inline **Accept** / **Reject** buttons | Pass | ✓ / ✓ | Ordinary confirmation accepted in 1 tap; settled in place to `Accepted`. Governed and reason-required handoff paths verified in Postgres integration tests. |
| Q08 | Stateful `☐`/`☑` checklist toggles + **Save checks** / **Reject** | Pass | ✓ / ✓ | Pre-checked default (`☑ Staging`) and `Select 1–2` bounds visible; toggled `Canary` and saved exact `["staging", "canary"]`; settled to `Saved checks: Staging; Canary`. |
| Q09 | Published item-verdicts card + Paperclip resolution + in-place settlement | Pass | ✓ / ✓ | Both items and descriptions rendered in Telegram; resolving via Paperclip API settled the Telegram card in place with each item's verdict (`Webhook + long-polling: approve`, `Dedicated setup wizard: approve`). |
| Q10 | Multi-proposal `☐`/`☑` toggles + **Create selected** / **Dismiss** | Pass | ✓ / ✓ | Toggled first task (`☑ Publish Telegram operator guide`), clicked **Create selected**, created child issue `TEL-4`, skipped unselected task, and settled card in place to `Created: TEL-4 — Publish Telegram operator guide`. |
| Q11 | Connection request card + native **Not now** decline | Pass | ✓ / ✓ | Explained requesting agent (`Maya`) and service (`Notion`); clicking **Not now** settled to `Declined: Notion. No access was granted.` with `status: "rejected"` and zero connection grant. |

**Remaining scope:**
- **Localhost URL buttons:** Because the local candidate ran on
  `http://127.0.0.1:3142` and Telegram rejects non-public/localhost inline URL
  buttons, Paperclip safely omitted external `Open in Paperclip` / `Review` URL
  buttons in the localhost run. HTTPS inline URL buttons for Q01, Q03, Q05, Q06,
  Q07 (governed), Q09, Q10, and Q11 are covered by automated Postgres integration
  tests (`server/src/__tests__/chat-channels/telegram-parity-and-questions.integration.test.ts`),
  and should be re-checked on a public HTTPS Cloud/staging deployment.
- **Groups, forum topics, webhooks & live models:** Live Desktop testing focused
  on DM long-polling with a deterministic agent fixture; group `/task@<bot>`,
  forum supergroup topics, supergroup chat-ID migration, webhook secret-token
  delivery, and concurrent multi-click CAS/retry edge cases are covered by the
  five Telegram Postgres integration suites (`telegram-*.integration.test.ts`).
- **Live QA finding fixed during E2E:** Discovered and fixed a Playwright/ARIA
  label collision on the wizard token help button (`aria-label` matched
  `getByLabel("Bot token")`), renaming it to `"BotFather API token instructions"`.

**Cleanup:** archived the local QA endpoint via `POST /api/chat-endpoints/:id/setup`
(`{ action: "remove" }`), confirmed `getMyCommands` returned `[]` and
`getWebhookInfo.url` was `""`, confirmed zero bot-token leaks across server logs
and API responses, stopped the isolated dev server, and deleted temporary local
credentials and embedded DB files.

## Microsoft Teams: December 23, 2026

**Scope:** deterministic protocol, wire-envelope, and embedded-PostgreSQL
qualification across all eleven Q01–Q11 experiences against pinned
`@chat-adapter/teams@4.39.0` (`server/src/services/chat-channels/microsoft-teams/{cards,question-forms}.test.ts`,
`server/src/__tests__/chat-channels/teams-interactions-and-cards.integration.test.ts`).
Exercises Adaptive Card v1.4 serialization, `< 24.5 KB` (`24,576`-byte, under
Teams Bot Connector's ~28 KB limit) oversized fallback, `Input.ChoiceSet`
single- and comma-separated multi-select value extraction across both
`adaptiveCard/action` invoke and `Action.Submit` message envelopes, `task/fetch`
/ `task/submit` dialog open and submission, draft-preserving `{ action: "update", modal }`
validation and denial updates (replacing `@chat-adapter/teams`'s broken
`{ action: "errors" }` card so `pcff:` field IDs never leak and inputs/submit
remain usable), `conversation.externalThreadId` route-persistence fallback on
retry submits when `relatedThread` is absent, `#23924` `FOR SHARE` authorization
lock ordering, duplicate callback collapse, single idempotent continuation
wakeup, and in-place card settlement.

**Qualification boundary:** the functional status below records deterministic
embedded-PostgreSQL and pinned-adapter wire verification. Experience grades stay
`Not run` until unanswered, answering/validation, and settled states are
visually captured and inspected in a live Microsoft 365 tenant client.

| ID | Path implemented for Microsoft Teams | Deterministic functional status | Good / best feasible | Scope notes |
| --- | --- | --- | --- | --- |
| Q01 | **Respond** `task/fetch` dialog with multiline `Input.Text` (plus mixed multi-question dialogs) | Pass (deterministic) | Not run (pending live M365 capture) | Prompt, summary, description, help text, and `initialText` shown; saved answer triggers one continuation and settles card in place. |
| Q02 | Direct `Action.Submit` choice buttons (`<= 5` options) | Pass (deterministic) | Not run (pending live M365 capture) | Duplicate title stripped; option descriptions and `(recommended)` visible; opaque `pcq:` token resolves once and settles card in place. |
| Q03 | Inline compact `Input.ChoiceSet` (`isMultiSelect: false`, `> 5` to `100` options) + **Submit answer** | Pass (deterministic) | Not run (pending live M365 capture) | Avoids unnecessary modal; empty submit sends targeted selection notice without consuming tokens; valid choice resolves and settles in place. |
| Q04 | Inline `Input.ChoiceSet` (`isMultiSelect: true`, `expanded` `<= 10` / `compact` `> 10`) + **Submit answer** | Pass (deterministic) | Not run (pending live M365 capture) | Comma-separated opaque tokens extracted; required empty submit sends targeted notice keeping card active; valid selection saves all `optionIds`. |
| Q05 | Direct choice buttons (`<= 5`) or inline `Input.ChoiceSet` (`> 5`) + **Other…** `task/fetch` dialog (`associatedInputs: "none"`) | Pass (deterministic) | Not run (pending live M365 capture) | Supports both `question_set.v1` `customAnswer.enabled` and legacy `allowOther: true`; both listed-option click and custom text dialog verified. |
| Q06 | `task/fetch` text dialog with `{ action: "update", modal }` validation (`minLength`/`maxLength`, `number`/`integer`, regex `pattern`) | Pass (deterministic) | Not run (pending live M365 capture) | Invalid submit rebuilds dialog via `task: { type: "continue" }` preserving user draft, field error, and `callbackId` with zero `pcff:` leakage; 2nd submit with `relatedThread: undefined` persists route and resolves. |
| Q07 | Positive **Accept** / destructive **Reject** `Action.Submit` buttons; governed confirmations hand off via **Review in Paperclip** `Action.OpenUrl` | Pass (deterministic) | Not run (pending live M365 capture) | Ordinary binary confirmations resolve in 1 click; `toolAction`, `rejectRequiresReason`, and `issue_document` stay on authenticated Paperclip review and settle in place when resolved. |
| Q08 | Inline expanded `Input.ChoiceSet` (`isMultiSelect: true`, pre-populated `value`) + **Save checks** / **Reject** | Pass (deterministic) | Not run (pending live M365 capture) | `defaultSelectedOptionIds` pre-checked; `minSelected`/`maxSelected` violation sends targeted bounds notice without consuming card; settled card lists saved checks. |
| Q09 | **Review decisions** `task/fetch` dialog (`<= 12` items) with per-item expanded `RadioSelect` + conditional required reason `Input.Text` | Pass (deterministic) | Not run (pending live M365 capture) | Missing required reason rebuilds dialog preserving all selected verdicts and typed reasons; atomic `submitItemVerdicts`, replay collapse, and `> 12` / `target` / `attachmentId` board handoff verified. |
| Q10 | Single proposal (**Create task** / **Dismiss** / **Revise in Paperclip**) and multi-proposal (`Input.ChoiceSet` + **Create selected** / **Dismiss** / **Revise in Paperclip**) | Pass (deterministic) | Not run (pending live M365 capture) | Empty **Create selected** sends targeted notice; accepted selection creates child issue(s) and settles card in place with `Created: IDENT-N — Title` and sanitized public board URL. |
| Q11 | Passive **Review connection** `Action.OpenUrl` + native **Not now** `Action.Submit` | Pass (deterministic) | Not run (pending live M365 capture) | Link click is pure navigation (never grants access or triggers callback denial); **Not now** declines via `connectionIntentService.decline` with zero grant and settles to `Declined: <Service>. No access was granted.`. |

**Remaining scope:**
- **Live Microsoft 365 tenant gallery:** capture and inspect unanswered,
  answering/validation-error, and settled Adaptive Cards and task-module dialogs
  in a real Teams desktop/web tenant conversation (1:1 DM, group chat, and
  standard channel thread) once tenant app sideloading credentials are attached,
  then update the experience grade column from `Not run`.
- **Oversized card boundary (`> 24.5 KB`):** prompts or option sets whose
  serialized Adaptive Card exceeds `24,576` bytes degrade deterministically to a
  bounded excerpt, explicit notice, and sanitized **Open in Paperclip**
  `Action.OpenUrl` without inserting orphaned `chat_actions` tokens.

## Discord: December 30, 2026

**Scope:** deterministic protocol, wire-envelope, and embedded-PostgreSQL
qualification across all eleven Q01–Q11 experiences against pinned
`@chat-adapter/discord@4.39.0` (`server/src/services/chat-channels/discord/cards.test.ts`,
`server/src/services/chat-question-forms.test.ts`,
`server/src/__tests__/chat-interaction-publications.test.ts`,
`server/src/__tests__/chat-channels/discord-modals-and-publications.integration.test.ts`).
Exercises native Discord Embeds (`<= 5,500` total chars, `<= 4,096` description,
`<= 256` title), code-point-safe Button (`<= 80` chars) and `StringSelect`
(`<= 100` chars) limits, `<= 5` ActionRows budget enforcement with deterministic
oversized fallback (bounded excerpt + notice + sanitized **Open in Paperclip**
link button and zero orphaned `chat_actions` rows), inline `StringSelect`
single-select (`6–25` options) and stateful 25/page paginated `StringSelect`
(`26–100` options), stateful multi-select with targeted ephemeral notices
(`flags: 64`) on bounds violations, draft-preserving `pcfr:` correction modals
for `minLength`/`maxLength`, `number`/`integer`, regex `textValidation.pattern`,
and `request_item_verdicts` conditional required reasons with zero `pcff:` ID
leakage, `#23924` `FOR SHARE` authorization lock ordering, duplicate callback
collapse, single idempotent continuation wakeup, and in-place card settlement.

**Qualification boundary:** the functional status below records deterministic
embedded-PostgreSQL and pinned-adapter wire verification. Experience grades stay
`Not run` until unanswered, answering/validation, and settled states are
visually captured and inspected in a live Discord client.

| ID | Path implemented for Discord | Deterministic functional status | Good / best feasible | Scope notes |
| --- | --- | --- | --- | --- |
| Q01 | **Respond** button opening native Discord Modal (`TextInput` up to `4,000` chars, `initialValue`, up to 5 questions) | Pass (deterministic) | Not run (pending live Discord capture) | Full prompt/context in Embed, editable starting text pre-filled, saved answer triggers one continuation and settles card in place. |
| Q02 | Direct labeled Buttons on 1 ActionRow (`<= 5` options) | Pass (deterministic) | Not run (pending live Discord capture) | Duplicate title stripped; option descriptions and `(recommended)` visible in Embed body; opaque `pcq:` token resolves once and settles in place. |
| Q03 | Inline `StringSelect` (`6–25` options, 1-click) and stateful paginated `StringSelect` (`26–100` options, 25/page with `← Previous` / `Next →`) | Pass (deterministic) | Not run (pending live Discord capture) | Avoids unnecessary modal; page turns update message in place via CAS state; selecting any option resolves once and settles in place. |
| Q04 | Inline multi-select `StringSelect` (`min_values: 0`, `max_values: pageSize`, paginated `26–100`) + **Submit answer** button | Pass (deterministic) | Not run (pending live Discord capture) | Selections persist across page turns; empty/out-of-bounds submits send targeted ephemeral notice (`flags: 64`) without consuming tokens; valid selection saves all `optionIds`. |
| Q05 | Direct choice buttons (`<= 4`) or inline `StringSelect` (`5–25`, paginated `26–100`) + **Other…** 1-field `TextInput` modal | Pass (deterministic) | Not run (pending live Discord capture) | Supports both `question_set.v1` `customAnswer.enabled` and legacy `allowOther: true`; both listed choice and custom text modal verified. |
| Q06 | Native Discord Modal with `pcfr:` draft-preserving validation (`minLength`/`maxLength`, `number`/`integer`, regex `pattern`) | Pass (deterministic) | Not run (pending live Discord capture) | Invalid submit stores `pcfr:` correction draft and returns ephemeral field-level error + **Edit answers** button with zero `pcff:` leakage; reopening pre-fills user draft. |
| Q07 | Primary **Accept** (style 1) / Danger **Reject** (style 4) buttons on 1 ActionRow; governed confirmations hand off via **Review in Paperclip** style-5 link button | Pass (deterministic) | Not run (pending live Discord capture) | Ordinary confirmations resolve in 1 click; `toolAction`, `rejectRequiresReason`, `issue_document`, `secretProposal`, and `connectionAuthorization` stay on authenticated Paperclip review and settle in place when resolved. |
| Q08 | Inline multi-select `StringSelect` (`default: true` for `defaultSelectedOptionIds`) + **Save checks** / **Reject** buttons | Pass (deterministic) | Not run (pending live Discord capture) | Bounds violations send targeted ephemeral notice keeping card active; settled card lists `Saved checks: ...`. |
| Q09 | **Review decisions** native Discord Modal (`<= 2` items, fitting 5-component Modal ceiling) with per-item verdict `Select` + reason `TextInput`; `> 2` items / `target` / `attachmentId` hand off via **Review decisions in Paperclip** link | Pass (deterministic) | Not run (pending live Discord capture) | Missing conditional required reason retains all selected verdicts and typed reasons via `pcfr:`; atomic `submitItemVerdicts`, replay collapse, and in-place verdict settlement verified. |
| Q10 | Single proposal (**Create task** / **Dismiss** / **Revise in Paperclip**) and multi-proposal (`StringSelect` + **Create selected** / **Dismiss** / **Revise in Paperclip**) | Pass (deterministic) | Not run (pending live Discord capture) | Empty **Create selected** sends targeted ephemeral notice; accepted selection creates child issue(s) and settles card in place with `Created: IDENT-N — Title` and sanitized public board URL. |
| Q11 | Passive **Review connection** style-5 link button + native **Not now** callback button | Pass (deterministic) | Not run (pending live Discord capture) | Link click is pure navigation (never grants access or triggers callback errors); **Not now** declines via `connectionIntentService.decline` with zero grant and settles to `Declined: <Service>. No access was granted.`. |

**Remaining scope:**
- **Live Discord client gallery:** capture and inspect unanswered,
  answering/validation-error, and settled Embeds, `StringSelect` menus, and
  Modals in a real Discord guild channel/thread and DM once live guild capture
  is run, then update the experience grade column from `Not run`.
- **Oversized card boundary (`> 5,500` Embed chars / `> 4,096` description / `> 5` ActionRows / `> 100` options):**
  degrades deterministically to a bounded excerpt, explicit notice, and
  sanitized **Open in Paperclip** style-5 link button without inserting
  orphaned `chat_actions` rows.

## iMessage Photon: December 12, 2026

**Scope:** live macOS `Messages.app` DM ↔ Photon Cloud Pro shared allocation ↔
local Paperclip candidate (`http://localhost:3129`, embedded PostgreSQL) with a
live `paperclip_runner`/`codex` agent (`PhotonBot`) plus deterministic Q03–Q11
interaction fixtures on the same live Photon endpoint. Verified end-to-end
alongside two-way tapback reactions (`👀` receipt reactions + inbound tapbacks),
5-message rapid bursts, hard server kill + offline catch-up recovery, pause/resume
cutoff, `/status` and `/new` task control, inbound PNG (with `U+FFFC` stripping),
real HEIC-to-JPEG preview conversion, inbound PDF, outbound PNG upload/delivery,
5,609-char Unicode multipart splitting, and plan document (`key: plan`) +
confirmation rejection workflows.

| ID | Path exercised in macOS `Messages.app` | Observed functional result | Good / best feasible | Scope notes |
| --- | --- | --- | --- | --- |
| Q01 | Free-text prompt + `/answer` / direct reply | Pass after repair | ✓ / ✓ | Removed spurious `1. Type an answer` placeholder line for free-text questions; exact custom text saved and delivered to `PhotonBot`. |
| Q02 | Native iMessage poll (`client.polls.create`) + `/answer` fallback | Pass | ✓ / ✓ | Option descriptions and `(recommended)` labels preserved in text prompt alongside native Photon poll; single continuation wake verified. |
| Q03 | Numbered 12-option text prompt (>10 poll limit) + `/answer` | Pass | ✓ / ✓ | Selected option 11 (`reg_11`) cleanly via `/answer <ref>.1 11`; settled in place. |
| Q04 | Multi-select numbered prompt + comma-separated `/answer` | Pass | ✓ / ✓ | Selected `1, 3` (`["web", "mac"]`); exact multi-selection saved and settled. |
| Q05 | Numbered choices + custom text (`allowOther: true`) | Pass | ✓ / ✓ | Replied with custom text `"CockroachDB"` via `/answer`; saved to `otherText` and settled. |
| Q06 | Free-text prompt with semver regex validation (`^v\d+\.\d+\.\d+$`) | Pass | ✓ / ✓ | Invalid `"not-semver"` returned punctuated validation error and kept interaction pending; corrected `"v2.5.0"` saved and settled. |
| Q07 | Native Accept/Reject poll + `/answer` with `rejectRequiresReason` | Pass | ✓ / ✓ | Reject without reason stayed pending and prompted for reason; reject with reason resolved `rejected` and woke `PhotonBot` to revise the saved `plan` document. |
| Q08 | Checklist prompt with `[checked]` defaults & bounds + `/answer` | Pass after repair | ✓ / ✓ | Fixed `chat-interaction-publications.ts` provider filter so Q08–Q11 publish to Photon; over-selection (`1, 2, 3`) rejected cleanly with bounds message; `1, 2` saved exact `["staging", "canary"]`. |
| Q09 | Published item-verdicts handoff + Paperclip resolution + in-chat settlement | Pass after repair | ✓ / ✓ | Resolving via `POST /api/issues/:id/interactions/:id/verdicts` published settled verdicts (`Two-way tapback reactions: approve`, `Q01-Q11 interactions: approve`) to Apple Messages. |
| Q10 | Numbered task proposals + `/answer <ref>.1 1` (or `Accept`/`Dismiss`) | Pass after repair | ✓ / ✓ | Selecting `1` created child issue `PHO-6` (`Publish Photon operator guide`), skipped unselected task, and settled cleanly. |
| Q11 | Connection request card + safe `"Not now"` decline (chat `Accept` blocked) | Pass after repair | ✓ / ✓ | Sending `Accept` in chat was blocked with guidance to review in Paperclip; sending `Not now` declined via `connectionIntentService.decline` with zero connection grant. Also caught and fixed a `PhotonReceiver` silent-stall bug on transient `attachment_not_ready` errors. |

**Remaining scope:** live testing used a Photon Pro shared allocation (DM-only);
dedicated Business lines and iMessage group chats are covered by automated
integration suites (`server/src/__tests__/photon/channel.integration.test.ts`).
Cloud idle-sleep handoff and wake-on-message require staging Cloud verification
against a disposable hosted workspace.

### Lessons behind the quality bar

The PAP-701 investigation and this campaign exposed distinct failures:

1. A title plus **Respond** hid the actual question and context. Inventory
   question content and its answering path, not only interaction kinds.
2. The first eleven-case gallery proved saved results returned to Slack, but
   only three cases answered natively and only one passed the complete UX
   review. Functional parity and “native” are both weaker than a good experience.
3. Real multi-select submission saved correctly but failed continuation
   authorization. Inspect durable results and subsequent delivery alongside the
   screenshots; a settled card is not completion.
4. The connection review link reached its destination while its callback also
   displayed a misleading error. Click every relevant handoff/result link and
   inspect both sides before grading it.
5. Later boundary review found gaps beyond the core gallery. Keep core-case UX
   evidence separate from boundary coverage, retain failures, and remeasure
   changed paths on the candidate that will ship.

These are reusable acceptance requirements. The eleven Slack cases, particular
option counts, fixture choice, and temporary tunnel setup are campaign details;
future providers must research their own controls, limits, and delivery mechanism.
