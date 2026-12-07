# `@paperclipai/plugin-upstash-box`

Upstash Box sandbox provider for Paperclip. [Upstash Box](https://upstash.com/docs/box)
runs each sandbox as an isolated container with a shell, a filesystem and
agent CLIs preinstalled. This package lives alongside E2B, Daytona and the other
sandbox providers, outside the root pnpm workspace. It uses the
[`@upstash/box`](https://www.npmjs.com/package/@upstash/box) package.

## Build and install locally

Requires Node 24.11+, pnpm, and an installed Paperclip checkout.

```sh
cd packages/plugins/sandbox-providers/upstash-box
pnpm install --ignore-workspace --no-lockfile
pnpm typecheck
pnpm test
pnpm build
```

From the Paperclip checkout, with your instance running:

```sh
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin install /absolute/path/to/paperclip/packages/plugins/sandbox-providers/upstash-box
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin inspect paperclip.upstash-box-sandbox-provider
```

## Configure an environment

Configure Upstash Box under **Instance Settings -> Environments**, not from the
plugin page. Select the `upstash-box` provider.

- `apiKey`: an Upstash Box API key from the Upstash Console. Paperclip saves a
  pasted key as a company secret. `UPSTASH_BOX_API_KEY` on the Paperclip host is
  an optional fallback when the environment has no key.
- `reuseLease`: default `true`. The plugin pauses the box when the run ends, and
  the next run on the same issue resumes it. Files stay; running processes do
  not. The provider lease ID is the box ID, so it stays the same across resumes.
  Waking a paused box is much faster than creating one: in a benchmark from
  us-east-1, a short Claude turn took about 12 s with reuse and 24 s without. A
  paused box bills storage only, and Paperclip deletes it once no task can
  resume it. With `false`, the plugin deletes the box when the run ends.
- `snapshot`: optional snapshot ID. Each run starts from this snapshot, for
  example a box with your tools and repository already in place.
- `size`: `small` (2 vCPU / 4 GB, the default), `medium` (4 / 8) or `large`
  (8 / 16).
- `namePrefix`: box name prefix, `paperclip` by default.
- `timeoutMs`: default command deadline when a run sets none, 3600000 ms by
  default.

The default Upstash Box image is Debian 12 with Node, `sh`, `bash`, `tar`,
`git`, `claude`, `codex`, `opencode` and `agy` (Antigravity) on the PATH. It
meets [the sandbox runtime requirements](../SANDBOX-REQUIREMENTS.md) for these
CLIs without a setup step. The image does not include `gemini`, `agent`
(Cursor), `pi`, `grok` or `copilot`. To use one of them, start from a snapshot
that has it installed, or configure an install command in the adapter.

Commands run as `boxuser`, and npm's default global prefix (`/usr/local`) is
owned by root. So the plugin sets `NPM_CONFIG_PREFIX=/home/boxuser/.local` on
every command that does not set its own. `npm install -g` then works, including
the ACP servers the Claude and Codex adapters install on a fresh box
(`claude-agent-acp`, `codex-acp`). Adapters launch those through a login shell
with a HOME of their own, where `/etc/profile` resets PATH, so the plugin also
writes `/etc/profile.d/paperclip-box.sh` (with `sudo`, best effort). It puts
`/home/boxuser/.local/bin` on every login shell's PATH, and sets
`CLAUDE_CODE_EXECUTABLE=/opt/runner/bin/claude` unless the agent sets its own.
The Claude Code bundled with the `claude-agent-acp` that Paperclip installs is
older than current models require (Paperclip's Daytona image pins a newer one
at build time), so the ACP engine uses the Box image's Claude Code instead,
which Upstash keeps current.

Paperclip's Codex adapter does not install its ACP server (`codex-acp`) in a
sandbox; it only looks for it on PATH. So the plugin puts a small placeholder
at the end of PATH that installs `@agentclientprotocol/codex-acp@1.6.2` (the
version Paperclip pins) the first time an agent starts it, about 4 seconds,
then hands over to it; the real one comes first on PATH after that. Unless the
agent sets its own, `CODEX_PATH=/opt/runner/bin/codex` points `codex-acp` at the
image's Codex instead of the older one it bundles. Boxes that never run Codex
install nothing.

The Gemini and Kimi ACP engines run their own CLIs (`gemini --acp`, `kimi`),
which the default image does not include; use a snapshot with them installed.

The probe creates a box, checks `node`, prepares the workspace and deletes the
box. It uses real Upstash Box resources, and a probe whose box could not be
deleted reports a failure.

## Implemented behavior

- Boxes carry the labels `paperclip` and `pc-<hash>`, where the hash covers the
  company, environment and run. Box labels are limited to 20 characters, so the
  owner is a hash rather than the raw IDs. The API key stays in the plugin
  worker and never enters the box.
- A short command (deadline up to 60 s) runs as one plain exec request, and
  so does every file-sync script, which is never streamed. That takes about
  0.2 s, against 0.6–0.7 s to open an `exec.session` (a new WebSocket and TLS
  handshake each time). Paperclip runs dozens of such commands per turn
  (setup, file-backed stdin, bridge polling), so this roughly halves a turn's
  overhead. The command runs in a session of its own, `timeout` enforces its
  deadline in the box, and a PID file lets the plugin end its process tree
  after a deadline or cancellation. Its output arrives in one piece at the end
  (Box caps exec output at 16 MiB). stdin up to 64 KiB rides in the request.
- Any other command (a long one whose output is streamed to the run log, or
  one with more stdin) runs in its own `exec.session`, so it streams and a
  command that prints nothing for a long time is not cut off by HTTP client
  timeouts. Arguments are quoted, the environment is passed per command, stdin
  is written to the session, and stdout and stderr stay separate.
- Deadlines: `commandTimeoutMs` when present (`0` means no deadline), otherwise
  a positive `timeoutMs`, otherwise the configured default. On the deadline the
  plugin ends the session's process tree with SIGTERM and, after a grace period,
  SIGKILL, and returns `timedOut: true` with `exitCode: null`. A command that
  exits 124, 137 or 143 on its own is reported with that exit code and
  `timedOut: false`.
- The deadline runs from the moment the command starts, so the plugin's own
  checks on the running command count toward it. An exit that arrives before
  the deadline keeps its exit code, even if one of those checks is slow.
- When a deadline or a cancelling release ends a command, Execute resolves only
  after the command's process tree is gone. A child can ignore SIGTERM, so the
  plugin kills what remains of the session and confirms it is empty. If it
  cannot confirm that within 10 seconds, it pauses the whole box, which stops
  every process, before it throws, so the host's workspace export
  never runs next to a live writer. The box is marked unsafe before the pause
  starts, so no command (including the export) starts on it while the pause is
  pending, even when the host stopped waiting for the Execute. A confirmed pause
  lifts the mark. If the pause cannot be confirmed, the plugin refuses every
  further command on that box until a release confirms it paused or deleted.
  A command whose session was still opening when the pause started is ended
  too: while the pause is pending, the plugin hangs up the session and the
  pause stops its processes. After a confirmed pause, the plugin ends the
  command's process tree and confirms it is gone, and the Execute call throws.
  Deleting is left to the release, so a `stop_and_retain` release never loses
  the box.
- If the connection to a running command drops, the command may still be
  running in the box. The plugin ends and confirms its process tree as above
  (or pauses the box), then returns `exitCode: -1` with a note on stderr.
- A command that exits on its own may leave background processes running, as
  on every other provider. Paperclip relies on this: it starts its callback
  bridge with `nohup … &` in one command and uses it from later ones. Only a
  command ended by its deadline or by a cancelling release has its whole tree
  killed and confirmed gone.
- A failed acquisition deletes its box. If Upstash Box cannot confirm the
  deletion, the plugin throws `PluginEnvironmentCreationCleanupError` with the
  box ID, so the host records it and retries the teardown. The destroy hook
  checks that the box carries the expected owner label before it deletes it.
- Release deletes the box and returns a receipt only after Upstash Box no longer
  reports it. With `reuseLease`, release pauses the box and returns a receipt
  only after the box reports `paused`; if the pause fails, it deletes the box.
  `stop_and_retain` pauses the box, and a failed pause throws instead of
  deleting.
- Commands and lease setup (Execute, Resume, Realize) share a per-box lock that
  Release, Stop and Destroy take exclusively. A release waits up to 10 seconds
  for running commands to finish (Daytona drains for the same time), then ends
  the ones left, such as an agent wrapper whose shutdown was lost. With
  `cancelActiveWork` it ends them at once. Either way it pauses or deletes the
  box only after they have confirmed their end and setup has completed. New work waits
  until a queued release has finished. No request of the plugin's can wake a
  box after its release receipt.
- A released, stopped or destroyed lease takes no work (commands, file sync,
  Realize, runner ingress, login terminals, duplex channels) until Paperclip
  resumes it, so a command queued behind a stop cannot wake the box under the
  old lease. Only a resume that succeeded reopens it. Daytona closes a stopped
  lease the same way.
- Resume holds the box's lock exclusively. It waits up to 10 seconds for
  running work (never ending it), then fails as busy (a retryable 503) and
  leaves the queue, so Paperclip retries within its own resume budget. One status read decides
  whether it wakes the box; if a later step fails, it pauses the box again when
  it sent a wake (even one whose answer was lost) or when the lease was
  stopped before the resume. A lease without a complete workspace pin fails
  the resume before anything wakes the box.
- A request to a public URL wakes a paused box, so a stop or release revokes
  the runner ingress URL before it pauses the box, and the next Resume mints a
  fresh one on first use. The revoke gets 3 seconds in all (a quick failure
  is retried within them); then the box is paused anyway and kept. Failing or
  slowing the release instead would cost the box its files, because Paperclip
  turns a failed or late release into pending cleanup, which destroys the box.
  The old token is held only by Paperclip's runner client, and the next
  Resume's new token voids it. A revoke request that has not answered is
  tracked: a new endpoint waits up to 5 seconds for it, and while it is still
  unanswered no endpoint is published (a temporary 503), because a URL it
  later deletes would answer 404, which Paperclip's runner does not refresh.
  When a revoke settles, the endpoint cached for that box under every API key
  is dropped.
- Resume reports a lease expired only when Upstash reports the box deleted or
  no longer finds it. A box in an error state fails the resume and is kept,
  so Paperclip does not replace a box whose files may still be recoverable.
- Known limits: a request that reaches Upstash Box after the plugin gave up on
  it (a client timeout or a worker restart) can still run there, and a command
  run on a box that paused itself (not through a release) resumes it. The
  unsafe-box marker and the stopped-lease marker are kept in the worker's
  memory, so they do not survive a worker restart.
- `onEnvironmentStopLease` pauses the box and keeps its files.
  `onEnvironmentInspectLease` reads the box status and does not change it.
- A deadline-bound allocation (`requestedExpiresAt`, used for the Claude
  subscription login) gets an ephemeral box. Upstash Box deletes it at its
  expiry, which the plugin sets 5 seconds before the deadline, and the lease
  reports that real expiry. If Upstash Box reports a later expiry, the plugin
  deletes the box and fails. An ephemeral box cannot pause, so its release
  always deletes it (even with `reuseLease`), `stop_and_retain` throws, and a
  command that cannot be confirmed ended deletes the box instead of pausing it.

## Subscription login

The provider hosts `claude setup-token` on a live terminal (`supportsLoginPty`),
so an agent can use a Claude subscription. Paperclip acquires a login box with a
deadline, the plugin runs the fixed command for the host's login key on a TTY
session in that box, and streams the terminal to the browser. Only the closed
login key selects the command. The session home must match Paperclip's fixed
`/tmp/paperclip-adapter-login/<uuid>` shape. A retried input with the same
input ID is written once. A release closes any terminal still open in the box.

## Setup boxes and templates

- Interactive setup creates a box (from the template being refined, else from
  the configured snapshot) and returns `ssh <box-id>@us-east-1.box.upstash.com`.
  The Box SSH gateway authenticates with the user's own Upstash credentials: an
  SSH key added in the Upstash Console, or the Box API key as the password. The
  payload carries no token, so the API key never leaves the worker. Paperclip's
  in-app terminal logs in with a username only, so with Upstash Box use the
  "SSH command fallback" from your own terminal.
- Capture saves the setup box as a Box snapshot and returns the snapshot ID as
  the template. New runs start from it through the `snapshot` field.
- Delete removes exactly that snapshot. The plugin never calls the snapshot API
  without an ID, because with none it deletes every snapshot.

## Native file sync

The plugin moves workspace files itself (`onEnvironmentSyncIn` and
`onEnvironmentSyncOut`) instead of the host's base64-over-exec fallback, and
allows up to four transfers at once (`concurrentSyncOperations`).

- Inbound: the host tars and gzips each directory, uploads it in batches of at
  most 32 MiB to a scratch directory, and one command extracts it in place. A
  file mapping is written to a temp name next to its target and renamed. A
  target may sit anywhere in the box except `/` itself.
- Outbound: one command archives the source into scratch, the host reads it in
  8 MiB ranges, checks its digest, and validates every entry (no absolute
  paths, no `..`, no links that escape, no special files) before it writes a
  byte. An archive that fails this check fails the export, as on Daytona; it is
  not rebuilt from the live tree. A workspace holding a link out of it (for
  example a Python virtualenv's `bin/python` -> `/usr/bin/python3`) therefore
  cannot be exported until that link is removed or excluded. Sources must stay in the workspace, also after `realpath` in the box,
  and the check and the read refer to the same object: the export enters the
  directory (`cd -P`) and checks where it physically is (`pwd -P`) before
  reading from it, and a file is opened once and checked through
  `/proc/<pid>/fd` before its bytes are copied. A swap of the source path, or
  a directory above it, between the check and the read is refused.
  An export refuses `followSymlinks`: a dereferenced link leaves only plain
  bytes in the archive, so their origin cannot be checked, and a check made
  before archiving cannot hold while processes in the box keep running. Links
  are exported as links and validated on the host. No Paperclip export asks
  for dereferencing.
- The export boundary is pinned to the workspace path the lease was acquired
  with and where it resolved then (`workspaceRoot` and `workspaceRealpath` in
  the lease metadata, kept across resumes). Paperclip may move the lease's
  workspace to a child of that root (a prepared managed workspace,
  `<root>/.paperclip-workspaces/<id>`); the child must then resolve to the
  pinned path plus the same relative path. If it resolves anywhere else, for
  example because the root or a directory below it was swapped for a link, the
  export fails. Acquisition fails if the workspace's real path cannot be
  determined, and a lease without a complete pin (from an earlier build) is
  refused, before anything wakes the box, with an error that asks for it to be
  re-acquired.
- Transfers use the environment's timeout (or the host's larger minimum) for
  each in-box step.
- Measured against Upstash Box: 20 MiB took about 21 s in and 72 s out, against
  121 s out through the fallback path. Box-to-host reads run at about
  0.3 MiB/s, which bounds large exports.
- Inbound directories keep the host's file modes (`tar -p`), as the sync hook
  contract requires.

## Streaming, channels and runner ingress

- Command output streams to Paperclip as it arrives
  (`incrementalSessionOutput`). The final result still carries all of it.
- A duplex channel (`duplexCommandStream`, used by the callback bridge's
  HTTP/2 transport) runs its argv with no shell and no TTY. Stdin and stdout
  carry the channel bytes unchanged; stderr is not part of the channel.
- Runner ingress (`runnerWebSocketIngress`) exposes runnerd's port 43127 on a
  Box public URL protected by a bearer token, and returns it as a `wss` URL
  with the exact path Paperclip asked for. The Box proxy checks the token and
  removes the header, so the token never reaches the box. Minting a new token
  voids the old one, so the plugin reuses the token it minted. The generation
  changes when the box is paused and resumed, which ends runnerd.

## Capability boundaries

Persistent sessions are not advertised. The in-app setup terminal cannot log in
to the Box SSH gateway (see above). Platform snapshot qualification
(`resolveSnapshotIdentity`) is Daytona-only in Paperclip today.

## Opt-in live tests

Default tests use a mocked SDK and do not contact Upstash. To run against
Upstash Box, export `UPSTASH_BOX_API_KEY`, then run:

```sh
UPSTASH_BOX_LIVE_TEST=1 pnpm test
```

The live tests run every hook against Upstash Box. They check:

- config validation and a probe that deletes its box afterwards;
- the labels and workspace of an acquired box;
- stdin, env, argument quoting, exit codes and stderr;
- a 2 MiB round trip through the base64-over-exec path;
- that a deadline returns `timedOut`, escalates to SIGKILL for a child that
  ignores SIGTERM, and leaves no process from the tree when Execute resolves,
  while a background process started by a command that exits normally keeps
  running;
- that exit codes 124 and 137 are not reported as timeouts;
- pause and resume with a file kept, `stop_and_retain`, and inspect in each
  state;
- a release without reuse, which deletes the box;
- the Claude login terminal in an ephemeral box that expires before the
  deadline and is deleted on release;
- template capture from a setup box, a new box started from the template, and
  template delete;
- a duplex channel that carries random binary bytes both ways unchanged;
- a runner ingress endpoint that reaches a WebSocket server in the box on the
  exact path, with the bearer header removed before the box and no access
  without the token;
- native file sync both ways (a tree with modes, symlinks, excludes and a 20 MiB
  binary), including links planted in the box that escape the workspace;
- that resume after destroy reports an expired lease, a repeated destroy
  succeeds, and that no test boxes are left.

Each test deletes its boxes in `finally`. The tests print timings and no
credentials.

## Optional managed-image inclusion

The bundled catalog key is `upstash-box`. Include the `upstash-box` directory in
the Docker `CLOUD_BUNDLED_PLUGINS` build argument, then include `upstash-box` in
the managed configuration's `plugins.autoInstall` list. The catalog entry does
not auto-install the plugin or change the default image.
