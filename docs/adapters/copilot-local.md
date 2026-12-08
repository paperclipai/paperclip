---
title: GitHub Copilot CLI
summary: GitHub Copilot CLI local adapter setup and configuration
---

The `copilot_local` adapter runs the GitHub Copilot CLI (`copilot`) on the machine that hosts Paperclip, using the Copilot account already signed in there. It reads the models your account can use straight from the CLI, resumes sessions across heartbeats, delivers Paperclip skills per run, controls reasoning effort, reports token and AI-credit usage per run, and runs on local, SSH and sandbox execution targets.

`copilot_local` is not the **GitHub Copilot** runtime in Paperclip Runner (`copilot_runtime`). That runtime runs Copilot through ACP on a runner and authenticates with a token; it does not use the CLI or the login on the Paperclip host. Choose `copilot_local` to run the CLI you already have installed, under your own Copilot plan.

## Prerequisites

- GitHub Copilot CLI installed (`copilot` command available; `npm install -g @github/copilot`). The Paperclip Docker image already includes it.
- A Copilot plan that includes the CLI, authenticated through one of:
  - `copilot login` (credentials and state live under `$COPILOT_HOME`, default `~/.copilot/`)
  - A GitHub token in the adapter env or the server shell: `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, in that order of precedence. A token wins over the stored login. A managed GitHub connection bound to the agent supplies `COPILOT_GITHUB_TOKEN` the same way.
  - Bring your own key: `COPILOT_PROVIDER_BASE_URL` (plus `COPILOT_PROVIDER_TYPE` and `COPILOT_PROVIDER_API_KEY`) in the adapter env. Copilot then talks to that provider and needs no GitHub login. These runs are recorded as API usage billed by the provider, not as subscription usage.

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | No | Default working directory for the agent process (absolute path; created automatically if missing when permissions allow) |
| `model` | string | No | Copilot model id (for example `claude-sonnet-5.5`, `gpt-6.2-sol`) or `auto`. Defaults to `auto`, which lets Copilot choose a model for each run. |
| `effort` | string | No | Reasoning effort (`none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`), forwarded as `--reasoning-effort`. Models ignore levels they do not support. |
| `promptTemplate` | string | No | Prompt used for all runs |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt. Sibling files in the same directory (`HEARTBEAT.md`, `SOUL.md`, `TOOLS.md`) are made readable via `--add-dir` on local runs. |
| `command` | string | No | CLI command override. Defaults to `copilot`. |
| `extraArgs` | string[] | No | Additional CLI arguments appended to every run, for example `--deny-tool 'shell(rm)'`. Flags the adapter owns (`-p`/`--prompt`, `-i`/`--interactive`, `--output-format`, `-r`/`--resume`, `--continue`, `--session-id`, `--connect`, `--usage-output-file`, `--acp`) are ignored. |
| `dangerouslySkipPermissions` | boolean | No | Defaults to `true`, which passes `--allow-all` so Copilot can use any tool, path and URL without asking. Set it to `false` to leave `--allow-all` out; the run then refuses every tool request that no `extraArgs` rule approves. See [Permissions](#permissions). |
| `env` | object | No | Environment variables (supports secret refs) |
| `timeoutSec` | number | No | Process timeout (0 = no timeout) |
| `graceSec` | number | No | Grace period before force-kill (default 20) |

## Models

The model picker lists the models your Copilot account can use, read live from the CLI with `copilot --acp` (Claude, GPT, Gemini, Grok and others, depending on your plan, plus `auto`). The **Refresh models** button in the picker asks the CLI again, for example after a new model is released to your plan.

- The catalog is cached for ten minutes. A failed lookup is remembered for 15 seconds before the CLI is asked again.
- If the CLI cannot be reached when nothing has been cached yet, the picker shows a short built-in list instead and a warning is logged. A catalog that was read successfully keeps being served if a later refresh fails.
- Discovery opens a Copilot session from a neutral temporary directory. The CLI keeps that empty session (`client_name: github/acp` in its `workspace.yaml`) under `$COPILOT_HOME/session-state`, and the adapter does not delete it. That is why the catalog is cached and only re-read on demand.
- A model the account cannot use fails the run with `model_not_found`. Pick another model, or `auto`.
- The list comes from the Copilot account signed in on the Paperclip host, and is the same for every agent, because Paperclip's model-discovery hook takes no agent settings. An agent that signs in with another account (its own `COPILOT_HOME`, or a token in `env`) or runs in a remote environment can see models that its account does not have, or miss models that it does. For those agents, choose **Use manual model** in the picker and type the model id. **Test environment** then checks that model on the agent's own target and reports `copilot_hello_probe_model_unavailable` when it is not available there.

## Headless Execution

Runs execute as `copilot --output-format json --stream off --allow-all --no-ask-user`, plus `--model`, `--reasoning-effort`, `--resume <sessionId>` and `--add-dir <instructions-dir>` when they apply, and `--usage-output-file <file>` to collect usage. `--allow-all` is left out when `dangerouslySkipPermissions` is `false`. The prompt is passed on stdin. The adapter sets a headless-safe environment (`NO_COLOR=1`, `COPILOT_AUTO_UPDATE=false`) so an unattended run never waits on a prompt or downloads a CLI update; values you set in `env` win.

The run transcript shows assistant text, reasoning, tool calls and results, and the model Copilot picked when the model is `auto`.

## Permissions

By default `dangerouslySkipPermissions` is `true` and every run passes `--allow-all`. Copilot then runs any shell command, edits any file and reaches any URL on the host without asking. An unattended run has nobody to answer a prompt, so this is the mode in which an agent can do real work. Treat the host account and the working directory as the limit of what a run can change.

- **Narrow it and keep it on.** `--deny-tool` rules in `extraArgs` still win over `--allow-all`, for example `--deny-tool 'shell(git push)'` or `--deny-tool 'write(.env)'`.
- **Turn it off.** Set `dangerouslySkipPermissions` to `false` (the **Skip permissions** switch in the agent form) to leave `--allow-all` out. The run still passes `--no-ask-user`, so Copilot cannot ask anyone either. It denies every tool request that no rule approves, and runs only the commands it recognizes as read-only. The agent can read the workspace and answer, but it cannot edit files or run most commands. Copilot still exits normally, so a refusal shows in the transcript and in the agent's own report, not as a failed run.
- **Approve only what you choose.** With the switch off, list the access the agent needs in `extraArgs`, for example `--allow-tool 'shell(git:*)'`, `--allow-tool 'write'`, `--allow-url 'https://github.com'` or `--add-dir /data`. Everything you do not list stays refused.
- **Environment override.** `COPILOT_ALLOW_ALL` set in `env` is a separate Copilot setting, and the switch does not clear it.

## Instructions Bundle

When `instructionsFilePath` points at a managed instruction bundle, the entry file (for example `AGENTS.md`) is prepended to the prompt along with a directive that names its sibling files (`HEARTBEAT.md`, `SOUL.md`, `TOOLS.md`). On local runs the containing directory is exposed to Copilot through `--add-dir`, so the agent can open those companion files instead of only seeing the entry file.

## Session Persistence

The adapter captures the Copilot session id from the run and persists it between heartbeats. On the next wake it resumes the conversation with `--resume <session_id>` so the agent keeps its context.

Resume is working-directory aware: if the working directory changed since the last run, a fresh session starts instead. If Copilot no longer knows the saved session, the run is retried once in a fresh session.

## Usage and Cost

Token usage and AI credits are reported for each run. Copilot's usage output is cumulative for a session, so the adapter keeps the last totals it saw with the saved session and subtracts them on the next resumed run. A fresh session reports its full totals. Copilot counts cache reads inside its input tokens; the adapter reports them as cached input and keeps the rest as input, so no token is counted twice. If the usage file cannot be read, for example after a killed process or a failed remote read, the run is recorded without token counts, and the next run of the same session reports what it missed. Accounting is marked incomplete only when the process did not exit cleanly, so Paperclip can settle it once the stopped process is verified. A clean exit is always settled at once, because nothing more can arrive.

Runs are recorded as subscription usage; Copilot does not report a dollar cost. Each run, and each environment-test probe, is a billable Copilot request against your plan's quota. With `auto`, Copilot picks the model per run, so a run that lands on a heavier model can use more of the quota than one on a lighter model.

## Skills Delivery

Desired Paperclip skills are linked into a per-run directory that is handed to Copilot through `COPILOT_SKILLS_DIRS`, so the skills in your own `~/.copilot` are left untouched. On remote runs the same directory is uploaded to the target and `COPILOT_SKILLS_DIRS` points at the uploaded copy. A `COPILOT_SKILLS_DIRS` you already set in `env` is kept, and the per-run directory is appended to it. Copilot reads the variable as a comma-separated list, so a per-run directory whose path contains a comma is skipped and the run logs a warning.

### Control-plane skill

`paperclipai agent local-cli <agentRef> -C <companyId>` installs the Paperclip control-plane skills into `~/.copilot/skills` (honoring `COPILOT_HOME`), alongside the existing Codex, Claude and Kimi targets, so a Copilot session you start yourself knows the Paperclip API. Pass `--no-install-skills` to skip. This is independent of the per-run delivery above.

## Remote and Sandbox Targets

On SSH and sandbox targets the CLI runs inside the target, so the login on the Paperclip host does not apply there. Set `COPILOT_GITHUB_TOKEN` (or `GH_TOKEN`) in the adapter env, or bind a GitHub connection, so the remote CLI can authenticate. On sandbox targets the environment test installs the CLI with `npm install -g @github/copilot` when it is missing.

## Environment Test

Use the "Test Environment" button in the UI to validate the adapter config. It checks:

- Working directory is absolute and available (auto-created if missing and permitted)
- The `copilot` command resolves, and `copilot --version` runs
- Authentication material is present: a token or bring-your-own-key variable, or the login stored under `$COPILOT_HOME`. A remote host's stored login cannot be inspected, so on remote targets only the environment is checked and the hello probe covers the rest.
- A live hello probe (`Respond with hello.`) with the same model, effort and flags a run uses. It counts against your Copilot quota and is skipped when `command` is not `copilot`.

## Notes

- Authentication, quota and available models all come from the signed-in Copilot account, so the list of models and what each costs varies by plan.
