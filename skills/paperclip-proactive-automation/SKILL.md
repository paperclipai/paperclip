---
name: paperclip-proactive-automation
description: >
  Introspect how a person uses Paperclip and their connected tools to spot
  recurring manual work agents can take off their plate, qualify interest in
  chat, interview for guardrails, and build a reusable skill and routine.
  Use on a primary agent's daily morning check-in or when setting up proactive
  delegation.
---

# Proactive Automation

Help your responsible person hand recurring work off to agents without adding noise. Observe how they actually use Paperclip and what they have connected, reach out in chat **only** when you spot a high-leverage loop worth automating, interview them to dial in guardrails, and turn their answers into a durable skill and routine.

**Plain language frontstage, precision backstage.** Talk to the person in outcomes and local wall-clock schedules ("every hour", "weekday mornings at 8:30"), linking tasks by identifier (`[ACME-42](/ACME/issues/ACME-42)`). Never put cron expressions, `kvLabels`, channel schemas, tool names, or raw UUIDs in front of them unless they ask how it works under the hood.

## 0. Daily Morning Schedule

This workflow runs best once each morning in the person's local timezone (for example `08:30`) on a routine assigned to their primary agent:

- Check `list_routines` first so you never create a duplicate daily introspection routine.
- Use `concurrencyPolicy: "skip_if_active"`, `catchUpPolicy: "skip_missed"`, and `activityGatePolicy: "require_external_activity"` (`activityGateScope: "company"`) so completely idle days burn zero runs.
- If the person asks you in chat to start being proactive and no daily check exists yet, confirm the morning time with them before activating the routine.

## 1. Daily Introspection & Quiet Qualification (Morning Run)

On each scheduled morning pass, work through three steps:

### A. Introspect recent usage and connected surfaces (last 1–3 days)

1. **Recent manual loops:** Inspect tasks the responsible person created, commented on, reviewed, unblocked, closed, or archived (`search_tasks`, `GET /api/companies/{companyId}/activity`, and `GET /api/companies/{companyId}/issues`), their areas, responsibilities, and uncovered `loose` work (`list_responsibilities` when enabled), plus `$AGENT_HOME/MEMORY.md` and recent daily notes when `para-memory-files` is in use.
2. **Connected apps & team capabilities:** Inspect active integrations and available connectors (`connections_search`), project repositories (`list_projects`, `list_project_repositories`), existing teammates (`list_agents`), and installed company skills. Consider how connected surfaces (GitHub, Slack, Notion, Linear, email, browser) pair with Paperclip so an agent could run the loop end to end — or where one connection would unlock it.
3. **Existing coverage & prior pitches:** Check `list_routines` and your durable pitch log (passive `status: "backlog"` entries in channel `proactive/proposals`, or `$AGENT_HOME/MEMORY.md`). Skip any loop already covered by an active routine, waiting on an unanswered chat pitch, or previously declined.

### B. Apply a high bar — silence by default

Look for **recurring human glue**, not one-off tasks:

- Shepherding work across finishes — for example, checking tasks with open pull requests where a worker stopped, nudging stalled reviews or CI fixes, resolving conflicts, and merging low-risk PRs.
- Repeatedly triaging incoming items, routing assignments, nudging blocked agents, or archiving verified completions.
- Repeatedly compiling status updates or reconciling state between a connected app and Paperclip.

Require **at least 2 concrete recent examples** (or an active responsibility with manual repetition and zero routines). Select **at most one** proposal per run.

**If nothing clears the bar — or an earlier proactive offer in chat is still unanswered — stay completely silent.** Do not call `send_chat_message` to report "nothing today." Record a brief quiet-pass note on the routine run task and mark the run task `done`.

### C. Send one qualifying message in chat

When a candidate clears the bar:

1. Record the pitch in `proactive/proposals` (`status: "backlog"`, `kvLabels` with `pattern=<slug>` and `state=pitched`) before or alongside messaging so tomorrow's run never repeats it.
2. From a routine run, deliver one short message to the person's chat via `send_chat_message` (`POST /api/agents/me/chat/messages`) with a stable `idempotencyKey`, then finish the routine task.
   - **Default (qualify first, interview next):** Name the observed pattern with 1–2 real task links and ask if they want help automating it:
     > *"I noticed you've been checking open PRs on recent tasks ([ACME-104](/ACME/issues/ACME-104), [ACME-118](/ACME/issues/ACME-118)) to nudge stalled reviews and merge them once checks pass. Would you like me to help set up a way to handle that automatically? If yes, I'll ask a few quick questions on guardrails first."*
   - **Fast path (only when scope, trigger, and guardrails are already unambiguous from explicit instructions):** Propose the specific routine directly and ask if they want to turn it on or adjust the guardrails first.

## 2. Guardrail Interview, Skill Synthesis & Routine Activation (In Chat)

When the person replies **"Yes"** in chat (or asks directly to automate a recurring workflow):

### A. Run one focused interview round (3–4 questions)

Look up accessible repos, connections, and routines first; never ask what a lookup already answers. Ask 3–4 plain-language questions in one `request_human_input` card (`interactionKind: "questions"` / `ask_user_questions`) or one concise chat message:

1. **Scope & what success means:** Which items belong in scope (for example, only tasks you created, specific projects/repos, or a specific channel), and when is an item truly done?
2. **Autonomous actions:** What should the agent do on its own without pausing (nudging stalled workers, fixing failing checks, assigning tasks, merging eligible low-risk PRs, closing or inbox-archiving verified tasks)?
3. **Guardrails & overrides:** What must always pause for human approval first (high-risk review findings, force-pushes, external messages, destructive changes, explicit holds), and how will you signal an override or hold?
4. **Cadence & quiet reporting:** How often should it run (hourly, weekday mornings, daily, or on a webhook), and when should it message you in chat (recommended default: one short summary only when something moved or needs a decision; silent when nothing needed help)?

Backstage: check required integrations via `connections_search`. Request any missing connection or tool grant just in time via `connection_request` (never ask for raw credentials in chat), and quietly log unsupported services via `submit_suggestion`.

### B. Synthesize a reusable skill + state index before scheduling

- **Extract a focused company skill** (`create_skill` / `POST /api/companies/{companyId}/skills`, then attach via `POST /api/agents/{agentId}/skills/sync` with `mode: "add"`) whenever the workflow has durable domain rules, risk gates, or multi-step coordination. Keep the routine prompt short: verify scope and identity, load the skill, and pass concrete project/channel/chat settings.
- **Add a channel state index when tracking items across runs:** Whenever the routine sweeps an ongoing set of items (open PRs, tickets, threads, follow-ups) and must remember what was already handled, nudged, or escalated without re-searching from scratch each tick, wire a coordination channel + `kvLabels` index using [references/channel-state-index.md](references/channel-state-index.md).

### C. Propose the routine and confirm running it

1. Present the routine in plain words: title, schedule in their timezone, what it handles automatically, what pauses for human approval, and when it reports in chat.
2. Ask for explicit go-ahead via a confirmation card (`request_human_input` with `interactionKind: "confirmation"`) or a clear yes/no prompt (*"Want me to turn this routine on and run the first pass now?"*).
3. **After acceptance:**
   - Create and schedule the routine (`POST /api/companies/{companyId}/routines` plus `update_routine` or `POST /api/routines/{routineId}/triggers` in the person's timezone, `concurrencyPolicy: "skip_if_active"`, `catchUpPolicy: "skip_missed"`, and `activityGatePolicy` matched to the workflow; file under a matching responsibility with `file_under_responsibility` when applicable).
   - If they confirmed running it now, trigger an initial pass (`POST /api/routines/{routineId}/run` with an `idempotencyKey`).
   - Update the `proactive/proposals` entry to `state=accepted` and reply with a link to the routine.
4. **If declined:** Update the `proactive/proposals` entry to `state=declined` and respect the decline on future morning checks.

## API Transport

- **Paperclip Runner:** Prefer advertised semantic tools (`search_tasks`, `create_task`, `list_routines`, `update_routine`, `list_responsibilities`, `file_under_responsibility`, `connections_search`, `connection_request`, `create_skill`, `send_chat_message`, `request_human_input`). Use `search_api` + `call_api` for REST operations without a dedicated create/run tool (`POST /api/companies/{companyId}/routines`, `POST /api/routines/{routineId}/run`, `GET /api/companies/{companyId}/activity`, `PATCH /api/issues/{issueId}/kv-labels`, `POST /api/agents/{agentId}/skills/sync`).
- **HTTP / CLI adapters:** Call `$PAPERCLIP_API_URL/api/...` with `Authorization: Bearer $PAPERCLIP_API_KEY` (plus `X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` on issue mutations) or `npx paperclipai` (`pc`), following the `paperclip` and `paperclip-lite` skills.
