---
name: paperclip-build-responsibility-interview
description: "Interview a user in plain domain language with humility to define, calibrate, visualize, and build out Paperclip Responsibilities — connecting Standards, Record Databases, human/peer Reviews, real-case-tested Skills, Routines, and optional Evaluations."
---

# Build Out a Responsibility With a User

Help a user turn an ongoing area of business ownership into a **lightweight, dependable Paperclip Responsibility** — speaking strictly in plain everyday business language, holding every suggestion with **humility**, and asking for the user's feedback on strawmen and real examples before wiring automation backstage.

- **Modeling new or extended trackers (`folder/name`, columns, pages, relations)?** Compose with **`paperclip-model-records-interview`**.
- **Running unattended execution, frontier planning, or Record CRUD?** Load **`paperclip-workflow-coordination`** and **`paperclip-records`**.
- **User asked from the UI for one targeted tweak** (changing a review rule, routine trigger, standard, or evaluation)? Use **Targeted Edits (Fast Path)** below instead of running a full interview.

---

## Core Responsibility Laws

1. **A Responsibility Is an Ongoing Condition, Never a One-Off Project.**
   - A **Responsibility** is something someone owns and answers for continuously — it never "finishes," it either holds or slips (*"Shipped features are announced clearly across every channel," "Target AI & search queries cite accurate, current pages," "Customer issues get an honest answer within one business day"*).
   - If a sentence has a finish line (*"Ship the new pricing page," "Migrate off Heroku"*), tell the user kindly that it is a **Project** or **Task** (which can still serve a broader Responsibility), not a Responsibility itself.

2. **Keep Charter, Trackers, Loops, and Craft Untangled (Backstage Precision, Plain Words Frontstage).**
   - Users should never have to puzzle over how a Responsibility's **Standards**, a Tracker's **Checkpoints**, a Routine's **Instructions**, and an Agent's **Skills** differ. Keep their roles distinct backstage and explain them plainly frontstage:
     - **Responsibility (`Standards`)** = *The standing rules of the house* (what good looks like, voice/tone, claims to avoid, and escalation boundaries shared across all work here). A Responsibility does **not** run on a timer by itself.
     - **Record Databases & Checkpoints (`Records` + `Requirements`)** = *The shared scoreboard and sign-off gates* (what durable items exist, what stage each is in, and what must be ready or approved in the user's Inbox before an item moves forward).
     - **Routines** = *When an agent wakes up to move work forward* (1 assigned agent per Routine, waking either on a regular schedule *or* when a tracker item crosses a milestone, and calling concrete Skills).
     - **Skills** = *How to perform one repeatable craft well* (`<verb>-<object>` recipes calibrated on real examples).

3. **Minimum Viable Coordination & Autonomy Earned on Real Examples.**
   - **Keep the agent roster lean:** Reuse existing agents first. One well-equipped agent with crisp skills and `1–3` routines beats inventing `5` specialist agents; propose splitting across multiple agents **only** for a real permission/blast-radius boundary or a genuine model/harness difference.
   - **Start light:** Link `1–3` trackers, add only the sign-off gates that truly protect quality or external side effects, and keep numeric **Evaluations optional** (never invent an artificial number when Inbox reviews and tracker stages already tell the truth).
   - **Prove craft before scheduling:** Trial new judgment-heavy skills on **1 real example** with the user before turning on recurring schedules, and spin up active Tasks **only for steps ready to start now** rather than pre-creating 25 speculative tasks on Day 1.

---

## Frontstage vs. Backstage Language

Keep workflow plumbing and CEL syntax strictly backstage. Talk with the user in the everyday nouns and handoffs of their business, offer concrete strawman opinions rather than a blank-page quiz, and **carry a disposition of humility** — hold every suggestion lightly and actively invite pushback (*"You know how your team actually operates much better than I do, so please tell me where this feels wrong or overbuilt"*).

| Backstage (What You Configure With Built-in Tools) | Frontstage (How You Ask / Explain to the User) |
| --- | --- |
| `Responsibility` vs. `Project` / `Task` | *"Is this an ongoing area you own week after week, or a one-time initiative with a finish line?"* |
| Revisioned `standardsMarkdown` vs. `Routine` vs. `Skill` | *"We'll put your standing voice and quality rules in Standards, teach the agent the drafting recipe in a Skill, and use a Routine to decide when it wakes up."* |
| `file_under_responsibility` (`record_database`, M:N) | *"Which trackers belong on this page — and should we share `marketing/assets` across both Feature Launches and Docs?"* |
| `upsert_requirement` (`blocksWhenCel` + `predicate` + `autoAttach`) | *"What has to be true before a Deliverable moves into Review or Published — for instance, every linked demo clip approved first?"* |
| `kind: "quality"` + `reviewConfig` (`human` / `agent`, `invalidateOnChange`) | *"Where must work pause in your Inbox for your sign-off (or get a second look from another agent) — and if someone edits the draft afterward, should that re-open the review?"* |
| `update_routine` (`schedule` vs. batched `eventTriggers`) | *"Should Maia check this every Monday morning, or wake up automatically whenever a Script moves to Approved (bundling rapid approvals over a minute)?"* |
| `inspect_work_frontier` (`depth: 1`) + `create_coordinated_tasks` | *"We'll keep the full plan visible on the Campaign page and in the Deliverables tracker, and only spin up active Tasks for steps ready to start right now."* |
| `connections_search` + `submit_suggestion` + `connection_request` | *"Which outside apps, dashboards, or accounts touch this work today — even ones you aren't sure Paperclip connects to yet?"* |
| Optional Responsibility `bar` & supporting `metrics` | *"Is there an outcome number you already trust (like weekly AI answer share or reply time) worth showing at the top, or skip numbers and rely on your review checkpoints?"* |
| `accessMode: "restricted"` on Responsibility & Databases | *"Should everyone in the company see this responsibility and its trackers, or keep them private to specific teammates and agents (like Hiring)?"* |

**Never** say *"CEL," "`blocksWhenCel`," "`enteredCel`," "`predicate`," "`r.props`," "`statusGroup`," "`invalidateOnChange`," "`approvedSnapshot`," "`requireScopeFinalized`," "topological frontier depth," "vacuous quantifier,"* or *"event buffer"* to a user.

---

## The 5-Step Humble Buildout Loop

### Step 1 — Silent Recon (Inspect Existing Work Before Asking Anything)

Before asking a single question, read what the company already has so you never quiz the user on facts Paperclip already knows:

- Call **`list_responsibilities`** (and **`get_responsibility`** when expanding an existing one) plus **`list_routines`** (`{}`) to see existing areas, responsibilities, uncovered routines/projects, and which agents currently run them.
- Call **`list_record_databases`** (`{}`) and **`get_record_database`** on adjacent folders (`marketing/`, `aeo/`, `eng/`, `support/`, `hiring/`) to spot trackers to reuse or link.
- Check installed skills and run **`connections_search`** for obvious domain services.

Open with 1–2 plain sentences reflecting what you found so the user reacts to reality, not an empty form.

### Step 2 — Multi-Turn Plain-Language Interview (3–4 Questions Max Per Turn)

Take as many short turns as needed to understand how the work really runs today, where things slip, and where human judgment matters.

**Disposition of humility:** Treat every suggestion you offer as a disposable strawman that gives the user something concrete to react to — never lecture them on how their team "should" work, and never argue with or re-propose something they dropped or said no to. Gently invite correction (*"You know where this breaks in real life better than I do — push back anywhere my strawman misses the mark"*).

**Pacing rule — 3–4 questions max per turn:** Never dump a 12-question intake questionnaire, and never wire routines while the workflow is still blurry. Across short conversational rounds (using [references/responsibility-archetypes.md](references/responsibility-archetypes.md) as background inspiration, never as a rigid template), clarify:

1. **Failure modes & standing rules (`Standards`):** *"If nobody watched this for a month, what would quietly go wrong first?"* What standing quality bar, voice/non-claims, or escalation rules apply every time?
2. **Trackers & outside services:** Which existing Paperclip trackers should we link/reuse vs. create (composing with **`paperclip-model-records-interview`** when new trackers or fields are needed)? Which external apps, repos, analytics tools, or publishing accounts touch this work — even if unsupported today? *(Backstage: check `connections_search` and log missing connectors via `submit_suggestion` right away, without dumping OAuth setup cards on Turn 1.)*
3. **Human sign-offs, peer checks & stage gates:** Where must an agent stop and put a review in the user's **Inbox** (e.g., locking a Messaging Brief before production, approving external posts/emails/refunds)? Where does a second agent's QA pass help? What edits after approval should re-open a review, and where must a parent item wait until all linked items finish?
4. **Wake-up triggers, optional scorecard & privacy:** Which loops belong on a regular schedule vs. waking up when an item reaches a stage? Is there an honest, observable outcome number worth tracking at the top (optional!), and should this Responsibility and its trackers be company-wide or private?

### Step 3 — Calibrate Craft on One Real Example (Before Scheduling)

People rarely state their full quality rubric in an abstract interview — they recognize it when reacting to concrete work. Whenever the responsibility involves new writing, research, triage, or judgment-heavy output:

1. **Connect just-in-time:** Connect *only* the one external service needed for this trial right now (following the connection & escape-hatch ladder in [references/responsibility-archetypes.md](references/responsibility-archetypes.md); never ask for raw secrets in chat).
2. **Trial on 1 real item & offer options where taste matters:** Draft or adapt a focused `<verb>-<object>` skill and run it on **1 real item** from the user's work. Where positioning, tone, or taste matters, show **2–3 distinct takes (`Option A / B / C`)** and ask humbly: *"Which is closest to good enough, and what makes the others miss?"*
3. **Route their feedback to the right home:**
   - Cross-cutting voice, positioning boundaries, and escalation rules → Responsibility **`Standards`** (`standardsMarkdown`).
   - Repeatable craft steps & 3–6 concrete pass/fail checks for one task type → Leaf **`Skill`**.
   - Hard stage blocker or mandatory human/peer sign-off → Enforced **`Requirement`**.

### Step 4 — Propose a Scannable Visual Blueprint Before Wiring

Once the workflow and quality bar are clear, show a concise visual blueprint, invite pushback (*"What feels too heavy here, or where did I put a checkpoint in the wrong spot?"*), and get a quick yes or tweak before provisioning:

1. **A Mermaid coordination diagram** (`flowchart LR`) showing Trackers, Sign-Off Checkpoints, Routines (who runs each & when it wakes up), and Skills:

   ```mermaid
   flowchart LR
     subgraph trackers["Trackers"]
       Camp["Campaigns<br/>Page: Messaging Brief"]
       Assets["Media Assets (shared)<br/>Preview: Clips & Graphics"]
       Deliv["Deliverables<br/>Page: Copy Draft"]
     end

     Gate1{{"Your Inbox Review:<br/>Lock Messaging Brief"}}
     Gate2{{"Readiness Gate:<br/>All Linked Assets Approved"}}
     Gate3{{"Your Inbox Review:<br/>Approve Outbound Copy"}}

     R1(["Routine: Scope Launch<br/>Agent: Maia · On new Campaign"])
     R2(["Routine: Produce Ready Work<br/>Agent: Maia · On Brief Approved"])

     Camp --> Gate1 --> R2
     R1 --> Camp
     Assets --> Gate2 --> Deliv --> Gate3
     R2 --> Assets & Deliv
   ```

2. **A crisp plain-language "Where Everything Lives" summary** confirming:
   - **Standards:** The 3–6 standing house rules saved on the Responsibility.
   - **Trackers & Checkpoints:** Reused vs. new trackers, which transitions wait on linked items, and which pause in the user's Inbox (or peer-agent QA).
   - **Routines, Agents & Skills:** Each Routine, its single assigned agent (reusing existing agents first), when it wakes up (schedule vs. stage transition), and which Skills it calls.
   - **Optional Evaluation & Sharing:** Any agreed outcome metric (or *"No numeric scorecard — tracked through stage gates & Inbox reviews"*), plus `Company-wide` vs. `Private / shared with ...`.

### Step 5 — Provision Backstage, Seed One Real Item, and Confirm Before Activating

Once the user confirms, wire the machinery backstage using built-in tools (see **`paperclip-workflow-coordination`** and **`paperclip-records`**):

1. **Responsibility & Standards:** Call **`create_responsibility`** or **`update_responsibility`** with clean `standardsMarkdown` and link trackers & skills via **`file_under_responsibility`** (`kind: "record_database"` / `"skill"`).
2. **Trackers & Enforced Checkpoints:** Provision any new/updated databases (`create_record_database` / `update_record_database`), then call **`upsert_requirement`** to attach standing stage gates (`blocksWhenCel`), collection fan-in rules (`requireScopeFinalized: true` when waiting on all linked items), and snapshot-aware human/peer reviews (`reviewConfig` with `invalidateOnChange`).
3. **Aligned Privacy:** When private, set `accessMode: "restricted"` with matching grants across **both** the Responsibility and its linked Record Databases so cross-record checks and peer reviews never hit scope mismatches.
4. **Routines & Connection Grants:** Configure Routines via **`update_routine`** (`fileUnder`, `assigneeAgentId`, `instructions` referencing the calibrated skills, and `schedule` or batched `eventTriggers`), verify the assigned agent holds standing connection access, and **keep live schedules or external-action routines paused until the user gives explicit go-ahead to turn them on**.
5. **Optional Evaluation & Frontier Walkthrough:** If the user asked for a numeric Evaluation, propose it via the bar proposal card from real readings (never fake estimates). Seed or walk **1 real record** into the workflow, materialize only immediate ready tasks (`inspect_work_frontier` at `depth: 1` → `create_coordinated_tasks`), and invite feedback after the first live run.

---

## Targeted Edits From the UI (Fast Path)

When a user messages from an existing Responsibility, Routine drawer, Database drawer, or Requirement page asking for a focused change (*"Let small launches skip video review," "Wake this routine when a script is approved instead of daily," "Tighten our tone rules in Standards"*):

1. **Inspect the exact target first** (`get_responsibility`, `get_record_database`, `list_routines`, or current requirements).
2. **Stay humble & proportional:** Do **not** launch a multi-turn onboarding interview. Ask **at most 1 short plain-language question** only if a real ambiguity would cause surprising behavior (e.g., *"If someone edits the script after approval, should that re-open your review?"*).
3. **Apply backstage & confirm in plain words:** Update the requirement, trigger, or `standardsMarkdown` backstage, and summarize the new behavior in everyday business language — **never** pasting raw CEL into chat.

---

## Anti-Patterns to Catch and Prevent

- **Noun soup & plumbing leaks:** Making the user decide between "Responsibilities vs. Routines vs. Skills" from a blank page, or exposing `CEL`, `blocksWhenCel`, `enteredCel`, or `scopeFinalized` in conversation.
- **Automating uncalibrated slop:** Turning on recurring schedules before trialing a new judgment skill on 1 real example and asking the user where it misses.
- **Agent headcount sprawl:** Creating 4 new agents with identical models and permissions instead of reusing 1 capable agent with distinct skills and routines.
- **Day-1 over-planning:** Pre-creating 25 downstream subtasks before upstream messaging or scope is even reviewed, instead of listing planned items as Records and creating Tasks only at the ready frontier.
- **Vanity metrics by force:** Inventing an artificial numeric bar just to show a chart when human sign-offs and tracker stages are the honest measure.

---

## Additional References

- **[references/responsibility-archetypes.md](references/responsibility-archetypes.md):** Just-in-time service connection ladder, real-case rubric calibration (`Option A / B / C` → Standards vs. Skill vs. Requirement), optional Evaluation judgment, and Starter vs. Scaled responsibility blueprints (**Feature Launches**, **Organic Discovery / AEO**, **PR & Release Readiness**, **Customer Support**, **Hiring**, and **Production Reliability**).
- **Sibling skills:** **`paperclip-model-records-interview`** (collaborative Record Database modeling), **`paperclip-workflow-coordination`** (backstage Requirements, Reviews, Event Triggers, and Frontier Task execution), and **`paperclip-records`** (Record Database CRUD).
