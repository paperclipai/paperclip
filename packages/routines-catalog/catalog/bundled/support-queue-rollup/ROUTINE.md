---
key: paperclipai/routines/support-queue-rollup
slug: support-queue-rollup
order: 6
name: Support queue priority rollup
tagline: Surfaces urgent customer requests, security holds, and design-partner threads waiting on review.
category: support
icon: life-buoy
recommendedRole: support
tags:
  - support
  - plain
  - triage
  - customers
defaultSchedule:
  frequency: weekdays
  hour: 9
  minute: 0
defaultPolicies:
  priority: high
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - plain
optionalConnections: []
recommendedSkills: []
setupFields: []
---

Each weekday morning, review open Plain support threads awaiting triage or human sign-off.

## Triage and escalation rules
1. Surface only high-priority incidents, design-partner threads, billing or privacy inquiries, and security-sensitive requests.
2. Group surviving threads by urgency and include customer name, wait time, and direct Plain link.
3. Draft a concise internal note with context and a suggested response for each surviving thread.
4. **Human-in-the-loop boundary:** Never auto-send external customer replies during this routine.
5. Send a single grouped summary to chat with direct links; if the queue has no urgent threads, log a brief all-clear note and exit quietly.
