# Domain Archetypes (Starter vs. Scaled Inspiration)

Use these six domain sketches as **judgment aids** when interviewing a user — **never** dump them unprompted as rigid templates. Every team thinks about their work slightly differently, and many already have partial trackers in Paperclip.

Always:
1. Check existing databases first (`list_record_databases` + `get_record_database`) and offer to reuse/extend matches.
2. Default toward the **Starter (Minimum Viable)** shape unless the user's workflow already operates the distinct lifecycles of the **Scaled** shape.
3. Keep narrative drafts, briefs, and forensics in the **record's Markdown page body**, and keep active execution in **Paperclip Tasks / Channels** linked back to the records.

---

## 1. Feature Launch Campaigns (`marketing/*`)

**Workflow:** A new product capability ships → lock messaging → plan multi-week narrative waves → produce reusable visual assets and content deliverables → publish across outbound channels and record live URLs.

- **Starter shape (2 databases — small team or single-wave launches):**
  - `marketing/campaigns` — *Fields:* `status` (`Briefing → Active → Completed`), `tier` (`Marquee | Notable | Small`), `launch_date`, `owner`, `source_url`. *Natural key:* `title` (or `slug`). *Page body:* **1-page Messaging Brief** (one-liner, target user, 3 value props, non-claims, demo scenario, CTA).
  - `marketing/deliverables` — *Fields:* `campaign` (relation → `campaigns`), `kind` (`Docs | Blog Post | Tutorial | Thread | Video Post | Changelog`), `status` (`Planned → Drafting → Review → Approved → Published`), `target_date`, `media` (`files` column for clips/graphics), `published_url`. *Page body:* **Editable copy draft** (tweet thread, blog post, tutorial).
- **Scaled shape (5 databases — multi-wave, multi-account GTM engine):**
  - `marketing/campaigns` — Top-level launch container; Messaging Brief in page body.
  - `marketing/waves` — Time-phased beats (`Wave 1: Launch Day`, `Wave 2: Use Cases`, `Wave 3: Deep Dives`) with `campaign` relation, `sequence` (`number`), `angle` (`text`), `window_start` / `window_end` (`date`), `status`.
  - `marketing/assets` — Reusable media library shared across multiple posts (`kind`: `Hero Video | Short Clip | GIF | Graphic | Screenshot`, `file`: `files` column with `cardPreview: "files"`, `dimensions`, `duration_sec`, `source_url`, `status`: `Planned → Capturing → Review → Approved`). *Page body:* shot list and take notes.
  - `marketing/deliverables` — Content units linked to `campaign`, `wave`, and **many-to-many `assets`** (one automatic two-way `relation` — **no `deliverable_assets` join database needed**), plus `category` (`Owned | Distribution`), `kind`, `status`, `target_date`, `draft_ref`, `owner`. *Page body:* editable copy draft.
  - `marketing/publications` — Channel-level posts (`deliverable` relation, `channel`: `X | LinkedIn | YouTube | Discord | Blog | Docs | Newsletter | HN | Reddit`, `account` e.g. `@company` vs. founder handle, `status`: `Draft → Approved → Scheduled → Published → Failed`, `publish_date`, `published_url`).
- **Noun vs. Verb & Governance:**
  - Recording a demo clip, writing a tutorial PR, or preparing social drafts run as **Paperclip Tasks** linked to the Asset or Deliverable (`work` / `output`).
  - Database `instructions` enforce two hard gates: never mark an Asset `Review`/`Approved` with an empty `file` column, and never move a Publication to `Scheduled`/`Published` without human approval.

---

## 2. AEO & SEO Growth Engine (`aeo/*`)

**Workflow:** Track target AI prompts & search keywords, benchmark competitors, maintain authoritative blog/comparison/docs pages, and earn off-site third-party citations — without letting noisy daily tool suggestions pollute trendlines or bypass editorial judgment.

- **Starter shape (2 databases):**
  - `aeo/queries` — *Fields:* `channel` (`AEO | SEO | Both`), `cluster` (`select`), `buying_stage` (`Problem-Aware | Category | Comparison | Docs`), `monthly_volume` (`number`), `status` (`Proposed | Tracked | Cut`), `owner_decision` (`select`). *Natural key:* `title` (normalized query text). *Page body:* AI engine citation notes and SERP observations.
  - `aeo/content` — *Fields:* `queries` (many-to-many relation ↔ `aeo/queries`), `kind` (`Guide | Comparison | Docs | Landing Page`), `status` (`Queued → Drafting → In Review → Live`), `published_url`, `last_audited` (`date`). *Natural key:* `published_url` or `slug`. *Page body:* content brief, target citations, or factual-drift audit notes.
- **Scaled shape (4 databases + task channels):**
  - Add `aeo/competitors` — *Fields:* `domain` (`url`, natural key), `tier` (`Tier 1 Direct | Tier 2 Adjacent | Tier 3 Monitor | Excluded`), `tracked_in_ai` (`boolean`). *Page body:* positioning summary, strengths, and honest comparison notes. Linked ↔ `aeo/queries` and `aeo/content` (1:1 comparison pages).
  - Add `aeo/backlinks` (Off-site citation targets) — *Fields:* `url` (`url`, natural key), `domain` (`text`), `dr` (`number`), `tier` (`Cited Article | Directory | Community | Link Magnet`), `brand_status` (`Missing | Outdated | Listed`), `outreach_status` (`Queued → Drafted → Approved → Sent → Live`), `competitors_citing` (relation ↔ `aeo/competitors`). *Page body:* tailored outreach draft or directory blurb.
- **Noun vs. Verb & Governance:**
  - Daily harvesters from Gauge/Ahrefs/GSC upsert candidates idempotently and spin up execution Tasks in `#aeo/briefs` or `#aeo/fixes` linked to `aeo/content` (`work`), rather than creating a new database for every daily run.
  - Database `instructions` protect `owner_decision` (agents never overwrite a human `Keep`/`Cut` call) and gate external outreach/new buyer guides on human approval.

---

## 3. Pull Requests (`eng/pull-requests`)

**Workflow:** Keep a live, filterable tracker of open and recently merged pull requests across repositories — bridging/graduating earlier `#prs/*` task channels into structured records while keeping code writing, CI fixing, and adversarial review in Tasks.

- **Starter shape (1 database):**
  - `eng/pull-requests` — *Fields:* `status` (`Draft → Open → Changes Requested → Approved → Merged → Closed`), `repo` (`select` or `text`), `pr_number` (`number=integer`), `author` (`text` or `agent`), `ci_status` (`Pending | Passing | Failing`), `url` (`url`).
  - *Identity:* `externalRef` (`github:pull_request:<owner>/<repo>#<number>@<https://github.com/...>`) so webhook/gardening agents upsert cleanly on every push or review round.
  - *Page body:* concise PR summary, risk notes, and latest review verdict.
- **Noun vs. Verb:**
  - The PR itself is the **Record** (`eng/pull-requests`). The coding task that opened it links with `relationship: "output"`, and pr-gardening / merge-review runs link with `relationship: "work"`.

---

## 4. Customer Support Requests (`support/*`)

**Workflow:** Track customer issues, feature blockers, and refund/account escalations with clear SLA visibility, while Specialist/QA agents work the ticket via Paperclip Tasks.

- **Starter shape (1 database) vs. Scaled (2 databases):**
  - **Starter:** `support/requests` — *Fields:* `status` (`New → Investigating → Waiting on Customer → Escalated → Resolved`), `severity` (`Urgent | High | Normal | Low`), `channel` (`Email | Discord | Slack | In-App`), `customer_email` or `account_name`, `owner` (`user` or `agent`). *Identity:* `externalRef` (helpdesk/Discord thread ID) or `recordKey`. *Page body:* problem summary, reproduction notes, and drafted resolution.
  - **Scaled:** Add `support/accounts` (`domain` natural key, `plan_tier`, `health`, linked ↔ `support/requests` and optionally ↔ `eng/sentry-issues` when multiple customers hit one bug).
- **Privacy & Verb Link:**
  - Ask whether `support/requests` contains customer PII — if so, set `accessMode: "restricted"` and grant only support staff and triage agents.
  - Active handling (`#support/tickets` single-thread relay + human approval gates for refunds/erasures) runs as a linked Paperclip Task (`origin` / `work`).

---

## 5. Hiring & Candidate Sourcing (`hiring/*`)

**Workflow:** Track open roles and sourced/inbound candidates across evaluation stages without leaking resumes, compensation notes, or interview feedback company-wide.

- **Recommended shape (2 databases, private by default):**
  - `hiring/roles` — *Fields:* `status` (`Drafting → Sourcing → Interviewing → Filled → Paused`), `department` (`select`), `hiring_manager` (`user`). *Page body:* role scorecard, must-haves, and outreach pitch.
  - `hiring/candidates` (**`restricted` access mode by default**) — *Fields:* `role` (relation → `hiring/roles`), `stage` (`Sourced → Reached Out → Intro Call → Work Trial → Offer → Hired / Passed`), `profile_url` (`url`, natural key — LinkedIn/GitHub), `email` (`email`), `materials` (`files` column for resume/work samples), `owner` (`user`). *Page body:* sourcing rationale, work-sample notes, and structured interview takeaways.
- **Noun vs. Verb:**
  - Sourcing sweeps and outreach drafting run as Tasks linked to `hiring/roles` / `hiring/candidates`, with human approval before any outbound candidate message is sent.

---

## 6. Sentry Bug & Reliability Triage (`eng/sentry-issues`)

**Workflow:** Hourly/daily triage routines inspect production error groups, investigate root causes, open fix PRs, and verify post-deploy resolution without opening duplicate tasks every hour.

- **Recommended shape (1 database — 1 row per error group, NEVER 1 row per event):**
  - `eng/sentry-issues` — *Fields:* `status` (`Untriaged → Investigating → PR Open → Deployed Verifying → Resolved → Ignored`), `severity` (`P0 | P1 | P2 | P3`), `service` (`select`), `events_24h` (`number=integer`), `last_seen` (`date=datetime`), `sentry_url` (`url`), `fix_pr` (optional relation → `eng/pull-requests` if `eng/pull-requests` exists, otherwise `pr_url`).
  - *Identity:* `externalRef` (`sentry:issue:<sentry-issue-id>@<https://...>`). Every hourly sweep upserts `events_24h` and `last_seen` on the existing row and skips spawning a new fix Task if `status` is already `Investigating` or `PR Open`.
  - *Page body:* stacktrace digest, blameless root-cause notes, reproduction test pointer, and post-deploy verification window.
  - *Task link:* Link the active Paperclip fix Task with `relationship: "work"`.
