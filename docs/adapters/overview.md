---
title: Adapters Overview
summary: What adapters are and how they connect agents to Paperclip
---

Adapters are the bridge between Paperclip's orchestration layer and agent runtimes. Each adapter knows how to invoke a specific type of AI agent and capture its results.

## How Adapters Work

When a heartbeat fires, Paperclip:

1. Looks up the agent's `adapterType` and `adapterConfig`
2. Calls the adapter's `execute()` function with the execution context
3. The adapter spawns or calls the agent runtime
4. The adapter captures stdout, parses usage/cost data, and returns a structured result

## Built-in Adapters

| Adapter | Type Key | Description |
|---------|----------|-------------|
| [Claude Code](/adapters/claude-local) | `claude_local` | Runs Claude Code CLI locally, with a native ACP engine when available |
| [Codex](/adapters/codex-local) | `codex_local` | Runs OpenAI Codex CLI locally, with a native ACP engine when available |
| [Google Antigravity](/adapters/antigravity) | `paperclip_runner` (`antigravity`) | Runs Google's pinned Antigravity ACP server (`1.5.2`) via Paperclip Runner with Gemini 4 and Gemini 3.8 Flash |
| [Gemini CLI](/adapters/gemini-local) | `gemini_local` | Runs Gemini CLI locally (experimental — adapter package exists, not yet in stable type enum) |
| [Kimi Code CLI](/adapters/kimi-local) | `kimi_local` | Runs Kimi Code CLI locally through ACP, with explicitly selectable headless `-p` mode |
| OpenCode | `opencode_local` | Runs OpenCode CLI locally (multi-provider `provider/model`) |
| Cursor | `cursor` | Runs Cursor in background mode |
| Pi | `pi_local` | Runs an embedded Pi agent locally |
| Hermes | `hermes_local` | Runs the local Hermes CLI through `@paperclipai/hermes-paperclip-adapter` |
| Hermes Gateway | `hermes_gateway` | Calls an already-running Hermes API server through `@paperclipai/hermes-paperclip-adapter/gateway` |
| OpenClaw Gateway | `openclaw_gateway` | Connects to an OpenClaw gateway endpoint |
| [Process](/adapters/process) | `process` | Executes arbitrary shell commands |
| [HTTP](/adapters/http) | `http` | Sends webhooks to external agents |

## Permission prompts and unattended runs

Local CLI adapters run without a person at the terminal. Most default to the
CLI's unattended or auto-approve mode. The field that controls this depends on
the adapter. For adapters with both an ACP engine and a CLI engine, it also
depends on the engine. `engine` defaults to `acp` for `claude_local`,
`codex_local`, `gemini_local`, and `kimi_local`. Set `engine: "cli"` to use the
CLI engine.

| Adapter | Default behavior | Keep the CLI's own approval checks |
|---------|------------------|------------------------------------|
| `claude_local` | ACP engine: `permissionMode` defaults to `approve-all`. CLI engine: `dangerouslySkipPermissions` defaults to `true` and passes `--dangerously-skip-permissions`. | ACP engine: set `permissionMode` to `approve-reads` or `deny-all`. CLI engine: set `dangerouslySkipPermissions: false`. |
| `codex_local` | ACP engine: `permissionMode` defaults to `approve-all`. CLI engine: `dangerouslyBypassApprovalsAndSandbox` defaults to `true` and passes `--dangerously-bypass-approvals-and-sandbox`. | ACP engine: set `permissionMode` to `approve-reads` or `deny-all`. CLI engine: set `dangerouslyBypassApprovalsAndSandbox: false`. |
| `gemini_local` | ACP engine: `permissionMode` defaults to `approve-all`. CLI engine: always passes `--approval-mode yolo`. | ACP engine: set `permissionMode` to `approve-reads` or `deny-all`. The CLI engine has no setting that turns off `yolo` approval mode. |
| `cursor` | Paperclip adds `--yolo` unless `extraArgs` already contains `--trust`, `--yolo`, `-f`, or `--trust=...`. | Add `--trust` to `extraArgs`. Paperclip then skips the automatic `--yolo`. |
| `opencode_local` | `dangerouslySkipPermissions` defaults to `true`, which injects a runtime config with `permission=allow` for all tools and connections. | Set `dangerouslySkipPermissions: false` to omit the injected `permission=allow` config. |
| `grok_local` | `alwaysApprove` defaults to `true` and passes `--always-approve`. | Set `alwaysApprove: false` to omit `--always-approve`. A configured `permissionMode` still passes `--permission-mode`. |
| `kimi_local` | ACP engine: `permissionMode` defaults to `approve-all`. The CLI engine runs `kimi -p` without an approval mode. | ACP engine: set `permissionMode` to `approve-reads` or `deny-all`. |
| `pi_local` | Runs headless with `-p` and keeps the read, bash, edit, write, grep, find, and ls tools enabled. It has no permission-prompt field. | Not configurable in the adapter. |

- On the ACP engine, `permissionMode` accepts `approve-all` (default),
  `approve-reads`, or `deny-all`. `default` and unknown values resolve to
  `approve-all`.
- On the ACP engine, `nonInteractivePermissions` sets the fallback when an agent
  asks for permission outside an interactive session: `deny` (default) or
  `fail`.
- On the `codex_local` CLI engine, `extraArgs` that set a sandbox, profile,
  `--full-auto`, or an approval or network restriction also stop the default
  bypass. See [Codex](/adapters/codex-local).
- Plugin and gateway adapters (`hermes_local`, `hermes_gateway`,
  `openclaw_gateway`, `process`, and `http`) start another runtime or call an
  external service. Configure approvals in that runtime.

## Credential ownership for sandbox targets

Local CLI adapters can run on the Paperclip host, SSH targets, or managed
sandbox targets. The adapter decides which credential home is authoritative
before the CLI starts:

| Adapter | Credential topology | Which credential file wins on managed sandbox targets |
|---------|---------------------|-------------------------------------------------------|
| [`codex_local`](/adapters/codex-local) | Host-owns-auth for Paperclip-managed `CODEX_HOME` | A host-owned `auth.json` is symlinked into the managed `CODEX_HOME` and uploaded to the sandbox. If a per-agent `OPENAI_API_KEY` is configured, Paperclip writes an API-key `auth.json` instead and that file wins. A login baked into the sandbox image is shadowed because Codex runs with Paperclip's uploaded `CODEX_HOME`. |
| [`claude_local`](/adapters/claude-local) | Snapshot-owns-auth for managed remote Claude config | A configured `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (agent or environment env) wins over any stored login. Otherwise Paperclip uploads only sanitized settings and skill/runtime assets, and when the remote managed config has no Claude credential files it copies `.credentials.json` or `credentials.json` from the sandbox image's own `$HOME/.claude`, so the image's login wins. |

Worked examples:

- **Codex sandbox with host ChatGPT login:** the host `~/.codex/auth.json`
  is symlinked into the managed home, then uploaded as the sandbox
  `CODEX_HOME`. Codex reads that uploaded file and does not use any
  `auth.json` already present inside the sandbox image.
- **Claude sandbox with image login:** Paperclip materializes a remote
  `CLAUDE_CONFIG_DIR`, then fills missing `.credentials.json` /
  `credentials.json` from the sandbox image's own `$HOME/.claude`. The
  snapshot's Claude login is the credential source for the run.

### OpenCode sandbox memory pressure

On managed Linux sandboxes, the Legacy OpenCode adapter adds a local plugin through
OpenCode's [`shell.env` hook](https://opencode.ai/docs/plugins/#inject-environment-variables).
The hook supplies a Bash startup file only to shell subprocesses. It sets their
Linux `oom_score_adj` to `1000`, so the kernel prefers to kill memory-heavy tool
commands before OpenCode when the sandbox runs out of memory.

An existing `BASH_ENV` takes precedence. Local and SSH execution keep their
existing behavior. The guard does not increase the sandbox memory limit, apply
to other shells, or prevent OpenCode itself from exhausting memory. If the
runtime cannot set the process preference, the command still runs.

### Network settings for remote setup commands

A run on a sandbox or an SSH target gets only its own environment. When Paperclip
installs or checks an agent program there, or tests OpenCode or Pi there, it also
passes these settings from the server process:

- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, and their lowercase forms
- `NPM_CONFIG_REGISTRY` and `npm_config_registry`

A setting from the agent, project or environment takes precedence. Paperclip does not
pass a registry URL that contains a username or a password. Configure that registry on
the environment or the agent. A proxy URL that contains a login is passed as it is. To use
a different proxy, set it on the environment or the agent. When an instance allows only
managed sandboxes, Paperclip passes none of these settings.

### Hermes local vs gateway

Use `hermes_local` when Paperclip should start the local `hermes` CLI on the
same host for each heartbeat. Use `hermes_gateway` when Hermes is already
running as an HTTP/SSE API server and Paperclip should call that server instead
of spawning a process. Both type keys are stable built-ins.

The unified Hermes package owns both built-in adapters. The older
`@paperclipai/adapter-hermes-gateway` package remains only as a deprecated
compatibility shim that re-exports the gateway entrypoints for one release.
New plugin overrides should target `@paperclipai/hermes-paperclip-adapter` and
set the desired type key (`hermes_local` or `hermes_gateway`).

### External (plugin) adapters

These adapters ship as standalone npm packages and are installed via the plugin system:

| Adapter | Package | Type Key | Description |
|---------|---------|----------|-------------|
| Droid | `@henkey/droid-paperclip-adapter` | `droid_local` | Runs Factory Droid locally |

## External Adapters

You can build and distribute adapters as standalone packages — no changes to Paperclip's source code required. External adapters are loaded at startup via the plugin system.

```sh
# Install from npm via API
curl -X POST http://localhost:3102/api/adapters \
  -d '{"packageName": "my-paperclip-adapter"}'

# Or link from a local directory
curl -X POST http://localhost:3102/api/adapters \
  -d '{"localPath": "/home/user/my-adapter"}'
```

See [External Adapters](/adapters/external-adapters) for the full guide.

## Adapter Architecture

Each adapter is a package with modules consumed by three registries:

```
my-adapter/
  src/
    index.ts            # Shared metadata (type, label, models)
    server/
      execute.ts        # Core execution logic
      parse.ts          # Output parsing
      test.ts           # Environment diagnostics
    ui-parser.ts        # Self-contained UI transcript parser (for external adapters)
    cli/
      format-event.ts   # Terminal output for `paperclipai run --watch`
```

| Registry | What it does | Source |
|----------|-------------|--------|
| **Server** | Executes agents, captures results | `createServerAdapter()` from package root |
| **UI** | Renders run transcripts, provides config forms | `ui-parser.js` (dynamic) or static import (built-in) |
| **CLI** | Formats terminal output for live watching | Static import |

## Choosing an Adapter

- **Need a coding agent?** Use `claude_local`, `codex_local`, `opencode_local`, `hermes_local`, or install `droid_local` as an external plugin
- **Need the richest live run feedback?** Use `claude_local`, `codex_local`, or `gemini_local` with `adapterConfig.engine` set to `acp` when the execution environment satisfies the ACP prerequisites — see [Feedback granularity](#feedback-granularity)
- **Need Hermes on another host or already running as a service?** Use `hermes_gateway`
- **Need to run a script or command?** Use `process`
- **Need to call a custom external service?** Use `http`
- **Need something custom?** [Create your own adapter](/adapters/creating-an-adapter) or [build an external adapter plugin](/adapters/external-adapters)

## Feedback Granularity

Adapter choice determines how much structured, live detail a run's transcript can show while the agent is still working. Every adapter's stdout is streamed to the run log and rendered live in the UI — including runs on sandbox execution targets, whose logs are tailed and delivered incrementally — but the *granularity* of what you see depends on the event stream the adapter emits.

Rough tiers, richest first:

1. **Native ACP engine (`claude_local`, `codex_local`, or `gemini_local` with `engine: "acp"`) — full structured event stream.** ACP emits a JSONL event per meaningful runtime moment: `acpx.session` (agent, mode, session identity), `acpx.status` (progress text plus context-window usage), `acpx.text_delta` (assistant/thinking token deltas), `acpx.tool_call` (tool title, call id, and status updates as the call progresses), `acpx.result` (stop reason summary), and `acpx.error` (code, message, retryability). The transcript renders these as live-updating message, thinking, tool, and status blocks, and repeated `acpx.tool_call` status updates fold into a single tool card instead of stacking duplicates.
2. **CLI wrappers (`claude_local`, `codex_local`, `cursor`, `opencode_local`, …).** These parse each CLI's own streaming JSON output. You get assistant text, tool calls/results, and a final usage/cost summary, but granularity is limited to what the CLI prints — some emit tool progress, others only call/finish pairs.
3. **Generic adapters (`process`, `http`).** Plain stdout/stderr lines with no structured transcript — you see raw output only.

**Recommendation:** use the native ACP engine on `claude_local`, `codex_local`, or `gemini_local` when the selected execution environment supports it. Rich ACP status events (including context usage) and incremental tool-call updates give the closest thing to watching the agent work locally.

## UI Parser Contract

External adapters can ship a self-contained UI parser that tells the Paperclip web UI how to render their stdout. Without it, the UI uses a generic shell parser. See the [UI Parser Contract](/adapters/adapter-ui-parser) for details.

### Cursor failure details

The Cursor CLI adapter uses structured error output first, then the first
nonempty diagnostic line. It skips the informational `cursor-retrieval: tracing
to ...` file-location notice. If the CLI exits unsuccessfully with only that
notice, the run shows the exit code. The original stdout and stderr remain in
the local run result and log for troubleshooting. Environment probes use the
same diagnostic selection. This does not change retry or success decisions.
