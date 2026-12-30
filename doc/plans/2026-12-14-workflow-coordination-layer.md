# Workflow Coordination Layer — Declarative Requirements, Reviews, and Frontier Task Resolution Over Record Databases

**Status:** Draft Plan (`2026-12-14`)
**Builds On:** [`packages/db/src/schema/records.ts`](../../packages/db/src/schema/records.ts) (`records`, `record_databases`, `responsibilities`, `routines`, `issues`, `approvals`)
**Scope:** Core coordination data model, `Typed Envelope + CEL` predicate engine, reusable `M:N` Requirements & Reviews (with snapshot invalidation), multiplayer Responsibilities with `Standards` & `M:N` Database links, batched event-driven `Routines`, and horizon-aware Task Resolution (`inspect_work_frontier` + `create_task(s)`).
**Next Layer (Separate Design Pass):** Interactive Web UI & Storybook explorations (`ui/storybook/stories/...`) and agent-led process discovery skills.

---

## Abstract

Paperclip now has **Record Databases** (the structured **Observed World**) and **Tasks, Channels, and Routines** (the **Execution Engine**), but nothing in software connects desired business standards to deterministic readiness, human review gates, rework invalidation, or task ordering. Building a traditional statechart/BPMN workflow engine would be too brittle for real business work, while giving an LLM one giant prompt produces duplicate tasks, ignored human gates, and massive premature task trees.

This plan introduces a thin **Coordination Layer**: **let agents discover the graph from plain-language Standards, let deterministic software maintain requirements and readiness, and let Paperclip Tasks change the world.** It requires **zero new top-level organizational containers** (enriching existing `Responsibilities`, `Routines`, `Skills`, `Records`, and `Tasks`) and adds **five focused Postgres tables** (`requirements`, `database_requirement_rules`, `record_requirements`, `coordination_dependency_edges`, and `issue_requirement_links`).

---

## Foreword & Document Map

- **Context:** Phase 1 & 2 of our organizational state roadmap shipped in Record Databases (`record_databases`, `record_columns`, `records` with lazy revisioned `documents`, bidirectional `record_relations`, and `record_issue_links`), alongside `/paperclip-model-records-interview` and `/paperclip-records`.
- **Need:** Record Databases are passive trackers today. Prose `instructions` cannot enforce that a video has an approved script before filming, invalidate an approval when a brief or media file changes after sign-off, express soft norms with auditable waivers, or unblock waiting tasks without burning LLM tokens on every baton pass.
- **Task:** Define the concrete Postgres schema, CEL predicate runtime, review/waiver lifecycle, event-driven routine triggers, and Native Runner task-resolution tools before building UI prototypes in Storybook.
- **Object (How to Read This Document):**
  - **Section 1 (Executive Summary & Mental Model)** states the core architectural theorems and shows how the five layers fit together.
  - **Section 2 (Three End-to-End Human Walkthroughs)** traces how real workflows (**GitHub Review Bots 3-Wave Campaign**, **AEO + Shared Blog Posts**, and **Hiring / Support / PR Reviews**) run step-by-step.
  - **Section 3 (Organizational Hierarchy: `Area → Responsibility → Routine + Skill`)** resolves where policy, triggers, metrics, and databases live without noun soup.
  - **Section 4 (The Predicate Engine & Reverse Dependency Index)** specifies the `Typed Subject Envelope + CEL` grammar and `O(1)` incremental evaluation.
  - **Section 5 (Postgres Data Model: `requirements` ↔ `record_requirements`)** details all tables, dynamic vs. stateful evaluation, snapshot invalidation, and Overall Plan Checklists.
  - **Section 6 (Task Resolution & Anti-Overplanning Defenses)** specifies `inspect_work_frontier`, `create_task(s)`, bounded lookahead, and the 4-Boundary Rule.
  - **Section 7 (API, CLI, SDK & Phased Rollout)** maps out online-compatible migrations and verification phases.

---

## 1. Executive Summary: Five Architectural Decisions

1. **No new "Playbook" or "Workflow" container — enrich `Responsibility` and `Routine`:**
   - **`Responsibility`** becomes multiplayer (`company_open` or `restricted`), drops the requirement for a numeric metric bar before activation, drops any mandatory manager agent, gains a revisioned Markdown **`Standards`** document (`document_id`), and links **`M:N` to `RecordDatabases`**.
   - **`Routine`** stays **1 Trigger → 1 Agent → 1 Job Template**, gaining batched **`record_event`** and **`review_event`** triggers (`batch_window_seconds`) alongside `schedule` and `webhook`.
2. **Standards stay LLM-readable Markdown; Commitments become `Requirements`:**
   - Reusable organizational norms (*"Marquee launches run in 3 waves; docs expected for user-facing changes"*) stay plain Markdown in **`Responsibility.Standards`** and **`CompanySkills`**, respecting the Bitter Lesson.
   - Software formalizes only what it must **enforce, query, schedule, or audit**: **Requirements**, **Predicates**, **Reviews**, **Waivers**, and **Task Prerequisites**.
3. **Requirements are reusable first-class definitions attached `M:N` to Records:**
   - Separating `requirements` (definitions owned by a Responsibility, a Database, or local to one Record) from `record_requirements` (`M:N` attachments on `records`) lets two different Responsibilities (e.g., *Feature Launches* and *AEO*) share one `marketing/blog-posts` database — and even compose **both** sets of gates onto a single hybrid blog post without collision.
   - Ordered `record_requirements` on a Record double as the **Overall Plan Checklist** (`2 of 6 resolved`), giving full visibility into future milestones before downstream tasks exist.
4. **Reviews unify with `quality` Requirements — pinned to `approved_snapshot`:**
   - Human sign-offs (via Paperclip's `approvals` inbox) and LLM reviews (`reviewer != author`) are `quality` requirements declaring `invalidate_on_change: { body?: boolean, columns?: string[] }`.
   - Editing the approved Markdown brief, uploading a new `v4.mp4` into `file`, or pushing a new commit into `head_sha` deterministically invalidates the approval back to `stale` (`unmet`), whereas editing unwatched fields like `target_date` keeps the approval intact.
5. **Horizon-aware Task Resolution prevents both LLM Planner Latency and Overplanning:**
   - `inspect_work_frontier({ scope, depth })` computes each unmet requirement's 1-indexed `horizonDepth` (`1` = actionable now, `2` = 1 gate away, `3+` = deeper plan) and terminal `isConverged`.
   - `create_task(s)` supports atomic `records` links, `fulfills` (deduplicating against open tasks while allowing post-rejection rework), `blockedBy`, and optional batch `key` + `blockedByKeys` so agents can pre-wire **bounded `1–3` hop fixed pipelines** (0ms / 0-token Postgres handoffs) while stopping at **branching or unbounded** boundaries.

```mermaid
flowchart TB
  subgraph DESIRED["1. Desired World (LLM-Readable Text + Optional Metrics)"]
    RESP["Responsibility (Multiplayer)
    - Standards Doc (WHAT must hold)
    - Optional Metrics (Numeric Evals)
    - M:N Links to Databases, Routines, Skills"]
    SKILL["CompanySkill (SKILL.md)
    - Reusable Craft and Rubrics (HOW)"]
  end

  subgraph OBSERVED["2. Observed World (Shipped Record Databases)"]
    RDB["record_databases
    - Columns, Views, Instructions
    - Auto-Attach Hygiene Rules"]
    REC["records
    - Typed Values and Relations
    - Revisioned Markdown Page (documents)"]
    RDB --> REC
  end

  subgraph COORD["3. Coordination Layer (Deterministic Software)"]
    REQ["requirements (Reusable or Local)
    - 5 Kinds: existence, state, quantity, quality, temporal
    - 3 Strengths: required, expected, optional
    - CEL Predicate OR Review Config"]
    RREQ["record_requirements (M:N Live Attachment and Checklist)
    - Stateful: overrides, review_phase, approved_snapshot
    - Dynamic: live CEL and staleness eval + cached_outcome"]
    EDGE["coordination_dependency_edges
    - O(1) Reverse Watch Index"]
    REQ --> RREQ
    REC <--> RREQ
    RREQ --> EDGE
  end

  subgraph EXEC["4. Triggers and Task Execution (Existing Runtime + Prereq Bridge)"]
    RTN["routines + routine_triggers
    - 1 Assignee Agent per Routine
    - schedule, webhook, batched record_event / review_event"]
    LINK["issue_requirement_links
    - blocked_by or fulfills"]
    ISS["issues (Tasks) + approvals (Inbox)
    - Ready vs. Waiting Scheduler"]
    RTN --> ISS
    RREQ <--> LINK
    LINK <--> ISS
  end

  RESP --> RDB
  RESP --> REQ
  RESP --> RTN
  RESP --> SKILL
  EDGE -. "0-token unblock" .-> ISS
  EDGE -. "batched transition event" .-> RTN
```

---

## 2. Three End-to-End Walkthroughs (How It Feels in Practice)

Before diving into SQL columns, trace how three completely different business functions use the exact same primitives.

### Walkthrough A: Finite Multi-Wave Launch (`GitHub Review Bots` Campaign)

**Setup:** The **Feature Launches** Responsibility links to `marketing/campaigns`, `marketing/deliverables`, `marketing/scripts`, and `marketing/assets`. Its **Standards** Markdown doc states:
> *"Marquee launches run in 3 waves (Launch Day, Use Cases +3d, Deep Dive +7d). Campaign messaging must be approved by @maya before content production begins. User-facing features expect documentation unless internal-only. Videos cannot be filmed until their script is approved."*

```mermaid
sequenceDiagram
  actor Human as "@maya (Owner)"
  participant Agent as "Marketing Agent"
  participant DB as "Postgres Coordination Tier"
  participant Writer as "@content-writer / @video-writer"
  participant Video as "@video-producer"

  Human->>Agent: "Plan launch campaign for GitHub Review Bots"
  Note over Agent: Session 1 (4-Boundary Rule: do inline work now, 0 subtasks!)
  Agent->>DB: upsert_record("marketing/campaigns", "github-review-bots", body=Brief + 3-Wave Outline)
  Agent->>DB: set_record_requirements(attach "messaging-signoff") + request_record_review
  DB-->>Human: Inbox Approval Card ("Approve Messaging Brief")

  Human->>DB: Tweaks 1 line in Brief, clicks Approve (pins bodyRevision = 2)
  DB->>Agent: Fires review_event Routine ("Campaign Approved -> Open Wave 1")
  Note over Agent: Session 2: Materialize Wave 1 Records + Bounded Tasks; Wave 2/3 stay Planned Records (0 tasks)
  Agent->>DB: Upsert Wave 1 deliverables ("launch-blog", "demo-script", "demo-video", "docs") + Planned Wave 2/3
  Agent->>DB: create_tasks([Draft Blog, Draft Script -> (wait script-approved) -> Film Video, Write Docs])
  DB->>Writer: Wakes Draft Blog & Draft Script immediately; parks Film Video in Waiting

  Writer->>DB: Finishes script body + request_record_review("script-approved")
  Human->>DB: Approves script (pins bodyRevision = 1)
  Note over DB: Tier 1 (0 LLM tokens, 5ms): script-approved = met -> unblocks Film Video!
  DB->>Video: Automatically wakes @video-producer on Film Video task
```

**What happens when real-world messiness hits mid-campaign?**
1. **Sneak edit after sign-off:** Suppose an agent edits `demo-script`'s Markdown `body` (`bodyRevision` `1 → 2`) after `@maya` approved revision 1. Because `script-approved` specifies `invalidate_on_change: { body: true }`, Postgres immediately detects `current.bodyRevision (2) !== approved_snapshot.bodyRevision (1)` and flips `script-approved` back to `unmet` (`review_phase: 'stale'`). Unreviewed changes cannot slip through.
2. **Dynamic `1..N` screenshot fan-in:** While drafting `launch-blog`, `@content-writer` realizes 3 UI screenshots are needed (`repo-setup`, `bot-config`, `review-comment`), creates those 3 `marketing/assets` rows, links them to `launch-blog`, attaches `visuals-approved` (`collection` CEL: `count >= 1 && rows.all(a, a.props.status == "approved")`, `requireScopeFinalized: true`), and sets `scope_finalized = true`. `launch-blog` cannot move to `published` until all 3 have non-empty `file` uploads (`req_asset_has_file` database hygiene rule) and `approved` status.
3. **Soft exception (`Expected` vs. `Required`):** On a subsequent internal runner-scheduler campaign, the `docs-published` requirement has `strength: 'expected'`. The agent resolves it as `not_applicable` with `reason: "Internal scheduler optimization; zero UI or public API surface changed"` — audited on the Campaign checklist without blocking launch. Waiving a `required` item (like skipping the Wave 1 Demo Video) requires human sign-off in the Inbox.

---

### Walkthrough B: Two Responsibilities Sharing One `marketing/blog-posts` Database (Feature Launches + AEO)

Humans want **one** `marketing/blog-posts` calendar, even when different teams have completely different editorial rules:

| Record in `marketing/blog-posts` | Driving Responsibility | Attached `record_requirements` (`M:N`) | What Gates `status == "published"`? |
| :--- | :--- | :--- | :--- |
| **`github-review-bots-launch`** | *Feature Launches* | `req_campaign_messaging_met`, `req_visuals_approved`, `req_founder_publish_signoff` (`human`) | All 3 must be `met` (or `waived` by human). |
| **`crewai-vs-paperclip-refresh`** | *Organic Discovery (AEO)* | `req_aeo_fact_check` (`agent`: `@seo-reviewer`, `disallowSelfReview: true`) | Only `@seo-reviewer` approval on current `bodyRevision` is needed; zero campaign/founder gates. |
| **`ai-code-review-pillar-guide`** | **Both** (*Launch Wave 2 + AEO Target*) | `req_aeo_fact_check` **AND** `req_founder_publish_signoff` | Both attach cleanly (`M:N`); post cannot enter `published` until `@seo-reviewer` verifies facts **and** Founder approves copy. |

And because **AEO** is an open-ended optimization loop (*potentially infinite articles could be written*), `inspect_work_frontier({ responsibilityId: aeoId, depth: 1 })` reports current open work without ever forcing the agent to pre-build a fake 50-post future DAG.

---

### Walkthrough C: Batched Triggers, Continuous Funnel Quantities, and PR Commit Reviews

1. **Chunked `record_event` Triggers (AEO Harvester / Support Intake):**
   - A daily AEO script upserts **28 new candidate rows** into `aeo/queries` over 6 seconds.
   - The `Evaluate Candidate Queries` Routine has a `record_event` trigger (`entered_cel: 'r.props.status == "proposed"'`, `batch_window_seconds: 60`).
   - Instead of spawning 28 separate tasks, Paperclip buffers the matched record IDs for 60 seconds (`next_run_at = first_match + 60s`, sleep-aware, zero polling) and fires **1 Routine task** with all 28 IDs in `trigger_payload.records`.
2. **Continuous Funnel Maintenance (`Hiring` Quantity Requirement):**
   - Open Role `hiring/roles:senior-systems-eng` has a `quantity` requirement:
     `collection` over `rel.candidates` with CEL `rows.filter(c, c.props.stage in ["qualified", "interviewing", "offer"]).size() >= 5`.
   - When 5 qualified candidates are active, the requirement is `met`. When 2 candidates pass/withdraw, updating their `hiring/candidates` rows fires `coordination_dependency_edges`, flipping the Role's requirement from `met → unmet` — waking the Sourcing Routine to top up the pipeline until the Role itself reaches `status == "filled"`.
3. **Commit-Pinned PR Reviews (`eng/pull-requests`):**
   - `req_adversarial_pr_review` sets `invalidate_on_change: { columns: ["head_sha"] }`.
   - When a new commit pushes and updates `head_sha` on the PR record, prior approval automatically flips to `stale` (`unmet`) until re-verified on the new SHA.

---

## 3. Organizational Hierarchy: `Area → Responsibility → Routine + Skill`

### 3.1 Clean Separation of Text Layers (`WHAT` vs. `WHEN` vs. `HOW`)

Users never need to memorize this taxonomy — our interview and orchestration skills route plain business conversation into the right place automatically — while the system keeps each document crisp and non-overlapping:

| Entity | Document / Prompt Field | Role | Agent Runtime Behavior |
| :--- | :--- | :--- | :--- |
| **`Responsibility`** | **`Standards`** (`document_id` → `documents`) | **WHAT must hold:** desired state of the world, scope boundaries, quality norms, approval authority, and allowed exceptions. | Automatically injected as read-only `<responsibility_standards>` context into every Routine/Task running under this Responsibility. |
| **`Routine`** | **Job Instructions** (`description` / `routine_revisions`) | **WHEN & WHICH single job:** 1 trigger → 1 `assignee_agent_id` → 1 bounded task prompt. | Executed as the spawned Task's description when the Routine triggers. |
| **`CompanySkill`** | **`SKILL.md`** (`company_skills`) | **HOW to execute a craft:** reusable domain technique, helper `scripts/`, styleguide, and mechanical/judgment rubrics. | Loaded on demand by any agent across any Routine or ad-hoc Task. |
| **`RecordDatabase`** | **`instructions`** (`record_databases.instructions`) | **NOUN HYGIENE:** what each column/page stores and how rows deduplicate (`naturalKey`). | Returned whenever any agent calls `get_record_database`. |

### 3.2 Schema Upgrades to `responsibilities` and `responsibility_links`

In [`packages/db/src/schema/responsibilities.ts`](../../packages/db/src/schema/responsibilities.ts):

1. **Multiplayer Visibility & Optional Metrics on `responsibilities`:**
   - Add `access_mode: text('access_mode').notNull().default('company_open')` (`'company_open' | 'restricted'`), plus `responsibility_permissions` (`principal_type`, `principal_id`, `can_read`, `can_edit`, `can_manage`) mirroring `record_database_permissions` — while keeping `owner_user_id` as the single accountable human owner.
   - Add `standards_document_id: uuid('standards_document_id').references(() => documents.id, { onDelete: 'set null' })` (lazy-allocated on first Standards write, giving full revision history and inline annotations).
   - **Drop the metric-before-active gate** in service validation: a Responsibility can transition to `'active'` with zero numeric `metric_*` fields; metrics remain optional numeric evaluations of Observed vs. Desired World.
   - **Do not require a Responsibility manager agent:** `run_by_agent_id` stays nullable/legacy; agents attach cleanly to individual `Routines` and `Tasks`.
2. **`M:N` Database & Requirement Filing on `responsibility_links`:**
   - Add nullable `record_database_id: uuid('record_database_id').references(() => recordDatabases.id, { onDelete: 'cascade' })` (with partial unique index `(responsibility_id, record_database_id) WHERE record_database_id IS NOT NULL` and update `responsibility_links_single_target_check` to include `record_database_id`).
   - Multiple Responsibilities can link to the same `RecordDatabase` (`M:N`).

### 3.3 Batched Event-Driven Triggers on `routine_triggers`

In [`packages/db/src/schema/routines.ts`](../../packages/db/src/schema/routines.ts), extend `routine_triggers` (`kind` adds `'record_event'` and `'review_event'`):

- **New config columns on `routine_triggers` (or typed `event_config` JSONB + indexed `watch_database_id`):**
  - `watch_database_id`: `uuid` FK → `record_databases.id` (`ON DELETE CASCADE`)
  - `event_types`: `string[]` — subset of `['created', 'updated', 'archived']` (for `'record_event'`) or `['pending_review', 'approved', 'changes_requested', 'waived', 'stale']` (for `'review_event'`)
  - `entered_cel`: `string | null` — optional CEL edge predicate. Fires on **rising-edge transition**: `created` while `eval(curr) == true`, or `updated` where `eval(prev) == false && eval(curr) == true` (e.g. `r.props.status == "approved"`).
  - `filter_cel`: `string | null` — optional level filter that must hold on `curr`.
  - `batch_window_seconds`: `integer` NOT NULL DEFAULT `15` (`0` = immediate dispatch; `1..3600` = coalesce bursts into a single run).
  - `max_batch_size`: `integer` NOT NULL DEFAULT `50` (flushes early if buffer hits `max_batch_size`).
- **Sleep-Aware Buffering (`routine_trigger_event_buffer`):**
  - When a record mutation matches an active trigger, insert a compact event row into `routine_trigger_event_buffer(trigger_id, record_id, record_generation, event_type, summary, matched_at)` (deduplicated per `(trigger_id, record_id)` within an open batch) and set `routine_triggers.next_run_at = LEAST(COALESCE(next_run_at, infinity), now() + batch_window_seconds)`!
  - **Zero new background polling loops:** Paperclip's existing sleep-aware `next_run_at` alarm scheduler wakes at `next_run_at`, drains the buffered rows into one `routine_runs` row (`trigger_payload: { eventCount, databasePath, records: [...] }`), clears `next_run_at = NULL`, and goes completely silent when idle (`rules/sleep-aware-background-work.mdc`).

---

## 4. The Predicate Engine: `Typed Subject Envelope + CEL`

### 4.1 Why `Typed Subject Envelope + CEL`

- **Why an outer Typed Envelope:** Postgres must know *which exact records, databases, relations, tasks, reviews, or timestamps* a predicate observes so writes only re-evaluate affected dependents (`O(affected edges)` via `coordination_dependency_edges`), never scanning every CEL string in the company.
- **Why CEL inside the envelope:** Unlike `{ recordId, state }`, records in Paperclip are not guaranteed to have a `status` column — they may have zero status columns, multiple select/status columns, numeric comparisons (`current_rank <= target_rank`), regex matches on `title`, file attachment counts, or conditional `if/else` logic (`tier == "marquee" ? ... : ...`). Standard **Common Expression Language (CEL)** (pure-TS `@marcbachmann/cel-js`) is non-Turing-complete, side-effect-free, terminates in microseconds, and is natively fluent to LLMs.

### 4.2 TypeScript Specification (`packages/shared/src/types/coordination.ts`)

```typescript
export type CoordinationPredicate =
  // 1. Single record ("self" resolves to the attached record_requirements.record_id)
  | {
      kind: "record";
      recordId: string | "self";
      /** Boolean CEL over `{ r: CanonicalRecordView, rel: Record<string, CanonicalRecordView | CanonicalRecordView[]>, now: string }` */
      cel: string;
    }
  // 2. Collection across a relation column OR a database filter (handles fan-in + quantity!)
  | {
      kind: "collection";
      source:
        | { kind: "relation"; fromRecordId: string | "self"; columnKey: string }
        | { kind: "database"; databaseId: string; filters?: RecordFilterClause[] };
      /**
       * When true, evaluates to `false` (reason: "scope_not_finalized") until
       * `record_requirements.scope_finalized` is explicitly marked true on the attachment.
       * Solves the vacuous 0-item `all(...)` trap and mid-ideation partial fan-in.
       */
      requireScopeFinalized?: boolean;
      /** Boolean CEL over `{ rows: CanonicalRecordView[], count: number, self?: CanonicalRecordView, now: string }` */
      cel: string;
    }
  // 3. Paperclip Task (defaults to `issue.status == "done"` when `cel` omitted)
  | {
      kind: "task";
      issueId: string;
      cel?: string;
    }
  // 4. Another attached Record Requirement (e.g., upstream Campaign Messaging review is met)
  | {
      kind: "requirement";
      recordRequirementId: string;
    }
  // 5. Sleep-aware temporal gate (absolute timestamp or relative delay after another requirement becomes met)
  | {
      kind: "time";
      notBefore?: string; // ISO-8601
      afterRequirement?: {
        recordRequirementId: string;
        delaySeconds: number;
      };
    }
  // 6. Standard boolean combinators
  | { kind: "all"; predicates: CoordinationPredicate[] }
  | { kind: "any"; predicates: CoordinationPredicate[] }
  | { kind: "not"; predicate: CoordinationPredicate };
```

### 4.3 Canonical Record View Exposed to CEL

Every `CanonicalRecordView` (`r`, `self`, elements of `rows`, and 1-hop `rel.<columnKey>`) exposes a stable, rename-resilient shape:

```json
{
  "id": "8e3b9f10-...",
  "databasePath": "marketing/deliverables",
  "recordKey": "launch-blog",
  "title": "GitHub Review Bots Launch Post",
  "hasBody": true,
  "bodyRevision": 4,
  "bodyLength": 6420,
  "generation": 7,
  "createdAt": "2026-12-14T14:00:00Z",
  "updatedAt": "2026-12-14T15:20:00Z",
  "props": {
    "status": "review",
    "statusGroup": "active",
    "kind": "blog_post",
    "tier": "marquee",
    "file": ["asset-uuid-1"],
    "published_url": null
  }
}
```

- **Key stability:** At write time, the server parses and typechecks every CEL AST (rejecting syntax errors, unknown functions, AST depth > 24, or references to nonexistent `props.<key>` on a statically known database). Internally, `status` and `select` option keys normalize consistently with `recordsService`, and `<statusCol>Group` (`not_started | active | done | cancelled`) is exposed so generic rules like `r.props.statusGroup == "done"` work across any database's custom status labels!

---

## 5. Postgres Data Model (`packages/db/src/schema/coordination.ts`)

All tables are net-new (`CREATE TABLE`) plus additive nullable columns on `responsibilities`, `responsibility_links`, and `routine_triggers` — classifying cleanly as **`online_compatible`** per `doc/DATABASE.md` and company-scoped per `rules/company-scope-exceptions.mdc`.

```mermaid
erDiagram
  RESPONSIBILITIES ||--o{ REQUIREMENTS : "owns reusable"
  RECORD_DATABASES ||--o{ REQUIREMENTS : "owns noun-hygiene"
  RECORD_DATABASES ||--o{ DATABASE_REQUIREMENT_RULES : "auto-attaches"
  RESPONSIBILITIES ||--o{ DATABASE_REQUIREMENT_RULES : "auto-attaches"
  REQUIREMENTS ||--o{ DATABASE_REQUIREMENT_RULES : "referenced by"
  RECORDS ||--o{ RECORD_REQUIREMENTS : "has M:N checklist"
  REQUIREMENTS ||--o{ RECORD_REQUIREMENTS : "attached via"
  APPROVALS ||--o| RECORD_REQUIREMENTS : "human inbox card"
  RECORD_REQUIREMENTS ||--o{ COORDINATION_DEPENDENCY_EDGES : "watches subjects"
  RECORD_REQUIREMENTS ||--o{ ISSUE_REQUIREMENT_LINKS : "blocks or fulfilled by"
  ISSUES ||--o{ ISSUE_REQUIREMENT_LINKS : "linked task"
```

### 5.1 `requirements` (Reusable or Record-Local Requirement Definitions)

Defines *what* should be true or reviewed.

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `scope`: `text` NOT NULL (`'reusable' | 'record_local'`)
- `owner_responsibility_id`: `uuid` FK → `responsibilities.id` (`ON DELETE SET NULL`)
- `owner_database_id`: `uuid` FK → `record_databases.id` (`ON DELETE CASCADE`)
- `local_record_id`: `uuid` FK → `records.id` (`ON DELETE CASCADE`) — Populated iff `scope = 'record_local'`
- `key`: `text` NOT NULL — Agent-friendly slug (`"messaging-signoff"`, `"asset-has-file"`, `"aeo-fact-check"`), unique per active owner scope
- `title`: `text` NOT NULL — Human-readable checklist line (`"Messaging Brief approved by @maya"`)
- `description`: `text` — Detailed acceptance rubric / guidance for reviewers and agents
- `kind`: `text` NOT NULL (`'existence' | 'state' | 'quantity' | 'quality' | 'temporal'`)
- `strength`: `text` NOT NULL DEFAULT `'required'` (`'required' | 'expected' | 'optional'`)
- `blocks_when_cel`: `text` — Optional CEL expression evaluated against the proposed post-mutation subject record (e.g. `'r.props.status == "published"'` or `'r.props.statusGroup == "done"'`). When non-null and this requirement's effective outcome on Record `R` is `'unmet'` (and `strength = 'required'`, or `strength = 'expected'` with no recorded resolution/waiver), mutations to `R` matching `blocks_when_cel` fail with `409 record_requirement_blocked`.
- `predicate`: `jsonb` (`CoordinationPredicate | null`) — Used for `'existence'`, `'state'`, `'quantity'`, and `'temporal'` (and optional pre-check on `'quality'`)
- `review_config`: `jsonb` (`RequirementReviewConfig | null`) — Required when `kind = 'quality'`:
  ```typescript
  export interface RequirementReviewConfig {
    reviewerKind: "human" | "agent";
    /** Optional specific human user ID or specialist reviewer agent ID */
    reviewerUserId?: string | null;
    reviewerAgentId?: string | null;
    /** Default true for agent reviews: author/updater cannot approve their own work */
    disallowSelfReview?: boolean;
    /** Which parts of the subject record the approval signs off on; edits here auto-stale the approval */
    invalidateOnChange: {
      body?: boolean;
      columns?: string[]; // column keys, resolved/validated against record columns
    };
  }
  ```
- `created_by_user_id`, `created_by_agent_id`, `updated_by_user_id`, `updated_by_agent_id`, `archived_at`, `created_at`, `updated_at`.

### 5.2 `database_requirement_rules` (Standing Auto-Attach Rules)

Replaces rigid, non-waivable "database gates" by automatically ensuring a `record_requirements` attachment row whenever a record in `database_id` matches `applies_when_cel`:

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `database_id`: `uuid` NOT NULL FK → `record_databases.id` (`ON DELETE CASCADE`)
- `responsibility_id`: `uuid` FK → `responsibilities.id` (`ON DELETE CASCADE`) — Nullable (null = universal noun-hygiene rule on the database itself, e.g. `marketing/assets` requires `req_asset_has_file`; non-null = rule contributed by a linked Responsibility)
- `requirement_id`: `uuid` NOT NULL FK → `requirements.id` (`ON DELETE CASCADE`)
- `applies_when_cel`: `text` NOT NULL DEFAULT `'true'` (e.g. `'true'` for all assets, or `'size(rel.campaign) > 0'` for campaign-linked blog posts)
- `position`: `integer` NOT NULL DEFAULT `0`
- `enabled`: `boolean` NOT NULL DEFAULT `true`
- `created_by_*`, `created_at`, `updated_at`
- `UNIQUE (database_id, requirement_id)`

### 5.3 `record_requirements` (`M:N` Attachment, Stateful Decisions, Dynamic Evaluation & Plan Checklist)

Links a `Record` to a `Requirement` (`M:N`). Ordered rows on a Record form its **Overall Plan Checklist**.

- `id`: `uuid` PK — **The runtime node ID** referenced by dependency edges and task `blocked_by` / `fulfills` links
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `record_id`: `uuid` NOT NULL FK → `records.id` (`ON DELETE CASCADE`)
- `requirement_id`: `uuid` NOT NULL FK → `requirements.id` (`ON DELETE CASCADE`)
- `source_rule_id`: `uuid` FK → `database_requirement_rules.id` (`ON DELETE SET NULL`) — Null when attached explicitly by an agent/user
- `position`: `integer` NOT NULL DEFAULT `0` — Ordering in the Record's Plan Checklist
- **Stateful Human / Agent Decisions (True Stored State):**
  - `scope_finalized`: `boolean` NOT NULL DEFAULT `false` (plus `scope_finalized_at`, `scope_finalized_by_*`)
  - `override_outcome`: `text` (`null | 'waived' | 'not_applicable'`) — Explicit exception decision
  - `resolution_reason`: `text` — Mandatory whenever `override_outcome` is `'waived'` or `'not_applicable'`
  - `resolved_by_user_id`: `text`, `resolved_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`), `resolved_at`: `timestamptz`
  - **Review state (`kind = 'quality'`):**
    - `review_phase`: `text` (`null | 'not_requested' | 'pending_review' | 'changes_requested' | 'approved'`) — Starts `'not_requested'` (quiet; zero Inbox noise while drafting!) until `request_record_review` is called
    - `approved_snapshot`: `jsonb` (`{ bodyRevision?: number | null, columnHashes?: Record<string, string> } | null`) — Captured at the exact moment `'approved'` is recorded
    - `approval_id`: `uuid` FK → `approvals.id` (`ON DELETE SET NULL`) — Links directly into Paperclip's existing Board Approvals Inbox when `reviewer_kind = 'human'` and `review_phase = 'pending_review'`
    - `last_review_note`: `text`, `last_reviewed_by_user_id`: `text`, `last_reviewed_by_agent_id`: `uuid`, `last_reviewed_at`: `timestamptz`
- **Materialized SQL Index Columns (Derived from Live World State — Never Trusted Blindly on Gate Checks):**
  - `cached_outcome`: `text` NOT NULL DEFAULT `'unmet'` (`'unmet' | 'met' | 'waived' | 'not_applicable'`)
  - `cached_is_stale_review`: `boolean` NOT NULL DEFAULT `false`
  - `cached_reason`: `text` — Deterministic machine/human summary (`"script 'demo-script' props.status is 'editing' (expected 'approved')"`, `"Review stale: bodyRevision changed 2 -> 3"`)
  - `next_eval_at`: `timestamptz` — Populated only for pending `'temporal'` predicates so the sleep-aware timer wakes at the exact timestamp with zero polling
  - `last_evaluated_at`: `timestamptz` NOT NULL DEFAULT `now()`
- **Audit Metadata:**
  - `attached_by_user_id`: `text`, `attached_by_agent_id`: `uuid`, `created_at`, `updated_at` (all mutations also emit structured events to `activity_log`).
- `UNIQUE (record_id, requirement_id)` + indexes on `(company_id, record_id, position)`, `(company_id, cached_outcome)`, and partial index on `(next_eval_at) WHERE next_eval_at IS NOT NULL AND cached_outcome = 'unmet'`.

#### Dynamic vs. Cached Evaluation Invariant
To guarantee **zero stale-cache bugs** while keeping SQL task scheduling fast:
1. **Live Evaluation Function (`evaluateRecordRequirementLive(tx, rreq)`):**
   - If `override_outcome` is `'waived'` or `'not_applicable'` → returns `override_outcome`.
   - Else if `requirement.kind === 'quality'`:
     - If `review_phase !== 'approved'` → returns `'unmet'`.
     - Compares `record`'s current `document.latestRevisionNumber` and SHA-256 hashes of `invalidateOnChange.columns` against `approved_snapshot`. If mismatched → dynamically returns `'unmet'` (`effectiveReviewPhase = 'stale'`), even before any cache refresh!
     - If `requirement.predicate` is also present, evaluates it live; otherwise returns `'met'`.
   - Else → evaluates `requirement.predicate` live inside `tx` against current `records`, `record_relations`, `issues`, and `now()`.
2. **When Live vs. Cached Runs:**
   - **On `get_record`, `inspect_work_frontier`, and `update_record`/`upsert_record` gate checks:** Always runs `evaluateRecordRequirementLive` inside the transaction (100% truthful) and opportunistically heals `cached_outcome` if drifted.
   - **On any watched mutation (`records`, `record_relations`, `documents`, `issues`, `approvals`, or `next_eval_at` alarm):** Synchronous in-transaction hook looks up dependents in `coordination_dependency_edges`, re-runs `evaluateRecordRequirementLive` on only those affected `record_requirements` rows, updates `cached_outcome`, unblocks/re-blocks linked `Waiting` tasks, and enqueues any matched `routine_triggers` buffer events.

### 5.4 `coordination_dependency_edges` (Reverse Watch Index)

Extracted deterministically whenever a `record_requirements` row is attached or its `requirement.predicate` / `invalidate_on_change` changes:

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `dependent_record_requirement_id`: `uuid` NOT NULL FK → `record_requirements.id` (`ON DELETE CASCADE`)
- `watch_kind`: `text` NOT NULL (`'record' | 'relation' | 'database' | 'issue' | 'record_requirement'`)
- `watch_record_id`: `uuid` FK → `records.id` (`ON DELETE CASCADE`)
- `watch_column_id`: `uuid` FK → `record_columns.id` (`ON DELETE CASCADE`)
- `watch_database_id`: `uuid` FK → `record_databases.id` (`ON DELETE CASCADE`)
- `watch_issue_id`: `uuid` FK → `issues.id` (`ON DELETE CASCADE`)
- `watch_record_requirement_id`: `uuid` FK → `record_requirements.id` (`ON DELETE CASCADE`)
- Partial lookup indexes on `(company_id, watch_record_id)`, `(company_id, watch_database_id)`, `(company_id, watch_issue_id)`, and `(company_id, watch_record_requirement_id)`.

### 5.5 `issue_requirement_links` (Bridging the Requirement Graph → Task Graph)

Connects Paperclip Tasks (`issues`) to `record_requirements` without duplicating `issue_relations`:

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `issue_id`: `uuid` NOT NULL FK → `issues.id` (`ON DELETE CASCADE`)
- `record_requirement_id`: `uuid` NOT NULL FK → `record_requirements.id` (`ON DELETE CASCADE`)
- `role`: `text` NOT NULL (`'blocked_by' | 'fulfills'`)
- `created_by_user_id`, `created_by_agent_id`, `created_at`
- `UNIQUE (issue_id, record_requirement_id, role)` + indexes on `(company_id, issue_id, role)` and `(company_id, record_requirement_id, role)`.

**Task Scheduler Integration (`issuesService` & `headlessChannelsService`):**
- Today, a `todo` task is `Ready` iff it has zero unfinished `issue_relations` (`type = 'blocks'`).
- With `issue_requirement_links`, a `todo` task is `Ready` iff:
  1. Zero unfinished blocking tasks in `issue_relations`, **AND**
  2. Zero linked `issue_requirement_links` (`role = 'blocked_by'`) where `record_requirements.cached_outcome = 'unmet'`.
- When a `record_requirement` transitions `'unmet' → 'met' | 'waived' | 'not_applicable'`, Tier 1 queries `issue_requirement_links WHERE record_requirement_id = $1 AND role = 'blocked_by'`, checks if the linked task now has zero remaining blockers, and immediately wakes its `assignee_agent_id` (or exposes it to `claim --ready` / `--managed-pool`) — **0 planner tokens, <10ms latency**.
- Conversely, if a prerequisite review goes `'stale'` (`'met' → 'unmet'`) while the downstream task is still `todo` (not yet claimed/running), it automatically returns to `Waiting`!

---

## 6. Task Resolution, Bounded Lookahead & Anti-Overplanning

### 6.1 Three Tiers of Work Activation

Not every change wakes a planner LLM:
1. **Tier 1 — Deterministic Unblocking (0 LLM tokens):** Pre-queued `Waiting` task unblocks automatically in Postgres when its `blocked_by` requirement(s) turn `met`/`waived`.
2. **Tier 2 — Batched `record_event` / `review_event` Routine (0 planner tokens):** Invariant `State Transition → Specialist Task` rule fires the Routine's `assignee_agent_id` directly with `trigger_payload.records[]`.
3. **Tier 3 — Frontier-Driven LLM Planning (1 session):** Used for initial campaign/goal scoping, handling `changes_requested` review feedback, or periodic strategic sweeps (like weekly AEO prioritization).

### 6.2 `inspect_work_frontier` (Deterministic Eyesight With `depth`)

Gives any agent an instant, paginated-free discrepancy digest for a `responsibilityId`, `database` path, or root `record` (traversing connected records up to `relationDepth`, default `2`):

```typescript
export interface InspectWorkFrontierInput {
  responsibilityId?: string;
  database?: string;
  record?: string;
  /**
   * Maximum requirement dependency horizon to expand in `frontier`:
   * - `0`: Only immediately actionable unmet items (0 unmet upstream gates)
   * - `1` (default): Immediate items (`horizonDepth: 0`) + 1-gate-away items (`horizonDepth: 1`)
   * - `number`: Up to N gates deep
   * - `"all"`: Entire ordered Plan Checklist from start to finish
   */
  depth?: number | "all";
}
```

**What `inspect_work_frontier` computes:**
- **`horizonDepth` calculation (1-indexed):** In the induced requirement + task dependency subgraph, an unmet `record_requirement` has `horizonDepth = 1` if all its upstream requirement/task dependencies are already `met`/`done`; otherwise `1 + max(upstream unmet horizonDepth)`.
- **`unaddressedFrontier` (`horizonDepth <= depth`):** Unmet requirements that currently have **no open `fulfills` task** (`backlog | todo | in_progress | in_review`) and **are not already `pending_review`** — prioritizing `changes_requested` (with reviewer feedback attached) and `stale` reviews first.
- **`pendingReviews`:** Items currently waiting in `pending_review` + downstream blocked task/requirement counts.
- **`activeWork` & `blockedWork`:** Currently open tasks in scope, with exact deterministic blocker explanations.
- **`planChecklistSummary` & `deeperHorizons`:** Total resolved vs. total requirements (`e.g. 2 / 7`), plus count and titles of items at `horizonDepth > depth` so the agent always sees the overall arc without over-creating distant tasks.
- **`isConverged: boolean`:** Terminal workflow completion signal — `true` when all scoped requirements are resolved (`unmetRequirements === 0`) and no pending reviews or open/blocked tasks remain in scope (`unaddressedFrontier.length === 0` indicates nothing new needs planning while in-flight tasks/reviews complete).

### 6.3 `create_task` / Batch `create_tasks` (Lifecycle-Aware Dedupe + Bounded Chains)

Extend `create_task` (and add batch `create_tasks` accepting `tasks: CreateTaskItem[]` in a single transaction) with:

- **`records`:** `Array<{ database?: string; record: string; relationship?: "work" | "origin" | "output" | "related" }>` — linked atomically in `record_issue_links`.
- **`fulfillsRecordRequirements`:** `Array<RecordRequirementRef>` — inserts `issue_requirement_links (role = 'fulfills')` and enables **Lifecycle-Aware Fulfillment Deduplication** (`dedupeOnOpenFulfillment`, default `true`):
  - If an **open** (`backlog | todo | in_progress | in_review`) task already fulfills the same `record_requirement_id`(s), returns `{ task: existingTask, deduplicated: true }`.
  - If the prior task is **`done` or `cancelled`** (for example, the draft finished, went to review, and came back `changes_requested` or `stale`), creates a fresh rework task cleanly without fighting permanent `idempotencyKey` collisions!
- **`blockedByTaskIds` & `blockedByRecordRequirements`:** Parks the task in `Waiting` (`todo` + blocked) until every prerequisite resolves.
- **Optional Batch-Local `key` + `blockedByKeys` (Bounded Multi-Hop Lookahead):**
  - Inside `create_tasks({ tasks: [...] })`, items may declare `key: "draft-script"` and `blockedByKeys: ["draft-script"]` so an agent can wire a known `1–3` hop fixed pipeline (`Draft Script → Script Approved → Film Video`) in one atomic call.
  - **Cross-Graph Cycle Detection:** Before committing, the server runs Tarjan's SCC / DFS across combined `Task → blocked_by → Task`, `Task → blocked_by → RecordRequirement`, and `RecordRequirement ← fulfills ← Task` edges, rejecting deadlocks with `400 dependency_cycle_detected` and the exact cycle path.

### 6.4 Three System Defenses Against Overplanning

| Overplanning Failure Mode | How the System & Skills Prevent It |
| :--- | :--- |
| **1. Performative Micro-Task DAGs** *(spawning 8 tasks for work one agent run can do in 45s)* | **The 4-Boundary Rule:** Agents execute inline (reading context, upserting records, drafting briefs, attaching requirements, calling `request_record_review`) and create a separate Task **only** when crossing: **(1) Actor/Specialist boundary**, **(2) Repo/Sandbox/Parallel-isolation boundary**, **(3) Hard Time/Review wait**, or **(4) Managed worker pool queue**. |
| **2. Premature Campaign Edifices** *(creating 25 Wave 1–3 tasks before Messaging is even reviewed)* | **Progressive Materialization (`Markdown → Planned Records → Frontier Tasks`):**<br/>• *Unapproved direction:* Vision lives in the root Record's Markdown `body` + 1 `pending_review` requirement (**0 child tasks**).<br/>• *Future waves:* Lightweight `Planned` Records + attached `record_requirements` form the visible **Overall Plan Checklist** (**0 tasks**).<br/>• *Current horizon:* Pre-queue tasks only across **known, fixed-cardinality `1–3` hop chains**; stop at branching, variable-cardinality, or unbounded (`improve`) boundaries. |
| **3. Context Flood Temptation** *(seeing 30 distant gaps and feeling compelled to task them all)* | **`depth: 1` Default on `inspect_work_frontier`:** Routine wakes see `horizonDepth: 0` and `1` in detail + `deeperHorizons.count` summary, using `depth: "all"` only when rendering or auditing the full plan checklist. |

---

## 7. API, CLI, Native Runner Tools & Phased Rollout

### 7.1 Six Focused Native Runner Tools (+ 3 Existing Tool Upgrades)

| Tool | Kind | Purpose |
| :--- | :--- | :--- |
| **`upsert_requirement`** | New (Write) | Create or update a `reusable` Requirement (on a Responsibility or Database, with optional `autoAttach` `appliesWhenCel`) or a `record_local` Requirement. Validates CEL AST & column keys on write. |
| **`set_record_requirements`** | New (Write) | Attach/detach requirements on a Record, reorder checklist `position`, toggle `scopeFinalized`, or set `overrideOutcome: 'not_applicable'` with `reason` (for `expected`/`optional` strength). |
| **`request_record_review`** | New (Write) | Move 1 or N `quality` `record_requirements` into `pending_review` — creating a single or batched Board `approvals` Inbox item (for `human`) or waking/ensuring the reviewer task (for `agent`). |
| **`decide_record_review`** | New (Write) | Submit `approved`, `changes_requested`, or `waived` + `note`. Enforces human actor when `reviewerKind === 'human'` (or waiving `required`), enforces `reviewer != author` on agent reviews, and captures `approved_snapshot`. |
| **`inspect_work_frontier`** | New (Read) | Compute `unaddressedFrontier` (up to `depth`), `pendingReviews`, `activeWork`, `blockedWork`, `planChecklistSummary`, and `isConverged` for a Responsibility, Database, or Record subgraph. |
| **`create_tasks`** *(+ upgrade `create_task` & `set_dependencies`)* | New / Upgrade | Batch or single task creation with atomic `records`, `fulfillsRecordRequirements` (open-task dedupe), `blockedByRecordRequirements`, `key` / `blockedByKeys`, and cross-graph cycle detection. |
| **`update_responsibility` & `file_under_responsibility`** | Upgrade | Support multiplayer `accessMode` / `permissions`, `standardsMarkdown` (`standards_document_id`), optional `bar`, and filing `recordDatabases` (`M:N`). |
| **`update_routine`** | Upgrade | Configure `recordEventTriggers` / `reviewEventTriggers` (`database`, `eventTypes`, `enteredCel`, `batchWindowSeconds`). |

*(Corresponding REST endpoints live under `/api/companies/:companyId/requirements*`, `/api/companies/:companyId/records/:recordId/requirements*`, `/api/companies/:companyId/coordination/frontier`, and CLI parity under `pc records req ...` and `pc frontier ...`.)*

### 7.2 Phased Implementation Roadmap

Each phase ships as a small, online-compatible PR verified via `pnpm verify` and embedded-Postgres integration tests:

1. **Phase 1 — Predicate Compiler (`CEL`) & Coordination Schema:**
   - Add `@marcbachmann/cel-js` in `packages/shared`, implement `compileCoordinationPredicate` (AST safety, depth cap, column-key validation, watch-target extractor, deterministic failure explanation).
   - Add Drizzle schema `packages/db/src/schema/coordination.ts` (`requirements`, `database_requirement_rules`, `record_requirements`, `coordination_dependency_edges`, `issue_requirement_links`) + additive columns on `responsibilities`, `responsibility_links`, and `routine_triggers` (`online_compatible` migration).
2. **Phase 2 — Live/Cached Requirement Engine, Write Gates & Snapshot Reviews:**
   - Wire `evaluateRecordRequirementLive`, `database_requirement_rules` auto-attach, and `409 record_requirement_blocked` checks into `recordsService` (`upsertRecord` / `updateRecord` / `updateDocument`).
   - Implement `quality` review lifecycle (`not_requested → pending_review → approved | changes_requested → stale`) bridged into `approvals`, enforcing human-only sign-off and `invalidate_on_change` snapshot invalidation.
3. **Phase 3 — Task Readiness Bridge, `inspect_work_frontier` & `create_tasks`:**
   - Extend task readiness (`issuesService` / `headlessChannelsService`) to honor `issue_requirement_links (role = 'blocked_by')` with 0-token unblocking on requirement satisfaction.
   - Implement `inspect_work_frontier` (`depth` / `horizonDepth` / `isConverged`) and `create_tasks` (`fulfills` open-task dedupe + Tarjan cycle detection).
   - Add sleep-aware `routine_trigger_event_buffer` + `next_eval_at` temporal alarm dispatch.
4. **Phase 4 — Native Runner Tools, SDK, CLI & Skills:**
   - Expose the 6 Native Runner tools + upgrades to `update_responsibility`, `file_under_responsibility`, and `update_routine`.
   - Author the companion process-discovery / orchestration skills connecting `/paperclip-model-records-interview` to Responsibilities, Requirements, Reviews, and Routines.
5. **Phase 5 — Web UI & Storybook Surface (Next Design Step):**
   - Prototype in Storybook first (`ui/storybook/stories/...`) before wiring live routes:
     1. **Record Plan Checklist & Readiness Bar** (ordered milestones, blocker reasons, inline **Approve / Request Changes / Waive**).
     2. **Multiplayer Responsibility Control Room** (`Standards` doc, linked `Databases` tabs, `Routines`, reusable `Requirements`, optional `Metrics`).
     3. **Unified Review Inbox Cards** (showing exact diff/snapshot reviewed + downstream blocked blast radius, e.g. *"Unblocks 3 Wave-1 tasks"*).
