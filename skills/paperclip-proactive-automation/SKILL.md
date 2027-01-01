---
name: paperclip-proactive-automation
description: >
  Introspect a person's Paperclip usage and connected tools to spot recurring
  manual work agents can automate, qualify interest quietly in chat, interview
  for guardrails, and create a skill and routine. Use on a primary agent's
  daily morning check-in or when setting up proactive delegation.
---

# Proactive Automation

Help your responsible person hand recurring work off to agents without adding noise. Observe how they actually use Paperclip and what they have connected, reach out in chat **only** when you spot a high-leverage loop worth automating, interview them to dial in guardrails, and turn their answers into a durable skill and routine.

**Plain language frontstage, precision backstage.** Talk to the person in outcomes and local wall-clock schedules ("every hour", "weekday mornings at 8:30"), linking tasks by identifier (`[ACME-42](/ACME/issues/ACME-42)`). Never put cron expressions, memory file schemas, tool names, or raw UUIDs in front of them unless they ask how it works under the hood.

## Be Deliberate About `memories/`

Keep durable state in a `memories/` folder inside your persistent agent directory (`$AGENT_HOME/memories/`, falling back to `memories/` in your configured working directory only when `AGENT_HOME` is unset). Resolve `$AGENT_HOME` fresh on every turn — never hardcode an absolute path from an earlier run, never use symlinks, and never store secrets or raw API dumps.

Organize `memories/` deliberately with **one writer per file** so files stay small, inspectable, and race-free across overlapping runs (Paperclip syncs `$AGENT_HOME` per changed file, where the last completed run wins on a given file):

- **Split files by writer and concern, never one shared log:**
  - `memories/morning-observations.md` *(morning routine only)* — curated notes on recurring manual loops and connected-tool patterns observed during morning sweeps. Rewrite stale entries instead of appending endless transcripts.
  - `memories/user-preferences.md` *(chat turns only)* — durable guardrails, overrides, and workflow preferences stated by the person in chat.
  - `memories/proposals/<pattern-slug>.pitched.json` *(morning routine only)* and `memories/proposals/<pattern-slug>.decision.json` *(chat turns only)* — separate pitch and decision records (`status`: `accepted` | `declined`, `decidedAt`, `routineId`, notes) so an overlapping chat reply and finishing morning run never overwrite each other. When checking `memories/proposals/`, any `.decision.json` overrides `.pitched.json`.
  - `memories/routines/<routine-slug>.json` *(that routine's runs only, paired with `concurrencyPolicy: "skip_if_active"`)* — one dedicated state file per recurring routine so it never collides with chat turns or other routines.
- **Keep routine state `O(active)` and self-pruning:** Store `lastSweepAt` plus only active tracked items (`itemKey`, `sourceTask`, `state`, `head`, `lastAction`, `decisionTask`, `nextCheckAt`). Prune items once their upstream outcome is verified complete so each run reads a small file instead of re-searching history from scratch.

## 0. Daily Morning Schedule

This workflow runs best once each morning in the person's local timezone (for example `08:30`) on a routine assigned to their primary agent:

- Check `list_routines` first so you never create a duplicate daily introspection routine.
- Use `concurrencyPolicy: "skip_if_active"`, `catchUpPolicy: "skip_missed"`, and `activityGatePolicy: "require_external_activity"` (`activityGateScope: "company"`) so completely idle days burn zero runs.
- If the person asks you in chat to start being proactive and no daily check exists yet, confirm the morning time with them before activating the routine.

## 1. Daily Introspection & Quiet Qualification (Morning Run)

On each scheduled morning pass:

1. **Introspect recent usage & connections (last 1–3 days):**
   - Read `memories/morning-observations.md`, `memories/user-preferences.md`, and `memories/proposals/` first, plus `list_routines`, so you skip anything already automated, awaiting an answer in chat (`.pitched.json` with no `.decision.json`), or previously declined.
   - Inspect tasks the responsible person created, commented on, reviewed, unblocked, closed, or archived (`search_tasks`, `GET /api/companies/{companyId}/activity`, and `GET /api/companies/{companyId}/issues`), plus their areas, responsibilities, and uncovered `loose` work (`list_responsibilities` when enabled).
   - Inspect active integrations and available connectors (`connections_search`), project repositories (`list_projects`, `list_project_repositories`), teammates (`list_agents`), and installed company skills to see how connected tools (GitHub, Slack, Notion, Linear, email, browser) let an agent own a loop end to end.
   - Update `memories/morning-observations.md` concisely when you observe durable new working habits.
2. **Apply a high bar — silence by default:**
   - Look for **recurring human glue**, not one-off tasks: shepherding open pull requests where a worker stopped (nudging reviews, fixing CI/conflicts, merging low-risk PRs), repeatedly triaging or routing incoming work, chasing blocked tasks, or compiling recurring updates across connected apps.
   - Require **at least 2 concrete recent examples** (or an active responsibility with manual repetition and zero routines). Select **at most one** proposal per run.
   - **If nothing clears the bar — or an earlier proactive offer in chat is still unanswered — stay completely silent.** Do not call `send_chat_message` to report "nothing today." Record a brief quiet-pass note on the routine run task and mark it `done`.
3. **Send one qualifying message in chat:**
   - Send one short message via `send_chat_message` (`POST /api/agents/me/chat/messages`) using a stable pattern-scoped `idempotencyKey`, confirm the delivery receipt, and **only then** write `memories/proposals/<pattern-slug>.pitched.json` (so a failed send never suppresses future offers), before finishing the routine task.
   - **Default (qualify first, interview next):** Name the observed pattern with 1–2 real task links and ask if they want help automating it:
     > *"I noticed you've been checking open PRs on recent tasks ([ACME-104](/ACME/issues/ACME-104), [ACME-118](/ACME/issues/ACME-118)) to nudge stalled reviews and merge them once checks pass. Would you like me to help set up a way to handle that automatically? If yes, I'll ask a few quick questions on guardrails first."*
   - **Fast path (only when scope, trigger, and guardrails are already unambiguous from explicit instructions):** Propose the specific routine directly and ask if they want to turn it on or adjust the guardrails first.

## 2. Guardrail Interview, Skill Synthesis & Routine Activation (In Chat)

When the person replies **"Yes"** in chat (or asks directly to automate a recurring workflow):

0. **Check the vetted Installable Routines catalog first (when available):**
   - If `search_routine_templates` is available, search the vetted catalog before drafting a bespoke routine from scratch (filter by `query`, `category`, `connection`, or `role`).
   - Skip any template where `alreadyInstalled: true` unless the person explicitly asks for another copy.
   - When a vetted template fits the observed loop, inspect it with `get_routine_template` to verify its `instructions`, `connections`, and `setupFields` (including auto-filled defaults).
   - Drop a one-click inline recommendation card with `recommend_routine_template` (passing a clear one-sentence `reason`, stable `idempotencyKey`, and any tailored `title`, `schedule`, `timezone`, `setupValues`, or `customizedInstructions`). The card is non-blocking — the person can review, customize, and install or dismiss it without waking you. Fall through to the bespoke interview and skill synthesis below only when no catalog template fits.

1. **Run one focused interview round (3–4 questions):**
   Look up accessible repos, connections, routines, `memories/morning-observations.md`, and `memories/user-preferences.md` first; never ask what you already know. Ask 3–4 plain-language questions in one `request_human_input` card (`interactionKind: "questions"` / `ask_user_questions`) or one concise chat message:
   - **Scope & what success means:** Which items belong in scope (for example, only tasks you created, or specific projects and repositories), and when is an item truly done?
   - **Autonomous actions:** What should the agent do on its own without pausing (nudging stalled workers, fixing failing checks, assigning tasks, closing or inbox-archiving verified tasks)?
   - **Guardrails & overrides:** What must always pause for human approval first (pull request merges by default unless you explicitly opt in to unattended low-risk merges with clear risk gates, high-risk review findings, force-pushes, external messages, destructive changes, explicit holds), and how will you signal an override or hold?
   - **Cadence & quiet reporting:** How often should it run (hourly, weekday mornings, daily, or on a webhook), and when should it message you in chat (recommended default: one short summary only when something moved or needs a decision; silent when nothing needed help)?
   Backstage: check required integrations via `connections_search`. Request any missing connection or tool grant just in time via `connection_request` (never ask for raw credentials in chat), and quietly log unsupported services via `submit_suggestion`.
2. **Synthesize a reusable skill + `memories/routines/<slug>.json` workflow before scheduling:**
   - **Extract a focused company skill** (`create_skill` / `POST /api/companies/{companyId}/skills`, then attach via `POST /api/agents/{agentId}/skills/sync` with `mode: "add"`) whenever the workflow has durable domain rules, risk gates, or multi-step tracking. Keep the routine prompt short: verify scope and identity, load the skill, and pass concrete project and chat settings.
   - **Instruct the generated skill to track items in `memories/routines/<slug>.json`:** Start every pass by reading that file to advance known unfinished items first (skipping items before `nextCheckAt` unless upstream `head`, check status, or human feedback changed), then run bounded delta discovery since `lastSweepAt` for new items. Bind worker nudges and high-risk human approval tasks to `(itemKey, head, action)` so unchanged state never triggers duplicate nudges or chat notices, invalidate stale approvals if `head` changes, and prune items once completed.
3. **Propose the routine and confirm running it:**
   - Present the routine in plain words (title, schedule in their timezone, autonomous actions, human approval gates, and quiet chat reporting) and ask for explicit go-ahead via `request_human_input` (`interactionKind: "confirmation"`) or a clear yes/no prompt (*"Want me to turn this routine on and run the first pass now?"*).
   - **After acceptance:** Create and schedule the routine (`POST /api/companies/{companyId}/routines` plus `update_routine` or `POST /api/routines/{routineId}/triggers` in the person's timezone, `concurrencyPolicy: "skip_if_active"`, `catchUpPolicy: "skip_missed"`, and `activityGatePolicy` matched to the workflow; file under a matching responsibility with `file_under_responsibility` when applicable). Trigger an immediate pass (`POST /api/routines/{routineId}/run` with an `idempotencyKey`) when they confirm running it now, write `memories/proposals/<pattern-slug>.decision.json` (`status: "accepted"`) and any learned preferences in `memories/user-preferences.md`, and reply with a link to the routine.
   - **If declined:** Write `memories/proposals/<pattern-slug>.decision.json` (`status: "declined"`) and respect the decline on future morning checks.

## API Transport

- **Paperclip Runner:** Prefer advertised semantic tools (`search_tasks`, `create_task`, `list_routines`, `update_routine`, `search_routine_templates`, `get_routine_template`, `recommend_routine_template`, `list_responsibilities`, `file_under_responsibility`, `connections_search`, `connection_request`, `create_skill`, `send_chat_message`, `request_human_input`). Use `search_api` + `call_api` for REST operations without a dedicated create/run tool (`POST /api/companies/{companyId}/routines`, `POST /api/routines/{routineId}/run`, `GET /api/companies/{companyId}/activity`, `POST /api/agents/{agentId}/skills/sync`).
- **HTTP / CLI adapters:** Call `$PAPERCLIP_API_URL/api/...` with `Authorization: Bearer $PAPERCLIP_API_KEY` (plus `X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` on issue mutations) or `npx paperclipai`, following the `paperclip` skill.
