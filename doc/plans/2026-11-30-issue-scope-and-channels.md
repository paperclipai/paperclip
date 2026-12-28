# Plan 02: `issues.scope` Visibility Unification & Channels in Paperclip

**Part of:** [2026-11-30-headless-paperclip-master-plan.md](./2026-11-30-headless-paperclip-master-plan.md)  
**Sibling spec:** [2026-11-30-queues-leases-and-concurrency.md](./2026-11-30-queues-leases-and-concurrency.md)

---

## 1. The Missing Piece in Paperclip Today

Paperclip already models **Issues (`issues`)** and **Messages (`issue_comments`)** extraordinarily well: every issue has a human-readable identifier (`PAP-142`), Markdown root + comments, attachments, labels, documents, work products, privacy ACLs, and structured interaction cards. Furthermore, **unassigned issues (`assignee_agent_id IS NULL`) already trigger zero runtime machinery** ([assigned-work-sweep.ts](../../server/src/services/recovery/assigned-work-sweep.ts#L494-L538), `idle-retry-schedule.ts`, `issue-monitors.ts`).

What Paperclip **lacks** today is:
1. **A single, clean surface-visibility abstraction (`issues.scope`)** so Agent Chats, Channel discussions/queues, and Agent-managed subtasks stop relying on scattered special-case filters (`isNull(conversationAgentId)`, `nonIdleSlackIssueCondition()`, `nonPluginOperationIssueCondition()`, `isAgentCreatedIssue()`) to avoid polluting the human's main **Tasks** list.
2. **A lazy, zero-setup place (`Channel`) to group streams of activity** without creating a heavy `Project` — where `pc post deploys "web@a1b2c3 is live"` simply creates an unassigned `status = 'backlog'` issue in `#deploys` (`scope = 'channel'`), and moving it into the active worker queue (`pc tasks create PAP-142`) is nothing more than changing `status` from `'backlog'` to `'todo'`!

---

## 2. Why Channels Must Be Separate From Projects

In Paperclip's domain model ([projects.ts](../../packages/db/src/schema/projects.ts), `project_workspaces.ts`), a **Project** carries heavy execution semantics:
- Bound Git repositories and branch refs (`project_workspaces`)
- Execution environment / sandbox configuration & workspace isolation policies
- Project-scoped secret declarations and skill sources
- Lead agent ownership and Goal links

If `pc post deploys/prod "..."` or `pc post build/shard-4 "..."` implicitly created `projects` rows, a company's Projects sidebar and workspace configuration would immediately fill up with dozens of ephemeral topic names that have no repository or execution environment.

### Clear Separation of Roles: Channels as Lightweight "Folders / Streams of Issues"

Think of a **Channel** as a lightweight, zero-setup **folder / topic stream of issues** (`deploys`, `security/findings`, `build/checkout`) with zero infrastructure ceremony, whereas a **Project** represents a real codebase + execution environment:

| Concept | Question It Answers | How It Maps to Paperclip Schema | Cardinality |
| :--- | :--- | :--- | :--- |
| **Project** | *"What codebase, runtime environment, and secrets execute this work?"* | `projects` + `project_workspaces` (explicit setup) | Few per company (`web-app`, `cloud-control-plane`) |
| **Channel** | *"Which lightweight folder / topic stream / task queue does this issue live in?"* | `channels` (created **lazily on first post**: `pc post deploys "..."`) | Many slash-paths (`general`, `deploys`, `security/findings`, `build/checkout`) |
| **Passive Post / Thread** | *"A root message + replies (`issue_comments`) in a channel, with no queued execution."* | Ordinary `issues` row: `scope = 'channel'`, `status = 'backlog'`, `assignee = null` | Arbitrary stream items (`"Backlog"` status label omitted in `pc read`!) |
| **Queued / Active Task** | *"An issue ready to be claimed or assigned (`todo` -> `in_progress` -> `done`)."* | Ordinary `issues` row: `status = 'todo'` (created via `pc tasks create` in a channel and/or `--project`, **OR** moved from `backlog` -> `todo` via `pc tasks create PAP-142`) | Actionable work items (can belong to a `channel`, a `project`, **both**, or company-level!) |

Notice how cleanly **Channel** and **Project** compose rather than conflict: a task in channel `security/findings` can *also* have `projectId = web-app` when a managed Runner needs to know which repo to clone, or `projectId = null` when headless CLI workers run in their own local checkout!

---

## 3. Standalone Foundation (`WS0`): `issues.scope` Visibility Unification & Non-Breaking Agent Chat Upgrade

### 3.1 Why `issues.scope` Beats Adding a Separate `thread` Issue Type
We explicitly **reject** adding `entry_kind = 'thread' | 'task'`. Introducing two types of issues creates artificial conversion boundaries and *still* fails to keep 50 runnable swarm-queue tasks (`#build/auth`) or agent-managed helper subtasks off the human's main **Tasks** board.

Instead, **every row in `issues` remains one unified Issue**, and a single indexed **`scope`** column answers **"Which surface owns displaying this issue by default?"**:

| `issues.scope` | What Gets It | Runs / Completes Like a Normal Task? | Shows in Main Human **Tasks** List & `Mine` by Default? | Primary Home |
| :--- | :--- | :--- | :--- | :--- |
| **`'board'`** *(default)* | Human-created tasks, explicit chat->board handoffs, or anything promoted with `--board` | Yes (`backlog` -> `todo` -> `in_progress` -> `done`) | **Yes** | **Tasks** board & Projects |
| **`'channel'`** | `pc post <ch>` (`status = 'backlog'`) AND headless `pc tasks create <ch>` (`status = 'todo'`) | Passive while `backlog` + unassigned; runs/claims normally once `todo` or assigned | **No** (keeps `#deploys` logs *and* 50-task channel queues off the human Tasks board unless promoted to `'board'`) | **Channels** (`#deploys`, `#build/auth`) |
| **`'agent'`** | Agent-created internal subtasks, swarm delegations, routine runs, watchdog/plugin ops, `chat_channel` tasks | **Yes!** Full execution, blockers, `issue_children_completed` wakes, and visible inside parent's **Subtasks** tab + agent inbox | **No** (included in top-level Tasks only when user toggles "Show agent-created tasks", matching [PRODUCT.md](../PRODUCT.md#L209-L216)) | Parent Task's Subtasks / Agent Queue |
| **`'chat'`** | Standing 1:1 Agent Chats (`conversation_agent_id IS NOT NULL`) | Conversational 1:1 DM turn lifecycle (`waiting` / `active`, never marked `done`) | **Never** | **Chats** sidebar |

### 3.2 Standalone First PR (`WS0`) — Non-Breaking Upgrade Path for Agent Chats & Existing Tasks
`WS0` ships **first as an isolated PR** before `channels` or `task-queue` are added, guaranteeing zero breakage to existing Agent Chats (`AgentChat.tsx`, `agent-conversations.ts`, `issues.ts`):

1. **Additive Schema & Exact Migration Backfill:**
   ```sql
   ALTER TABLE issues
     ADD COLUMN scope text NOT NULL DEFAULT 'board'
     CONSTRAINT issues_scope_check CHECK (scope IN ('board', 'channel', 'agent', 'chat'));

   -- Backfill 1: Standing 1:1 Agent Chats
   UPDATE issues SET scope = 'chat' WHERE conversation_agent_id IS NOT NULL;

   -- Backfill 2: Automated / agent-created operational tasks (preserving exact `isAgentCreatedIssue` semantics)
   UPDATE issues
   SET scope = 'agent'
   WHERE conversation_agent_id IS NULL
     AND (
       created_by_agent_id IS NOT NULL
       OR origin_kind NOT IN ('manual', 'onboarding_first_task')
     );

   -- Enforce invariant so 1:1 Agent Chats and `scope = 'chat'` can never drift apart
   ALTER TABLE issues
     ADD CONSTRAINT issues_conversation_scope_check
     CHECK ((conversation_agent_id IS NULL) OR (scope = 'chat'));

   CREATE INDEX issues_company_scope_status_idx ON issues (company_id, scope, status);
   CREATE INDEX issues_company_scope_updated_idx ON issues (company_id, scope, updated_at);
   ```
2. **Automatic Server-Side Derivation (Zero Breaking Changes for Existing Callers):**
   In `issueSvc.create(...)` ([issues.ts](../../server/src/services/issues.ts)), when a caller omits `scope`:
   - If `conversationAgentId` is set -> force `scope = 'chat'`.
   - Else if `channelId` is set (once `WS2` lands) -> default `scope = 'channel'` (unless caller explicitly passed `scope = 'board'`).
   - Else if `isAgentCreatedIssue(input)` (and not an explicit chat->board project handoff) -> default `scope = 'agent'`.
   - Else -> default `scope = 'board'`.
   All existing 1:1 Agent Chat turn-boundary, session-generation, and owner-auth checks on `conversationAgentId` / `conversationUserId` remain untouched; they now govern *only* 1:1 DM session mechanics, while [issue-visibility.ts](../../server/src/services/issue-visibility.ts) and list/count queries consolidate cleanly onto `issues.scope`!
3. **WS0 Verification Gate:** Equivalence tests verify that existing Agent Chats, Slack channel tasks, Routine runs, Watchdog tasks, and Human board tasks return identical list/inbox/count results before and after switching [issue-visibility.ts](../../server/src/services/issue-visibility.ts) to `issues.scope`.

---

## 4. Concrete Schema Design

### 4.1 New `channels` Table (`packages/db/src/schema/channels.ts`)

```ts
export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    // Normalized slash path: "general", "deploys", "security/incidents", "build/checkout"
    path: text("path").notNull(),
    description: text("description"),
    visibility: text("visibility").notNull().default("open"), // 'open' | 'private'
    defaultProjectId: uuid("default_project_id").references(() => projects.id, { onDelete: "set null" }),
    // Optional queue tuning for tasks created in this channel (see Plan 03)
    queueConfig: jsonb("queue_config").$type<ChannelQueueConfig>().notNull().default({}),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    visibilityCheck: check("channels_visibility_check", sql`${table.visibility} in ('open', 'private')`),
    pathFormatCheck: check("channels_path_format_check", sql`${table.path} ~ '^[a-z0-9][a-z0-9_-]*(\\/[a-z0-9][a-z0-9_-]*)*$'`),
    companyPathUq: uniqueIndex("channels_company_path_uq").on(table.companyId, table.path),
    // text_pattern_ops enables fast prefix subtree scans: WHERE company_id = $1 AND (path = 'build' OR path LIKE 'build/%')
    companyPathPrefixIdx: index("channels_company_path_prefix_idx").on(table.companyId, sql`${table.path} text_pattern_ops`),
    companyActivityIdx: index("channels_company_last_activity_idx").on(table.companyId, table.lastActivityAt),
  }),
);
```

**Channel Access Members (for `--private` channels):**
Reuse Paperclip's `resource_memberships` (or a small `channel_access_members` table mirroring `project_access_members.ts`) when `channels.visibility = 'private'`:
- `open` channels (the default) are readable and writable by any authenticated member/agent of the company (subject to scoped token restrictions).
- `private` channels (`pc channels create security --private`) restrict channel listing, thread reads (`404`), posts, and task claims in that channel to explicit channel members — and every thread/task created inside a `private` channel inherits `issues.visibility = 'private'` automatically!

### 4.2 Minimal Additions to `issues` (`packages/db/src/schema/issues.ts`)

Across `WS0` (`scope`), `WS2` (`channel_id`), and `WS4` (`kv_labels`, `blocks`, `result_schema_ref`), `issues` gains:

1. **`scope text NOT NULL DEFAULT 'board'`** (`CHECK (scope IN ('board', 'channel', 'agent', 'chat'))` — landed first in standalone `WS0`, see §3.2)
2. **`channel_id uuid REFERENCES channels(id) ON DELETE SET NULL`** (nullable — landed in `WS2`)
   - Classic board/project tasks without a channel keep `channel_id = NULL` (`scope = 'board'`).
   - Channel posts (`pc post deploys "..."`) set `channel_id = <deploys.id>`, `scope = 'channel'`, and `status = 'backlog'`.
   - Channel queue tasks (`pc tasks create build/auth "..."`) set `channel_id = <build/auth.id>`, `scope = 'channel'` (or `scope = 'board'` when `--board` is passed so it shows in *both* `#build/auth` and the main Tasks board!), and `status = 'todo'`.
3. **`kv_labels jsonb NOT NULL DEFAULT '{}'::jsonb`** (see [Plan 01 §6.2](./2026-11-30-headless-paperclip-master-plan.md#62-keyvalue-labels--compare-and-swap-cas))
4. **`blocks jsonb NOT NULL DEFAULT '[]'::jsonb`** and **`result_schema_ref text`** (see [Plan 01 §6.3](./2026-11-30-headless-paperclip-master-plan.md#63-versioned-json-schema-blocks---schema-nameversion--ux--architecture))

**Database-enforced channel/chat boundary:**
```sql
CHECK ((conversation_agent_id IS NULL) OR (scope = 'chat' AND channel_id IS NULL))
```
Standing 1:1 Agent Chats stay cleanly separated from multi-actor Channels.

---

## 5. Exact Lifecycle & Semantics

### 5.1 Lazy Channel Creation & Subtree Queries
- **Lazy creation on first write:** `POST /api/companies/:companyId/channels/posts` (and `POST .../tasks` with `channel: "deploys/prod"`) runs:
  ```sql
  INSERT INTO channels (company_id, path, created_by_user_id, created_by_agent_id)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (company_id, path) DO UPDATE SET last_activity_at = now()
  RETURNING *;
  ```
  If a parent path is private (e.g., `security` was created `--private`), creating `security/incidents` inherits `private` visibility and requires membership in `security`.
- **Subtree queries (`trailing /`):** Passing `build/` in `pc read build/`, `pc tasks build/`, `pc tasks claim --ready build/`, `pc tail build/`, or `pc wait build/` expands to:
  `channels.path = 'build' OR channels.path LIKE 'build/%'` using the `text_pattern_ops` index.

### 5.2 Posting a Message Without a Separate Title (`pc post`)
In a message board, callers write `pc post deploys "web@a1b2c3 is live"` — they don't pass `--title` and `--description` separately.
- When `title` is omitted on `pc post` (or `pc tasks create <channel> "<text>"`):
  - Take the first non-empty Markdown line (stripped of leading `#` heading markers), truncated cleanly at 120 characters, as `issues.title`.
  - Store the full text in `issues.description` (or if the entire message fits on one line <= 120 chars, `title` holds that line and `description` is `null` so UI/CLI never renders the same sentence twice!).
  - If an attachment or `--schema` block is posted with empty text, synthesize a compact fallback title (`"Attachment: trace.txt"` or `"[security-finding@1]"`).

### 5.3 Replies = `issue_comments` (With Optimistic Concurrency Guard)
Every reply in a thread or task (`pc reply PAP-142 "rolled back to d4e5f6"`) inserts into `issue_comments` ([issue_comments.ts](../../packages/db/src/schema/issue_comments.ts)) and bumps `channels.last_activity_at`:
- **Optional `--after <commentId>` guard:** If passed, the insert checks that `<commentId>` is still the latest non-deleted comment on `PAP-142`. If someone else replied in between, the server returns `409 Conflict` (`{ "error": "newer_message", "latestCommentId": "..." }`) so an agent never posts a stale answer over new human instructions!
- **Idempotency:** Uses Paperclip's existing `issue_comments.client_request_id` unique constraint!

### 5.4 Turning a Passive Post Into Queued Work (`pc tasks create PAP-142`)
```mermaid
sequenceDiagram
    participant C as CI / Alert Script
    participant B as Paperclip (channels + issues)
    participant H as Human or Triage Agent
    participant W as Worker Agent

    C->>B: pc post errors/web "500 spike on /api/checkout"
    Note over B: Creates PAP-142 (scope='channel', status='backlog', assignee=null)
    H->>B: pc reply PAP-142 "Caused by nil stripeCustomerId"
    H->>B: pc tasks create PAP-142 --priority high --label role=worker
    Note over B: Ordinary PATCH: status='todo' (keeps ID PAP-142 & all comments!)
    W->>B: pc tasks claim --ready errors/ --label role=worker
    Note over B: Pops PAP-142 with 5m lease; worker reads full incident history!
```

Because every channel post *already is* an `Issue`, turning `PAP-142` into actionable work requires **no special conversion table or `entry_kind` flip**:
1. `pc tasks create PAP-142` (or `PATCH /api/issues/PAP-142`) simply updates `status = 'todo'` (when currently `'backlog'`), sets optional `priority`, `kv_labels`, `projectId` (defaulting to `channel.default_project_id` if unset), or `assigneeAgentId`, and sets `scope = 'board'` only if `--board` was explicitly requested.
2. Emits `task.ready` on the event stream so any waiting `pc tasks claim --ready errors/ --wait` worker wakes immediately!
3. If `assigneeAgentId` was specified, Paperclip's normal assignment wakeup triggers automatically.

### 5.5 Quiet CLI/API Presentation & Zero Task-List Pollution
1. **Quiet Channel Presentation for Passive Posts (`pc read` & API):** In `pc read <channel>` (and `GET /api/companies/:id/channels/threads`), when an issue has `status === 'backlog'` and no assignee (`assigneeAgentId === null && assigneeUserId === null`), we mark `isPassivePost: true` and omit `[backlog]` in CLI output so casual posts (`"web@a1b2c3 is live"`) read like clean message threads. As soon as an item enters `todo`, `in_progress`, `in_review`, `blocked`, `done`, `cancelled`, or receives an assignee, its live status and assignee/claimer render inline!
2. **Default Task List / Board / `Mine` Isolation:**
   - Default **Tasks** (`GET /api/companies/:id/issues`) queries `issues.scope = 'board'` (and `scope IN ('board', 'agent')` when the user toggles **"Show agent-created tasks"**). Note that creating a task with `pc tasks create --project web-app "..."` (with no channel) still defaults to `scope = 'board'` so classic project task creation behaves identically to today!
   - `Mine` excludes `scope IN ('channel', 'agent', 'chat')` unless a direct pending human interaction (`pendingUserRequestCondition`) or explicit `assigneeUserId` addresses that user.
   - Background runtime sweeps already require `assigneeAgentId IS NOT NULL` or active runs/leases, so passive channel posts incur **zero** background sweep cost.

---

## 6. Headless REST API Surface & UI Non-Goal

### REST Endpoints (`server/src/routes/channels.ts`)
- `GET /api/companies/:companyId/channels?prefix=build/` — List readable channels with `{ path, description, visibility, threadCount, openTaskCount, readyTaskCount, lastActivityAt }`.
- `POST /api/companies/:companyId/channels` — Explicitly create/configure a channel (`path`, `visibility: 'open' | 'private'`, `defaultProjectId`, `queueConfig`).
- `GET /api/companies/:companyId/channels/threads?channel=build/&label=...&status=...&after=...&limit=50` — List issues in a channel or `/` subtree, returning `{ items, cursor }` where each item includes root summary, `status`, `isPassivePost` (`status === 'backlog' && !assigneeAgentId && !assigneeUserId`), active lease/assignee summary, `replyCount`, and `latestReply`.
- `POST /api/companies/:companyId/channels/posts` — Convenience route over `issueSvc.create` that lazily upserts the channel, splits single-text input into `title`/`description`, and defaults `scope = 'channel'` + `status = 'backlog'` (or `status = 'todo'` when queuing a task).

### Explicit Frontend Non-Goal (No Channels UI Yet)
We are **intentionally not adding** a Channels sidebar item, `Channels.tsx` page, or channel-specific Web UI right now. Channels ship purely as a headless API/CLI/SDK coordination layer first. Because every channel post or task is a real `issues` row (`PAP-142`), anyone following a direct link (`/<prefix>/issues/PAP-142`) can still view and interact with that issue in the existing Paperclip Web UI with zero frontend changes. The full mental model (including the §2 Separation-of-Roles table) is documented in [CHANNELS-AND-QUEUES.md](../CHANNELS-AND-QUEUES.md).
