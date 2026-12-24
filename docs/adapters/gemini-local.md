---
title: Gemini CLI
summary: Gemini CLI local adapter setup and configuration
---

The `gemini_local` adapter runs Google's Gemini CLI locally. It supports session persistence with `--resume`, skills injection, and structured `stream-json` output parsing.

## Prerequisites

- Gemini CLI installed (`gemini` command available)
- `GEMINI_API_KEY` or `GOOGLE_API_KEY` set, or local Gemini CLI auth configured

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `engine` | string | No | Execution engine: `acp` (default) or `cli` |
| `cwd` | string | Yes | Working directory for the agent process (absolute path; created automatically if missing when permissions allow) |
| `model` | string | No | Gemini model to use. Defaults to `auto`. |
| `promptTemplate` | string | No | Prompt used for all runs |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt |
| `env` | object | No | Environment variables (supports secret refs) |
| `timeoutSec` | number | No | Process timeout (0 = no timeout) |
| `graceSec` | number | No | Grace period before force-kill |
| `permissionMode` | string | No | ACP permission mode: `approve-all` (default), `approve-reads`, or `deny-all` |
| `nonInteractivePermissions` | string | No | ACP fallback outside an interactive session: `deny` (default) or `fail` |
| `sandbox` | boolean | No | CLI engine: pass `--sandbox` instead of `--sandbox=none` (default: `false`) |

### Permission prompts

`gemini_local` uses the ACP engine by default. On that engine, `permissionMode`
defaults to `approve-all`. Set `permissionMode` to `approve-reads` or `deny-all`
to stop automatic approval, and use `nonInteractivePermissions` for requests
made outside an interactive session.

On the CLI engine (`engine: "cli"`), the adapter always passes
`--approval-mode yolo`. No adapter field turns off `yolo` approval mode on that
engine.

## Session Persistence

The adapter persists Gemini session IDs between heartbeats. On the next wake, it resumes the existing conversation with `--resume` so the agent retains context.

Session resume is cwd-aware: if the working directory changed since the last run, a fresh session starts instead.

If resume fails with an unknown session error, the adapter automatically retries with a fresh session.

## Skills Injection

The adapter symlinks Paperclip skills into the Gemini global skills directory (`~/.gemini/skills`). Existing user skills are not overwritten.

## Environment Test

Use the "Test Environment" button in the UI to validate the adapter config. It checks:

- Gemini CLI is installed and accessible
- Working directory is absolute and available (auto-created if missing and permitted)
- API key/auth hints (`GEMINI_API_KEY` or `GOOGLE_API_KEY`)
- A live hello probe (`gemini --output-format json "Respond with hello."`) to verify CLI readiness
