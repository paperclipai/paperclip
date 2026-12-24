---
key: paperclipai/routines/sentry-triage-repair
slug: sentry-triage-repair
order: 4
name: Sentry triage and repair
tagline: Groups new Sentry error spikes, filters noise, traces root causes in code, and drafts fixes.
category: quality-ops
icon: bug
recommendedRole: qa
tags:
  - sentry
  - errors
  - triage
  - reliability
  - quality-ops
defaultSchedule:
  frequency: hourly
  intervalHours: 6
  minute: 0
defaultPolicies:
  priority: high
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - sentry
  - github
optionalConnections: []
recommendedSkills: []
setupFields:
  - key: sentry_project
    label: Sentry project slug
    type: text
    placeholder: "e.g. paperclip-server"
    hint: "Limits triage to errors from this Sentry project."
    autoFillFrom: sentry.project
    required: true
---

Every 6 hours, inspect new or regressing unresolved Sentry issues in `{{sentry_project}}`.

## Triage rules
1. **Filter noise first:** Ignore transient network blips with fewer than 5 events or a single affected user unless the error is fatal or impacts authentication, billing, or data integrity.
2. **Trace to code:** For real regressions, map the top stack frame and release SHA against the deployed commit in GitHub to isolate the root cause.
3. **Deduplicate:** Check existing Paperclip tasks and open PRs before creating new work so recurring spikes update the active thread instead of creating duplicates.
4. **Action:**
   - Open or update a linked Paperclip task with the Sentry permalink, affected user count, minimal reproduction, and root-cause summary.
   - For clear, low-risk bugs with a deterministic regression test, open a draft fix PR and link it on the task.
5. **Report:** Stay silent when no actionable spikes occurred; otherwise post a concise summary with links to the Paperclip task and any draft PR.
