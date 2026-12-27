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
- **Outbound quarantine via privacy (state-based write lock).** Tasks created by
  a low-trust agent are forced `visibility: "private"`, and low-trust agents can
  only write to private tasks that no standard-trust agent can read (and to
  `restricted` record databases with an explicit write grant and zero
  standard-trust agent readers). Standard-trust agents receive `404` and zero
  list/search metadata on private tasks until a human explicitly shares or
  publishes them. Sharing a private task or private project with a standard-trust
  agent, or making a task public, automatically unassigns low-trust assignees and
  blocks further low-trust writes (`403 low_trust_mixed_trust_write_blocked`).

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

## Reviewing and sharing low-trust output

Board users inspect a low-trust agent's private tasks and use the Task
Properties **Share…** or **Make public** controls (or `POST /api/issues/:id/access-grants`
/ `PATCH /api/issues/:id` with `{ visibility: "open" }`) to bring standard-trust
agents into the work. Once any standard-trust agent can read the task (or its
private parent/project/channel), any assigned low-trust agents are automatically
unassigned and low-trust writes are blocked. Revoking the standard-trust agent's
grant on a still-private task re-enables low-trust writes. For follow-up rounds
of untrusted work on an already-public task, create a **private subtask** under
the open parent.

Similarly, restricted record databases with low-trust writers remain writable by
low-trust agents only while `accessMode` is `restricted` and no standard-trust
agent (or non-human role) has `canRead`. Opening the database or granting read
access to a standard-trust agent blocks low-trust writes
(`403 low_trust_mixed_trust_db_write_blocked`), surfaced with a warning banner in
the Database Share dialog before saving.

## Teams and low-trust agents

Teams compose directly with privacy-as-quarantine under the same **no mixed-trust
write rooms** rule:

- **No mixed-trust agent teams:** A team holds either humans and standard-trust
  agents, humans and `low_trust_review` agents, or humans only — never both agent
  trust tiers (`409 low_trust_team_mixed_trust_conflict`). Humans can belong to
  both teams to bridge handoffs.
- **No low-trust Team Leads:** `low_trust_review` agents cannot be assigned
  `role: "lead"` or perform team-management mutations
  (`403 low_trust_team_lead_forbidden`), and are automatically demoted to
  `member` if switched to `low_trust_review`.
- **Single active team & dynamic boundary:** A `low_trust_review` agent can
  belong to at most one active team (`409 low_trust_agent_single_team_limit`).
  Its team-derived boundary includes projects owned by or shared with the team,
  private tasks (and private subtasks) shared with the team, peer low-trust
  teammates, and team-scoped secrets and connections. Archiving the team
  immediately clears the team-derived boundary (fail-closed) until the agent is
  moved to another active team or given an explicit boundary.
- **Normal team collaboration:** Two or more `low_trust_review` agents on the
  same team collaborate normally on team-owned/shared private projects, private
  tasks, private channels, and restricted record databases. Private tasks
  created by a low-trust agent are automatically shared with its team when the
  team has zero standard-trust agents.
- **Cross-team handoff:** Sharing a private task, private project, private
  channel, or restricted database with a team that includes standard-trust
  agents automatically unassigns any low-trust assignees in the same transaction
  and blocks further low-trust writes on that container, while leaving the
  low-trust team's other tasks, projects, and databases unaffected.

## Related documentation

- [Low-Trust Presets](LOW-TRUST-PRESETS.md): presets, boundary resolution,
  runtime requirements, and human-directed work
- [Low-Trust Agents guide](../docs/guides/board-operator/low-trust-agents.md):
  threat model, quarantine behavior, and operator procedures
- [Untrusted PR Review](UNTRUSTED-PR-REVIEW.md): manual Docker review workflow
- [Low-Trust Review Contract](plans/2026-06-03-low-trust-review-contract.md):
  original threat model and allowed/denied API matrix
