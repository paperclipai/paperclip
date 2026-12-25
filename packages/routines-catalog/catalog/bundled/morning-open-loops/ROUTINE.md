---
key: paperclipai/routines/morning-open-loops
slug: morning-open-loops
order: 1
name: Morning open-loops briefing
tagline: Scans your inbox, pending approvals, blocked work, and failed routines into a 45-second morning briefing.
category: chief-of-staff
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

Scan my work across Paperclip each weekday morning, surface only the open loops that actually matter in strict priority order, and send a terse briefing with clickable links and 2-4 concrete recommendations.

## 1. Gather and filter (read-only)
1. **My inbox:** Pull active tasks I participated in and have not archived.
2. **Pending approvals:** Keep only items in `pending` or `revision_requested`.
3. **Active tasks needing me:** Blocked tasks waiting on a human decision, deliverables ready for sign-off, or failed runs where automatic recovery stopped.
4. **Active routines:** Keep only routines whose latest run failed or stalled and needs attention.

## 2. Aggressive noise filtering
Drop all of the following without mentioning them:
- Test/soak traffic, scratch experiments, and archived projects.
- Healthy routines and agents already making progress without me.
- Low-priority backlog items and already-resolved threads.

## 3. Output format (under 45 seconds to read)
- **Prioritized list (max 8 items):** One clickable line per item stating what is waiting and what it needs in 12 words or fewer.
- **Recommendations (2-4 bullets):** What to handle first, what to defer, and 1-2 items you can execute immediately if I reply "go".
- **Stay read-only:** Never mutate tasks, approve cards, or send external messages during this routine.
