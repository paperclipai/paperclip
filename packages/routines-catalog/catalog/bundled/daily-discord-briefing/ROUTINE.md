---
key: paperclipai/routines/daily-discord-briefing
slug: daily-discord-briefing
order: 5
name: Daily Discord briefing
tagline: Distills the past 24 hours of Discord discussions into key bug reports, feature asks, and unanswered questions.
category: community
icon: message-square
recommendedRole: community
tags:
  - discord
  - community
  - briefing
  - feedback
defaultSchedule:
  frequency: daily
  hour: 6
  minute: 0
defaultPolicies:
  priority: medium
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - discord
optionalConnections: []
recommendedSkills: []
setupFields: []
---

Each morning, read the last 24 hours of activity across monitored Discord channels and distill signal from chatter.

## Highlight only
- **Confirmed bug reports or regressions:** Include reproduction steps, environment details, and message permalinks.
- **Repeated feature requests or onboarding friction:** Group similar requests and note how many distinct members raised them.
- **Unanswered technical questions:** Flag substantive questions from active community members that have not received a maintainer reply.

## Output rules
- Skip casual banter, resolved troubleshooting, and off-topic threads.
- Never post replies directly in Discord during this routine.
- Deliver a tight bulleted briefing with direct Discord permalinks and a 1-2 item recommended follow-up list.
