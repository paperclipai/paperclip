---
key: paperclipai/routines/hourly-pr-followup
slug: hourly-pr-followup
order: 2
name: Hourly PR follow-up
tagline: Keeps your open GitHub PRs moving — fixes failing CI, addresses review feedback, and merges when green.
category: engineering
icon: git-pull-request
recommendedRole: engineer
tags:
  - github
  - pull-requests
  - ci
  - code-review
  - engineering
defaultSchedule:
  frequency: hourly
  minute: 0
defaultPolicies:
  priority: medium
  concurrencyPolicy: coalesce_if_active
  catchUpPolicy: skip_missed
  activityGatePolicy: always
requiredConnections:
  - github
optionalConnections:
  - slack
recommendedSkills:
  - paperclipai/bundled/software-development/github-pr-workflow
setupFields:
  - key: github_author
    label: GitHub username
    type: text
    placeholder: "e.g. octocat"
    hint: "Only pull requests authored by this GitHub handle will be touched."
    autoFillFrom: github.login
    required: true
  - key: merge_mode
    label: When checks & review pass
    type: select
    default: auto_merge
    required: true
    options:
      - value: auto_merge
        label: Merge automatically when green
      - value: ask_first
        label: Notify me in chat before merging
---

Each hour, move open pull requests authored on GitHub by `{{github_author}}` forward across accessible company repositories.

## Scope and safety rules
- Verify GitHub pull request metadata confirms the author login is exactly `{{github_author}}`.
- Skip any PR with a different or unverified author — never comment, push, rerun checks, or merge skipped PRs.
- Preserve repository branch protection rules and connection policies.

## Hourly pass
1. List open pull requests authored by `{{github_author}}` across linked repositories.
2. **Failing CI or merge conflicts:** Diagnose the failure, push a minimal fix with a regression check, and re-verify checks on the updated head commit.
3. **Actionable review comments:** Address concrete findings, push the commit, and reply concisely with the commit SHA.
4. **Green and approved PRs:** Follow merge policy `{{merge_mode}}`:
   - `auto_merge`: Merge using the repository's default merge strategy once required checks and approvals pass, then update the linked Paperclip task.
   - `ask_first`: Post a short merge-ready notice with the PR link and wait for confirmation before merging.
5. **Quiet when healthy:** Report only meaningful state changes in chat — stay silent when nothing needed attention.
