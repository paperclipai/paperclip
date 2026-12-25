---
key: paperclipai/routines/weekly-docs-drift-audit
slug: weekly-docs-drift-audit
order: 7
name: Weekly docs drift audit
tagline: Audits README and product docs against the week's merged PRs and opens a minimal cleanup PR.
category: engineering
icon: file-text
recommendedRole: engineer
tags:
  - docs
  - github
  - maintenance
  - drift
  - engineering
defaultSchedule:
  frequency: weekly
  dayOfWeek: monday
  hour: 9
  minute: 0
defaultPolicies:
  priority: low
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - github
optionalConnections: []
recommendedSkills:
  - paperclipai/bundled/docs/doc-maintenance
setupFields: []
---

Every Monday morning, compare README, CLI/API references, and product docs against pull requests merged in the past 7 days.

## Audit rules
1. Review merged PRs from the last 7 days for changes to commands, flags, environment variables, configuration schemas, routes, or documented product behavior.
2. Flag only concrete command, behavior, or configuration drift — never rewrite prose for style or reorganize healthy docs.
3. If concrete drift is found:
   - Make minimal, accurate edits directly in the affected docs.
   - Open a small, clean pull request citing the merged PR numbers that introduced each change.
4. If docs are already accurate, record a brief verification note and finish without opening a PR.
