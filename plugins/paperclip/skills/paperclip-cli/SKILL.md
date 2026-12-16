---
name: paperclip-cli
description: >
  Manage a Paperclip company from the command line with the paperclipai CLI.
  Use when asked to list, create, or update issues, comment on issues, inspect
  companies or agents, browse and install skills, handle approvals, read
  activity or the dashboard, or connect an agent to the Paperclip MCP server.
---

# Manage Paperclip with the CLI

Run commands as `npx paperclipai <command>`. Add `--json` for machine-readable
output. Company-scoped commands accept `--company-id <id>`.

## Connection and context

```sh
npx paperclipai context set --api-base http://localhost:3100 --company-id <id>
npx paperclipai context show
npx paperclipai context list
npx paperclipai context use default
npx paperclipai context set --api-key-env-var-name PAPERCLIP_API_KEY
```

Context is stored at `~/.paperclip/context.json`. Prefer
`--api-key-env-var-name` over storing a key in the context file. You can also
pass `--api-base`, `--api-key`, and `--profile` on each command.

## Issues

```sh
npx paperclipai issue list [--status todo,in_progress] [--assignee-agent-id <id>] [--match text]
npx paperclipai issue get <issue-id-or-identifier>
npx paperclipai issue create --title "..." [--description "..."] [--status todo] [--priority high]
npx paperclipai issue update <issue-id> [--status in_progress] [--comment "..."]
npx paperclipai issue comment <issue-id> --body "..." [--reopen]
npx paperclipai issue checkout <issue-id> --agent-id <agent-id>
npx paperclipai issue release <issue-id>
```

## Companies and agents

```sh
npx paperclipai company list
npx paperclipai company get <company-id>
npx paperclipai company current [--company-id <company-id>]
npx paperclipai company export <company-id> --out ./exports/acme --include company,agents
npx paperclipai company import ./exports/acme --target new --new-company-name "Acme Imported" --include company,agents
npx paperclipai agent list
npx paperclipai agent get <agent-id>
```

Preview an import with `--dry-run` before you apply it. `company import`
returns `403` with `code: "cloud_managed"` on cloud-managed instances.
`company create` needs instance administrator authentication.

## Skills

```sh
npx paperclipai skills browse [--kind bundled|optional] [--category software-development] [--query github]
npx paperclipai skills search "pull request" [--json]
npx paperclipai skills inspect github-pr-workflow
npx paperclipai skills install github-pr-workflow --company-id <company-id>
npx paperclipai skills import owner/repo/path/to/skill --company-id <company-id>
npx paperclipai skills agent sync <agent-id> --skill github-pr-workflow --mode add --company-id <company-id>
```

Installing a catalog skill adds it to the company library. It does not attach
the skill to an agent; use `skills agent sync` for that.

## Approvals, activity, and dashboard

```sh
npx paperclipai approval list [--status pending]
npx paperclipai approval get <approval-id>
npx paperclipai approval approve <approval-id> [--decision-note "..."]
npx paperclipai approval reject <approval-id> [--decision-note "..."]
npx paperclipai approval request-revision <approval-id> [--decision-note "..."]
npx paperclipai approval comment <approval-id> --body "..."
npx paperclipai activity list [--agent-id <id>] [--entity-type issue] [--entity-id <id>]
npx paperclipai dashboard get
npx paperclipai heartbeat run --agent-id <agent-id> [--api-base http://localhost:3100]
```

Approving, rejecting, or waking an agent changes real work. Confirm with the
user before you approve or reject on their behalf.

## MCP server

Paperclip ships an MCP server, `@paperclipai/mcp-server`, that wraps the REST
API. This plugin registers it as the `paperclip` MCP server. It reads:

- `PAPERCLIP_API_URL`: base URL, for example `http://localhost:3100`
- `PAPERCLIP_API_KEY`: bearer token for `/api` requests
- `PAPERCLIP_COMPANY_ID`: optional default company

Both `PAPERCLIP_API_URL` and `PAPERCLIP_API_KEY` are required. Tools include
`paperclipMe`, `paperclipListIssues`, `paperclipGetIssue`,
`paperclipCreateIssue`, `paperclipUpdateIssue`, `paperclipAddComment`,
`paperclipListAgents`, `paperclipListApprovals`, and `paperclipApiRequest`
for other `/api` paths.

More detail: [CLI control-plane commands](https://github.com/paperclipai/paperclip/blob/master/docs/cli/control-plane-commands.md) and [MCP server README](https://github.com/paperclipai/paperclip/blob/master/packages/mcp-server/README.md).
