---
name: paperclip-setup
description: >
  Install, start, and diagnose a local Paperclip instance with the paperclipai
  CLI. Use when asked to set up Paperclip, start the server or UI, run health
  checks, change instance configuration, or start an isolated test instance.
---

# Set up and run Paperclip

Paperclip is a Node.js server and React UI that runs a team of AI agents. The
UI and API are served at `http://localhost:3100` by default. An embedded
PostgreSQL database is created automatically.

## Requirements

- Node.js 24.11 or newer.
- For source development: pnpm 9.15 or newer, and a Rust toolchain when the
  native Paperclip Runner is enabled (or set `PAPERCLIP_RUNNER_BINARY`).
- Local Claude or Codex subscription sign-in also needs Python 3 and the
  matching provider CLI on the host.

## Install and start

Quickstart with the defaults (embedded database, local disk storage):

```sh
npx paperclipai@latest onboard --yes
```

Other setup commands:

```sh
npx paperclipai onboard          # interactive: Quickstart or Advanced setup
npx paperclipai onboard --run    # onboard, then start immediately
npx paperclipai run              # onboard if needed, run doctor with repair, then start
npx paperclipai run --instance dev
```

If Paperclip is already configured, rerunning `onboard` keeps the existing
config. Use `paperclipai configure` to change settings.

To stop the browser from opening in headless or automated runs:

```sh
PAPERCLIP_NO_BROWSER=1 npx paperclipai onboard --yes
```

From a source checkout:

```sh
git clone https://github.com/paperclipai/paperclip.git
cd paperclip
pnpm install
pnpm dev
```

If `npx` reports `E404` for `paperclipai` and a private npm registry is
configured, use `npx --registry https://registry.npmjs.org paperclipai@latest onboard --yes`.

## Isolated test instance

`test-drive` starts a foreground instance that is already initialized with a
CEO agent. It does not install a service or create a first task.

```sh
ANTHROPIC_API_KEY=... npx paperclipai test-drive
OPENAI_API_KEY=... npx paperclipai test-drive --harness codex
npx paperclipai test-drive --data-dir ./tmp/paperclip-test --no-browser
```

Without `--data-dir`, each run gets a new retained temporary directory, and
its absolute path is printed at startup.

## Health checks and configuration

```sh
npx paperclipai doctor
npx paperclipai doctor --repair
npx paperclipai configure --section server
npx paperclipai configure --section secrets
npx paperclipai configure --section storage
npx paperclipai env
npx paperclipai allowed-hostname my-tailscale-host
```

`doctor` checks the server configuration, database connectivity, secrets
adapter, storage configuration, and missing key files.

The quickstart defaults to trusted local loopback mode. For authenticated or
private mode, pass a bind preset:

```sh
npx paperclipai@latest onboard --yes --bind lan
npx paperclipai@latest onboard --yes --bind tailnet
```

## Data locations and global options

| Data | Default path |
|------|--------------|
| Config | `~/.paperclip/instances/default/config.json` |
| Database | `~/.paperclip/instances/default/db` |
| Logs | `~/.paperclip/instances/default/logs` |
| Storage | `~/.paperclip/instances/default/data/storage` |
| Secrets key | `~/.paperclip/instances/default/secrets/master.key` |

- `--data-dir <path>` sets the local data root on setup and server commands
  such as `onboard`, `configure`, `doctor`, `env`, `db:backup`, and `run`.
  `install` does not accept it.
- `--instance <id>` selects an instance only on commands that accept it, such
  as `run` and `open`. For `onboard`, `configure`, `doctor`, and other setup
  commands without `--instance`, set `PAPERCLIP_INSTANCE_ID` (and optionally
  `PAPERCLIP_HOME`) instead, for example
  `PAPERCLIP_INSTANCE_ID=dev npx paperclipai@latest onboard`.
- `--api-base <url>`, `--api-key <token>`, `--profile <name>`, and `--json` apply to CLI commands.
- Never print or copy the secrets master key or API keys into logs or replies.

More detail: [CLI setup commands](https://github.com/paperclipai/paperclip/blob/master/docs/cli/setup-commands.md).
