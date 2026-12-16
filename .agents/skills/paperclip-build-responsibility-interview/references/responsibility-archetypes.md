# Responsibility Archetypes, Rubric Calibration & Service Connections

Use these patterns and domain sketches as **background judgment aids** while interviewing a user — **never** dump them unprompted as rigid templates. Every team runs its handoffs slightly differently, and many already have partial trackers, routines, or skills in Paperclip.

---

## Part 1 — Practical Calibration & Connection Playbook

### 1. Calibrating "Good Enough" on One Real Example

Owners rarely state their complete quality bar in the abstract; they spot what is wrong immediately when looking at a real draft or triage decision.

1. **Pick 1 real item** from their current backlog or recent work (a real shipped feature, a real target search query, a real customer ticket, a real Sentry issue).
2. **Offer 2–3 distinct takes (`Option A / B / C`)** whenever voice, positioning, or judgment could go multiple ways, and ask with humility:
   - *"Which of these is closest to something you'd actually ship, and what makes the others miss?"*
   - *"What did I miss that someone on your team would immediately catch?"*
3. **Route every correction to the single right home** (avoiding duplicate instructions):
   - **Responsibility `Standards` (`standardsMarkdown`):** Rules that hold across *every* routine and deliverable in this responsibility (brand voice, banned claims, audience assumptions, escalation thresholds, privacy rules).
   - **Leaf `Skill` (`<verb>-<object>`):** Step-by-step craft procedure, domain traps, deterministic helper checks, and 3–6 pass/fail rubric items with bad vs. good examples for *one* specific verb + object.
   - **Enforced `Requirement` (`upsert_requirement`):** Mechanical stage preconditions (`blocksWhenCel` + `predicate`) or mandatory human/peer sign-offs (`kind: "quality"` + `reviewConfig`) that must physically prevent an item from advancing early.

### 2. Connecting External Services Just-in-Time (Without Setup Fatigue)

Never hit a user with five OAuth or API-key setup cards in Round 1 before agreeing on the workflow — and never wait until live scheduling to discover an agent has no access:

1. **During the interview (Step 2):** Ask which outside apps/accounts touch the work — including services Paperclip may not natively support yet. Backstage, run **`connections_search`** for each service and immediately log unsupported ones via **`submit_suggestion`** (naming the service, the workflow step, and the exact read/write actions needed).
2. **During the 1-item trial (Step 3) & before activating routines (Step 5):** Connect just the service needed right now, walking down the **Connection Ladder** cleanly (never ask for raw credentials in chat):
   - **Tier 1 — Native Paperclip Connection (preferred):** `connections_search` → `connection_request` (or request missing `toolNames` on an existing saved connection for the routine's assigned agent), then verify one real read call.
   - **Tier 2 — Remote MCP or Direct REST API + Paperclip Secrets:** Guide the user to store any API key in Paperclip's secret manager (never in chat) and wrap deterministic fetches/checks cleanly.
   - **Tier 3 — Browser Escape Hatch:** When a dashboard or publishing surface lacks an API, read or stage drafts via browser automation, pausing for human login or final submit.
   - **Tier 4 — Human-Assisted Export / Copy-Paste Pack:** When 2FA hardware gates or anti-bot walls block automation, accept a quick export/paste or produce a ready-to-post pack so the rest of the responsibility still runs smoothly.

### 3. When to Propose an Optional Numeric Evaluation (and When to Skip It)

Evaluations on a Responsibility are **optional**. Propose one only when it passes all four tests:

- **Observable from a trusted system or simple count** (never a guessed feeling).
- **About the real business outcome**, not *"the routine ran."*
- **Moves over time** with the work under this responsibility (so a trend line or weekly bar is meaningful).
- **Lean:** 1 primary headline metric (`volume`, `percentage`, `yes_no`, or `range` + 1-sentence `standard`) and **at most 2 supporting metrics** (such as a leading driver or a stall-age early warning).

If the honest measure of quality is *"every launch brief and outbound post gets your sign-off and ships on time,"* **skip numeric evaluations** rather than inventing a vanity counter.

---

## Part 2 — Six Responsibility Archetypes (Starter vs. Scaled)

### 1. Feature Launches (`Marketing / GTM`)

- **Responsibility sentence:** *"Every shipped feature has clear positioning and coordinated, reviewed announcements across our channels."*
- **Standards (`standardsMarkdown`):** Lead with what shipped and the concrete user problem in sentence 1; zero unshipped roadmap promises; match product UI terminology; founder vs. company account voice rules.
- **Starter Trackers:** `marketing/campaigns` (Messaging Brief in page body) + `marketing/deliverables` (copy draft in page body, `media` files column). **Scaled:** add shared `marketing/assets`, `marketing/waves`, and `marketing/publications`.
- **Checkpoints (`Requirements`):**
  1. **Human Inbox Review** on `marketing/campaigns`: *Messaging brief approved* — blocks moving Campaign into `Production` / `Active`; re-opens (`invalidateOnChange`) if the Markdown `body` or `tier` changes.
  2. **Collection Readiness Gate** on `marketing/deliverables` (when using `marketing/assets`): *All linked media assets approved* (`requireScopeFinalized: true`) — blocks moving Deliverable into `Review` or `Published`.
  3. **Human Inbox Review** on `marketing/deliverables` (or `publications`): *Outbound copy approved* — blocks `Scheduled` / `Published`; re-opens if `body` changes.
- **Routines & Skills (1 GTM agent reused across loops):**
  - *Scope New Launch* (event-triggered when a `marketing/campaigns` record is created, or invoked from chat) → drafts the Messaging Brief using `draft-messaging-brief`, plans starter Deliverable records in `Planned` status, and requests human Inbox review on the brief (creating **zero** downstream production tasks until the brief is approved).
  - *Produce Ready Launch Work* (event-triggered when Campaign brief review reaches `approved`, batched 60s) → calls `inspect_work_frontier` (`depth: 1`) and `create_coordinated_tasks` for ready demo clips and copy drafts.
- **Evaluation:** Usually **none** at start (checkpoints + launch tracker stages are the honest measure), or optional *% of notable/marquee launches announced within 5 days of merge*.

---

### 2. Organic Discovery — AEO & SEO (`Growth`)

- **Responsibility sentence:** *"High-intent AI prompts and search queries consistently cite accurate, up-to-date pages from us."*
- **Standards (`standardsMarkdown`):** Honest feature comparisons (never claim unsupported integrations); cite verifiable docs/benchmarks; never overwrite a human `Keep` / `Cut` query call.
- **Starter Trackers:** `aeo/queries` + `aeo/content`. **Scaled:** add `aeo/competitors` and `aeo/backlinks`.
- **Checkpoints (`Requirements`):**
  1. **State Gate** on `aeo/content`: *Target query approved (`owner_decision == 'keep'`)* — prevents drafting full articles for unvetted tool noise.
  2. **Peer-Agent Fact Check** (`reviewerKind: "agent"`, `disallowSelfReview: true`) or **Human Editorial Review** on `aeo/content` before `Live` — re-opens if the draft `body` changes.
- **Routines & Skills:**
  - *Weekly Visibility & Drift Sweep* (scheduled weekly) → reads AI answer share / search rankings, upserts `aeo/queries`, flags outdated `aeo/content` pages, and records the weekly Evaluation reading.
  - *Draft & Refresh Approved Pages* (event-triggered when `aeo/queries` enters `Tracked` or `aeo/content` enters `Queued`, batched 120s) → materializes depth-1 drafting tasks using calibrated `draft-comparison-page` / `refresh-docs-guide` skills.
- **Evaluation (strong fit):** Primary `percentage` metric — *Weekly AI answer share across tracked prompts* (trend line against target), plus 1 supporting metric (*Tracked pages >90 days without factual audit*, `at_most`).

---

### 3. Pull Request & Release Readiness (`Engineering`)

- **Responsibility sentence:** *"Open pull requests stay conflict-free, green on CI, adversarially reviewed, and ready for human merge decisions."*
- **Standards (`standardsMarkdown`):** No silent test deletions, preserve failure history in verification notes, keep deployment policy out of core application code, never auto-merge without explicit human authorization.
- **Trackers:** `eng/pull-requests` (deduplicated via `externalRef` `github:pull_request:<owner>/<repo>#<num>`).
- **Checkpoints (`Requirements`):**
  1. **State Gate:** *CI passing & branch conflict-free* before `Ready for Merge`.
  2. **Peer-Agent Review** (`reviewerKind: "agent"`, `disallowSelfReview: true`): *Independent code & security review passed* — invalidated whenever `head_sha` column updates.
  3. **Human Inbox Review** (when human merge sign-off is used): *Maintainer merge approval*.
- **Routines & Skills:**
  - *PR Gardening Sweep* (scheduled every few hours or webhook/event-driven) → syncs `eng/pull-requests`, inspects depth-1 frontier, and spins up deduplicated repair tasks (`prepare-paperclip-pr`) only for PRs without an active repair task.
- **Evaluation (optional):** *Open PRs stuck >48h on failing CI or unresolved review* (`volume`, `at_most`).

---

### 4. Customer Support (`Support / Success`)

- **Responsibility sentence:** *"Every customer question or blocker gets an accurate, empathetic response within one business day."*
- **Standards (`standardsMarkdown`):** Reproduce or verify before guessing; never promise unscheduled features; refunds, billing credits, and data erasures always pause for human approval; protect customer PII.
- **Trackers:** `support/requests` (**set `accessMode: "restricted"` on both the Responsibility and `support/requests`** whenever customer emails or account details are stored); **Scaled:** add `support/accounts` and link to `eng/sentry-issues`.
- **Checkpoints (`Requirements`):**
  1. **Human Inbox Review** on `support/requests`: *Refund, account change, or escalation reply approved* (attached automatically when `category in ['billing', 'privacy', 'escalation']`) — blocks moving to `Sent` / `Resolved`.
- **Routines & Skills:**
  - *Inbound Triage & Draft Reply* (scheduled or event-triggered on new `support/requests`) → classifies issue, checks docs/logs, drafts response in the record page body, and requests human Inbox review for governed categories.
- **Evaluation (strong fit):** Primary `percentage` metric — *Requests answered within 1 business day* (`at_least 95%`), plus supporting *Open urgent escalations* (`number`, `at_most 0`).

---

### 5. Hiring & Candidate Sourcing (`People / Recruiting`)

- **Responsibility sentence:** *"Active roles have a steady pipeline of vetted candidates and timely, respectful follow-up at every stage."*
- **Privacy default:** Always recommend **`Private / Restricted` (`accessMode: "restricted"`)** on **both** the Responsibility and `hiring/roles` + `hiring/candidates` so resumes, compensation notes, and interview feedback stay private to hiring managers and recruiting agents.
- **Checkpoints (`Requirements`):**
  1. **Human Inbox Review** on `hiring/roles`: *Role scorecard & outreach pitch approved* before sourcing starts.
  2. **Human Inbox Review** on `hiring/candidates`: *Outbound outreach or offer message approved* before any external candidate email/DM is sent (`invalidateOnChange: { "body": true }`).
- **Routines & Skills:**
  - *Weekly Sourcing Batch* (scheduled weekly per active role) → upserts sourced profiles by LinkedIn/GitHub URL natural key, drafts tailored outreach in the candidate page body, and batches Inbox review requests.

---

### 6. Production Reliability & Bug Triage (`Engineering`)

- **Responsibility sentence:** *"Recurring production errors are triaged to root cause, fixed with regression tests, and verified after deploy."*
- **Standards (`standardsMarkdown`):** 1 record per deduplicated error group (never 1 per raw event); prove red-green regression test before opening a PR; only mark `Resolved` after post-deploy error rate confirms zero recurrence.
- **Trackers:** `eng/sentry-issues` (`externalRef` `sentry:issue:<id>`), optionally linked to `eng/pull-requests`.
- **Checkpoints (`Requirements`):**
  1. **Existence / State Gate:** *Fix PR green & reviewed* before `Deployed Verifying`.
  2. **Temporal + State Gate:** *24h post-deploy window with zero new events* (`kind: "temporal"` + `state`) before `Resolved`.
- **Routines & Skills:**
  - *Hourly Error Discovery & Triage* (scheduled hourly) → upserts error counts idempotently and uses `create_coordinated_tasks` fulfillment deduplication so an already-investigating issue never spawns duplicate fix tasks.
