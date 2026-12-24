# `@paperclipai/plugin-pcplace`

PC Place sandbox provider plugin for Paperclip.

[PC Place](https://pc.place) PCs are Linux VMs (Ubuntu 24.04, root through `sudo`, Docker, Chrome on a desktop you can
watch in the browser, Claude Code preinstalled) billed by the minute. Paused, a PC keeps its memory and disk and pays
for storage only; it resumes in seconds where it was. This plugin makes one PC per lease through the PC Place API and
runs commands on it over SSH.

Like the other sandbox providers, this package lives in the Paperclip monorepo but is excluded from the root `pnpm`
workspace and installs like a standalone npm package.

## Install

From a Paperclip instance, install:

```text
@paperclipai/plugin-pcplace
```

## Configuration

Configure it from `Instance Settings -> Environments`.

- **API token**: the `pcp_...` token from your first PC's welcome email (PC Place makes your first PC through its
  checkout, which saves your card; the API makes the rest). `PCPLACE_API_TOKEN` is the host-level fallback.
- **SSH private key**: any OpenSSH private key. The plugin puts its public half on each PC it makes, so nothing has
  to be registered ahead. Or leave it blank and set `sshIdentityFile` to a key on the host (with its `.pub` beside it).
- **Size**: `1gb` to `32gb` of memory (default `4gb`; `8gb` is 2 vCPU and 50 GB disk).
- **Reuse lease**: on release, pause the PC instead of deleting it, and resume it for the next run. Memory, disk and
  running processes are kept.

What the plugin does:

- Acquire: `POST /v1/pcs` (size, a generated name like `paperclip-3f9a1c`, the SSH public key), polls
  `GET /v1/pcs/{name}` until it is `running`, waits for SSH, runs the setup script, and creates the workspace
  (default `/home/pc/paperclip-workspace`).
- Setup: PC Place PCs have git, tar and Claude Code but not Node, so by default the plugin installs Node 24 from
  nodesource when it is missing. User `pc` has passwordless `sudo`. Set `setupScript` to replace it.
- Execute: `ssh -p <ssh_port> pc@<name>.on.pc.place`, with `/etc/profile` and `~/.profile` sourced, so
  `~/.local/bin` (Claude Code) is on `PATH`. Each remote command runs under GNU `timeout`, so it stops on the PC at
  the deadline; a local timer backs it up. A `timeoutMs` of 0 or none means the configured `timeoutMs` (default
  300000), never no deadline.
- Output: the plugin keeps at most `maxOutputBytes` (default and maximum 8 MiB) of each of stdout and stderr. A
  command that prints more is stopped: the plugin closes the SSH connection, then stops the command's own systemd
  scope on the PC (`paperclip-cmd-<id>.scope`: SIGTERM, 2 seconds, `cgroup.kill`) and confirms it is empty before it
  returns; if it cannot confirm that, execute throws. The result keeps the first `maxOutputBytes` bytes, `stderr`
  ends with a `[pcplace] ... exceeded the ...-byte cap` line, `exitCode` is `null`, and the metadata has
  `outputTruncated: true` and `outputLimitExceeded` (`stdout` or `stderr`).
- Release: pause (`reuseLease: true`) or delete. Stop pauses. Release, stop and destroy return a receipt only after
  PC Place confirms the PC is paused or gone.
- Cancel: a paused PC keeps its memory, so before release or stop pauses a cancelled run's PC
  (`cancelActiveWork`), the plugin stops every process its commands started. Each command runs in a transient
  systemd user scope under `paperclip.slice` (`systemd-run --user --scope`; PC Place keeps linger on for user `pc`),
  so the slice's cgroup holds daemons, double-forked and `sudo` children too. Cancel sends them `SIGTERM`, writes
  `cgroup.kill` after 10 seconds, and confirms the cgroup is empty. If it cannot confirm that (a process survives,
  the cgroup can't be read, the PC has no systemd user manager, or SSH fails or times out twice), it throws and does
  not pause. A PC that was already paused is started first, so nothing frozen in it resumes.
- Resume: `POST /v1/pcs/{name}/start`; a PC that no longer exists is reported as an expired lease.
- Inspect: `GET /v1/pcs/{name}`: running is `active`, paused is `stopped`, and a missing PC is `destroyed`.
- Probe: makes a real PC and deletes it, which is billed for the minutes it runs. If the delete fails after 3
  tries, the probe fails and names the PC. A PC that fails to start is deleted with the same 3 tries; if that
  fails too, the error (`PcPlaceCleanupError`, with `pcName`) names the PC and says it may still be billed.

Each PC runs on your PC Place account and is billed by the minute while it runs; pausing stops the compute charge.

## Local development

```bash
cd packages/plugins/sandbox-providers/pcplace
pnpm install --ignore-workspace --no-lockfile
pnpm build
pnpm test
pnpm typecheck
```

Live test against a PC you already have (resume, setup, execute, pause, resume):

```bash
PCPLACE_API_TOKEN=pcp_... PCPLACE_LIVE_PC=my-pc PCPLACE_LIVE_KEY=$HOME/.ssh/id_ed25519 \
  npx vitest run src/plugin.live.test.ts
```
