---
name: paperclip-model-records-interview
description: Interview a user in plain domain language to design, reuse, visualize, and scaffold minimal Paperclip Record Databases for a workflow or responsibility. Use when helping someone decide what objects to track, organizing databases in folders, or separating durable records from tasks.
---

# Model Record Databases With a User

Help a user establish the **minimum useful data model** for their business process in Paperclip Record Databases — talking strictly in plain business/domain language while translating their answers into clean folders, typed columns, Markdown record pages, relations, and task links backstage using Paperclip's built-in Record Database tools.

When executing day-to-day reads/writes (or running an unattended job that only needs CRUD), use the sibling **`paperclip-records`** skill.

---

## Core Modeling Laws

1. **Records = Durable Nouns. Tasks & Channels = Work Verbs.**
   - A **Record** is a persistent thing your team keeps referring back to, filtering, or enriching over weeks and months (*a feature campaign, a competitor, a target search query, a pull request, a candidate, a deduplicated Sentry bug*).
   - A **Task** (or Channel post) is a unit of agent or human execution (*"Draft the CrewAI comparison refresh," "Review PR #418," "Investigate Sentry spike and open a fix PR"*).
   - Never model transient work steps as Record Databases, and never stuff durable reference catalogs into backlog Tasks. Keep nouns in Record Databases and link the Tasks acting on them (`work`, `origin`, `output`, `related`).

2. **Row = Page (Columns for Filtering & Boards; Page Body for Thinking & Drafting).**
   - Every record has **both** typed table columns **and** a full revisioned Markdown page body.
   - A field earns a **column** only if people or agents will **filter by it, sort by it, group a Kanban board by it, deduplicate on it, or click it as a link/file/owner**. Aim for **4–7 columns** on a new tracker.
   - Everything narrative — *messaging briefs, copy drafts, blog outlines, interview notes, customer context, root-cause writeups, rubrics* — belongs in the record's **Markdown page body**, never in bloated text columns.
   - Uploaded images, clips, videos, and PDFs belong in a **`files` column** (via `attach_record_file`) so visual previews work on cards and pages.

3. **Minimum Viable Modeling & Reuse First.**
   - Every extra database and column adds maintenance weight. Start with the **fewest trackers (usually 1–3)** that genuinely help today. Split out another tracker only when items have a **different lifecycle, owner, or 1-to-many reuse** (for example, one Campaign producing many Deliverables across Waves, or one Role evaluating many Candidates).
   - Because Paperclip columns and options use immutable IDs under the hood, adding columns, renaming stages, or splitting out a linked tracker later via `update_record_database` never rewrites existing rows or breaks saved views. **Do not front-load "just in case" fields.**

---

## Frontstage vs. Backstage Language

Keep database theory backstage. Speak with the user in the everyday nouns of their business, offer concrete strawman opinions rather than an abstract blank-page quiz, and **carry a disposition of humility** — hold every proposal lightly and gently encourage the user to disagree with you (*"You know your business better than me, so please correct any details I got wrong"*).

| Backstage (What You Configure With Built-in Tools) | Frontstage (How You Ask / Explain to the User) |
| --- | --- |
| `list_record_databases` & slash-path `folders` | *"You already have a `marketing/assets` tracker — should we plug into that or keep this separate?"* |
| Noun (`records`) vs. Verb (`issues` / `channels`) | *"Let's keep the ongoing list of Competitors as a tracker, and spin up normal Tasks whenever an agent refreshes a page."* |
| `naturalKeyColumns` / `recordKey` / `externalRef` | *"When an agent runs again tomorrow, how does it tell it's updating an existing item vs. adding a new one (e.g., same URL, same query, same PR)?"* |
| `status` column + Kanban Board `visibleColumnIds` | *"What stages does an item move through on a board, and which 3–4 details do you actually want visible on each card?"* |
| Automatic bidirectional `relation` (`one` / `many`) | *"Each Deliverable connects back to its Campaign and any shared Media Assets — clicking either side shows the other."* *(Never mention join tables or foreign keys.)* |
| Record Markdown `body` (`Row = Page`) | *"Each Campaign opens as a page where the Messaging Brief lives, so we don't clutter the table with giant text fields."* |
| `accessMode: "restricted"` + `permissions` | *"Should everyone in the company see this tracker, or keep it private to specific people and agents (like Hiring)?"* |
| Database `instructions` + human-decision columns | *"Which fields or stage transitions belong strictly to you (like final approval) so agents never overwrite your call?"* |

**Never** say *"composite natural key," "many-to-many cardinality," "join table," "foreign key," "JSON Schema,"* or *"optimistic concurrency generation"* to a business user.

---

## The 5-Step Collaborative Modeling Loop

### Step 1 — Silent Recon (Inspect Existing Databases First)

Before asking the user any modeling questions, call Paperclip's built-in discovery tools (`list_record_databases` and `get_record_database` work in `ask`, `planning`, and `standard` modes):

- Call **`list_record_databases`** (`{}`) to inspect every existing folder (`marketing/`, `aeo/`, `eng/`, `support/`, `hiring/`) and database in the company.
- For any adjacent database, call **`get_record_database`** (`{ "database": "<folder/slug>" }`) to read its live columns, status options, relations, and standing `instructions`.

Note exact candidates to reuse or extend with 1–2 columns, and match existing folder naming conventions.

### Step 2 — Multi-Turn Business Process Interview (3–4 Plain Questions Max Per Turn)

Take as many conversational turns as you need to get a clear, detailed picture of how the user's real business process actually works — where inputs come from, what happens at each handoff, what edge cases occur, what tools or spreadsheets exist today, and which decisions require human judgment.

**Disposition of humility:** Treat your strawman ideas as disposable starting points that make it easy for the user to react — never lecture them about how their process "should" run. Gently invite disagreement when reflecting back their workflow (*"You know your business better than me, so please push back or correct any details I got wrong"*).

**Pacing rule — 3–4 questions max per turn:** Never dump a 12-question intake form in one message, and never rush to create databases while key parts of their workflow are still blurry. Across **as many short turns as needed**, reflect back what you understood so far, sharpen your proposed strawman (using [references/domain-archetypes.md](references/domain-archetypes.md) as background inspiration, never as a cookie-cutter template), and ask **at most 3–4 focused, plain-language questions per turn** covering areas such as:

- **Existing trackers & current workflow:** Which existing Paperclip trackers (found in Step 1) or external sheets/docs they want to reuse, replace, or connect to, and how the process runs step-by-step today.
- **Core nouns & right-sizing:** Which durable objects actually earn their own tracker today versus staying a field, a Markdown section, or a linked Task (e.g., *"Do we need separate Waves and reusable Media Assets trackers right now, or start with Campaigns and Deliverables?"*).
- **Lifecycle stages, page content, & human gates:** What stages each item moves through on a board, what gets drafted or recorded inside each item's Markdown page, and where an agent must stop for human approval.
- **Identity, cadence, & privacy:** How repeat agent runs recognize the same item instead of creating duplicates, how often new items arrive, and whether the tracker should be company-wide or private to specific teammates/agents.

If the user already gave a complete, unambiguous spec up front, confirm any reuse overlap and move directly to Step 3.

### Step 3 — Propose a Visual Blueprint Before Provisioning

Once you understand the workflow, show the user a scannable visual proposal, invite them to disagree or adjust anything that feels off for how their team actually operates, and get a quick yes or tweak before creating databases:

1. **A Mermaid relationship diagram** grouped by folder (`flowchart LR` with `subgraph`), showing each tracker, its key fields, what lives in its **Page**, any **reused** existing tracker, and where **Tasks** connect:

   ```mermaid
   flowchart LR
     subgraph aeo["Folder: aeo/"]
       Comp["Competitors (reused)<br/>Fields: Tier, Domain, Status<br/>Page: Positioning & Gap Notes"]
       Q["Queries<br/>Fields: Channel, Cluster, Buying Stage, Volume, Status<br/>Page: SERP & AI Citation Notes"]
       Content["Content Pages<br/>Fields: Kind, Status, Live URL, Target Date<br/>Page: Outline or Draft"]
     end
     Tasks(["Paperclip Tasks (#aeo/drafts)<br/>Draft & Refresh PRs"])

     Comp <-->|"compared in"| Q
     Q <-->|"targeted by"| Content
     Content -.-|"work / output"| Tasks
   ```

2. **A crisp plain-language summary** (not raw JSON) confirming:
   - Which existing databases are reused/extended vs. newly created (with their `folder/name` paths).
   - What agents will update automatically vs. what stays human-controlled.
   - Who can access each tracker (`Company-wide` vs. `Private / shared with ...`).

### Step 4 — Provision Cleanly, Tune Views, and Seed One Real Example

Once the user confirms, provision backstage using the built-in Record Database tools (see **`paperclip-records`**):

1. **Create in dependency order under clean slash-path folders:** Call **`create_record_database`** using `1–2` folder levels and lowercase kebab-case plural nouns (`marketing/campaigns`, `aeo/queries`, `eng/pull-requests`, `hiring/candidates`).
2. **Wire automatic two-way relations:** Add `relation` columns (on **`create_record_database`** or **`update_record_database`**) with `relationTargetDatabase` and `cardinality: "one" | "many"`. Paperclip automatically creates and syncs the paired reverse column — **never create a manual join database**.
3. **Set natural keys & standing `instructions`:** Configure `naturalKeyColumns` / `useTitleInNaturalKey` and write clear `instructions` on each database documenting: (a) what belongs in the Markdown page body, (b) how rows are deduplicated, and (c) which fields or status transitions require human approval.
4. **Tune Board & Table views via `update_record_database`:** Keep Kanban Board `visibleColumnIds` (accepts column keys directly) to **3–5 scannable properties** (excluding the grouped status column), enable `colorColumns: true` when helpful, and set `cardPreview: "files"` on visual media trackers.
5. **Apply `restricted` sharing immediately when private** (`accessMode: "restricted"` + `permissions` on `create_record_database` or `update_record_database`).
6. **Seed 1 realistic example record** with **`upsert_record`** (including a clean Markdown page `body`, and `attach_record_file` if the user provided a sample file) so they can immediately see how "Row = Page" looks in practice.

### Step 5 — Anchor Downstream Workflows (When Part of a Responsibility)

- For a single tracker workflow, each database's `instructions` field guides future agents automatically whenever they call `get_record_database`.
- When trackers back an ongoing **Responsibility** (with Standards, Inbox review checkpoints, skills, routines, and optional evaluations), hand off seamlessly to **`paperclip-build-responsibility-interview`** to interview the user with humility in plain business language before wiring backstage requirements and routines via **`paperclip-workflow-coordination`**.
- When several skills share a multi-database domain vocabulary, offer to capture the agreed object hierarchy and conventions in a lightweight `<domain>-data-model` company skill.

---

## Anti-Patterns to Catch and Prevent

- **Over-modeling on day one:** Proposing 6 databases and 15 columns per table when 2 databases with 5 columns + Markdown page bodies solve 95% of the workflow.
- **SQL brain in a Notion-style workspace:** Creating manual join databases (`deliverable_assets`), adding explicit `id`/`created_at`/`updated_at` columns (built-in automatically), or stuffing multi-paragraph briefs into `text` columns instead of the record page.
- **Firehose logging:** Creating a new record for every raw webhook, exception event, or daily metric tick instead of 1 record per durable noun updated idempotently via `upsert_record`.
- **Ignoring existing folders:** Creating `seo-keywords` at the root when `aeo/competitors` already exists — always call `list_record_databases` first and ask to group or reuse.

---

## Additional References

- **[references/domain-archetypes.md](references/domain-archetypes.md):** Starter vs. Scaled patterns for **Feature Campaigns**, **AEO/SEO**, **Pull Requests**, **Customer Support**, **Hiring/Sourcing**, and **Sentry Bugs** — use as background judgment during interviews, never as rigid templates.
- **Sibling skill `paperclip-records`:** Built-in Native Runner tool patterns and schemas for querying, upserting, linking, attaching media, and evolving Record Databases.
