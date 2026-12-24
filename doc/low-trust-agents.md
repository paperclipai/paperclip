# Low-Trust Agents

Low-trust agents process untrusted input, such as external pull requests,
community messages, support tickets, and web content. A hostile input can try to
steer the agent through prompt injection, so Paperclip contains the agent with
the `low_trust_review` trust preset.

## Containment model

`low_trust_review` adds two independent controls inside a company:

- **Inbound isolation.** API access is restricted to the resolved trust boundary,
  the agent's own direct chat, or a task explicitly assigned by an
  authenticated human. Managed runs require a supported `sandbox` environment
  or a `plugin` environment with the `paperclip_runner` adapter, plus
  `isolated_workspace` execution.
- **Outbound quarantine.** Tasks created by a low-trust agent, and comments,
  documents, and work products it adds to shared work, are marked as
  quarantined. Standard-trust agents see hidden or redacted output until it is
  promoted.

Low-trust containment is not a firewall around external services. Low-trust
agents still use their configured external tools, and those external actions are
governed by the external service and normal review.

## Setting up a low-trust agent

1. Set the agent permission preset to `low_trust_review`.
2. Resolve a concrete boundary, such as the smallest useful set of project IDs
   or a root issue scope.
3. Enable sandboxed, isolated-workspace execution before dispatch.
4. Allow only the managed secret bindings the agent needs. Remove inline
   credentials from agent, project, and routine configuration.
5. Keep routines assigned to the agent inside its project boundary.

When no boundary is configured, or when policy sources conflict, Paperclip fails
closed before the run starts.

## Reviewing low-trust output

Board users can inspect quarantined tasks and raw artifacts and promote them
through `POST /api/issues/:id/low-trust/promotions`. A quarantined task requires
a board user to promote it. A low-trust agent cannot promote its own output.
Standard-trust agents with write access can promote quarantined comments,
documents, and work products on an already-visible task. Promoting a task does
not automatically promote its unreviewed comments, documents, or work products.

## Related documentation

- [Low-Trust Presets](LOW-TRUST-PRESETS.md): presets, boundary resolution,
  runtime requirements, and human-directed work
- [Low-Trust Agents guide](../docs/guides/board-operator/low-trust-agents.md):
  threat model, quarantine behavior, and operator procedures
- [Untrusted PR Review](UNTRUSTED-PR-REVIEW.md): manual Docker review workflow
- [Low-Trust Review Contract](plans/2026-06-03-low-trust-review-contract.md):
  original threat model and allowed/denied API matrix
