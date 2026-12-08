# Paperclip — Product Definition

Reusable workflows stay inside the Cases experiment. A workflow is a company-shared
name and Markdown prompt; a case may adopt, leave and revisit workflows without
changing its primary task. The task's workflow document is the effective copy,
so shared edits affect future adoptions and explicit refreshes. Existing handoffs
record workflow/phase movement and document revisions, including names as they
were at the time. Authoring starts with agents/APIs; the case UI reads current
workflow information and history.

## What It Is

Paperclip is the control plane for autonomous AI companies. One instance of Paperclip can run multiple companies. A **company** is a first-order object.

## Core Concepts

### Company

A company has:

- A **goal** — the reason it exists ("Create the #1 AI note-taking app that does $1M MRR within 3 months")
- **Employees** — every employee is an AI agent
- **Org structure** — who reports to whom
- **Revenue & expenses** — tracked at the company level
- **Task hierarchy** — all work traces back to the company goal

### Employees & Agents

Every employee is an agent. When you create a company, you start by defining the CEO, then build out from there.

Each employee has:

- **Adapter type + config** — how this agent runs and what defines its identity/behavior. This is adapter-specific (e.g., an OpenClaw agent might use SOUL.md and HEARTBEAT.md files; a Claude Code agent might use CLAUDE.md; a bare script might use CLI args). Paperclip doesn't prescribe the format — the adapter does.
- **Role & reporting** — their title, who they report to, who reports to them
- **Capabilities description** — a short paragraph on what this agent does and when they're relevant (helps other agents discover who can help with what)

Example: A CEO agent's adapter config tells it to "review what your executives are doing, check company metrics, reprioritize if needed, assign new strategic initiatives" on each heartbeat. An engineer's config tells it to "check assigned tasks, pick the highest priority, and work it."

Then you define who reports to the CEO: a CTO managing programmers, a CMO managing the marketing team, and so on. Every agent in the tree gets their own adapter configuration.

When Areas & Responsibilities is enabled, each person has a private dashboard in each company.
People can use the same area names independently. Dashboard conversations, saved versions and
the way a person files shared work are visible only to that person and their authorized agent
where the workflow requires it. Filing an existing task or project keeps its existing access rules.

Each person also has a personal primary agent per company. Their first human-created
agent becomes primary automatically; they can choose another from its profile.
An existing primary is replaced only after confirmation. The crown appears on the
profile and roster, while the primary stays first in the Agents sidebar without a
sidebar crown. Stars remain independent. Task drafts, explicit assignments, and
recent choices take precedence over the primary; Chat similarly reopens a valid
recent conversation before falling back to the primary. Opening Chat does not
start execution. This preference does not change the org chart or permissions.

### Agent Execution

New agents, including the first agent hired during onboarding, default to no
timer heartbeat. On-demand wakes remain enabled. Reconnecting an existing agent
through onboarding preserves its saved heartbeat policy.

Agents have an **Advanced** tab for editing their settings across all configuration tabs
as a versioned YAML document. Instructions, skills, tools, channels, trust,
secret operations, API keys, and revision restore use their existing domain APIs.
It edits the same configuration as the regular settings pages, validates before saving, preserves masked secrets, and rejects
stale edits. See [Agent configuration YAML](agent-configuration-yaml.md).

Existing Claude, Codex, and Grok Build agents can upgrade from the legacy runner on their
Harness / Runtime page when Paperclip Runner is the qualified default for their
environment. One action saves pending edits and translates compatible settings
while keeping the harness, selected model, account bindings, instructions, and
history. Unsupported settings produce an actionable error without changing the
saved agent. Future runs start fresh sessions.

Qualifying an existing agent's sandbox for that upgrade uses the same agent
configuration permission as saving the upgrade. The server checks the saved
computer and its company binding. Company owners do not need instance-admin
access for this step; general instance environment management remains restricted.

Paperclip supports several ways to run an agent's heartbeat:

1. **Local CLI/session adapters** — Paperclip starts or resumes local coding-tool sessions such as Claude Code, Codex, Gemini, OpenCode, Pi, and Cursor, then tracks the run.
2. **Run a command** — Paperclip kicks off a process (shell command, Python script, etc.) and tracks it. The heartbeat is "execute this and monitor it."
3. **Fire and forget a request** — Paperclip sends a webhook/API call to an externally running agent. The heartbeat is "notify this agent to wake up." OpenClaw-style hooks work this way.
4. **External adapter plugins** — Paperclip loads adapter packages through the plugin/adapter flow so self-hosted installs can add runtimes without hardcoding them in core.

Agent runs can use project and execution workspaces, managed runtime services such as preview/dev servers, adapter-specific session state, and HTTP/webhook-style execution. We provide sensible defaults, but the adapter is still the boundary: if a runtime can be invoked, observed, and authorized, Paperclip can coordinate it.

When an assignee changes environments within a Runner plugin, an ordinary follow-up
on a projectless task can start in the new environment's default task directory.
Files stay in the previous environment. Explicit workspace selections and saved
recovery attempts keep their workspace binding.

### Task Management

Task management is hierarchical. At any moment, every piece of work must trace back to the company's top-level goal through a chain of parent tasks:

```
I am researching the Facebook ads Granola uses (current task)
  because → I need to create Facebook ads for our software (parent)
    because → I need to grow new signups by 100 users (parent)
      because → I need to get revenue to $2,000 this week (parent)
        because → ...
          because → We're building the #1 AI note-taking app to $1M MRR in 3 months
```

Tasks have parentage. Every task exists in service of a parent task, all the way up to the company goal. This is what keeps autonomous agents aligned — they can always answer "why am I doing this?"

The current issue model includes stable issue identifiers, parent/sub-issues, blockers, a single assignee, comments, issue documents, attachments and work products, and review/approval handoffs. That structure keeps work inspectable by both the board and agents while still allowing agents to decompose work into smaller tasks.

A native agent that stops for a human decision must save an answerable request
and cite its receipt in the blocker report. A comment that says “decision needed”
does not create a question. The request must require a human response and resume
the work after the answer. Agents can reuse a current request, linked approval,
or open decision. Muse's first-party task catalog also supports these durable
human-input requests. Answered, dismissed, expired, and unrelated requests do
not justify another wait.

Mixed task views show approvals that still need a decision. Resolved approvals
are available through **Approval status → Resolved (history)** in Everything.
Working views honor dismissed approvals and join requests until their source
changes. History retains dismissed decisions. The Updated filter applies to
every dated row. Task-specific filters, such as status, assignee, project, and
labels, exclude approval, failed-run, and join-request rows because those records
do not have the task fields. Company alerts are hidden while task or date filters
are active. Old unanswered decisions remain visible without a date filter.

Task lists load additional pages as you scroll, with a **Load more tasks** button
available as well. This applies to personal views, including Mine, Recent, Unread,
Everything, and Blocked, and to organization views and their board layouts.
Recent has no fixed 100-task cutoff. Needs attention loads task details in pages
from its attention index. With search or task filters active, use the button to
include older tasks. A failed page keeps loaded tasks visible and offers a retry.

Canceling a task with active subtasks opens a modal headed “Cancel N active subtasks?”
The modal lists each readable active descendant's status icon and title, without task IDs or links.
Done and canceled tasks are excluded. The person can cancel only the parent,
cancel the parent and listed subtasks, or dismiss the modal to leave them unchanged.

When an agent creates a subtask or follow-up task, its source task's feed shows
a linked card at creation time with the current title, task number, and status.
The Tasks tab keeps the full relationship list and shows each task once. Project
groups omit tasks already shown in the other sections and disappear when empty.

Sidebar Recents and Classic Recent Tasks show tasks from the viewer’s own
recent activity as a flat list ordered by most recent activity. A subtask has
its own row and its own unread marker. Tasks archived from the viewer’s inbox
leave Recents. Canceled and completed tasks remain eligible. Clicking or opening
an existing item in Recents does not move it to the top; items re-sort only
when new activity occurs. Any task a person opens is eligible for their Recents,
including routine, channel, and agent-created tasks. When a person runs a
routine manually, the task that run creates goes to the top of their Recents at
once, before they open it. Neither of these adds the task to Mine. The server
keeps each person’s recent tasks per company (the newest 200), so every browser
and device shows the same list in the same order, and a change on one client
reaches the others through live updates. The first visit after this change
imports the list that the browser kept locally.

Standard Recents also shows recent chats and projects.
The Coordinator sidebar pins **Plugins** above **More** by default. Users can
unpin it there and pin it again from **More**. The browser remembers their choice.
Coordinator Recents lets you pin tasks, agent chats, and projects above More.
The pin button appears on the current row or when a row is hovered or focused
with the keyboard. Shortcuts share the saved order with pinned pages and stay
available as Recents changes.
In **More → Projects**, each project row also lets you pin or unpin its sidebar
shortcut without opening the project. Project star and join/leave controls appear
only in the Classic workspace.
In Recents and pinned navigation, clicking a project row opens or closes its
folder to show up to 12 recently updated tasks. Each task links to its detail page.
The task list loads when expanded and keeps the task status and unread markers.

Agent-owned tasks show **In Progress** only while a task-linked run is queued
or running. When execution ends, their visible status reflects recovery
(**Blocked**), a pending response or review (**In Review**), monitoring, or
remaining work (**Todo**). The stored lifecycle status still controls execution
and recovery. Human-owned tasks retain their selected ownership status.

Tasks waiting between automatic checks show **Monitoring** with a blue clock.
Task lists, board columns, filters, search, recent navigation and task properties
use the same read-only display state. The task retains its execution lifecycle
status, and the monitor banner shows when the next check is due.
While a task-linked run is queued or running, hide its monitor banner and
composer notice. Restore them after the run ends if a monitor is still scheduled.
The saved schedule remains in place while work runs.

Automatic monitor checks pause when a task is blocked. A person can use Check now
to request one check of a retained monitor through normal execution admission.
Dependencies, recovery, pause, budgets and ownership still apply. Provider-usage
recovery stays paused until the task resumes. A check that
cannot start reports that result instead of claiming it was queued.

The experimental Cases feature also supports persistent work records and
prompt-driven agent handoffs. Native case creation requires kickoff and creates
one primary task; later handoffs move that same task
between agents with a phase and instructions. The case retains facts, document references,
and history while normal task assignments form each agent's queue. Task sessions,
workspaces, private access, review rules, and human intervention remain part of
the ordinary execution model. Ordinary task completion leaves case status unchanged.
An explicit handoff to `done` closes the case when primary-task completion is
accepted through the existing gates; review and human waits keep it open.

Native agents can create, read and update case facts through dedicated tools.
Creation always includes a kickoff and either `workflowId` or explicit `workflow_document_text`.
The latter becomes the primary task's Markdown `workflow` document, describing
phase owners, routing, evidence and completion rules. Agents read it before
choosing their next step. Recommended authoring includes both a Mermaid
`stateDiagram-v2` map and prose explaining each transition's conditions, evidence,
destination agent, human waits and correction limits. Transitions remain advisory. Initial documents belong to
the first task and are saved before its agent wakes; the case displays documents
from its primary and accessible linked tasks without copying them. Agents use
ordinary task document tools; historical case-owned documents remain readable.
Each phase receives its current handoff instructions;
compatible resumed sessions receive changed facts without repeating unchanged
case contents. Agents can read current persisted data whenever they need it.

Case pages are a lightweight read-only view: search or filter the list, open a
record, read its findings and documents, and follow its current task and handoff
history. Agents and APIs author the records; the pages have no editing controls.

When a task is assigned to the current human, the message composer defaults to
the latest agent that assigned it to them. If no assignment is available, it uses
the latest other commenter, or leaves the recipient empty. A manual recipient
choice stays selected while task data refreshes.

The composer assignee picker shows up to five recent choices for the company,
most recent first. Remaining agents appear before the remaining people. Use
**No assignee** at the end of the list or find it with search.

Task reply and new-task composers submit with Enter by default; Shift+Enter
adds a new line. Settings → Experimental → **Command/Ctrl+Enter to Submit**
restores the previous behavior, where Enter adds a new line and Command/Ctrl+Enter
submits.

New-task submission closes the composer immediately and saves in the background.
The person can start another task while earlier requests are pending. A failed
save restores its submitted draft and files. If another draft is open, it stays
intact and offers a retry for the saved request. Each request retains its own
creation key through retries and reloads.

### Routine responsibility

The routine Overview shows its responsible user beside Default agent. People with
`tasks:assign` can select an active company member from the name's picker.
The change creates a routine revision and applies to future automatic tasks.
Existing tasks keep their responsibility. Manual runs use the person who starts
them. Agents cannot transfer routine responsibility.

The Routines list shows the agent and responsible user in adjacent columns.
People can choose project, agent, responsible user, last run, and enabled columns.
Search, sort, group, and project, agent, enabled, responsible user, and source
filters are saved in the URL when changed. A shared filter URL takes precedence
over locally saved filters. Each signed-in person keeps their latest filters,
column choices, grouping, sorting, and collapsed groups in local storage for
each company. An explicit empty filter URL clears saved filters.
A trusted local installation without accounts uses a local board preference key.


### Task collection creation filters

Tasks opens All tasks for new users. A saved view or an explicit view in the URL
takes precedence over this default.
The task table orders rows by Last updated, newest first, without highlighting a
column header. Selecting a column sort activates its header and direction arrow;
explicit sort URLs retain that selection.

The task Filters menu also offers **Routine tasks**. It selects tasks with
`originKind=routine_execution`, including manually triggered routine runs, even
when other automatic tasks are hidden. The routines list's **View all tasks**
link opens `/issues?view=all&originKind=routine_execution&sortField=created&sortDir=desc` with that checkbox
selected. The URL retains the selection across reloads and task navigation.
Coordinator task labels use repeated `label` URL parameters so selected labels survive reloads and shared task-list links.
Sort controls save `sortField` and `sortDir` in the URL. URL sorting overrides
saved collection sorting, and the routines link opens newest-created tasks first.
Shared sort links work across Coordinator, Streamlined UI, and Classic UI, including
sort fields without a visible column in the selected interface. Search relevance
and board-column membership keep their existing server order.
Search and pagination apply the routine origin filter on the server. Creation-time
sorting also runs before pagination, with task ID as a stable tie-breaker.

Tasks and project lists hide agent-created and system-created tasks by default.
The Filters menu's **Show agent-created tasks** checkbox includes routine runs,
recovery/watchdog tasks, chat-channel tasks, and other automation. Channel tasks
remain bot-created for this filter even when a human starts the conversation. The choice is saved per company
and collection; Clear filters restores the hidden default. Nested lists preserve
ancestors and expandable subtasks as context without promoting unrelated automated
work to independent results. Agent profiles, routine histories, and task-detail
subtasks retain their full history.

Mine contains personal work. Channel tasks, routine tasks, and agent-created tasks
stay outside Mine by default. This includes routines that a person starts manually.
Linked accounts, creator IDs, responsible-user IDs, synchronized provider comments,
and read markers do not establish participation in automatic work. Direct board or
human API comments, human assignment, and deliberate user mutations do establish
participation. Open requests addressed to the person also admit the task until
resolution. Ordinary human-created tasks keep their creator's participation.
Responsibility-repair audit entries do not establish personal participation,
even when the repair is attributed to a human operator.
These rules apply to existing tasks, Mine, unread counts, badges, and task toasts.
Approvals retain their existing recipient and permission rules.

An advisory PR review does not require human completion approval because its
rating is low, CI is pending or failing, or the PR is unmerged. After publication,
the bot may stay in review with an authorized provider-event wait or a saved
monitor. Neither wait enrolls a person in Mine. Human requests are for concrete
dependencies of the assigned review, such as missing repository access.
A later published review with no human dependency withdraws the same bot's
earlier completion request for a published review when its result commits and
independent gates are clear. Finish-report validation is read-only. Independent approval gates
and requests without that review evidence remain unchanged.

New inbound comments retain their provider in `metadata.sourceChannel`. Historical
imports use inbound message links or the stored provider-sender metadata. These
checks preserve direct board comments on channel tasks. If both historical
records are absent, the comment remains unclassified and keeps its previous
behavior. A task origin alone cannot prove the source of an old comment.

Inbox discovery searches and Blocked hide unrelated automatic tasks unless the
checkbox is checked. The checkbox does not subscribe a person to automatic work.
Source feeds and project task lists retain their existing access rules.

### Company Skills and Policy

Company skills are shared operating capabilities, not privileged objects by default. Every authenticated agent in a company can create, import, install, edit, update, test, reset, and remove that company's skills unless the company has configured an explicit restriction.

Paperclip-managed skills are immutable saved versions. Studio and API authoring
publish complete content before acknowledging a save; stale edits return a version
conflict and Studio retains the draft. Installed repository skills use the same
version-based reads and execution selection. Web-server files are disposable caches
and staging, so compatible replacement servers can read, edit and deliver protected
versions from the same database and remote object storage. Explicit linked-local
sources retain local behavior. Active or recovering run pins prevent deletion even
after an agent detaches the skill. See [ephemeral-server skills](skill-ephemeral-web-servers.md)
for conversion, compatibility and qualification boundaries.

The governing rule is: **skill permissions are opt-in restrictions, not opt-in capabilities**. Missing skill grants never create a denial in an otherwise unconfigured company, and ordinary skill work does not require board confirmation, a draft-only workflow, or an activation approval.

Core Paperclip owns the skill runtime, company-boundary enforcement, policy evaluation contract, API denials, validation, path containment, secret redaction, and activity logging. Those safety invariants cannot be disabled by policy. Open-by-default skill work never authorizes arbitrary host-path reads, unsafe executable content, or policy edits: local imports and scans must stay within Paperclip-known workspace or managed-skill roots, remote sources must resolve to validated immutable content, and platform safety denials must stay distinct from optional administrative restrictions. Paperclip EE may provide detailed administration for per-agent, per-role, per-action, per-source, and protected-skill rules, but EE is not required to use skills and is not an enforcement boundary. Without EE, companies remain open by default and any already-configured restrictions continue to be enforced by core.

GitHub repositories attached to new projects automatically become skill sources.
Paperclip imports their skills and checks the configured branch every five minutes,
using the setup person's authorized GitHub connection. New skills import automatically
unless excluded. Existing projects can adopt their repositories from Skills → Sources;
existing manually imported sources preserve their selections and gain automatic updates.
Refresh remains available, and operators can pause automatic updates.
Independent skill sources have a searchable branch picker with the repository's
default branch marked. People can also enter a branch name that is not listed.
Saving checks GitHub access and the selected ref before changing tracking; failed
saves keep the selection and installed content. Project refs remain owned by project
configuration so changing a source cannot redirect another project's tracking.
If a repository exceeds the supported package size, Paperclip first packages its
skill folders and referenced repository files, preserving their original paths.
Missing references are advisory: a valid selected skill can still be imported.
Unavailable files are listed, and existing installed dependencies are retained
when a bounded refresh cannot preserve them. File limits and content validation
still apply; importing never executes repository code.
Authored and unproven legacy versions retain an independent recovery copy. Unused Git
packages with an exact restore recipe may expire; later use requires access to that
original repository and commit.
External package storage keeps repository contents out of the control-plane database;
per-turn checks reuse verified local files while rechecking current skill access.
See [automatic storage and recovery](skill-package-storage.md).

Project-derived skills inherit current project access. Access through any originating
project is sufficient, including the responsible-user restrictions on agent execution.
Existing explicit company imports retain their visibility. Editable copies inherit
project restrictions; private content cannot be published or exported implicitly.
Detachment retains installed content and access provenance. Deleting its last project
never makes a skill company-visible.

Task and routine skill mentions remain stable references to the latest installed version.
Each execution records the immutable versions it uses; resuming keeps those versions,
while a new execution resolves latest again. Upstream failures and removals preserve
installed snapshots. GitHub refresh does not delay task execution.

Old, unused skill-version disk caches expire automatically while current and in-use
versions remain. Saved database snapshots rebuild an expired copy on demand, including
when its upstream repository is unavailable. Recovery data has separate retention.

Disconnecting removes a repository from Sources after an explicit choice: keep
independent editable copies in My Skills, or delete its imported skills. Kept
copies and derived forks retain their project access restrictions. Copies preserve
agent assignments; skills used by agents must be detached before deletion.

An explicit restricted policy may deny selected operations or switch to a default-deny preset with explicit allow rules. Core exposes a stable versioned policy API so EE and other administrative clients configure and simulate the same evaluator used by skill mutation routes. Core Skill Studio only needs to perform normal skill work, explain an explicit denial, and point administrators to EE when its richer policy UI is available; it must not recreate a partial enterprise permission editor.

## Principles

1. **Unopinionated about how you run your agents.** Your agents could be OpenClaw bots, Python scripts, Node scripts, Claude Code sessions, Codex instances — we don't care. Paperclip defines the control plane for communication and provides utility infrastructure for heartbeats. It does not mandate an agent runtime.

2. **Company is the unit of organization.** Everything lives under a company. One Paperclip instance, many companies.

3. **Adapter config defines the agent.** Every agent has an adapter type and configuration that controls its identity and behavior. The minimum contract is just "be callable."

4. **All work traces to the goal.** Hierarchical task management means nothing exists in isolation. If you can't explain why a task matters to the company goal, it shouldn't exist.

5. **Control plane, not execution plane.** Paperclip orchestrates. Agents run wherever they run and phone home.

## User Flow (Dream Scenario)

1. Open Paperclip, create a new company
2. Define the company's goal: "Create the #1 AI note-taking app, $1M MRR in 3 months"
3. Create the CEO
   - Choose an adapter (e.g., process adapter for Claude Code, HTTP adapter for OpenClaw)
   - Configure the adapter (agent identity, loop behavior, execution settings)
   - CEO proposes strategic breakdown → board approves
4. Define the CEO's reports: CTO, CMO, CFO, etc.
   - Each gets their own adapter config and role definition
5. Define their reports: engineers under CTO, marketers under CMO, etc.
6. Set budgets, define initial strategic tasks
7. Hit go — agents start their heartbeats and the company runs

## Guidelines

There are two runtime modes Paperclip must support:

- `local_trusted` (default): single-user local trusted deployment with no login friction
- `authenticated`: login-required mode that supports both private-network and public deployment exposure policies

Canonical mode design and command expectations live in `doc/DEPLOYMENT-MODES.md`.

## Further Detail

See [TASKS.md](./TASKS.md) for the task management data model.

---

Paperclip’s core identity is a **control plane for autonomous AI companies**, centered on **companies, org charts, goals, issues/comments, heartbeats, budgets, approvals, and board governance**. The public docs are also explicit about the current boundaries: **tasks/comments are the built-in communication model**, Paperclip is **not a chatbot**, and it is **not a code review tool**. The roadmap already points toward **easier onboarding, cloud agents, easier agent configuration, plugins, better docs, and ClipMart/ClipHub-style reusable companies/templates**.

## What Paperclip should do vs. not do

**Do**

- Stay **board-level and company-level**. Users should manage goals, orgs, budgets, approvals, and outputs.
- Make the first five minutes feel magical: install, answer a few questions, see a CEO do something real.
- Keep work anchored to **issues/comments/projects/goals**, even if the surface feels conversational.
- Treat **agency / internal team / startup** as the same underlying abstraction with different templates and labels.
- Make outputs first-class: files, docs, reports, previews, links, screenshots.
- Provide **hooks into engineering workflows**: worktrees, preview servers, PR links, external review tools.
- Use **plugins** for edge cases like rich chat, knowledge bases, doc editors, custom tracing.

**Do not**

- Do not make the core product a general chat app. The current product definition is explicitly task/comment-centric and “not a chatbot,” and that boundary is valuable.
- Do not build a complete Jira/GitHub replacement. The repo/docs already position Paperclip as organization orchestration, not focused on pull-request review.
- Do not build enterprise-grade RBAC first. Paperclip now has authenticated mode, company memberships, instance roles, and permission grants, but fine-grained enterprise governance should remain secondary to the core company control plane.
- Do not interpret agent-profile privacy flags as project/issue privacy. Work remains company-open by default, while explicitly private issues and projects use their own task ACLs.
- Do not lead with raw bash logs and transcripts. Default view should be human-readable intent/progress, with raw detail beneath.
- Do not force users to understand provider/API-key plumbing unless absolutely necessary. There are active onboarding/auth issues already; friction here is clearly real.

## Specific design goals

1. **Time-to-first-success under 5 minutes**
   A fresh user should go from install to “my CEO completed a first task” in one sitting.

2. **Board-level abstraction always wins**
   The default UI should answer: what is the company doing, who is doing it, why does it matter, what did it cost, and what needs my approval.

3. **Conversation stays attached to work objects**
   “Chat with CEO” should still resolve to strategy threads, decisions, tasks, or approvals.

4. **Progressive disclosure**
   Top layer: human-readable summary. Middle layer: checklist/steps/artifacts. Bottom layer: raw logs/tool calls/transcript.

5. **Output-first**
   Work is not done until the user can see the result: file, document, preview link, screenshot, plan, or PR.

6. **Execution visibility without log worship**
   Active runs, recovery issues, blockers, and work products should be first-class surfaces. Raw transcripts are available when needed, but they are not the primary product surface.

7. **Local-first, cloud-ready**
   The mental model should not change between local solo use and shared/private or public/cloud deployment.

8. **Safe autonomy**
   Auto mode is allowed; hidden token burn is not.

9. **Thin core, rich edges**
   Put optional chat, knowledge, and special surfaces into plugins/extensions rather than bloating the control plane.

### Experimental iMessage Photon channel

A Photon Cloud project can represent one agent through the existing
experimental channel subsystem. DMs and explicitly enabled groups create or
continue task-bound conversations. Linked sender identity is the default;
telephone numbers, email addresses, names, and group membership do not grant
Paperclip authority. Photos/files and ordinary questions/confirmations use the
existing attachment, interaction, continuation, and publication contracts.
Pause and Disconnect govern runtime behavior independently of the UI gate.
Local Mac access, unsolicited conversations, and SMS/RCS
fallback are excluded. Live qualification is required before release readiness.
Pro shared allocation supports DMs only, with sender enrollment in Photon and
separate identity linking in Paperclip. Shared channels reserve one project, not
a pool phone number; group admission and publication are disabled. Dedicated
allocation retains one selected number and individually enabled groups.

See [iMessage Photon](connections/IMESSAGE-PHOTON.md) for the implementation
contract, setup, recovery, boundaries, and qualification status.
### Persistent agent conversations

Agents can deliver proactive task and routine results into their own chat with
the task's responsible human. A morning PR digest arrives as an agent message
with a source-task link and unread indicators, even before the first human
message. The person can reply using the digest as context. Publishing a message
and completing work are separate actions; sending never starts or interrupts a
chat turn. Delivery obeys membership, run authority and task privacy. This version delivers
in-app only.

Agents can also talk with each other in a person's chats. An agent acting for
that person can post in the person's chat with another agent. The message shows
the sending agent's name, wakes the chat's agent, and that agent answers in its
own chat. It never carries the person's authority, and agent comment permissions
still apply.

Coordinator is the standard workspace for everyone. Settings → Experimental offers a personal **Classic workspace** opt-in, off by default. Historical Coordinator experiment settings do not enable Classic. Agent Chat is available to everyone on new and existing instances. The retired `enableAgentChat` key remains accepted for compatibility; stored and managed off values are ignored. Each person has one persistent task-backed conversation per agent and company, with ordinary company task visibility unless the conversation is personal. The shared task composer, transcript, tools, files, and document panel remain the interaction surface. Agents clarify goals and hand substantial execution to linked, assigned tasks; a reply ends a turn without completing the conversation. `/new` starts fresh provider context in the same conversation while preserving visible history and artifacts. Healthy idle conversations wait for a message and do not count as unfinished execution work. See `doc/plans/2026-09-10-agent-chat.md` for the implementation contract.

Document links labeled to open in the sidebar keep the conversation on screen
and show the requested document revision. **Open source task** in the sidebar
takes the reader to the owning task's detail page with its task breadcrumb.
The breadcrumb uses the short UUID for conversation-backed tasks without a
task number.

### Personal onboarding interview

The first agent offers an interview, a short overview, or help with a task. The interview can also start when a person asks for it in their agent chat. Submitting the welcome interview choice starts a public professional lookup using the person’s signup email and name. The option explains this before submission. Interviews initiated separately can still offer a manual path. The agent checks the identity of a plausible match with the person before asking about responsibilities. A declined, ambiguous, or unavailable match leads back to the manual interview.

The goals interview asks which tools the person uses daily with a skippable multi-select question and a write-in option. Confirmed tools carry into the proposed work profile. In personal chats, agents use saved tools to suggest relevant tasks and check catalog support and access before recommending a connector. The person can edit a proposed work profile before saving it for this company. An empty submitted profile clears it. The welcome chat, chats that collect the profile, and new personal agent chats opened with a saved profile have private access. When enabled, the agent can suggest an area and responsibility for private review on the dashboard. The person can confirm, adjust or dismiss it there while the interview continues toward the first task. It uses confirmed context to define a deliverable and its exit criteria, then offers up to two related next steps. Task acceptance, connector setup, scheduling, and hiring use their existing controls.

### Slack task progress

Slack threads reuse one editable progress message for each active run. Native
runtimes with an explicit public progress channel can supply a short completed
commentary note, up to 400 characters, plus a task link when a public board URL
is configured. The server coalesces bursts, suppresses repeated text, allows a
10-second initial grace period, and waits at least 30 seconds between updates.
A pending note is recovered from run events and the publication outbox after a
restart. Delivery receipts wake the progress owner; idle history does not poll.

Reasoning, unknown assistant channels, raw tool output, and provider diagnostics
cannot supply progress prose. Providers without a public channel retain factual
lifecycle fallbacks. Questions, approvals, and final answers bypass the progress
cooldown. Slack final answers use a fresh reply, so users can see completion
without watching message edits. After the answer is sent, a generic working
message changes to “Response sent.” A useful public note stays in place.
Registered run secrets are redacted before progress text is saved or sent.
Other connectors retain their delivery policy.

### Agent chat project handoff (2026-09-11)

Chat supports research and full plan drafting/revision in its existing plan document. On handoff, each ordinary assigned task receives the relevant plan in its own `plan` document, committed with task creation before execution is scheduled. The source plan remains in the conversation. Plan acceptance hands off execution; it never switches the conversation into implementation.

Chat instructions require selecting a suitable project, reusing an existing one where appropriate. The project requirement is prompt-only; ordinary projectless tasks remain supported. New parent relationships beneath conversation tasks are rejected by task services, including direct API creation and reparenting. Existing children remain readable/editable and can be moved elsewhere. The Subtasks panel is unchanged.

The `create_project` runtime tool uses the normal project API with durable idempotency. `list_projects` and `list_project_repositories` support selection. Multiple `repositoryIds` select authorized catalog entries; multiple HTTPS GitHub `repositoryUrls` register existing repositories absent from the catalog. IDs and URLs may be combined, but cannot accompany an explicit `workspace`. URLs do not create repositories on GitHub or grant credentials. Execution uses normal repository access rules. Repository IDs are revalidated against the authenticated run's responsible user and connection grants. Agents should consider proper available repositories, clarify material ambiguity, and use repository-free projects when appropriate for non-code work.

Confirmed project creation appears as a durable card in the shared task transcript, including selected repository links. Tasks are linked inline. Failed creation never produces a success card. Tool evals cover planning/handoff, project/repository selection, retries, permission and mode denials, and ordinary delegation regressions using the production chat directive.

### In-app announcements

An optional announcement card shares product news with board users on opening
or returning to Paperclip. Dismissals persist per user across companies and
browsers within an instance. Operators can disable fetching independently of
telemetry. See [Announcements](ANNOUNCEMENTS.md).

The self-hosted GitHub star prompt only enrolls companies first observed with
fewer than five completed tasks. Companies already at five or more are skipped.
The browser saves eligibility per company across visits. Eligible companies see
the prompt at most once when they reach five completed tasks. Cloud instances
and unfinished onboarding remain excluded.

### Agent chat discovery

With Agent Chat enabled, Chat is the first row of the Work section and opens a
secondary sidebar beside the primary nav. It lists every agent you can chat
with: pinned agents first in their saved order, then your conversations by recent
activity, then the rest of the roster alphabetically. Pin controls appear on hover
or keyboard focus. Drag a pinned agent's handle to change the order, or use Space,
the arrow keys, and Space again. Pin order stays personal to the signed-in user
in the current browser. Search filters the list without changing hidden pins.
Terminated agents and agents you have left are omitted unless you have history with them. Search
filters by name, title, or role; **+** starts or reopens a conversation.
Selecting an agent opens their persistent conversation; it does not reset history
or create a task until the existing first-write flow requires one.

When an artifact in the side panel leaves too little room for the conversation,
the chat list collapses and **Browse chats** opens the chat picker from the
header. The list returns when you leave the artifact or make more room.

Beside a conversation, the side panel opens on the agent's tasks: one card per
task the agent created, was assigned, commented on, or acted on, newest first,
with the task list's filters and a sort control. The agent's artifacts are a
second card stack available from the panel's **+** menu. Both open in a new tab
so the conversation stays open.

### Coordinator Inbox and personal task views

Coordinator navigation uses **Chat**, **Tasks**, and **Inbox**. Inbox uses the
inbox icon and keeps the existing decision feed, its count, and decision history
at `/decisions`. The previous Inbox destination under More is removed.

Inbox opens to **Needs you** with **Assigned to you** selected. The assignee,
agent, project, and grouping choices are saved per person and company, so the
next visit opens the same way (a board member who picks **All assignees** keeps
it); a link that names a view still opens that view. Its badge counts
personal actions. **Waiting** shows scheduled provider retries and personal
snoozes. A provider limit with a known account and reset appears once per
recipient, with the affected tasks, agents and run logs inside. When the account or
reported reset is unknown, each task’s linked retry attempts share one card.
Automatic retries update its attempt count and preserve a personal archive.
A collapsible group brings these task cards together. Each card shows its own
retry state and distinguishes a scheduled recheck from a reported reset. Exhausted retries
return to Needs you when someone must act. Resumed or closed tasks leave the
group. **History** includes decision receipts and failed or
provider-held runs on accessible tasks. Open a card’s ellipsis menu to choose
**Archive for me**. The confirmation offers **Undo**. Archiving a provider episode covers later failures in the same
window until the required action changes. Personal archive leaves approvals pending.
The assignee filter can show all accessible
assignees, a particular person, ownerless requests, or company alerts. Cards for
someone else prepend that person's name to the action label; your own cards omit
your name. Routing validates who may reassign a request and whether its recipient
may answer it.

Decision, problem, and update cards use the compact Paper design. Each type keeps
its own context and supported actions, with the primary action at the right of
the footer. Plans, documents, attachments, and approval details open in sidebar
tabs and highlight their source card. Confirmation and approval revision drafts
and pending submissions synchronize across review views. Other requests keep one
editable form on the inbox card while their supporting artifact is open, so a
second form cannot submit an older answer. Claim, transfer,
personal archive/snooze, withdrawal, receipts, and personal history retain their
multiplayer behavior and update open views through live events.

Tasks defaults to **All tasks**, with a saved view per person and company. Mine uses
the previous Inbox's personal participation rules, mixed attention items,
read/unread title weights, keyboard shortcuts, archive and undo, mobile
swipe-to-archive, grouping, and saved columns. Its existing preferences carry
over. Unread, Recent, Blocked, and Everything are also task views. Organization
views retain the task table and board. The table saves column selection and
order per person and company. Old `/inbox/*` links redirect to their Tasks view.

Archive is personal. Use it from Mine, Unread, or a task-table row to
remove a task from your Mine and Unread views. All tasks and its status views
still include archived tasks. If you archive a task directly from Mine or
Unread, press **U** there to undo the most recent archive. To restore a task
archived from any view, open **Archived** from the Views menu and select
**Restore**.
New replies from other people, mentions, and other inbox activity such as a new
decision request can bring a task back.

### Combined Inbox + Task List

In the Classic workspace, an opt-in setting (`enableCombinedInboxTasks`, off by default)
folds Inbox into Tasks. The Inbox nav row goes away and its unread badge moves
to Tasks. A Views menu on the task list covers the inbox views (Mine, Unread,
Blocked, Recent, Everything) and the task-status views (All, Active, Backlog,
Done). Bare `/issues` opens the last-used view, defaulting to All tasks; links that
carry a task filter open All. Old `/inbox` links redirect to the matching view.

### CSV file previews

Task attachment and workspace file tabs render CSV files as tables by default.
The first record supplies column headers. Row numbers, row and column counts,
and sticky headers help operators scan exports. Rendered and raw view icons
remain next to download; raw view preserves the original source. The table
shows up to 500 data rows and 100 columns, with a notice when the preview is
limited. Download retains the complete file.

### Filesystem access boundary (2026-10-20)

Filesystem isolation belongs to the OS, execution environment, and storage layout.
Paperclip authorizes the current task/run, company, explicitly selected configuration,
execution policy, and repository credentials. It does not infer file permissions from
other tasks or agents that previously used the same directory, overlapping roots,
symlink aliases, or shared Git storage. Existing files under an authorized task root
may be read subject to OS access and API path containment.

Private task records, comments, attachments, run logs, full workspace metadata, and
operation logs retain their app authorization. Workspace `_issuePrivacySources` and
operation privacy metadata protect app-record disclosure; they do not grant or deny
filesystem execution or task-bound file browsing. Current trust and sandbox policy,
publication receipts, binding checks, and lifecycle locks remain authoritative.

## Agent connection administration (2026-10-13)

Standard agents can configure connections through the same domain APIs used by the app, bounded by their grants and their responsible user's current authority. Fresh standard agents for default Operators can manage app/tool connections, chat/email channels, AI accounts and pools, profiles and gateways without additional grants. Existing grants are not backfilled; explicit restrictions persist. Gateway administration retains the responsible human's administrative permission and does not grant agents blanket `tools:admin`.

The agent performs authorized setup, reuses saved accounts and drafts, and hands off only required human authentication, consent, credential entry or identity confirmation. Saved handoffs resume through existing task continuation after current authority is rechecked. Management, tool execution and approval remain separate. Private accounts, host commands and stored credentials retain their boundaries; agent-issued gateway clients preserve issuer and responsible-user restrictions at use time.

Authorized policy administration includes user-requested changes that loosen the acting agent’s own tool controls. These writes remain bounded by management grants, resource scope and the responsible user’s current authority; they do not need an additional approval solely because the agent is a target. Subsequent tool calls obey the resulting policy. Agents cannot approve their own governed action requests or edit their own principal permission grants.

Ordinary tool approvals remain reviewable without an implicit one-hour deadline. Authenticated OAuth refresh preserves a pending approval for the same saved action and authorization. Sign-in repair retains an accepted decision and resumes through connection-change events after revalidation; changed consent, permissions, credentials or action targets require a new review. Current access, explicit deadlines, task closure and execution receipts remain enforced.

The implementation, operation inventory, permission matrix and fixture qualification are recorded in [Agent API parity for connection configuration](plans/2026-10-13-connection-api-parity.md). Provider fixtures establish API behavior; they do not constitute live provider setup or an empirical agent-success claim.

## Budget control behavior

Paperclip records paid-operation charges durably and avoids company-wide
serialization during receipt ingestion and settlement. Budget checks and
threshold enforcement are best effort. Concurrent operations can start from
the same observed balance; estimates and provider caps do not replace the
actual bill. A background worker applies threshold holds and scoped Stop intent.
Manual Stop and authorization remain independently enforced. Unknown charges
remain visible, and stale unevaluated accounting blocks new limited-budget work
until reconciliation catches up.
