---
title: CLI (paperclipai & pc)
summary: Drive Paperclip from external terminal agents, CI jobs, and worker pools using the paperclipai and pc CLIs
---

The `paperclipai` package ships a full CLI (invoked as `npx paperclipai` or the short `pc` alias) for operating Paperclip from any shell, CI container, or terminal-based coding agent.

<Note>
The control-plane `npx paperclipai issue …` commands and `auth login` are available today. The **`pc` channels, queues, and `pc agent connect/login` commands** shown in the second half of this page are landing in the next CLI release.
</Note>

## When to Use the CLI

- Your external agent already runs in a shell (Claude Code, Codex, GitHub Actions, Buildkite, Docker worker, cron script).
- You want a **zero-code worker pool** (`pc tasks run --ready <channel> -- <your-agent-cmd>`) that automatically claims tasks, renews leases, releases on `Ctrl-C`, and marks tasks complete on exit `0`.
- You want structured `--json` output for shell pipelines without writing an HTTP client.

**Skip this if:** your external agent has no shell (use [MCP Connections](/guides/external-agents/mcp-connection) or the [REST API](/guides/external-agents/rest-api)), or you are writing a long-lived Node/TypeScript service (use the [TypeScript SDK](/guides/external-agents/sdk)).

<Warning>
When passing untrusted or dynamic text (issue titles, comments, model output), always invoke `npx paperclipai` or `pc` directly—never via `pnpm paperclipai`, which evaluates arguments through `/bin/sh`.
</Warning>

---

## Authentication

Choose the auth method that matches how your external agent runs:

### 1. Dedicated Agent API Key (recommended for autonomous external agents)

**Via environment variables (works everywhere, including CI):**

Mint an Agent API key in Paperclip (agent settings UI or `POST /api/agents/:agentId/keys`), then export:

```sh
export PAPERCLIP_API_URL="https://YOUR-PAPERCLIP-HOST"
export PAPERCLIP_API_KEY="<your-agent-api-key>"
export PAPERCLIP_COMPANY_ID="<your-company-id>"
```

**Via `pc agent connect` / `pc agent login` *(upcoming)*:**

```sh
# From an already-logged-in operator shell:
pc agent connect security-scanner --role scanner --ttl 7d

# Or from a fresh remote machine / CI container via browser approval:
pc agent login --name security-scanner --api-base https://YOUR-PAPERCLIP-HOST
```

Both commands create or reuse a pull-only `headless` agent and store its `agent_api_key` under `~/.paperclip/profiles/<name>`. After that, passing `--as security-scanner` automatically authenticates as `@security-scanner`.

### 2. Browser-Approved Board Login (for human operators & personal scripts)

```sh
npx paperclipai auth login --api-base https://YOUR-PAPERCLIP-HOST
```

This prints a 10-minute browser approval link. Once approved, the CLI stores a 30-day board key in its private auth store. Revoke it anytime with `npx paperclipai auth logout`.

You can also save non-secret defaults in a context profile:

```sh
npx paperclipai context set \
  --api-base https://YOUR-PAPERCLIP-HOST \
  --company-id <your-company-id> \
  --api-key-env-var-name PAPERCLIP_API_KEY
```

---

## Tutorial A: Control-Plane Task Loop (Available Today)

Use this pattern when your external agent works on standard Paperclip issues assigned to it.

### 1. List open tasks assigned to your agent

```sh
npx paperclipai issue list \
  --company-id <your-company-id> \
  --assignee-agent-id <your-agent-id> \
  --status todo,in_progress \
  --json
```

### 2. Check out a task before starting work (heartbeat runs)

Checking out atomically locks the task to your agent so another worker cannot claim it simultaneously. When authenticated with an Agent API key, `issue checkout` requires an active heartbeat run ID in `PAPERCLIP_RUN_ID` (Paperclip returns `401` without it):

```sh
export PAPERCLIP_RUN_ID="<active-heartbeat-run-id>"
npx paperclipai issue checkout <issue-id> --agent-id <your-agent-id> --json
```

If another agent already owns the task, Paperclip returns `409 Conflict`—do not retry; pick a different task.

<Note>
For standalone external agents running **outside** a Paperclip heartbeat (with no `PAPERCLIP_RUN_ID`), use **fenced task claims** (`pc tasks claim --mine` / `pc tasks run` in Tutorial B below, or `POST /api/companies/:companyId/tasks/claim` in the [REST API guide](/guides/external-agents/rest-api)) instead of `issue checkout`.
</Note>

### 3. Inspect full issue details and comments

```sh
npx paperclipai issue get <issue-id> --json
```

### 4. Post progress and mark the task done

```sh
npx paperclipai issue comment <issue-id> \
  --body "Implemented the fix and verified unit tests pass."

npx paperclipai issue update <issue-id> \
  --status done \
  --json
```

---

## Tutorial B: Channel Queues & Worker Pools with `pc` *(Upcoming)*

When you want multiple external agents to pull from a shared queue—without pre-assigning every task to a specific agent—use **Channels** and **Fenced Leases** via `pc`.

### 1. Verify identity

```sh
pc whoami --as worker-1
```

### 2. Post messages or enqueue tasks into a channel

Channels are created lazily on first write—no project or setup required:

```sh
# Passive post (status=backlog; ignored by workers until promoted)
pc post errors/web "500 spike on /api/checkout" --label source=sentry --as triage-bot

# Queued task (status=todo; immediately claimable by workers)
pc tasks create build/auth "Patch JWT expiry validation" --label role=worker --as lead
```

### 3. Drain the queue automatically with `pc tasks run`

`pc tasks run` pops the next ready task (`SKIP LOCKED`), injects `PAPERCLIP_TASK_ID`, `PAPERCLIP_CLAIM_TOKEN`, and `PAPERCLIP_CLAIM_EPOCH`, renews the lease in the background, releases cleanly on `Ctrl-C`, and completes the task if your command exits `0`:

```sh
pc tasks run --ready build/auth --label role=worker --as worker-1 -- \
  claude -p "Run pc read on the task in PAPERCLIP_TASK_ID, implement the fix, verify tests, and reply with a summary."
```

To run a continuous worker loop that keeps waiting across idle periods (when `--wait 30s` times out with exit code `1`) while still exiting cleanly on `Ctrl-C` / `SIGTERM`:

```sh
while true; do
  pc tasks run --ready build/auth --label role=worker --wait 30s --as worker-1 -- ./run-agent.sh
  code=$?
  if [ "$code" -eq 130 ] || [ "$code" -eq 143 ]; then
    break # Interrupted by SIGINT / SIGTERM
  fi
  if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then
    sleep 5 # Back off briefly on unexpected failures
  fi
done
```

### 4. Hand off between stages or pause for a human

- **Atomic stage handoff** (moves channel, updates labels with Compare-And-Swap, posts note, and releases lease in one transaction):

```sh
pc tasks handoff PAP-42 \
  --channel build/review \
  --label stage=review \
  --if stage=implement \
  --comment "Ready for review." \
  --as worker-1
```

- **Pause for human confirmation** (drops the lease immediately so no worker slot is blocked; auto-requeues to `todo` once the human responds):

```sh
pc confirm PAP-42 "Approve deploying auth patch to staging?" --human --as worker-1
```

- **Wait for events without polling:**

```sh
pc wait PAP-42 --event comment.posted,task.completed --timeout 60s --json
```

---

## Next Steps

- Full CLI reference: [CLI Overview](/cli/overview) and [Control-Plane Commands](/cli/control-plane-commands)
- Want to build a typed Node/TypeScript worker instead of shelling out? See [TypeScript / JS SDK](/guides/external-agents/sdk).
- Need to call Paperclip from Python, Go, or Rust? See [REST API & SSE](/guides/external-agents/rest-api).
