# Track E: Chat & Conversation Channels

A tool connection gives an agent actions it can call. A **chat channel connector** makes Slack, Teams, Discord, Telegram, email, or another conversation surface a place where a person can conduct work with an agent — carrying questions, decisions, follow-ups, and results through the conversation. Authentication, tool discovery, and a single outbound message do **not** qualify a chat channel.

A provider can offer both a tool connection and a chat channel (e.g., Slack user MCP vs. Slack bot channel); keep them separate and do not assume one implements the other.

> **Companion UX doc:** Also follow [CHAT-CONNECTOR-UX.md](../CHAT-CONNECTOR-UX.md) for step navigation, footer layout, credential instructions, provider handoffs, identity linking, optional message tests, and management pages.
>
> **Voice note:** Experimental voice connections use the same company-scoped channel endpoints, vault, task bindings, delivery ledger, and publications with `transport: voice` and an explicit runtime rather than Chat SDK. Never expose voice transport as an MCP tool connection.

## Platform Boundaries & Reuse

- Reuse company-scoped endpoints, verified identity links, task/conversation bindings, durable interactions, publication queues, and response-delivery receipts.
- Keep provider payloads, UI limits, and callback protocols in their platform module; follow [chat-channel-platform-boundaries.mdc](../../../rules/chat-channel-platform-boundaries.mdc).
- **Default complicated bot setups to a "Copy prompt" desktop-agent handoff:** Whenever connecting a chat bot requires multi-screen developer-portal setup and copying/pasting keys, IDs, or manifests rather than 1-click managed OAuth (for example, Discord bots, Microsoft Teams Entra/Azure bots, customer-owned GitHub Apps, or manual Slack own-app fallback), lead the credential step by default with `AgentSetupPrompt` (`Copy prompt`) + `useAgentSetupProgress` (`AgentSetupProgressPanel` + encrypted credential delivery) and tuck manual step-by-step fields under an **Advanced** disclosure (auto-opened on reconnect or error). See [CONNECTOR-PLAYBOOK.md](../CONNECTOR-PLAYBOOK.md#setup--ongoing-ux-contract) and [CHAT-CONNECTOR-UX.md §5](../CHAT-CONNECTOR-UX.md#5-minimize-provider-side-work-and-make-handoffs-legible).
- For Slack bot task tools, see [SLACK-TASK-TOOLS.md](../SLACK-TASK-TOOLS.md). For Discord bot task tools, see [DISCORD-TASK-TOOLS.md](../DISCORD-TASK-TOOLS.md). For automatic Slack app setup, see [SLACK-AUTOMATIC-SETUP.md](../SLACK-AUTOMATIC-SETUP.md).

## Cover Every User-Question Form

For a new channel, build a capability matrix from the current shared interaction kinds, payload validators, and runtime/composer question entry points (`ISSUE_THREAD_INTERACTION_KINDS` in `packages/shared/src/constants.ts`, `packages/shared/src/types/issue.ts`, `packages/shared/src/validators/issue.ts`). Do not treat this table as frozen:

| Request family | Required coverage |
| --- | --- |
| `ask_user_questions` and runtime/composer input questions | Free text, single-select, multi-select, multiple questions, custom answers, editable starting text (legacy payloads + canonical `paperclip.question_set.v1`). |
| `request_confirmation` | Decision, supporting context, and accept/reject outcome. |
| `request_checkbox_confirmation` | Options, selection constraints, and exact submitted selection. |
| `request_item_verdicts` | Each item, its evidence/context, and individual decisions. |
| `suggest_tasks` | Proposed tasks and per-proposal decision. |
| `connection_intent` | Requested connection/access, purpose, and authorized setup/review path. |
| Approval or runtime permission requests outside interaction kinds | Explicit route to the existing authorized approval surface; a chat response must not create new approval authority. |

## Question Experience Inventory (Q01–Q11)

These IDs are shared with [CHAT-QUESTION-COVERAGE.md](../CHAT-QUESTION-COVERAGE.md):

| ID | Experience | Preferred interaction when supported |
| --- | --- | --- |
| Q01 | Free text | Native text entry with full prompt, context, editable starting text, multiline support. |
| Q02 | Short, closed single choice | Direct labeled buttons with descriptions/recommendations; avoid a modal for one simple choice. |
| Q03 | Long option single-select | Inline searchable picker preserving complete labels and selected value. |
| Q04 | Multiple selection | Checkboxes or multi-select with explicit submit action and visible selection bounds. |
| Q05 | Choice plus custom answer | Choice controls + explicit **Other…** text-entry path (test both listed and custom answers). |
| Q06 | Validated text | Text entry with expected format/example, field-level errors, and retained editable draft after invalid input. |
| Q07 | Ordinary confirmation | Clear accept/reject controls with decision and context visible; governed actions retain canonical review rules. |
| Q08 | Checklist confirmation | Labeled selections, descriptions, editable defaults, bounds, explicit save, and rejection where supported. |
| Q09 | Per-item verdicts | Decision per item, evidence/context, conditional reasons, canonical atomic or partial-resolution semantics. |
| Q10 | Suggested tasks | Direct creation for one proposal; selection + **Create selected** for several; dismissal + review/edit handoff; links to created tasks. |
| Q11 | Connection request | Explain requested access and purpose; usable link to exact authenticated review and native decline when supported; a link click never grants access. |

Also cover applicable variants under each ID: runtime input vs. composer vs. legacy vs. canonical payloads; multiple questions and repeated Yes/No labels; required/optional, Unicode, long labels; control-selection thresholds (just below, at, and above provider button/option/text/block/modal limits); accepted/rejected/dismissed/cancelled/expired/superseded outcomes, duplicate callbacks, revoked access, and recovery.

## Choose and Record the Best Available Response Path

Maintain a per-provider matrix linked from [CHAT-QUESTION-COVERAGE.md](../CHAT-QUESTION-COVERAGE.md):
- Every applicable form needs a usable path from the originating conversation: native controls, structured reply flow, or an explicit link to the exact Paperclip question/review surface. Silently omitting a request is a defect.
- Show the actual question and context, preserve validation and editable drafts, respect provider block/option/modal limits (with an excerpt + Paperclip link for oversized forms — never silent truncation), and keep saved answers/verdicts readable after controls settle.
- Apply safe external-text projection and audience rules; keep secrets/restricted content on the authenticated Paperclip surface.
- Bind responses to persisted question, conversation, and verified actor; recheck access, resolver audience, target freshness, and endpoint authority using the authoritative resolution service.
- Persist once with idempotent continuation and delivery receipts; reflect accepted, rejected, expired, and superseded outcomes in the original card or follow-up; reconcile stale cards automatically.
- Task links in chat must use the server-resolved public board origin (never internal API or webhook ingress URLs).

## Verify, Grade, and Retain Inspectable Evidence

Qualify every applicable matrix row through the real provider:
`request → visible question/context → response → persisted resolution → intended continuation → settled card and result in originating conversation.`

Grade each row independently:

| Judgment | Pass standard |
| --- | --- |
| Functional result | Exact answer/decision saved, authorization preserved, canonical continuation runs once, intended result delivered in originating conversation. |
| Good experience (✓/✕) | User can understand, answer, recover from invalid input, and read the settled outcome without guessing. |
| Best feasible experience (✓/✕) | Uses provider capabilities well — no avoidable modal, browser hop, or lost context; every handoff has a concrete capability/validation/auth reason. |

Produce a browsable HTML gallery (or equivalent) capturing **actual provider screens** per format and variant:
- **Unanswered:** full question/context and controls.
- **Answering:** open picker/modal or selected values, including invalid input + preserved draft for validation cases.
- **Answered:** settled card with permitted saved answer/labels/verdicts/reasons + resumed result or review receipt.
- **Handoffs & artifacts:** click review and created-result links and verify the authenticated destination and created artifact.

Correlate captures with saved responses, actor/authority, continuation count, and delivery receipts. Record candidate revision, date, adapter config, live-model vs. fixture status, and retained failure history. Update [CHAT-QUESTION-COVERAGE.md](../CHAT-QUESTION-COVERAGE.md).

When measuring chat response speed, measure queue time, runner preparation, provider turn time, checkpoint/finalization, and provider publication separately.
