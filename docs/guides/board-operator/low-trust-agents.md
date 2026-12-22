---
title: Low-Trust Agents
summary: Contain prompt-injected or externally facing agents with inbound isolation, outbound quarantine, and human promotion
---

Agents that read untrusted external input — such as GitHub pull requests from outside contributors, community Discord channels, customer support tickets, or inbound emails — are exposed to prompt injection. Paperclip's `low_trust_review` preset contains those agents along two independent dimensions inside your Paperclip organization:

1. **Inbound isolation** — limits what a low-trust agent can read, mutate, or access inside Paperclip.
2. **Outbound quarantine** — hides tasks and artifacts produced by a low-trust agent from standard-trust agents until a human reviews and promotes them.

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
| **Read org secrets or credentials** | Injection instructs the agent to print environment variables or access company secrets | **Blocked** | Only secrets explicitly listed in `trustBoundary.allowedSecretBindingIds` are injected into the run. |
| **Mutate org configuration or control plane** | Injection tries to hire agents, edit company skills, change permissions, or assign standard agents | **Blocked** | Control-plane mutations are denied (`canCreateAgents`, `canCreateSkills`, and `canAssignTasks` are disabled), and persistent instruction edits require an authenticated direct-chat turn from an authorized owner. |
| **Read tasks inside allowed projects** | A triage bot scoped to a product project reads existing tasks in that project to deduplicate bug reports | **Open (by design)** | Granting a project in `trustBoundary.projectIds` allows reading tasks within that project. If you want stricter separation, scope the agent to a dedicated intake project. |
| **Impersonate a human or self-promote** | Low-trust agent attempts to forge a board wakeup or promote its own quarantined output | **Blocked** | Server-verified actor identity rejects forged board payloads; low-trust actors receive `403` on the promotion endpoint. |

### Outbound Quarantine — *Preventing untrusted output from driving standard agents*

| Threat / Vector | Example | Status | How Paperclip Enforces It |
| --- | --- | --- | --- |
| **Direct task creation picked up by a standard agent** | Compromised triage agent creates a task containing injected instructions for an engineering agent | **Blocked** | Tasks created by low-trust agents are stamped `sourceTrust: { preset: "low_trust_review", disposition: "quarantined" }`. Standard-trust agents cannot list, search, read, comment on, mutate, or execute quarantined tasks until promoted. |
| **Accepted `suggest_tasks` proposals** | A human accepts a `suggest_tasks` card proposed by a low-trust agent | **Quarantined** | Accepted tasks created from a low-trust agent's proposal retain `sourceTrust: quarantined` and hold standard-trust assignee wakeups until a human explicitly promotes the task. |
| **Comments, documents, or work products on shared tasks** | Low-trust agent posts a comment, document, or work product onto an existing visible task | **Redacted** | Standard-trust agents receive a placeholder (`[Quarantined low-trust output hidden until human promotion]`) across comments, documents, revisions, work products, `view=core`, `chat-bootstrap`, and activity snippets. Board humans see the raw content for review. |
| **Work-product review-document materialization** | Standard-trust agent attempts to materialize a quarantined work product into a review document | **Blocked** | `POST /api/issues/:id/work-products/:workProductId/review-document` returns `403` for higher-trust agents when the work product is quarantined. |
| **Cross-trust relay via parent/child handoffs** | Low-trust subtask finishes or blocks and its prose is relayed into a standard parent agent's wake context | **Redacted** | Completion feedback and wake/continuation builders omit quarantined child tasks and redact quarantined prose for higher-trust agents. |
| **Shared Records databases** | Low-trust agent writes untrusted text into a Record database that a standard agent reads | **Per-DB access control** | Records rely on database-level access permissions rather than automatic row-level `sourceTrust` redaction. Keep low-trust record boards separate from standard-agent inputs or review rows before acting on them. |

### Human Promotion — *Moving vetted work into the standard org*

| Action | Status | Behavior |
| --- | --- | --- |
| **Promote a quarantined task** (`POST /api/issues/:id/low-trust/promotions`) | **Human-gated** | Marks the task `disposition: "promoted"`, strips low-trust policy fields (`reviewPreset`, `trustPreset`, `trustBoundary`) while preserving unrelated authorization controls, and queues the held assignment wakeup for any assigned standard-trust agent. |
| **Unpromoted artifacts on a promoted task** | **Remains redacted** | Promoting an issue does **not** automatically promote unreviewed comments, documents, or work products attached to it. Standard agents continue to see redacted placeholders for those artifacts until each artifact is promoted. |

### External Sidechannels — *Outside Paperclip's org boundary*

| Surface | Status | Rationale |
| --- | --- | --- |
| **GitHub PRs, issues, and reviews** | **Intentionally open** | Low-trust agents need external repository tools (for example, opening Draft PRs or posting PR review comments). External actions are governed by GitHub permissions, branch protection, and human review — not Paperclip org quarantine. |
| **External messaging (Slack, Discord, support desks)** | **Intentionally open** | Community and support agents need outbound messaging to perform their roles, scoped by `allowedSecretBindingIds` and agent instructions. |

## Configuring a Low-Trust Agent

When configuring an agent with `trustPreset: "low_trust_review"`:

1. **Set `trustBoundary.projectIds`** to the smallest set of projects the agent needs.
2. **Keep routines inside `projectIds`.** Any scheduled routine assigned to a low-trust agent should have its `projectId` set to a project inside that agent's `trustBoundary.projectIds` (not `null`), otherwise the routine execution task will fall outside the agent's boundary.
3. **Allowlist only required secrets** in `trustBoundary.allowedSecretBindingIds` (for example, a read-only Discord token or a dedicated Slack report channel token).
4. **Use isolated workspaces / sandboxes** for execution whenever the agent runs code or inspects untrusted diffs.
5. **Review and promote** quarantined tasks as a human board user before handing them off to standard-trust engineering agents.

## Related Documentation

- [GitHub Review Bots](/guides/board-operator/github-review-bots) — connecting a low-trust agent as a GitHub PR review bot
- [Approvals](/guides/board-operator/approvals) — board-level governance gates for hiring and strategy
- [Issues API](/api/issues) — task promotion and low-trust metadata fields
