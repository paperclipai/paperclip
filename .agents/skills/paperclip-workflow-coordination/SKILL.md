---
name: paperclip-workflow-coordination
description: "Coordinate multi-step company workflows over Paperclip Record Databases, Responsibilities, Routines, Requirements, Snapshot-Aware Reviews, and Horizon-Bounded Task Planning using upsert_requirement, set_record_requirements, inspect_work_frontier, and create_coordinated_tasks."
---

# Coordinate Workflows Over Paperclip Record Databases

Use Paperclip's **Workflow Coordination Layer** to turn Responsibilities, Record Databases, Routines, and Tasks into a clean, self-enforcing business process without building fragile workflow scripts or over-planning speculative task trees.

---

## 1. The Three Building Blocks (Never Mix Their Roles)

Always explain and maintain these exact boundaries when setting up or operating a workflow:

| Building Block | Role in the Company | What Lives Here |
| --- | --- | --- |
| **Responsibility** | **Durable business charter & multiplayer scope** | Revisioned **Standards** Markdown (quality bar, brand voice, escalation rules), multiplayer access grants, `M:N` linked Record Databases, optional numeric **Evaluations**, and filed Routines/Tasks. A Responsibility does **not** run on a cron by itself. |
| **Routine** | **Executable trigger + single assigned agent** | Exactly **one assigned agent** (`assigneeAgentId`), clear run instructions, and **when it runs**: either a cron `schedule` OR rising-edge `eventTriggers` (`record_event` / `review_event`). Routines call skills in their instructions. |
| **Record & Requirement** | **Durable nouns + enforced conditions** | Records hold durable state & Markdown pages (`campaigns`, `deliverables`, `assets`, `queries`). **Requirements** (`existence`, `state`, `quantity`, `quality`, `temporal`) check conditions via sandboxed CEL + snapshot-aware human/agent reviews, gating stage transitions (`blocksWhenCel`) and unblocking tasks. |

---

## 2. Built-In Coordination Tools

Always prefer Paperclip's dedicated Native Runner tools (discoverable in the `records`, `responsibilities`, `routines`, and `delegation` namespaces):

| Built-In Tool | Mode | When to Use |
| --- | --- | --- |
| **`inspect_work_frontier`** | Read (`ask`/`planning`/`standard`) | Inspect unmet requirements at topological `depth` (default `1`), pending reviews (and which tasks they unblock), active/blocked tasks, `planChecklistSummary`, and `isConverged`. |
| **`upsert_requirement`** | Write (`standard`) | Create or update a reusable or record-local Requirement (`blocksWhenCel`, `predicate`, `reviewConfig`) and optionally wire a standing `autoAttach` rule onto a Record Database. |
| **`set_record_requirements`** | Write (`standard`) | Attach/configure requirements on a record (`scopeFinalized`, `overrideText`, `not_applicable` for non-required items), `requestReview` (opening an Inbox review for humans or waking an agent reviewer), or record an agent `reviewDecision`. |
| **`create_coordinated_tasks`** | Write (`standard`) | Atomically upsert planned records, link `fulfills` / `blocked_by` record requirements, wire a cycle-checked task DAG, deduplicate against already-open fulfillment tasks, and wake only dependency-ready assignees. |
| **`create_responsibility` / `update_responsibility`** | Write (`standard`) | Create or update a Responsibility, write its revisioned `standardsMarkdown`, and link Record Databases via `file_under_responsibility` (`kind: "record_database"`). |
| **`update_routine`** | Write (`standard`) | Configure a Routine's `instructions`, `assigneeAgentId`, `schedule`, `fileUnder`, or rising-edge `eventTriggers` (`record_event` / `review_event` with batching). |

---

## 3. Five Operating Rules (Progressive Materialization)

### 1. Progressive Materialization (`Markdown → Planned Records → Frontier Tasks`)
Never create 25 speculative tasks on Day 1 for downstream waves before upstream messaging or scope is even reviewed:
1. **Vision in Markdown:** Write the overall campaign or initiative structure in the parent Record's Markdown `body` (e.g. Campaign Messaging Brief).
2. **Planned Records as the Visible Checklist:** Upsert the concrete Records you know exist (`waves`, `assets`, `deliverables`) in `planned`/`not_started` status and attach their Requirements. Set `scopeFinalized: true` on collection fan-in requirements once all children are linked.
3. **Frontier-Only Tasks (`depth: 1`):** Call **`inspect_work_frontier`** (`{ "responsibilityId": "...", "depth": 1 }`) and call **`create_coordinated_tasks`** **only** for the immediate executable frontier (or `depth: 2` when handing off an immediate `A → B` pair across two agents).

### 2. The 4-Boundary Rule (Inline Work vs. Separate Tasks)
Do **not** create performative multi-task dependency trees for work you can complete right now in your current turn. Create a separate coordinated task **only** across one of four real boundaries:
1. **Different owner:** Another specialized agent or a human must execute the step.
2. **External or temporal wait:** The step is blocked on a human/agent review (`blockedByRecordRequirementIds`), an external event, or a future deadline (`time`).
3. **High-volume fan-out:** Parallel independent items that benefit from separate context windows or batch execution.
4. **Distinct deliverable lifecycle:** Work that must be tracked, retried, or reviewed independently on the board.

*(Example: Upserting 8 planned Deliverable records and 3 Asset records takes one session with `upsert_record` or `create_coordinated_tasks.recordsToUpsert` — never 11 separate "Create record X" tasks!)*

### 3. Never Expose Raw CEL to Humans — Translate Rules Plainly
Humans never read or edit CEL expressions in the UI; Paperclip renders visual rule tokens and routes rule-change requests to your chat.
- When writing `blocksWhenCel` or `predicate` CEL in **`upsert_requirement`** or `enteredCel` in **`update_routine`**, validate against the database's actual column keys (`get_record_database`):
  - `record.props.<columnKey>` (status/select values normalize automatically to their option `key`, plus `<columnKey>Group` / `record.statusGroup` in `"not_started" | "active" | "done" | "cancelled"`).
  - `record.hasBody`, `record.bodyLength`, `record.bodyRevision`, `record.title`.
  - 1-hop relations: `rel.<relationColumnKey>` (`all`, `exists`, `filter`, `size`).
  - Collection fan-in (`kind: "quantity"` or `"state"`): `items` list over `source: { "type": "relation", "columnKey": "assets" }`, using `requireScopeFinalized: true` whenever `items.all(...)` must not pass vacuously on an empty relation!

### 4. Respect Snapshot-Aware Reviews & `409 record_requirement_blocked`
- Quality requirements (`kind: "quality"`) with `reviewConfig.reviewerKind: "human"` **require a human board decision**. Agents cannot approve, waive, detach, or mark `not_applicable` on required or human-reviewed gates.
- Call **`set_record_requirements`** with `requestReview: { "requirementKey": "brief_approved", "summary": "..." }` when work is ready for human or peer-agent review. This surfaces directly in the Responsibility's **Needs your review** queue and Paperclip Inbox.
- When `invalidateOnChange: true` (default), editing watched columns or the record's Markdown `body` after approval transitions the review to **`stale`** (`cachedOutcome: "unmet"`). Authors can continue editing freely, but advancing into a gated stage (`blocksWhenCel`, e.g. `record.props.status in ["production", "ready", "published"]`) returns **`409 record_requirement_blocked`**. Re-request review instead of trying to bypass the status gate.

### 5. Lifecycle-Aware Rework & Event-Driven Routines
- **`create_coordinated_tasks`** deduplicates open (`backlog` / `todo` / `in_progress` / `in_review` / `blocked`) tasks fulfilling the same `recordRequirementId`. Once a prior task is `done` or `cancelled`, if a review requests changes or goes `stale`, calling `create_coordinated_tasks` cleanly opens a fresh rework task.
- Use **`update_routine`** `eventTriggers` for cross-agent handoffs (for example, `triggerKind: "record_event"`, `watchDatabase: "marketing/scripts"`, `enteredCel: "record.props.status == 'approved'"`, `batchWindowSeconds: 60`) so downstream routines wake automatically on rising-edge transitions with zero idle polling.

---

## 4. End-to-End Example Patterns

```json
// 1. Define a standing human review gate on marketing/campaigns that blocks entering production
// Tool: upsert_requirement
{
  "key": "messaging_brief_approved",
  "title": "Messaging brief approved",
  "kind": "quality",
  "strength": "required",
  "responsibilityId": "33333333-3333-4333-8333-333333333333",
  "database": "marketing/campaigns",
  "description": "Verify positioning hook, target persona, proof points, and non-goals before asset production starts.",
  "blocksWhenCel": "record.props.status in ['production', 'launching', 'live']",
  "reviewConfig": {
    "reviewerKind": "human",
    "watchBody": true,
    "watchedColumnKeys": ["tier", "launch_date"],
    "invalidateOnChange": true
  },
  "autoAttach": {
    "database": "marketing/campaigns",
    "whenCel": "true",
    "position": 0
  }
}

// 2. Define a collection fan-in gate on marketing/deliverables requiring all linked assets to be approved
// Tool: upsert_requirement
{
  "key": "all_linked_assets_approved",
  "title": "All linked assets approved",
  "kind": "state",
  "strength": "required",
  "database": "marketing/deliverables",
  "description": "Every linked demo clip or screenshot asset must reach approved/done before the deliverable enters review or scheduled.",
  "blocksWhenCel": "record.props.status in ['in_review', 'scheduled', 'published']",
  "predicate": {
    "kind": "collection",
    "source": { "type": "relation", "columnKey": "assets" },
    "requireScopeFinalized": true,
    "expression": "size(items) >= 1 && items.all(a, a.statusGroup == 'done')"
  },
  "autoAttach": {
    "database": "marketing/deliverables",
    "whenCel": "record.props.requires_media == true",
    "position": 10
  }
}

// 3. Inspect the depth-1 frontier for a responsibility, then materialize only frontier work
// Tool: inspect_work_frontier
{
  "responsibilityId": "33333333-3333-4333-8333-333333333333",
  "depth": 1
}

// Tool: create_coordinated_tasks
{
  "responsibilityId": "33333333-3333-4333-8333-333333333333",
  "tasks": [
    {
      "key": "film_hero_clip",
      "title": "Film 45s Slack approval demo clip",
      "assigneeAgentId": "66666666-6666-4666-8666-666666666666",
      "fulfillsRecordRequirementIds": ["99999999-9999-4999-8999-999999999999"],
      "blockedByRecordRequirementIds": ["88888888-8888-4888-8888-888888888888"],
      "recordLinks": [{ "recordRef": "77777777-7777-4777-8777-777777777777", "relationship": "output" }]
    }
  ]
}
```
