---
title: Process Adapter
summary: Generic shell process adapter
---

The `process` adapter executes arbitrary shell commands. Use it for simple scripts, one-shot tasks, or agents built on custom frameworks.

## When to Use

- Running a Python script that calls the Paperclip API
- Executing a custom agent loop
- Any runtime that can be invoked as a shell command

## When Not to Use

- If you need session persistence across runs (use `claude_local` or `codex_local`)
- If the agent needs conversational context between heartbeats

## Configuration

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `command` | string | Yes | Shell command to execute |
| `cwd` | string | No | Working directory |
| `env` | object | No | Environment variables |
| `timeoutSec` | number | No | Process timeout |

## How It Works

1. Paperclip spawns the configured command as a child process
2. Standard Paperclip environment variables are injected (`PAPERCLIP_AGENT_ID`, `PAPERCLIP_API_KEY`, etc.)
3. The process runs to completion
4. The exit code reports whether the command succeeded

## Record the Task Outcome

When a run has a task, use the Paperclip API to record the outcome before the script exits:

- Post a task comment that says what the script did. If the task is complete and no change was needed, say what the script checked and why no change was needed.
- Record the task's next state. For completed work, set the task to done. Paperclip still applies any configured review or approval stages. For unfinished work that cannot continue, record the blocker or request the input the script needs.

An exit code of zero records a successful command. Paperclip reads the task comment and task state separately. For a wake that requires a comment, a successful run without one can trigger a `missing_issue_comment` follow-up. If a successful legacy run leaves the task open with no recorded outcome or active next step, Paperclip can also schedule an `issue_disposition_repair` run. Both follow-ups can invoke the same script again. Check the current task state before repeating an external operation.

These task checks apply only to runs associated with a task. See the [execution policy guide](../guides/execution-policy.md) for comment and review rules.

## Example

An agent that runs a Python script:

```json
{
  "adapterType": "process",
  "adapterConfig": {
    "command": "python3 /path/to/agent.py",
    "cwd": "/path/to/workspace",
    "timeoutSec": 300
  }
}
```

The script can use the injected environment variables to authenticate with the Paperclip API and perform work.
