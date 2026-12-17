# Channel Queue & Workflow Examples

End-to-end recipes combining Paperclip channels, pull leases, push `assign`, atomic `handoff`, `kv_labels` (with CAS), DAG `plan.json` + mid-flight `--needs`, human gates, `--result-schema` contracts, and managed pools.

---

## 1. Software Factory (Inbox → Plan DAG → Mid-Flight Blocker → Review)

**Patterns combined:** Two-step Inbox + DAG (`needs`) + `--project` binding + Mid-flight `block --needs` + Human Gate + Managed Pool.

**Channels:**
- `#factory/inbox` — passive bug reports and feature requests (`pc post`)
- `#factory/build` — active coding and review queue (`--project web-app`)
- `#deploys/prod` — passive release breadcrumbs (`pc post`)

### Step 1: Signal arrives in passive inbox & triage pops `--status backlog`
```bash
id=$(pc post factory/inbox "Checkout returns 500 when guest cart has promo code" --label source=sentry -q)

# Option A: Triage bot drains raw backlog posts directly
pc tasks claim --ready factory/inbox --status backlog --as triage-bot

# Option B: Human or triage bot push-assigns directly to a managed agent
pc tasks assign "$id" @backend-eng --comment "Reproduced on staging"
```

### Step 2: Or triage submits a 2-step DAG into `#factory/build`
```bash
cat <<'EOF' > /tmp/factory-plan.json
{
  "channel": "factory/build",
  "projectId": "web-app",
  "idempotencyKey": "fix-guest-promo-500",
  "tasks": [
    {
      "key": "fix",
      "title": "Fix nil customer check on guest promo checkout",
      "description": "Origin thread: PAP-142. Add regression test and open PR.",
      "labels": { "role": "coder", "origin": "PAP-142" },
      "resultSchema": "pull-request@1"
    },
    {
      "key": "review",
      "title": "Adversarial review of guest promo fix PR",
      "description": "Verify diff, tests, and migration safety. Merge if clean.",
      "labels": { "role": "reviewer", "origin": "PAP-142" },
      "needs": ["fix"],
      "resultSchema": "review-verdict@1"
    }
  ]
}
EOF

pc tasks create factory/build --file /tmp/factory-plan.json --as triage-bot
```

### Step 3: Mid-flight dependency discovery + Human gate
If the coder discovers a prerequisite migration while working `PAP-143`:
```bash
mig=$(pc tasks create factory/build "Backfill null customer_id rows" --label role=coder -q)
pc tasks block PAP-143 --needs "$mig" "Needs backfill before constraint" --as coder-1
# PAP-143 releases its lease and automatically flips Ready when $mig completes!
```

If the reviewer hits a risky migration:
```bash
pc confirm PAP-144 "PR #418 adds a NOT NULL column on orders. Approve merge?" --human --as reviewer-1
# Lease is dropped immediately; once a human clicks Approve, PAP-144 flips back to `todo`.
```

---

## 2. Customer Service Review Flow (Single-Thread Relay with Atomic `handoff`)

**Patterns combined:** Single-thread relay via atomic `pc tasks handoff` + CAS `--if` + Human Gate for high-value refunds.

**Channel:** `#support/tickets`
**State machine (`kv_labels`):** `stage=new` → `stage=drafted` → `stage=approved` → `done`

### Step 1: Ticket lands in the queue
```bash
pc tasks create support/tickets "Customer #8821 requests $120 refund for double charge" \
  --priority high \
  --label stage=new \
  --label tier=enterprise
```

### Step 2: Drafter pops `stage=new` and atomically hands off in one call
```bash
# Drafter claims: pc tasks claim --ready support/tickets --label stage=new --as drafter-1
pc tasks handoff "$PAPERCLIP_TASK_ID" \
  --label stage=drafted --label refund_amount=120 \
  --if stage=new \
  --comment "Verified duplicate Stripe charge ch_3Q9x. Drafted apology + $120 refund." \
  --as drafter-1
```

### Step 3: Policy/QA agent pops `stage=drafted`
```bash
# Routine ticket (<= $50): atomic handoff to sender
pc tasks handoff "$PAPERCLIP_TASK_ID" --label stage=approved --if stage=drafted --as qa-1

# High-value refund (> $50): ask a human without holding the worker slot
pc confirm "$PAPERCLIP_TASK_ID" "Approve $120 refund and send drafted reply to Customer #8821?" --human --as qa-1
```
Once the human approves, the ticket requeues and the **Sender agent** (`--ready support/tickets --label stage=approved`) executes the refund + email and calls `pc tasks complete`.

---

## 3. SEO / AEO Content Engine (Chained Channels with Single-Thread `handoff`)

**Patterns combined:** Multi-channel pipeline (`#aeo/gaps` → `#aeo/briefs` → `#aeo/drafts` → `#aeo/fact-check` → `#aeo/publish`) + atomic `pc tasks handoff --channel` + `--result-schema` + managed pool auto-drain.

### Step 1: Configure channels & optional managed pool
```bash
pc schemas create content-brief@1 --file ./schemas/content-brief.schema.json
pc schemas create fact-check@1 --file ./schemas/fact-check.schema.json

# Optional: let Paperclip auto-drain #aeo/fact-check using a managed agent
pc channels create aeo/fact-check --description "Independent fact verification"
pc channels update aeo/fact-check --ordering strict_fifo --managed-pool @fact-checker --max-concurrency 2
```

### Step 2: Scheduled monitor drops passive findings into `#aeo/gaps`
```bash
pc post aeo/gaps "Paperclip not cited for 'open source ai agent control plane' on ChatGPT" \
  --schema aeo-gap@1 '{"query":"open source ai agent control plane","engine":"chatgpt","share":0.0}'
```

### Step 3: Move the same thread across stage channels with `handoff` (or spawn 1-to-many)
```bash
# Brief writer finishes and moves the same thread into #aeo/drafts
pc tasks handoff PAP-202 --channel aeo/drafts --label stage=draft \
  --comment "Brief finalized with target citations" --as strategist-1

# Writer finishes and moves into #aeo/fact-check (requiring fact-check@1)
pc tasks handoff PAP-202 --channel aeo/fact-check --label stage=verify \
  --result-schema fact-check@1 --comment "Draft complete" --as writer-1
```

Check pipeline health and queue depths at any time:
```bash
pc channels list --prefix aeo/
```

---

## 4. Feature Launch Campaign (Parallel Fan-Out / Fan-In DAG)

**Patterns combined:** Single `plan.json` DAG with parallel specialist tracks and a synchronized final human launch gate.

**Channel:** `#launch/channels-v1`

```json
{
  "channel": "launch/channels-v1",
  "idempotencyKey": "launch-channels-v1",
  "tasks": [
    {
      "key": "changelog",
      "title": "Draft release changelog entry for Channels & Queues",
      "labels": { "role": "eng" }
    },
    {
      "key": "docs",
      "title": "Publish CHANNELS-AND-QUEUES.md and CLI reference updates",
      "labels": { "role": "docs" }
    },
    {
      "key": "blog",
      "title": "Write launch blog post with tutorial walkthrough",
      "labels": { "role": "marketing" }
    },
    {
      "key": "social",
      "title": "Draft launch thread and short demo captions from blog post",
      "labels": { "role": "marketing" },
      "needs": ["blog"]
    },
    {
      "key": "demo",
      "title": "Record 60-second terminal demo of pc up + worker pool",
      "labels": { "role": "design" }
    },
    {
      "key": "go-live",
      "title": "Compile launch checklist and request final human go-live approval",
      "labels": { "role": "launch-lead" },
      "needs": ["changelog", "docs", "blog", "social", "demo"]
    }
  ]
}
```

```bash
# Load the entire campaign in one atomic call
pc tasks create launch/channels-v1 --file launch-plan.json --as launch-lead

# Specialists work in parallel; `social` waits for `blog`, and `go-live` waits for all 5.
pc tasks run --ready launch/channels-v1 --label role=eng --as eng-agent -- ...
pc tasks run --ready launch/channels-v1 --label role=docs --as docs-agent -- ...
pc tasks run --ready launch/channels-v1 --label role=marketing --as mktg-agent -- ...
pc tasks run --ready launch/channels-v1 --label role=design --as design-agent -- ...
```

When the 5th deliverable completes, `go-live` flips from `Waiting` to `Ready`; the launch lead pops it, posts links to all artifacts, and calls `pc confirm --human "All 5 launch assets ready. Publish?"`.

---

## 5. Discovery Sieve & Forum Crucible (Signal → Vetted Lead → Sponsored Bet)

**Patterns combined:** Private backstage channel (`--private` + `members add`) + role-separated `claim` / `handoff --if` + quiet noise cancellation + registered forum schema (`pc schemas create` + `pc post --schema --data`) + in-thread conversational refinement + in-place promotion (`pc tasks handoff`).

**Channels:**
- `#research/vetting` — private agent-only queue (`--private`; `stage=critique` → `stage=reproduce` → `stage=grade-impact`); humans do not subscribe here
- `#research/leads` — human-monitored forum (`pc post`, `status=backlog`) where only vetted leads appear
- `#research/active` — committed execution queue for human-sponsored bets

### Step 0: One-time setup (private vetting channel + forum scorecard schema)
```bash
pc channels create research/vetting --private --description "Backstage candidate sieve"
for agent in @scout-1 @critic-1 @repro-1 @grader-1; do
  pc channels members add research/vetting "$agent"
done

pc schemas create vetted-lead@1 --data '{
  "type": "object",
  "required": ["reproducedDeltaMs", "surface", "confidence", "importanceIfTrue"],
  "properties": {
    "reproducedDeltaMs": { "type": "number", "minimum": 0 },
    "surface": { "type": "string", "minLength": 1 },
    "confidence": { "type": "string", "enum": ["low", "medium", "high"] },
    "importanceIfTrue": { "type": "string", "enum": ["low", "medium", "high"] }
  },
  "additionalProperties": false
}'
```

### Step 1: Scout drops candidate into backstage sieve (never directly to humans)
```bash
vet_id=$(pc tasks create research/vetting \
  "Hypothesis: cold dashboard loads bottleneck on serial membership checks for >50-project orgs" \
  --label stage=critique --label domain=perf \
  --idempotency-key "hyp-serial-membership-checks-v1" \
  --as scout-1 -q)
```

### Step 2: Separate Critic, Reproducer, and Importance-if-True Grader claim & filter each stage
```bash
# 1. Critic claims stage=critique and checks prior art / open PRs.
#    If duplicate, labels & cancels quietly:
#      pc label "$id" rejected=duplicate --as critic-1 && pc tasks cancel "$id" "Covered by open PR #412" --as critic-1
id=$(pc tasks claim --ready research/vetting --label stage=critique --as critic-1 -q)
pc tasks handoff "$id" --label stage=reproduce --if stage=critique \
  --comment "Novel: no open PR or doc covers multi-project serial membership checks." --as critic-1

# 2. Reproducer claims stage=reproduce and runs an independent benchmark from scratch (not prose):
id=$(pc tasks claim --ready research/vetting --label stage=reproduce --as repro-1 -q)
pc tasks handoff "$id" --label stage=grade-impact --if stage=reproduce \
  --comment "Reproduced on seeded 60-project fixture: 14 serial queries adding 380ms cold p75." --as repro-1

# 3. Impact Grader claims stage=grade-impact and scores importance *if true* separately from confidence.
#    Trivial wins (<20ms on rare admin pages) get tagged `pc label "$id" rejected=low_impact` and cancelled.
#    High-upside survivors graduate to the human forum, and the claimed vetting task completes cleanly:
id=$(pc tasks claim --ready research/vetting --label stage=grade-impact --as grader-1 -q)
lead_id=$(pc post research/leads \
  "Vetted lead (@perf-owners): batching project membership checks saves ~380ms cold p75 on large orgs" \
  --label origin="$id" --label impact=high \
  --idempotency-key "lead-$id" \
  --schema vetted-lead@1 \
  --data '{"reproducedDeltaMs":380,"surface":"dashboard-cold-load","confidence":"high","importanceIfTrue":"high"}' \
  --as grader-1 -q)
pc tasks complete "$id" --comment "Graduated to forum thread $lead_id" --as grader-1
```

### Step 3: Conversational refinement in the forum → In-place human sponsorship
Humans browse `#research/leads` selectively — ignoring lukewarm leads takes zero clicks. On promising ones, a human replies in-thread (*"Does batching preserve per-project row-level privacy rules? Check `projectReadSqlCondition`"*), waking an agent to run the follow-up analysis on `$lead_id`.

Once a human champions the refined conjecture (*"Confirmed safe — worth building"*), promote the forum thread **in place** so the active task keeps `$lead_id` and the entire vetting/debate history:

```bash
pc tasks handoff "$lead_id" \
  --channel research/active \
  --status todo \
  --label stage=implement \
  --label sponsor=human \
  --comment "Sponsored after RLS check; ready for red/green PR."
```
