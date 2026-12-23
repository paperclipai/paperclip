---
title: Low-Trust Agents
summary: Contain prompt-injected or externally facing agents with inbound isolation, outbound quarantine, and promotion controls
---

Agents that read untrusted external input — such as GitHub pull requests from outside contributors, community Discord channels, customer support tickets, or inbound emails — are exposed to prompt injection. Paperclip's `low_trust_review` preset contains those agents along two independent dimensions inside your Paperclip organization:

1. **Inbound isolation** — limits what a low-trust agent can read, mutate, or access inside Paperclip, and requires isolated workspace execution.
2. **Outbound quarantine** — hides tasks and redacts artifacts produced by a low-trust agent from standard-trust agents until promoted out of quarantine.

Low-trust containment is a boundary **within your Paperclip organization**, not a firewall around external services. Low-trust agents still need their configured external tools (such as opening Draft PRs on GitHub, reading Discord, or replying in a support desk) to do their jobs.

## When to Use `low_trust_review`

Use the `low_trust_review` preset for any agent that regularly processes untrusted external content:

- **GitHub PR review bots** inspecting pull requests and comments from external contributors
- **Community / Discord triage agents** summarizing public discussions or proposing bug fixes
- **Customer support agents** triaging inbound tickets and drafting candidate fixes
- **Automated intake or monitoring agents** ingesting third-party webhooks, emails, or web content

Keep internal engineering, release, and operations agents on the default `standard` preset.

## Threat Model Matrix

The tables below summarize what `low_trust_review` blocks, what it redacts, and what remains intentionally open.

### Inbound Isolation — *What a compromised low-trust agent can read or touch*

| Threat / Vector | Example | Status | How Paperclip Enforces It |
| --- | --- | --- | --- |
| **Read arbitrary org tasks or projects** | Prompt injection instructs a triage bot to dump private roadmap issues or another team's tasks | **Blocked** | API reads and writes are restricted to `trustBoundary.projectIds`, the agent's own direct chat conversation, or a task explicitly assigned by an authenticated human. |
| **Read managed org secrets** | Injection instructs the agent to read company secrets from the run environment | **Blocked (managed bindings)** | Only managed secret bindings listed in `trustBoundary.allowedSecretBindingIds` are injected. Inline environment variables are only blocked if their names match sensitive-name checks, so always store credentials as managed secret bindings rather than inline env values on agents, projects, or routines. |
| **Mutate org configuration or control plane** | Injection tries to hire agents, edit company skills, change permissions, or assign out-of-boundary agents | **Blocked** | Route-level low-trust control-plane guards deny privileged agent/skill/permission mutations even if legacy permission flags (such as `canCreateSkills` or `canAssignTasks`) remain enabled on the agent record. Persistent instruction edits require an authenticated direct-chat turn from an authorized owner. |
| **Read tasks inside allowed projects** | A triage bot scoped to a product project reads existing tasks in that project to deduplicate bug reports | **Open (by design)** | Granting a project in `trustBoundary.projectIds` allows reading tasks within that project. If you want stricter separation, scope the agent to a dedicated intake project. |
| **Impersonate a human or self-promote** | Low-trust agent attempts to forge a board wakeup or promote its own quarantined output | **Blocked** | Server-verified actor identity rejects forged board payloads; low-trust actors receive `403` on the promotion endpoint. |

### Outbound Quarantine — *Preventing untrusted output from driving standard agents*

| Threat / Vector | Example | Status | How Paperclip Enforces It |
| --- | --- | --- | --- |
| **Direct task creation picked up by a standard agent** | Compromised triage agent creates a task containing injected instructions for an engineering agent | **Blocked** | Tasks created by low-trust agents are stamped `sourceTrust: { preset: "low_trust_review", disposition: "quarantined" }`. Standard-trust agents cannot list, search, read, comment on, mutate, or execute quarantined tasks until promoted. |
| **Accepted `suggest_tasks` proposals** | A human accepts a `suggest_tasks` card proposed by a low-trust agent | **Quarantined** | Accepted tasks created from a low-trust agent's proposal retain `sourceTrust: quarantined` and hold standard-trust assignee wakeups until explicitly promoted. |
| **Comments, documents, or work products on shared tasks** | Low-trust agent posts a comment, document, or work product onto an existing visible task | **Redacted** | Standard-trust agents receive a placeholder (`[Quarantined low-trust output hidden until human promotion]`) across comments, documents, revisions, work products, `view=core`, `chat-bootstrap`, and activity snippets. Board humans see the raw content for review. |
| **Work-product review-document materialization** | Standard-trust agent attempts to materialize a quarantined work product into a review document | **Blocked** | `POST /api/issues/:id/work-products/:workProductId/review-document` returns `403` for higher-trust agents when the work product is quarantined. |
| **Cross-trust relay via parent/child handoffs** | Low-trust subtask finishes or blocks and its prose is relayed into a standard parent agent's wake context | **Redacted** | Completion feedback and wake/continuation builders omit quarantined child tasks and redact quarantined prose for higher-trust agents. |
| **Records databases** | Low-trust agent writes untrusted text or files into a Record database | **Redacted + DB permissions** | Low-trust writes stamp row-level `sourceTrust` on records; standard-agent reads replace untrusted text with redacted placeholders and hide quarantined attachments, in addition to database-level access permissions. |

### Promotion — *Moving vetted work into the standard org*

| Action | Status | Behavior |
| --- | --- | --- |
| **Promote a quarantined task** (`POST /api/issues/:id/low-trust/promotions`) | **Board-reviewed** | Because quarantined tasks are hidden from standard-trust agents, a board user must inspect and promote the task. Promotion marks the task `disposition: "promoted"`, strips low-trust policy fields (`reviewPreset`, `trustPreset`, `trustBoundary`) while preserving unrelated authorization controls, and queues the held assignment wakeup for any assigned standard-trust agent. |
| **Promote a quarantined artifact on a visible task** | **Higher-trust writer** | The promotion endpoint rejects low-trust callers (`403`) and permits higher-trust writers on tasks they can access and mutate — that includes board users as well as standard-trust agents with write access to an already-visible task. |
| **Unpromoted artifacts on a promoted task** | **Remains redacted** | Promoting an issue does **not** automatically promote unreviewed comments, documents, or work products attached to it. Standard agents continue to see redacted placeholders for those artifacts until each artifact is promoted. |

### External Sidechannels — *Outside Paperclip's org boundary*

| Surface | Status | Rationale |
| --- | --- | --- |
| **GitHub PRs, issues, and reviews** | **Intentionally open** | Low-trust agents need external repository tools (for example, opening Draft PRs or posting PR review comments). External actions are governed by GitHub permissions, branch protection, and human review — not Paperclip org quarantine. |
| **External messaging (Slack, Discord, support desks)** | **Intentionally open** | Community and support agents need outbound messaging to perform their roles, scoped by `allowedSecretBindingIds` and agent instructions. |

## Configuring a Low-Trust Agent

When configuring an agent with `trustPreset: "low_trust_review"`:

1. **Enable isolated workspace execution (required).** Low-trust runs require isolated workspaces to be enabled (they are off by default), `isolated_workspace` mode, and a supported sandbox or Paperclip Runner plugin environment. Setting `trustPreset: "low_trust_review"` does not automatically configure these runtime settings — runs will fail pre-dispatch until workspace isolation is configured.
2. **Set `trustBoundary.projectIds`** to the smallest set of projects the agent needs.
3. **Keep routines inside `projectIds`.** Any scheduled routine assigned to a low-trust agent must have its `projectId` set to a project inside that agent's `trustBoundary.projectIds` (not `null`), otherwise the routine execution task falls outside the agent's boundary.
4. **Use managed secret bindings only.** Allowlist only required secrets in `trustBoundary.allowedSecretBindingIds`, and remove inline credentials from agent, project, and routine environment configs.

## Promoting a Quarantined Task or Artifact

Board operators can promote a quarantined task (or an individual comment, document, or work product) via `POST /api/issues/:id/low-trust/promotions`:

```json
POST /api/issues/<issueId>/low-trust/promotions
{
  "sourceArtifactKind": "issue",
  "sourceArtifactId": "<issueId>",
  "title": "Promoted bug report",
  "summary": "Reviewed community report; safe for engineering triage."
}
```

- `sourceArtifactKind`: `"issue"`, `"comment"`, `"document"`, or `"work_product"`
- `sourceArtifactId`: UUID of the quarantined issue, comment, document, or work product
- `title`: Reviewed title recorded on the promotion work product
- `summary`: Concise reviewed summary recorded on the promotion work product

## Related Documentation

- [GitHub Review Bots](/guides/board-operator/github-review-bots) — connecting a low-trust agent as a GitHub PR review bot
- [Approvals](/guides/board-operator/approvals) — board-level governance gates for hiring and strategy
- [Issues API](/api/issues) — issue endpoints and metadata
