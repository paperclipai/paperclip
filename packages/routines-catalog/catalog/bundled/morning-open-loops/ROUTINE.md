---
key: paperclipai/routines/morning-open-loops
slug: morning-open-loops
order: 1
name: Morning open-loops briefing
tagline: Scans your inbox, pending approvals, blocked work, and failed routines into a 45-second morning briefing.
category: management
featured: true
icon: sunrise
recommendedRole: general
tags:
  - briefing
  - inbox
  - approvals
  - chief-of-staff
  - daily-ops
defaultSchedule:
  frequency: weekdays
  hour: 7
  minute: 30
defaultPolicies:
  priority: medium
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections: []
optionalConnections: []
recommendedSkills: []
setupFields: []
---

Scan my work across Paperclip and my enabled connected tools each weekday morning, surface only the open loops that actually matter in strict priority order, and deliver the exact same terse briefing to both my chat and this routine task.

## 1. Gather and filter (read-only)
1. **Available connections (with memory overrides):** Check which connections are available to you (for example Slack, Gmail, support tools, or GitHub) and establish which ones to scan for open loops. Always honor user preferences and exclusions saved in memory first (for example, "don't look at my Gmail for this routine" or specific channels/repos to include or skip).
2. **My inbox:** Pull active tasks I participated in and have not archived.
3. **Pending approvals:** Keep only items in `pending` or `revision_requested`.
4. **Active tasks needing me:** Blocked tasks waiting on a human decision, deliverables ready for sign-off, or failed runs where automatic recovery stopped.
5. **Active routines:** Keep only routines whose latest run failed or stalled and needs attention.

## 2. Aggressive noise filtering and aging
Drop all of the following without mentioning them:
- Test/soak traffic, scratch experiments, and archived projects.
- Healthy routines and agents already making progress without me.
- Low-priority backlog items and already-resolved threads.
- **Let old open loops fall off unless important:** Automatically drop stale, non-important loops instead of letting them linger across briefings. Keep older items surfaced only when they are genuinely important — high leverage, active blockers, urgent customer, security, or production risks, or items the user explicitly pinned.

## 3. Output format and delivery (under 45 seconds to read)
- **Group related loops clearly:** Whenever multiple items belong to the same initiative or theme, group them under a clear shared heading or combined packet instead of listing fragmented duplicates.
- **Prioritized list (max 8 items):** One clickable line per item stating what is waiting and what it needs in 12 words or fewer.
- **Never show raw UUIDs in user-facing text:** UUIDs are fine inside Markdown link URLs, but never print raw UUIDs, comment IDs, or internal IDs in visible text (write `[Chat with Mayer](...)`, never `[Chat with Mayer](...) (\`d54186f7-...\`)`).
- **Recommendations (2-4 bullets):** What to handle first, what to defer, and 1-2 items you can execute immediately if I reply "go".
- **Mirror the exact briefing in both Chat and this routine task:** Post the exact same briefing message in this routine task itself as you send to my chat so both surfaces match verbatim.
- **Stay read-only:** Never mutate tasks, approve cards, or send external messages during this routine.
