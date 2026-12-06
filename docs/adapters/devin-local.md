---
title: Devin
summary: Devin CLI local adapter setup and configuration
---

The `devin_local` adapter runs the Devin CLI in print mode (`devin -p`). It is a
thin wrapper that spawns one `devin` process per turn, captures the final
markdown response from stdout, and parses the ATIF transcript produced by
`--export` for session ids and token counts.

## Prerequisites

- Devin CLI installed (`devin` command available)
- `devin setup` completed so the Devin config directory exists (`$XDG_CONFIG_HOME/devin`, default `~/.config/devin`)
- `AGENTS.md` placed in the adapter's `cwd` for project-specific instructions

## Configuration Fields

| Field                   | Type     | Required | Description                                                                                                                                                                                                                                                                                 |
| ----------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`               | string   | No       | Path to the `devin` CLI. Defaults to `devin`.                                                                                                                                                                                                                                               |
| `cwd`                   | string   | No       | Absolute working directory. Devin loads `AGENTS.md` from here. When omitted, Paperclip resolves the workspace for each run (the project/task workspace wins; `agent_home` context still honors an explicit `cwd`). There is no `$HOME` execution fallback. A run with neither fails fast. |
| `model`                 | string   | No       | Devin model family or exact `model_uid`. Empty lets Devin pick its own default.                                                                                                                                                                                                             |
| `permissionMode`        | string   | No       | `auto`, `normal`, `accept-edits`, `smart`, `dangerous`, or `autonomous`. Forwarded unchanged to the CLI, which validates it (rollout-gated modes like `smart` degrade to `normal` with a warning). Defaults to `auto`, the CLI's own default; choose `dangerous` for fully unattended runs. |
| `respectWorkspaceTrust` | boolean  | No       | Defaults to `false`. Passes `--respect-workspace-trust false` so Devin can run in a fresh directory without an interactive trust prompt.                                                                                                                                                    |
| `sandbox`               | boolean  | No       | Defaults to `false`. When enabled, `--sandbox` is always passed; the CLI then runs with the `autonomous` permission mode regardless of `permissionMode`, and the adapter logs that coercion.                                                                                                |
| `contextSize`           | string   | No       | `default` or `1m`. Only shown when discovered models offer extended context.                                                                                                                                                                                                                |
| `fastMode`              | boolean  | No       | Use the faster, higher-cost lane when the model offers one.                                                                                                                                                                                                                                 |
| `priority`              | boolean  | No       | Use priority processing when the model offers a priority lane.                                                                                                                                                                                                                              |
| `timeoutSec`            | number   | No       | Run timeout in seconds. Defaults to `1800`; `0` disables the timeout entirely.                                                                                                                                                                                                              |
| `graceSec`              | number   | No       | SIGTERM grace period. Defaults to `15`.                                                                                                                                                                                                                                                     |
| `exportPath`            | string   | No       | Optional absolute path for the ATIF transcript. Defaults to a temp file.                                                                                                                                                                                                                    |
| `extraArgs`             | string[] | No       | Additional `devin` CLI arguments appended after the managed args.                                                                                                                                                                                                                           |
| `env`                   | object   | No       | Environment variable overrides (supports secret refs).                                                                                                                                                                                                                                      |

`model`, `thinkingEffort`, and `timeoutSec` are rendered by the board's native
"Permissions & Configuration" section for local adapters, so they do not appear
in the per-adapter config form.

Thinking effort tiers are per model family. The adapter reports each base
model's supported tiers on the models route (`efforts` on each entry), and the
board's Thinking effort dropdown offers only those tiers plus Auto. An explicit
`thinkingEffort` the selected family does not offer is rejected at run time
with an error naming the legal tiers; `auto` (the default) is always accepted.

## Invocation

For each turn the adapter runs a command shaped like:

```sh
devin \
  --respect-workspace-trust false \
  --model <model_uid> \
  --permission-mode <mode> \
  --export <atif-path> \
  --prompt-file <prompt-path> \
  -p
```

`--permission-mode` is omitted when `permissionMode` is unset (the CLI default
`auto` applies), and `--sandbox` is added after `--model` when `sandbox` is
enabled. For resume, the `-r <sessionId>` flag is inserted before `-p`:

```sh
devin \
  --respect-workspace-trust false \
  --model <model_uid> \
  --permission-mode <mode> \
  --export <atif-path> \
  -r <sessionId> \
  --prompt-file <prompt-path> \
  -p
```

In Agent Chat conversations the adapter uses Paperclip's conversation prompt template (unless `promptTemplate` is configured) and includes the server's task-context markdown; fresh sessions also receive the task's initial communication guidance.

## Session Persistence

Sessions are persisted through the adapter's `sessionCodec`. It stores the Devin
`sessionId` and the `cwd` it was created in. Resume is only attempted when the
stored `cwd` matches the current run's `cwd`, preventing cross-project session
contamination. If the stored session is unknown or stale, the adapter starts a
fresh session and clears the stored params.

## Instructions

Devin loads `AGENTS.md` from the `cwd` automatically; when the effective
instructions entry file resolves to `<cwd>/AGENTS.md`, the adapter leaves that
auto-load untouched. For any other path — the common case for Paperclip-managed
instruction bundles, whose files live in a per-agent instructions directory —
the adapter delivers the bundle in the prompt: the entry file's content is
prepended, and a directive names its directory as authoritative for sibling
files such as `HEARTBEAT.md`, `SOUL.md`, and `TOOLS.md`. Devin reads those
siblings with its normal file tools; no extra CLI flag exists or is needed. If
a configured entry file cannot be read, the run fails fast with a clear error
before the Devin CLI starts — the agent never runs without its managed
instructions.

## Skills

Desired Paperclip skills are symlinked into `<cwd>/.devin/skills/` only while
a run needs them: the links are staged before the Devin CLI spawns and
removed when the run exits (success, failure, or timeout). This is the
directory the Devin CLI scans for project skills. The operator's global
`~/.config/devin/skills` home is never read or written by the adapter, so
skills installed by the operator or other agents are left intact.

Concurrent runs sharing a working directory share skill discovery for the
overlap. Cleanup is reference-counted: each run writes a lease file under the
OS temp dir (keyed by the resolved cwd, never inside the workspace), and a
link is removed only when no live lease still holds it. Once a run's Devin
child has spawned, the lease follows the child's pid, so it stays valid for
the whole run even across a Paperclip server restart. Stale leases left by
crashed runs are detected via pid liveness plus a per-process token and
deleted, so leftover managed links from crashed runs or earlier builds of
this adapter are removed by the next run in that cwd. Foreign directories
and unrecognized links are always preserved, and a name occupied by an
external installation produces a warning instead of an overwrite. The
operational Paperclip skill remains selected when available.

The workspace controls `<cwd>/.devin`, so staging writes only to real
directories inside the workspace. If `.devin` or `.devin/skills` is a symlink,
is not a directory, or resolves outside the working directory, the run skips
skill staging and logs why instead of following the link.

`listSkills` / `syncSkills` report a configured-for-run view (`ephemeral`
mode): the desired set is stored in the agent config and materializes in the
workspace for the duration of each run. They never touch the filesystem.

## Usage and Cost Reporting

Usage is read from the ATIF file written by `--export`. Cost is computed per
step at each step's own model rates (the ATIF's per-step `generation_model`),
then summed; cached tokens are never billed at the full input rate. ATIF
prompt counts include cache reads, so the reported `inputTokens` subtracts
them and `cachedInputTokens` carries them (total = input + cached + output).
When step
coverage is partial, the run reports `costUsd: null` with a `devinCoverageGap`
marker rather than a partial sum. Free-lane models report `costUsd: 0` with
`billingType: subscription_included`. A per-model breakdown lands in
`resultJson.devinModelBreakdown`.

## Environment Test

Use the "Test Environment" button in the UI to validate the adapter config. It checks:

- `devin` binary is installed and runnable
- `cwd` is absolute (warns if it does not exist yet); when `cwd` is unset, the check notes that Paperclip resolves the working directory per run
- the Devin config directory (`$XDG_CONFIG_HOME/devin`, default `~/.config/devin`) is present
- `AGENTS.md` exists in `cwd` (warns if missing)
- `devin models list` works and the catalog can be parsed
- the CLI advertises `--print` and `--export`

## Credential Topology

`devin_local` uses host-owned configuration. The Devin CLI reads credentials and
settings from `$XDG_CONFIG_HOME/devin` (default `~/.config/devin`). Paperclip wake context travels in the run prompt; the adapter does not export
`PAPERCLIP_WAKE_PAYLOAD_JSON`. Scalar `PAPERCLIP_*` variables such as
`PAPERCLIP_TASK_ID`, `PAPERCLIP_WAKE_REASON`, and `PAPERCLIP_RUN_ID` stay in the
environment, and the agent can use plain `curl` with them to drive its own issue.

The `PAPERCLIP_API_KEY` seen by the agent is not a long-lived bearer credential.
It is a local agent JWT that the server mints per run: bound to the agent id,
the company id, and the run id, with a TTL (default 48 hours, configurable via
`PAPERCLIP_AGENT_JWT_TTL_SECONDS`). The prompt text names the variable only —
the token value never appears in prompts or transcripts.

## Model Discovery

The model catalog is refreshed live from `devin models list --format json`.
At run time, discovery uses the agent's configured `env` (for example `PATH`
or `XDG_CONFIG_HOME`), the same values the Devin child receives, and caches
each environment's catalog separately. If
the CLI is unavailable or unauthenticated, the board shows a visible load error
with a Retry/Refresh affordance (which calls the adapter's `refreshModels` hook
to bypass the cache); a previously chosen model ID is preserved and can still
be entered manually. A malformed catalog response fails discovery with an
actionable error rather than silently producing an empty list.

## Fusion selection

Fusion pairs an orchestrator model with a worker (Sidekick) model in a single
exact `model_uid`. In the Devin model field, choose the **Fusion** strategy and
narrow with the four filters (orchestrator model, orchestrator effort, worker
model, worker effort), then pick the exact **Combination**. When the filters
already identify a single combination it is selected for you; an ambiguous or
opaque entry always requires an explicit combination choice.

- Bare `fusion` is incomplete. The board's model-selection forms and adapter
  config builder reject it; execution rejects it before launching Devin.
- An exact Fusion UID already encodes both roles and efforts; the generic
  `thinkingEffort`, `contextSize`, `fastMode`, and `priority` controls are
  hidden and stripped for a deliberate Fusion selection.
- An empty model inherits the Devin CLI configuration, which may itself select
  Fusion.
- Fusion run-cost reporting may exclude worker usage. Published token rates are
  not a verified total run cost; budget reporting can therefore be incomplete.
