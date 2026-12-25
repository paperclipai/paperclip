---
key: paperclipai/routines/daily-staging-qa-smoke
slug: daily-staging-qa-smoke
order: 3
name: Daily staging QA smoke
tagline: Checks staging health each morning, traces failing journeys, and opens a targeted fix PR.
category: engineering
icon: flask-conical
recommendedRole: qa
tags:
  - qa
  - staging
  - smoke-test
  - reliability
  - engineering
defaultSchedule:
  frequency: daily
  hour: 6
  minute: 30
defaultPolicies:
  priority: high
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - github
optionalConnections: []
recommendedSkills:
  - paperclipai/bundled/quality/qa-acceptance
setupFields:
  - key: staging_url
    label: Staging URL
    type: text
    placeholder: "https://staging.example.com"
    hint: "Base URL of the staging environment to smoke-test each morning."
    required: true
---

Each morning before the team comes online, verify core user journeys on `{{staging_url}}`.

## Morning smoke checklist
1. Inspect the latest staging deploy SHA and verify health endpoints respond cleanly on `{{staging_url}}`.
2. Exercise core read/write user journeys end to end and capture concrete failure evidence (status codes, console errors, or failing trace IDs) if anything regresses.
3. **When healthy:** Record a quiet confirmation note on the routine run and finish without pinging chat.
4. **When a journey fails:**
   - Isolate the root cause against the deployed commit in GitHub.
   - Write a failing-then-passing regression test locally.
   - Open a targeted fix PR referencing the failing deploy SHA and evidence.
   - Notify me in chat with the failure summary and PR link.
