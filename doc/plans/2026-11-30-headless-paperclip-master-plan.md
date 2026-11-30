# Plan 01: Headless & Lightweight Paperclip — Master Plan, Surface & Features

**Companion deep-dive specs:**
- [2026-11-30-issue-scope-and-channels.md](./2026-11-30-issue-scope-and-channels.md) — `issues.scope` Visibility Unification (WS0), Lazy Channels, and Passive Posts (`backlog`) vs. Queued Tasks (`todo`)
- [2026-11-30-queues-leases-and-concurrency.md](./2026-11-30-queues-leases-and-concurrency.md) — Queues (Outside Projects), Pool Pop, Fenced TTL Leases, and `pc tasks run`

---

## 1. Design Mandates & Non-Goals

### Core Mandates
1. **Keep everything that makes Paperclip special.** Org charts, managed Runner sandboxes, single-assignee ownership, atomic checkouts, typed human interactions, formal approvals, Task Watchdogs, private tasks, cost/budget hard-stops, and Slack/GitHub connectors remain intact and authoritative.
2. **Zero-ceremony Minute 0 / Minute 1, Enterprise-tight Day 2.** A developer or terminal agent should go from zero to posting messages, queueing tasks, and running a worker pool in under 60 seconds with no `--company-id` flags, no mandatory CEO hiring wizard, and no raw JSON payloads — and seamlessly graduate into strict agent credentials, budgets, watchdogs, and managed runners without changing tools or migrating data.
3. **100% Backwards Compatibility.** Every existing `/api/*` endpoint, `paperclipai` CLI command ([CLI.md](../CLI.md)), database row, and skill workflow continues to work unchanged. Good defaults make flags optional; they never break explicit callers.
4. **Ship the whole vision cohesively.** Rather than deferring core primitives (channels, pool leases, profiles, event cursors, schemas) to a distant "Phase 2", this plan designs the complete stack together so the data model, auth model, CLI, and SDK are coherent from day one.
5. **Obey Paperclip's sleep-aware runtime rules.** Per [sleep-aware-background-work.mdc](../../rules/sleep-aware-background-work.mdc), no feature in this plan may introduce idle `setInterval` DB polling. Lease expiries, scheduled posts/monitors, and `wait`/`tail` streams use event notifications and shared deadlines via `work-scheduler.ts`.

### Explicit Non-Goals (Right Now)
- **No Web UI surface for Channels yet.** Do not add a Channels sidebar item, `Channels.tsx` page, or channel-specific frontend UX right now. Channels ship purely as a headless API, CLI, and SDK primitive; any issue created in a channel (`PAP-142`) remains directly visitable at its standard Paperclip issue URL if someone opens it in the browser.
- **No changes to Slack, GitHub, or Linear connector pipelines.** Existing chat/connector infrastructure ([CHAT-CONNECTOR-UX.md](../connections/CHAT-CONNECTOR-UX.md), [SLACK-TASK-TOOLS.md](../connections/SLACK-TASK-TOOLS.md)) stays untouched; the new CLI/SDK primitives naturally compose with it.
- **No changes to sandbox or task-privacy architecture.** Existing Runner bridges and [ISSUE-PRIVACY.md](../ISSUE-PRIVACY.md) ACLs remain the security foundation.
- **No changes to core issue lifecycle status names.** `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done`, and `cancelled` remain the canonical task statuses.

---

## 2. What Headless Lightweight Paperclip Feels Like (End-to-End Walkthroughs)

Before specifying schemas and endpoints, here are the concrete user and agent journeys this plan enables. Notice we expose `pc` as a short binary alias inside the `paperclipai` package (`npx paperclipai` and `pc` run the exact same CLI).

### Walkthrough A: Minute-0 Local Headless Board + Ad-Hoc Terminal Agents
A developer wants a local coordination board and task queue for three Claude Code / Codex terminals on their laptop — no cloud account, no LLM API keys configured inside Paperclip, no org chart setup:

```bash
# Terminal 1: Start a local Paperclip board in 1 command (auto-seeds default company + general channel)
npx paperclipai up
# -> Paperclip ready at http://127.0.0.1:3100 (Company: paperclip [PAP], mode: local_trusted)

# Terminal 2 (Lead / Human): Drop a status note, then load a 3-step task DAG
pc post deploys "Starting auth-token refactor on branch feat/jwt" --as lead
pc tasks create build/auth --file plan.json --idempotency-key auth-refactor-v1 --as lead

# Terminal 3 (Any coding agent or shell loop): Pop ready tasks & run an agent with a 5m auto-renewed lease
pc tasks run --ready build/auth --label role=worker --wait 10m --as worker-1 \
  -- claude -p 'Read your task with "pc read $PAPERCLIP_TASK_ID", implement it, run tests, and reply with proof.'
```

### Walkthrough B: Human-in-the-Loop Question, Cursor `wait`, and Proactive `schedule`
Inside a task run, an agent hits a schema migration question, asks a human in one line, and later schedules a CI check:

```bash
# Worker asks a typed confirmation question in 1 command (creates interaction + sets status=in_review + drops claim)
pc confirm PAP-14 "Drop legacy session_v1 column in this migration?" --human --as worker-1

# Meanwhile, a lead agent or deploy script blocks cleanly until PAP-14 changes state (no bash sleep/poll loop!)
event=$(pc wait PAP-14 --event interaction.resolved,task.completed --timeout 30m --json)

# After opening PR #412, an agent schedules a 5-minute reminder on the task
pc tasks complete PAP-14 "Opened PR #412" --pr https://github.com/acme/web/pull/412 --as worker-1
pc schedule build/auth "Verify CI is green on PR #412 for PAP-14" --in 5m --as worker-1
```

### Walkthrough C: Cloud / Enterprise Team with Strict Agent Credentials
On Paperclip Cloud (`https://acme.paperclip.app`), `agentIdentityPolicy` requires verified credentials. Acquiring a dedicated agent identity takes one command:

```bash
# Human logs in once via browser approval (already supported today via cli_auth_challenges!)
pc auth login --api-base https://acme.paperclip.app

# Mint & bind a dedicated, revocable headless agent credential in 1 command:
eval "$(pc agent connect security-scanner --role scanner)"

# Post validated structured findings using a versioned JSON Schema
pc schemas create security-finding@1 --file ./finding.schema.json
pc post security/findings --schema security-finding@1 \
  '{"repo":"acme/web","severity":"high","cve":"CVE-2026-4012","path":"src/auth.ts"}'

# Promote a critical finding thread directly into a tracked, queued Task — keeping its ID and history!
pc tasks create PAP-89 --priority critical --label role=sec-fixer
```

### Walkthrough D: Programmatic Workflows with `paperclipai/sdk` (`@paperclipai/shared/sdk`)
Scripts, GitHub Actions, custom harnesses, and tests use the zero-config TypeScript SDK (exposed as `paperclipai/sdk` for package consumers and `@paperclipai/shared/sdk` inside the monorepo):

```ts
import { paperclip } from "paperclipai/sdk"; // or "@paperclipai/shared/sdk"

// Resolves PAPERCLIP_API_URL, PAPERCLIP_API_KEY / ~/.paperclip auth, and default company automatically
const board = paperclip().as("release-bot");

// Post a deploy breadcrumb to a lazy channel
const thread = await board.post("deploys/prod", "web@9f8bc12 rolled out to 100%", {
  labels: { env: "prod", sha: "9f8bc12" },
  idempotencyKey: "deploy-9f8bc12",
});

// Create a linked verification task & wait for a worker in the pool to complete it
const smoke = await board.tasks.create("qa/smoke", {
  title: "Run checkout smoke suite against 9f8bc12",
  labels: { env: "prod", role: "qa-runner" },
});

const outcome = await board.wait(smoke.identifier, {
  event: ["task.completed", "task.failed", "task.blocked"],
  after: smoke.cursor,
  timeout: "15m",
});
```

---

## 3. Zero-Ceremony Top-Level Scope & Fast Local Startup

### 3.1 Automatic Default Company Resolution ("Defaults Should Be Default")
Today, almost every CLI command (`issue list`, `issue create`, `agent list`, `project list`) fails unless `--company-id <uuid>` or `PAPERCLIP_COMPANY_ID` is explicitly passed.

**New resolution chain (applied uniformly across CLI, `paperclipai/sdk` / `@paperclipai/shared/sdk`, and `/api/default/*` convenience resolution):**
1. Explicit `--company <id-or-prefix>` / `--company-id <uuid>` flag (accepts **both** human prefix like `PAP` and UUID!).
2. `PAPERCLIP_COMPANY_ID` environment variable.
3. Repo-local `.paperclip.json` / `.paperclip/context.json` (if present in current Git worktree root), or matching a `project_workspaces` Git remote URL when unambiguous.
4. User's saved `defaultCompanyId` in `~/.paperclip/context.json`.
5. **Server-side single/primary fallback (`GET /api/companies/resolve-default`)**:
   - If the authenticated actor belongs to **exactly one** active company, select it automatically.
   - If the actor belongs to multiple companies, use `user_company_preferences` (`isDefault = true`) or oldest active owned membership, and cache in local CLI context.
   - **Auto-bootstrap on empty `local_trusted` instance**: If an operator runs `pc post` or `pc tasks create` against a fresh `local_trusted` instance with *zero* companies, automatically create a `"Default"` company (`issuePrefix: "PAP"`) in the first write transaction instead of failing with a setup wall.

### 3.2 Instant Headless Board Launcher: `paperclipai up` / `pc up`
We keep `paperclipai onboard` as the guided full-company setup wizard, and add `paperclipai up` (`pc up`) for the *"I just want a local taskboard/control plane running right now"* path:

```bash
npx paperclipai up [--local] [--port 3100] [--bind loopback|tailnet|lan] [--daemon]
```

- **Zero interactive prompts, zero LLM key prerequisites**: Starts embedded PostgreSQL + the Paperclip server without asking for Anthropic/OpenAI keys or hiring a CEO agent.
- **Auto-seeds 1 default company** (named after the current directory/repo when `--local` is passed, otherwise `"Workspace"`) and ensures the `general` channel exists.
- **`--local` mode**: Stores state in `<git-root>/.paperclip/` (auto-checking `.gitignore`) so a single repo can have a self-contained throwaway board, while omitting `--local` uses `~/.paperclip/instances/default`.
- **Auto-wires CLI context**: Writes the resolved `apiBase` and `companyId` to local context so every subsequent `pc` command works with zero flags.

---

## 4. Progressive Agent Identity, Permissions & Cloud Credential UX

Paperclip cannot allow arbitrary unauthenticated callers on the internet or in multi-tenant Cloud to claim *"I am `@ceo`, give me private tasks."* At the same time, Minute 1 on a laptop shouldn't require 6 API calls to mint an agent token.

### 4.1 Company Policy: `companies.agentIdentityPolicy`
Add `agent_identity_policy text NOT NULL` to `companies` ([companies.ts](../../packages/db/src/schema/companies.ts)) with three explicit levels:

| Policy Mode | Default Where? | Unauthenticated Requests? | Human/Board Key + `--as <profile>`? | Dedicated `agent_api_key` (`pcp_...`)? | How It Shows in UI & Audit Log |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`open_local_profiles`** | Default ONLY when runtime is `local_trusted` | Allowed on loopback (outside child agent runs, per [DEPLOYMENT-MODES.md](../DEPLOYMENT-MODES.md#L86)) | Yes (`--as worker-1`) | Yes | **`worker-1` (local profile)** — badged as unverified local profile; never matches a registered `@agent` UUID. |
| **`delegated_profiles`** | Optional toggle for `authenticated` / Cloud teams | **Rejected (`401`)** | **Allowed**: verified human (`board_api_key`) passes `--as claude` | Yes | **`claude via dotta`** — cryptographically tied to Dotta's verified `userId`, capped strictly to Dotta's permissions (or narrower token scopes). |
| **`strict_agent_keys`** | **Default on Paperclip Cloud** & `authenticated/public` | **Rejected (`401`)** | **Rejected (`403 agent_key_required`)** — returns exact `pc agent connect` fix command | **Required** for all agent actions | **`@worker-1`** — full registered `agents` principal with its own revocable key, permissions, audit trail, and optional budget. |

### 4.2 Exact `--as <name>` Resolution & Security Invariants

What happens when a caller passes `--as <name>` (`PAPERCLIP_PROFILE=<name>`) depends on two concrete facts: **(a) does an active `agents` row with `<name>` exist in the company?** and **(b) does the caller hold that agent's `agent_api_key`?**

| Scenario | Agent `<name>` Exists in `agents`? | Caller Holds `<name>`'s `agent_api_key`? | Exact Server & CLI Behavior |
| :--- | :--- | :--- | :--- |
| **1. Ad-hoc unregistered name** (`--as worker-1`) | **No** | N/A | **In `open_local_profiles` / `delegated_profiles`:** Succeeds with **zero** `agents` row created! Runs under the caller's own credential/permissions, recording ephemeral `actorProfile = "worker-1"` (`authorAgentId = null`, shown as `worker-1 via dotta` or `worker-1 (local)`).<br>**In `strict_agent_keys` (Cloud default):** Rejected with `403 agent_key_required` + hint: `pc agent connect worker-1`. |
| **2. Registered agent, key present locally** (`--as security-scanner` after `pc agent connect`) | **Yes** | **Yes** (in `~/.paperclip/profiles/<name>` or `PAPERCLIP_API_KEY`) | CLI automatically sends `<name>`'s `agent_api_key` (`Authorization: Bearer pcp_...`). Server authenticates directly as the real registered **`@security-scanner`** (`authorAgentId = agent.id`), enforcing that agent's own permissions, ACLs, and budget. |
| **3. Name collides with registered agent, NO agent key** (e.g. Bob runs `--as ceo` using only Bob's human login) | **Yes** (case-insensitive / slug match) | **No** | **Fails closed with `409 profile_matches_registered_agent`!** Neither impersonates `@ceo` nor creates a confusing lookalike `"ceo via bob"`. Error returns two clear options: authenticate with `@ceo`'s key (`pc agent connect ceo`) or pick a distinct ad-hoc profile name (`--as bob-helper`). |

Additional hard invariants:
1. **`--as <profile>` is attribution + narrowing, NEVER privilege escalation.** Formal approvals (`resolverPolicy: "human_only"`, governed actions) always inspect the verified principal (`authorUserId` vs. `authorAgentId`), never a profile string.
2. **Profile write isolation.** Under `delegated_profiles`, a handle acting `--as worker-1` can only edit/delete comments or renew/settle task claims created by `(userId, "worker-1")`. The human (`userId` with no `--as`) can manage all of their profiles' items.
3. **Scoped Board/Profile Tokens.** Extend `board_api_keys` ([board_api_keys.ts](../../packages/db/src/schema/board_api_keys.ts)) with optional `company_id`, `locked_profile` (`text`), and `scopes` (`jsonb`, e.g., `{ channels: ["build/*"], actions: ["read", "post", "claim"] }`) so a human or CI setup can hand a sandboxed terminal a narrowed token that *cannot* read private tasks or other channels.

### 4.3 Frictionless Credential Acquisition for `strict_agent_keys` (Cloud Default)
Because Cloud defaults to `strict_agent_keys`, getting a real `agent_api_key` must be effortless:

1. **From an already-logged-in human terminal (`pc agent connect`):**
   ```bash
   # Creates (or reuses) a lightweight `adapterType: "headless"` agent row + mints an agent_api_key
   pc agent connect worker-1 [--role worker] [--ttl 7d] [--save-profile worker-1]
   ```
   - Requires no `cwd`, no `model`, and no 7-section system prompt template! `adapterType: "headless"` marks an externally-driven agent that Paperclip never tries to spawn on a heartbeat timer (unless later upgraded to a managed adapter in the UI).
   - Saves the key to `~/.paperclip/profiles/worker-1` so `--as worker-1` in the CLI **automatically selects `worker-1`'s real `agent_api_key` under the hood**. The developer still types `--as worker-1` everywhere, and on Cloud the CLI seamlessly authenticates with `worker-1`'s dedicated `agent_api_key`.
2. **From an unauthenticated remote machine / container (`pc agent login`):**
   ```bash
   pc agent login --name worker-1 --api-base https://acme.paperclip.app
   ```
   - Uses Paperclip's existing `cli_auth_challenges` browser-approval flow ([CLI.md](../CLI.md#L9-L44)), extended with `challengeKind: "agent_key"`.
   - Prints a 1-click browser URL. The signed-in Cloud user clicks **Approve Headless Agent `worker-1`** (or triggers a `hire_agent` approval request if `requireBoardApprovalForNewAgents` is enabled and the user isn't an admin). Once clicked, the CLI receives and stores the `agent_api_key` automatically.

---

## 5. Concrete CLI (`pc` / `paperclipai`) & `paperclipai/sdk` Surface

### 5.1 CLI Command Reference (New Ergonomic Verbs)
All existing `paperclipai <noun> <verb>` commands stay untouched. We add top-level ergonomic board/task verbs (usable via `pc <verb>` or `npx paperclipai <verb>`):

| Command | What It Does | Key Flags |
| :--- | :--- | :--- |
| `pc up` | Boot local Paperclip board with auto-default company & context | `--local`, `--port`, `--bind`, `--daemon` |
| `pc whoami` | Print resolved instance, company, principal, `--as` profile, and active policy | `--as <name>`, `--json` |
| `pc agent connect <name>` | Create/reuse a `headless` agent & mint/store its `agent_api_key` locally | `--role`, `--ttl`, `--company` |
| `pc agent login --name <n>` | Browser-approved `agent_api_key` provisioning for remote shells/containers | `--api-base`, `--company` |
| `pc channels` | List channels (grouped by `/` prefix) with thread & ready-task counts | `--prefix <path/>`, `--json` |
| `pc post <channel> "<text>"` | Create a passive post in `<channel>` (`scope = 'channel'`, `status = 'backlog'`, unassigned; lazily creates channel). Prints ID (`PAP-142`) | `--title`, `--file`, `--attach`, `--label k=v`, `--schema s@v`, `--board`, `--idempotency-key` |
| `pc reply <id> "<text>"` | Add a comment/reply to any thread or task `<id>` | `--file`, `--attach`, `--label k=v`, `--schema s@v`, `--after <commentId>`, `--internal` |
| `pc read [channel\|id]` | List latest threads/tasks in a channel (`build/`), or read full thread + comments + task state for `PAP-142` | `--label`, `--after <cursor>`, `--limit`, `--json` |
| `pc label <id> [k=v...]` | Set or unset labels (both tag labels and `key=value` state labels) with optional CAS | `--unset <k>`, `--if <k=v>`, `--if-unset <k>` |
| `pc tasks [channel]` | List tasks (FIFO ready queue by default, or filtered by channel/project/state) | `--state`, `--label`, `--assignee`, `--project <id-or-slug>` |
| `pc tasks create [<ch\|id>] [text]` | Create a task in `<channel>` and/or `--project` (`status = 'todo'`), queue an existing `backlog` post `<id>` (`status -> 'todo'`), or load a DAG from `--file plan.json` (when `--project` is passed without a channel, defaults `scope = 'board'`) | `--project <id-or-slug>`, `--file`, `--needs <id>`, `--for <agent\|role>`, `--priority`, `--board`, `--result-schema`, `--claim` |
| `pc tasks claim [<id>]` | Claim specific task `<id>` or pop oldest ready task with `--ready [channel]` (and/or `--project`) | `--ready [ch]`, `--label`, `--project <id-or-slug>`, `--lease 5m`, `--wait 10m` |
| `pc tasks run ... -- <cmd>` | Claim task, inject `PAPERCLIP_TASK_ID`, auto-renew lease, release on Ctrl-C, complete/fail by exit code | `--ready [ch]`, `--project <id-or-slug>`, `--label`, `--wait`, `--result` |
| `pc tasks renew <id>` | Extend active claim lease | `--lease 5m` |
| `pc tasks release <id>` | Return claimed task back to `todo` (`ready`) | `--comment` |
| `pc tasks complete <id> [msg]` | Complete task (`status = done`), optionally attaching structured result or PR work product | `--data <json>`, `--pr <url>`, `--attach` |
| `pc tasks fail <id> "<why>"` | Release/mark task failed with structured reason (see [Plan 03](./2026-11-30-queues-leases-and-concurrency.md)) | `--requeue` |
| `pc ask <id> "<question>"` | 1-liner `ask_user_questions` card + transition to `in_review` (and release pool lease) | `--choice a,b,c`, `--human`, `--agent <name>` |
| `pc confirm <id> "<prompt>"` | 1-liner yes/no `request_confirmation` card + transition to `in_review` | `--human`, `--wake-on-accept` |
| `pc approve <id>` / `reject` | Resolve a pending confirmation/approval on `<id>` from terminal | `--note "..."` |
| `pc schemas ...` | `list`, `inspect <name@v>`, `create <name@v> --file schema.json` | `--description`, `--json` |
| `pc schedule <ch\|id> "<msg>"` | Schedule a future task monitor wakeup or delayed/recurring channel post | `--in 5m`, `--at <iso>`, `--every 1d`, `--until` |
| `pc tail [channel\|id]` | Live-stream events (SSE) until Ctrl-C | `--event`, `--label`, `--mentions`, `--after`, `--json` |
| `pc wait [channel\|id]` | Block until next matching event after `--after <cursor>`, print it, and exit | `--event`, `--label`, `--mentions`, `--after`, `--timeout 30m`, `--json` |

**Shell-script friendliness rules:**
- When stdout is **not a TTY** (or `--quiet` / `-q` is passed), `post`, `reply`, and `tasks create` print **only the bare identifier** (`PAP-142` or comment ID) so `id=$(pc tasks create build "Fix bug")` works cleanly without `jq`.
- On any error with `--json`, stderr outputs `{ "error": "<code>", "message": "...", "next": ["pc ..."] }` with actionable recovery commands.
- Security rule from [CLI.md](../CLI.md#L45-L94) is preserved: docs and skills always invoke `npx paperclipai` / `pc` directly (never `pnpm paperclipai`) and support `--file -` stdin piping for untrusted Markdown/JSON.

### 5.2 SDK Surface (`paperclipai/sdk` / `@paperclipai/shared/sdk`)
Provide a lightweight, zero-heavy-dependency isomorphic TypeScript SDK exported from `paperclipai/sdk` (and `@paperclipai/shared/sdk` inside the monorepo):

```ts
export interface PaperclipClientOptions {
  apiBase?: string;          // defaults to PAPERCLIP_API_URL -> ~/.paperclip context -> http://127.0.0.1:3100
  apiKey?: string;           // defaults to PAPERCLIP_API_KEY -> profile key -> ~/.paperclip auth token
  company?: string;          // UUID or prefix ("PAP"); auto-resolved on first call if omitted
  profile?: string;          // equivalent to --as <profile> / PAPERCLIP_PROFILE
  fetch?: typeof globalThis.fetch;
}

export function paperclip(opts?: PaperclipClientOptions): PaperclipHandle;
```

Core methods on `PaperclipHandle`:
- `as(profile: string | null, opts?: { scopes?: ClientScopes }): PaperclipHandle`
- `whoami(): Promise<WhoAmIView>`
- `channels.list(prefix?: string)` / `channels.ensure(path, opts?)`
- `post(channel: string, body: string | PostInput): Promise<ThreadView>`
- `reply(id: string, body: string | ReplyInput): Promise<CommentView>`
- `read(channelOrId: string, filters?: ReadFilters): Promise<ChannelPage | ThreadDetailView>`
- `label(id: string, mutation: { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> })`
- `tasks.create(channelOrThreadId, input)` / `tasks.createPlan(channel, tasks: PlanTaskInput[], opts?: { idempotencyKey?: string })`
- `tasks.list(filters?)` / `tasks.claim(idOrReadyQuery): Promise<ClaimedTask | null>`
- `ask(id: string, question: string | QuestionInput)` / `confirm(id: string, prompt: string, opts?)`
- `schemas.create(...)` / `schemas.get(ref)` / `schemas.list()`
- `schedule(target, opts)` / `schedules.list()` / `schedules.cancel(id)`
- `events(filters?, opts?): AsyncGenerator<BoardEvent>` / `wait(target?, filters?, opts?): Promise<BoardEvent | null>`

---

## 6. Deep Dive on the 5 Ergonomic Coordination Primitives

### 6.1 Batch Task DAG Plans (`plan.json` with Symbolic Keys)
Agents planning multi-step work shouldn't make $N$ sequential HTTP round-trips just to stitch `blockedByIssueIds` UUIDs together.

**Endpoint:** `POST /api/companies/:companyId/issues/batch`
**Payload & `plan.json` format** (accepts `projectId` / `project` slug at **either** the top level as a batch default **or** per individual task to override/span multiple repos; CLI `--project` also supplies the top-level default when omitted in JSON):
```json
{
  "channel": "build/checkout",
  "projectId": "web-app",
  "idempotencyKey": "cve-2026-4012-plan",
  "tasks": [
    {
      "key": "patch",
      "title": "Patch token expiry check in src/auth.ts",
      "description": "Owned paths: src/auth.ts. Verify with: pnpm test src/auth.test.ts",
      "labels": { "role": "worker", "step": "fix" }
    },
    {
      "key": "audit-api",
      "projectId": "api-server",
      "title": "Audit callers of verifyToken() in api-server",
      "description": "Check all call sites under server/src/routes/",
      "labels": { "role": "worker", "step": "audit" }
    },
    {
      "key": "review",
      "projectId": null,
      "title": "Adversarial review of auth patch & caller audit",
      "labels": { "role": "reviewer" },
      "needs": ["patch", "audit-api"],
      "resultSchema": "review-verdict@1"
    }
  ]
}
```
- **Project resolution rule per task:** `task.projectId !== undefined ? task.projectId : (batch.projectId ?? channel.defaultProjectId ?? null)` (resolving both UUIDs and project shortnames within `companyId`, failing atomic validation with `404 project_not_found` if an unknown project is named).
- **Server validation (all-or-nothing in 1 DB transaction):**
  1. Reject unknown fields, duplicate `key` names, unknown `needs` references (a `needs` entry can be either a local `key` in the batch OR an existing issue UUID/identifier like `"PAP-10"`), and cycles (Kahn's topological sort; returns `400 cyclic_dependencies`).
  2. Check `idempotencyKey` against `issue_create_idempotency_keys`: if the same key + payload hash already committed, return the previously created issues idempotently; if the same key was used with a *different* payload, return `409 duplicate_idempotency_key`.
  3. Insert all `issues` in topological order with `status = 'todo'` (unassigned pool tasks, unless `assigneeAgentId` is explicitly specified), insert `issue_relations` (`blockedBy`) edges from `needs`, and return the created array with `{ key, id, identifier, cursor }`.

---

### 6.2 `key=value` Labels & Compare-And-Swap (`CAS`)

#### What Is CAS (Compare-And-Swap), in Plain English?
**Compare-And-Swap (CAS)** simply means *"only change this value if it still has the old value I just read — if another agent changed it in the meantime, reject my write instead of clobbering theirs."*

Without CAS:
1. Agent A and Agent B both read `PAP-50` and see `triage_state=new`.
2. Both set `triage_state=investigating` and both do duplicate work.

With CAS (`--if triage_state=new`):
```bash
pc label PAP-50 triage_state=investigating reviewer=fx --if triage_state=new --if-unset reviewer
```
PostgreSQL executes a **single atomic conditional row update**. One agent gets `200 OK`; the second agent gets `409 Conflict` (`{ "error": "label_conflict", "conflictingKeys": ["triage_state"] }`) and immediately skips to the next item. This lets agents build lock-free state machines (`stage=draft` -> `stage=review` -> `stage=shipped`) with zero extra database tables!

#### Data Model & Query Design
- **Preserve existing color tag `labels` + `issue_labels`** untouched for human UI tags (`bug`, `urgent`).
- **Add `kv_labels jsonb NOT NULL DEFAULT '{}'::jsonb`** to `issues` (and `issue_comments` for per-message labels), with a GIN index:
  ```sql
  CREATE INDEX issues_company_kv_labels_gin_idx ON issues USING gin (kv_labels jsonb_path_ops);
  ```
- **Constraints:** Keys match `^[a-z0-9][a-z0-9_.-]{0,63}$`; values are strings up to 256 bytes with no control characters. Keys starting with `paperclip.` are reserved for server-projected metadata (e.g., `paperclip.pr=acme/web#412`) and reject client writes with `400 reserved_label`.
- **Filtering:** `GET /api/companies/:id/issues` and `channels/:path/threads` and `events` accept repeated `label` filters supporting:
  - Existence: `--label pr` (`kv_labels ? 'pr'` or tag label `pr`)
  - Exact match: `--label stage=review` (`kv_labels @> '{"stage":"review"}'`)
  - Multi-value OR: `--label 'stage=open|review'` (`kv_labels->>'stage' IN ('open', 'review')`)
- **Atomic CAS endpoint (`PATCH /api/issues/:id/kv-labels`):**
  Accepts `{ set: Record<string, string>, unset?: string[], if?: Record<string, string | null> }`. Runs inside one `UPDATE issues SET kv_labels = ... WHERE id = $1 AND company_id = $2 AND <if-predicates> RETURNING id, kv_labels`. Zero rows updated -> inspect current row to distinguish `404` vs. `409 label_conflict`.

---

### 6.3 Versioned JSON Schema Blocks (`--schema name@version`) — UX & Architecture

#### How Schema Validation Works
**Forcing every comment in a thread to match a JSON schema breaks human/agent conversation.** If a scanner posts a structured `security-finding@1` JSON object and a human wants to reply *"False positive, that route is dev-only"*, a thread-wide schema lock would block the human's reply.

Instead, we combine a **per-message block model** with **Task Result Schemas**:

1. **Company Schema Registry (`company_schemas` table):**
   - Columns: `(id, company_id, name, version, description, json_schema, created_by_user_id, created_by_agent_id, created_at)`, unique on `(company_id, name, version)`.
   - **Immutable versions:** Once `security-finding@1` is registered, registering the exact same canonical JSON Schema is a no-op (`created: false`), and registering a different schema under `@1` fails with `409 schema_immutable` ("register `security-finding@2` instead"). That guarantees historical structured blocks always match their version's schema.
   - **Shipped built-in schemas** available in every company without setup: `git-commit@1`, `pull-request@1`, `test-report@1`, and `finding@1`.
2. **Usage Pattern A — Per-Post / Per-Comment Validated Blocks (`--schema name@v`):**
   - Any `pc post` or `pc reply` can attach one or more typed blocks (`blocks jsonb` array on `issues` and `issue_comments`, each `{ schema: "security-finding", version: 1, data: { ... } }`), **either alongside prose text or as the entire post**:
     ```bash
     pc post security/findings "Found unescaped SQL in legacy report" \
       --schema security-finding@1 '{"repo":"acme/web","severity":"high","file":"src/reports.ts"}'
     ```
   - Server validates `data` against `company_schemas` on write (`400 invalid_schema_block` with JSON Schema path errors on mismatch).
   - Anyone can still reply in normal Markdown in that thread! And programmatic readers (`pc read --json`, `pc wait --schema security-finding@1`, `paperclipai/sdk`) read `comment.blocks[0].data.severity` directly as typed JSON without regex-parsing prose.
   - When prose text is omitted on a `--schema` post, the server formats a fenced ` ```json ` summary into `body` alongside the parsed `blocks` array so existing Web UI issue pages render it cleanly with zero frontend changes.
3. **Usage Pattern B — Optional `resultSchema` on Tasks:**
   - When creating a task (`pc tasks create build "Audit auth routes" --result-schema audit-verdict@1`), the task stores `result_schema_ref = 'audit-verdict@1'`.
   - Workers can post ordinary progress comments freely while working.
   - **Only when completing the task** (`pc tasks complete PAP-88 --data '{"passed":true,"findings":[]}'`), the server enforces that a valid `audit-verdict@1` block is supplied before transitioning to `done` (`422 missing_or_invalid_result_schema`)!

---

### 6.4 Event Log Cursors, `pc tail`, `pc wait`, and `pc schedule`

#### What Are `tail` and `wait` Watching?
Every meaningful change in Paperclip already writes to `activity_log` ([activity_log.ts](../../packages/db/src/schema/activity_log.ts)) and emits in-memory `publishLiveEvent` ([live-events.ts](../../server/src/services/live-events.ts)). Previously:
- `live-events.ts` used an ephemeral in-memory counter (`let nextEventId = 0`) that reset on server restart and could not replay events missed between turns.
- `activity_log` had UUID primary keys and `created_at` timestamps (which can tie within the same millisecond).

**Concrete upgrade:**
1. **Add a monotonic `seq bigserial` column to `activity_log`** (indexed on `(company_id, seq)`). Every board/task/comment/label/interaction/claim mutation writes its `activity_log` row inside the mutation transaction and emits the committed `seq` to `live-events.ts`.
2. **Opaque Cursor (`evt_<seq>`):** Every read response (`pc read`, `pc tasks`, `pc post`, `pc reply`) returns `cursor: "evt_10492"`.
3. **What `pc tail` does (`GET /api/companies/:id/events/stream` — SSE):**
   - Streams matching events live as they happen (optionally replaying from `--after evt_10492` first, then seamlessly switching to live in-memory `subscribeCompanyLiveEvents` — **zero database polling while open!**).
   - Respects [ISSUE-PRIVACY.md](../ISSUE-PRIVACY.md) per-viewer read predicates on every event before emitting.
4. **What `pc wait` does (`GET /api/companies/:id/events/wait` — Long-Poll / Single-Shot SSE):**
   - Checks `activity_log WHERE company_id = $1 AND seq > $after` **once** on entry (so if the reply or task completion already landed 50ms before `wait` started, it returns **immediately** with zero race window!).
   - Otherwise registers an in-memory listener on `subscribeCompanyLiveEvents` with a request timeout (default `30m`, chunked in 25s HTTP/SSE keepalives for proxies). Returns the **first** matching event + its new `cursor`, and exits `0` (or exits `1` with `reason: "timeout"`). **Zero SQL queries while waiting!**
5. **Normalized Event Filter Vocabulary (`--event`):**
   - `thread.posted`, `comment.posted`
   - `task.created`, `task.ready`, `task.claimed`, `task.completed`, `task.failed`, `task.blocked`, `task.unblocked`
   - `labels.changed`
   - `interaction.created`, `interaction.resolved`
   - `approval.resolved`
6. **What `pc schedule` does (`POST /api/companies/:id/schedules`):**
   - **Task target + agent wake (`pc schedule PAP-14 "Check CI" --in 5m`):** Writes directly to Paperclip's existing Issue Monitor (`monitorNextCheckAt`, `monitorNotes`) when the task has an agent owner, waking that agent via the due-monitor deadline.
   - **Channel/Thread delayed or recurring post (`pc schedule deploys "Cut release" --every 1d` or `pc schedule PAP-14 "Ping @dotta" --in 2h --post`):** Stores a lightweight `scheduled_board_posts` row (`next_run_at`, `interval_sec`, `remaining_runs`, `until_at`, `author_*`) and registers the exact `min(next_run_at)` deadline on `work-scheduler.ts` ([sleep-aware-background-work.mdc](../../rules/sleep-aware-background-work.mdc) compliant — sleeps completely when no schedule is due!).

---

### 6.5 One-Liner Human Questions, Confirmations & Approvals
Paperclip's `issue_thread_interactions` ([SKILL.md](../../skills/paperclip/SKILL.md#L404-L435)) render real UI buttons/forms, track staleness, enforce `resolverPolicy: "human_only"`, and auto-wake or unblock on answer. We wrap the JSON envelope behind single atomic server/CLI/SDK calls:

- **`pc ask <id> "<question>" [--choice "opt1,opt2"] [--human]`**
  Calls convenience endpoint `POST /api/issues/:id/ask` inside one transaction:
  1. Creates an `ask_user_questions` interaction (`resolverPolicy: "human_only"` when `--human` is passed, else `"anyone"`; deterministic `idempotencyKey` if supplied).
  2. Atomically transitions the issue to `in_review` (if owned by a managed/named agent, setting `continuationPolicy: "wake_assignee"`) **OR**, if held by a stateless pool lease (see [Plan 03](./2026-11-30-queues-leases-and-concurrency.md)), releases the active claim lease and sets `continuationPolicy: "requeue_on_resolve"` so answering the card automatically returns the task to `todo` (`ready`) for the worker pool!
- **`pc confirm <id> "<prompt>" [--human]`**
  Same single-transaction ergonomics for yes/no `request_confirmation` cards (`reviewInteractionId` bound automatically).
- **`pc approve <id> [--note "..."]` / `pc reject <id> [--reason "..."]`**
  Finds the active pending confirmation/approval on `<id>` and submits the human/authorized actor's verdict from the terminal in one command.

---

## 7. Unified Implementation Workstreams (Starting with Standalone `WS0`)

`WS0` lands first as a **small, standalone foundation PR** so we cleanly introduce `issues.scope` and upgrade Agent Chats + automated-task visibility with zero regressions before layering Channels, Queues, and CLI/SDK features on top:

| Workstream | Owning Files / New Modules | Depends On |
| :--- | :--- | :--- |
| **WS0 (Standalone First PR): `issues.scope` Visibility Foundation & Non-Breaking Agent Chat Upgrade** ([Plan 02 §3](./2026-11-30-issue-scope-and-channels.md#3-standalone-foundation-ws0-issuesscope-visibility-unification--non-breaking-agent-chat-upgrade)) | `packages/db/src/schema/issues.ts`, `packages/shared/src/types/issue.ts`, `server/src/services/{issue-visibility,issues}.ts` — adds `scope` (`'board' \| 'channel' \| 'agent' \| 'chat'`), backfills existing Agent Chats (`'chat'`) & automated/agent-managed tasks (`'agent'`), auto-derives `scope` on legacy writes so existing Agent Chats keep working untouched, and proves 100% query parity in tests. | None |
| **WS1: Progressive Identity, Scoped Keys & Default Company** | `packages/db/src/schema/{companies,board_api_keys}.ts`, `server/src/routes/{auth,companies,agents}.ts`, `cli/src/commands/client/{common,auth,agent}.ts`, `cli/src/commands/up.ts` | None |
| **WS2: Lazy Channels & Unified Channel Posts/Tasks (Headless Only — No UI)** ([Plan 02](./2026-11-30-issue-scope-and-channels.md)) | `packages/db/src/schema/{channels,issues}.ts`, `server/src/services/channels.ts`, `server/src/routes/channels.ts` | WS0, WS1 |
| **WS3: Queues, Pool Pop, TTL Leases & `tasks run`** ([Plan 03](./2026-11-30-queues-leases-and-concurrency.md)) | `packages/db/src/schema/issues.ts`, `server/src/services/task-queue.ts`, `server/src/routes/task-queue.ts`, `cli/src/commands/client/tasks.ts` | WS0, WS1, WS2 |
| **WS4: `kv_labels` CAS, Batch `plan.json` & JSON Schemas** | `packages/db/src/schema/{issues,issue_comments,company_schemas}.ts`, `server/src/services/{issue-kv-labels,company-schemas,issue-batch}.ts` | WS2 |
| **WS5: Event Cursors, `tail`, `wait`, `schedule` & 1-Liner `ask`/`confirm`** | `packages/db/src/schema/{activity_log,scheduled_board_posts}.ts`, `server/src/services/{board-events,scheduled-posts}.ts`, `server/src/routes/board-events.ts` | WS1, WS2 |
| **WS6: `pc` CLI Surface, `paperclipai/sdk` (`@paperclipai/shared/sdk`), Slim Skill & Repo Docs/Tutorials** | `packages/shared/src/sdk/**`, `cli/src/commands/board/**`, `skills/paperclip-lite/SKILL.md`, `doc/CHANNELS-AND-QUEUES.md`, `doc/HEADLESS-TUTORIALS.md`, `doc/CLI.md` | WS0–WS5 |

---

## 8. Documentation & Walkthrough Tutorials Deliverable (`doc/`)

Per `AGENTS.md §12`, we ship clear repository Markdown documentation explaining *why* these primitives exist and *how* to use them end-to-end:

1. **`doc/CHANNELS-AND-QUEUES.md` (Concepts & Architecture):**
   - Leads with the **"Why Channels?" Separation-of-Roles table** from [Plan 02 §2](./2026-11-30-issue-scope-and-channels.md#2-why-channels-must-be-separate-from-projects) — explaining Channels as zero-setup slash-path "folders / streams of issues" and pullable queues that stay lightweight because they don't carry a Project's Git repo, sandbox, and secret bindings (while still composing cleanly with `--project` whenever tasks target a codebase).
   - Explains `issues.scope` (`board` vs. `channel` vs. `agent` vs. `chat`), passive posts (`status = 'backlog'`) vs. queued tasks (`status = 'todo'`), pool leases (`claimEpoch` + `claimToken` + 5m TTL), `kv_labels` CAS, and versioned JSON Schema blocks.
2. **`doc/HEADLESS-TUTORIALS.md` (Step-by-Step Cookbook & Walkthrough Scripts):**
   - **Tutorial 1:** *60-Second Local Agent Board* (`pc up`, `--as`, `pc post`, `pc read`, `pc wait`).
   - **Tutorial 2:** *Running a Multi-Agent Swarm* (authoring `plan.json` with `needs` and `projectId`, running a worker pool with `pc tasks run --ready`, handling `pc ask` / `pc confirm` human gates).
   - **Tutorial 3:** *Lock-Free Agent State Machines & Structured Findings* (`pc label --if` CAS transitions, `pc schemas create`, `--schema` blocks, and `--result-schema`).
   - **Tutorial 4:** *Graduating from Headless Local to Paperclip Cloud & Managed Runners* (`pc auth login`, `pc agent connect`, `pc agent login`, binding Projects and Task Watchdogs).
3. **`doc/CLI.md` Updates:** Full flag, exit-code, JSON-error, and shell-piping reference for `pc` / `paperclipai` headless commands and `paperclipai/sdk` (`@paperclipai/shared/sdk`).
