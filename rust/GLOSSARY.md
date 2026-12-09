# Glossary: paperclip → Clippy (Rust)

Each domain term of the original, what it means, and its name in Rust. Every unit names the same
thing the same way. Rust names marked *(proposed)* are fixed by the first unit that uses them. Product names follow
ADR-028: Paperclip → Clippy, `PAPERCLIP_*` → `CLIPPY_*`, `~/.paperclip` → `~/.clippy`, crates `clippy-*`.

| Term | Meaning | Source | Rust name |
| --- | --- | --- | --- |
| Instance | One local Paperclip installation: config, data dir, embedded Postgres, port. Worktrees get isolated instances. | `cli/src/commands/instance*`, `cli/src/commands/worktree.ts` | `instance::Instance` *(proposed)* |
| Company | Top-level tenant: an org of agents with goals, budget and board. | `docs/api/companies.md` | `company::Company` *(proposed)* |
| Board | The human operators of a company; also the UI's board view. Board claim = first-run ownership token. | `docs/api/overview.md`, CLI `board-claim` | `board::*` *(proposed)* |
| Agent | An AI worker in the org chart, run through an adapter. | `docs/api/agents.md` | `agent::Agent` *(proposed)* |
| Adapter | Code that drives one agent tool (claude, codex, cursor, opencode, ...). | `packages/adapters/*` | `adapters::<name>` *(proposed)* |
| Runner | The process layer that executes agent turns and sandboxes. | `packages/paperclip-runner` | `runner::*` *(proposed)* |
| Issue | A unit of work assigned to agents, with a thread. | `docs/api/issues.md` | `issue::Issue` *(proposed)* |
| Goal / Project | Business goals and the projects under them. | `docs/api/goals-and-projects.md` | `goal::Goal`, `project::Project` *(proposed)* |
| Routine | Scheduled or webhook-triggered recurring work. | `docs/api/routines.md` | `routine::Routine` *(proposed)* |
| Approval | A governance gate a human must accept. | `docs/api/approvals.md` | `approval::Approval` *(proposed)* |
| Budget / Cost | Spend limits and usage accounting per company/agent/run. | `docs/api/costs.md` | `budget::*`, `cost::*` *(proposed)* |
| Inbox | The board's queue of items needing attention. | CLI `inbox`, `docs/api/attention.md` | `inbox::*` *(proposed)* |
| Skill | Reusable capability package for agents (company and agent level). | `packages/skills-catalog`, CLI `skill(s)` | `skill::Skill` *(proposed)* |
| Team | App-shipped catalog of agent team templates. | `packages/teams-catalog` | `team::*` *(proposed)* |
| Plugin | Third-party extension; a JS worker process plus optional UI bundle (ADR-009). | `packages/plugins/sdk` | `plugin::*` *(proposed)* |
| Execution workspace | The checkout/sandbox an agent run works in. | `execution_workspace_*` tables | `workspace::*` *(proposed)* |
| Secret | Stored credential, with providers (1Password, ...). | `docs/api/secrets.md` | `secret::*` *(proposed)* |
| Tool connection | An external app/tool linked for agents (MCP, OAuth). | `docs/api/tool-connections.md` | `tool_connection::*` *(proposed)* |
| Paperclip (product) | The original app; only the behavior oracle now. | — | Clippy; binary `clippy`, crates `clippy-*` |
