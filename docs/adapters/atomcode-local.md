---
title: AtomCode
summary: AtomCode local adapter setup and configuration
---

The `atomcode_local` adapter runs AtomCode — the MIT-licensed, Rust-based terminal coding agent — locally. It uses AtomCode's headless CLI lane (`atomcode -p <prompt> --output-format jsonl`), supports session continuation across heartbeats, and parses the JSONL event stream into Paperclip's transcript, usage and cost accounting.

## Prerequisites

- AtomCode installed (`atomcode` on `PATH`, or set `command` to an absolute path)
- A provider configured for AtomCode, via either:
  - `atomcode login` (credentials stored under `$ATOMCODE_HOME`, default `~/.atomcode/`)
  - A provider in `~/.atomcode/config.toml`
  - The `ATOMCODE_API_KEY` / `ATOMCODE_BASE_URL` / `ATOMCODE_MODEL` environment pair, set in the adapter env or the server shell

Paperclip never copies AtomCode credentials between hosts: whatever the host's `$ATOMCODE_HOME` holds is what a run uses.

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | No | Working directory for the agent process (absolute path) |
| `promptTemplate` | string | No | Prompt used for all runs. Defaults to Paperclip's agent template. |
| `model` | string | No | AtomCode model id, passed as `--model`. Omit to use the provider's default from `config.toml`. |
| `provider` | string | No | AtomCode provider name, passed as `--provider`. Omit to use `default_provider` from `config.toml`. |
| `command` | string | No | CLI command override. Defaults to `atomcode`. |
| `extraArgs` | string[] | No | Additional CLI arguments appended to every run |
| `env` | object | No | Environment variables (supports secret refs) |
| `timeoutSec` | number | No | Process timeout in seconds (0 = no timeout) |
| `graceSec` | number | No | Grace period before force-kill. Defaults to 15. |

## Execution

Runs execute as:

```
atomcode -p <prompt> --output-format jsonl [--model <model>] [--provider <provider>] [--resume <sessionId>]
```

The prompt is an argument, not stdin — AtomCode rejects a positional prompt and has no `--prefill` flag, so `-p` is its only headless lane. The adapter sets `CI=1` and `NO_COLOR=1` so unattended heartbeats never block on an update prompt or a colour query; adapter-configured `env` values always win.

## Output Parsing

AtomCode emits one JSON object per line. The adapter understands these event types:

| Event | Fields used |
|-------|-------------|
| `run.started` | `session_id`, `provider`, `model` |
| `reasoning.delta` | `text` (rendered as thinking, not assistant text) |
| `message.delta` | `text` |
| `tool.started` | `id`, `name`, `arguments` |
| `tool.completed` | `id`, `content`, `is_error` |
| `usage` | `prompt_tokens`, `completion_tokens`, `cached_tokens` (summed per round) |
| `turn.completed` | `exit_code`, `stop_reason`, and the run's own token totals |

`turn.completed` restates the run totals, so it wins over the per-round `usage` sum when the two disagree. A non-zero `exit_code` is reported along with its `stop_reason`, and a run whose output matches an auth failure pattern surfaces the `atomcode_auth_required` error code so the UI can point at `atomcode login` instead of a generic failure.

## Session Persistence

The adapter captures `session_id` from `run.started` and persists it with the run's `cwd`. The next heartbeat resumes with `--resume <sessionId>`. AtomCode has no create-with-id flag, so a first run's id only becomes known after the process starts; a resumed session is only valid in the same working directory.

## Environment Test

The "Test Environment" action checks:

- The working directory is valid (created if missing and permitted)
- `atomcode` resolves on the target (and, on sandbox targets, installs it when missing)
- A live hello probe (`atomcode -p "Respond with the single word: hello" --output-format jsonl`) actually answers, which also proves provider auth and model selection

Auth failures from the probe are reported as errors with a hint to run `atomcode login` or configure a provider.

## Notes

- AtomCode also exposes an ACP server (`atomcode acp`), but this adapter uses the CLI lane; the ACP lane is not wired yet.
- Skills are not delivered by this adapter: AtomCode discovers its own skills, and Paperclip does not write into `~/.atomcode`.
- AtomCode's provider credentials belong to the host, so a sandbox run needs AtomCode configured inside the sandbox (or the relevant `ATOMCODE_*` env vars) rather than an inherited host login.
