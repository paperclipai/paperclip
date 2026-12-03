---
title: MiniMax Code
summary: MiniMax Code local adapter setup and configuration
---

The `mcode_local` adapter runs MiniMax Code (`mcode`) locally through its Agent Client Protocol server (`mcode acp`) on the shared ACP engine. The transcript streams live, sessions resume between heartbeats, and thinking effort is forwarded.

## Prerequisites

- MiniMax Code installed (`mcode` command available; npm package `@minimax-ai/code`)
- Signed in on the host with `mcode login --region cn` or `mcode login --region global`. To use another mcode data directory, set `MINIMAX_DATA_DIR` in the adapter env.

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | Yes | Working directory for the agent process (absolute path; created automatically if missing when permissions allow) |
| `model` | string | No | ACP model option value that `mcode` advertises, for example `m:minimax:MiniMax-M3:v:thinking`. When empty or set to the default, `mcode` uses its own default model. |
| `effort` | string | No | Thinking effort (`low` \| `medium` \| `high` \| `xhigh` \| `max`), forwarded as the `thinkingEffort` ACP option. Only the M3.1 models advertise it; it is ignored for other models. |
| `promptTemplate` | string | No | Prompt used for all runs |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt |
| `command` | string | No | CLI command override. Defaults to `mcode`. |
| `extraArgs` | string[] | No | Additional arguments appended to `mcode acp` |
| `env` | object | No | Environment variables (supports secret refs) |
| `timeoutSec` | number | No | Process timeout (0 = no timeout) |
| `graceSec` | number | No | Grace period before force-kill |

## Notes

- The adapter runs on the local environment only.
- `mcode` does not expose a skills directory that Paperclip manages. Selected Paperclip skills are tracked but not delivered to the agent.
