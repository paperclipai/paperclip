# Decisions: paperclip → Rust

Source of truth for the port. Numbered in order, never renumbered; a changed decision gets a new
ADR that supersedes the old one.

## ADR-001: The port lives in a pinned worktree under ~/leeroy
Status: accepted (2026-12-05)
Context: rust-anything writes everything under `<repo>/rust/`. The user wants the Rust project in
`~/leeroy`; the upstream checkout is `~/paperclip`.
Decision: `~/leeroy/paperclip` is a detached git worktree of `~/paperclip` at `306437a2a5`
(`canary/v2026.1204.0-canary.889800-6`). The Rust project is `~/leeroy/paperclip/rust/`. Upstream
changes come in by moving the worktree, then `rust-anything map` names the ports to re-record.
Consequences: `~/paperclip` stays clean. The reference version is 1204+6, not the installed npm
1202.

## ADR-002: Scope is what ships in the `paperclipai` package
Status: accepted (2026-12-05)
Context: 46 packages, 1.62M source lines. ~150 dev/release scripts, smoke and benchmark harnesses,
evals, storybook and test fixtures ship nothing to users; 7 of the 16 blocked units are among
them.
Decision: Port the CLI (`cli/`), the server (`server/`) and every workspace package they import
at run time (`packages/db`, `shared`, `adapter-utils`, `adapters/*`, `paperclip-runner`,
`plugins/sdk` host side, `mcp-server`, `skills-catalog`, `teams-catalog`, ...). Out of scope:
`scripts/`, `server/scripts/`, `evals/`, `tests/`, `docker/`, `tools/experimental/`, storybook,
smoke/benchmark/demo servers, test fixtures, example plugins.
Consequences: Entry points reduce to `cli/src/index.ts` (the `paperclipai` binary) and the server
it starts. Out-of-scope code stays in TS as reference.

## ADR-003: The React UI stays React, embedded as static assets
Status: accepted (2026-12-05)
Context: `ui/` is 536k lines of React (192 `keep` units, most of the 140 dependency questions).
Decision: Build the UI with its own toolchain and embed the built bundle in the Rust binary; the
Rust server serves it. Port only what is behind it: HTTP API, websockets, CLI. Same for plugin UI
bundles. A Rust/WASM UI is a separate decision after the lift.
Consequences: All UI-only dependency decisions (react-query, lucide, radix, dnd-kit, mdxeditor,
storybook, ...) are closed as "stays in the UI bundle". `vite` dev-server mode in
`server/src/app.ts` is not ported; the Rust server serves the built bundle only.

## ADR-004: Equivalence bar
Status: accepted (2026-12-05)
Context: The app is an HTTP server plus a CLI client; responses carry generated ids and
timestamps.
Decision: Same HTTP routes, status codes and JSON bodies, compared after normalizing generated ids,
timestamps and JSON key order. Same CLI commands, flags, stdout and exit codes. Log lines and
error text may differ unless a client parses them.
Consequences: `app record` uses `--normalize` for ids and timestamps; key-order-insensitive
comparison only where the user approves it.

## ADR-005: Drop-in compatible with existing instances
Status: accepted (2026-12-05)   (superseded by ADR-028)
Context: Users have existing instances: Postgres data (513 drizzle migrations, 105 tables),
`~/.paperclip` config and instance layout, env vars, agent and plugin wire protocols.
Decision: The Rust app runs the existing SQL migrations as-is against the same schema, reads the
same config files and env vars, and speaks the same agent (ACP) and plugin worker protocols.
Consequences: The schema is owned by the existing migration files; Rust code maps to it, it does
not redesign it. Switching back to the Node app is always possible.

## ADR-006: Agent adapters: Rust logic, external agent tools
Status: accepted (2026-12-05)
Context: Adapters (claude, codex, cursor, opencode, gemini, grok, kimi, pi, hermes, openclaw)
drive external agent CLIs, some via npm SDKs (`@anthropic-ai/claude-agent-sdk`, `@openai/codex`).
Decision: Rust owns adapter logic and protocol handling; the agent tools themselves stay external
processes, installed as today.
Consequences: Where an adapter only exists as an npm SDK with no CLI or protocol to spawn, it
comes back as a later decision.

## ADR-007: tokio + axum + tracing
Status: accepted (2026-12-05)
Context: The server is Express (~1,200 routes) with `ws` websockets (18 files) and pino logging.
Decision: tokio runtime, axum on tower for HTTP and websockets, `tracing` for logs.
Consequences: Matches what `app front-door` scaffolds. Log line format is free (ADR-004).

## ADR-008: sqlx for Postgres, existing migrations, embedded Postgres via postgresql_embedded
Status: accepted (2026-12-05)
Context: drizzle-orm over 105 tables and 513 SQL migrations; normally runs on `embedded-postgres`.
Decision: sqlx with hand-written SQL checked against the real schema; `sea-query` where drizzle
builds queries at run time. The existing `.sql` migration files are applied unchanged (ADR-005).
Embedded Postgres via the `postgresql_embedded` crate, same data directory, Postgres version and
port behaviour.
Consequences: Depends on research/embedded-postgres.md confirming existing instances open as-is.

## ADR-009: JS plugins keep running as Node workers
Status: accepted (2026-12-05)
Context: Plugins are JS worker processes speaking the protocol in
`packages/plugins/sdk/src/protocol.ts`.
Decision: The Rust host implements the host side of that protocol and spawns plugin workers with
`node`. The plugin SDK stays a JS package.
Consequences: Node is a runtime requirement only when a JS plugin is installed.

## ADR-010: Reimplement the used subset of better-auth, compatibly
Status: accepted (2026-12-05)
Context: `better-auth` has no Rust equivalent.
Decision: Reimplement in Rust exactly the better-auth features Paperclip uses: same
session/account/verification tables, password hash format, cookie and token formats.
Consequences: Existing users stay logged in and existing passwords verify. Scope comes from
research/better-auth.md.

## ADR-011: External SDKs: crates where good, thin reqwest clients elsewhere
Status: accepted (2026-12-05)
Context: AI provider SDKs, chat platform SDKs, S3, 1Password, sharp, ssh2, gRPC, PostHog,
OpenTelemetry.
Decision: Official or well-maintained crates where they exist (aws-sdk-s3, tonic, russh, image,
opentelemetry, posthog-rs); otherwise a small reqwest client against the documented HTTP API.
Each dependency gets `rust/research/<dep>.md` (primary sources) before its unit is ported; one
with no viable option goes back to the user.
Consequences: No silent hand-rolled replacements.

## ADR-012: Targets
Status: accepted (2026-12-05)
Decision: Linux x86_64 and aarch64, macOS aarch64. MSRV 1.97. Packaging decided at the lift.

## ADR-013: Checkpoints
Status: accepted (2026-12-05)
Decision: Stop for the user's go-ahead after recording + front door (replay 100%), then at the end
of each wave of each package. Each checkpoint updates `MAP.md` and `HANDOFF.md`.

## ADR-014: Cutover: shadow first
Status: accepted (2026-12-05)   (superseded by ADR-028)
Decision: Run `app shadow` in front of the original on the user's real instance before any
switch; the original answers, the Rust build's mismatches are logged. The user decides the
switch; the Node app stays installed as the way back.

## ADR-015: Reuse paperclip-runnerd as a crate
Status: accepted (2026-12-05)   (amended by ADR-031)
Context: `packages/paperclip-runner/runner` is already Rust (~121k lines), speaking durable PRP v1
over WebSocket with Core (research/agent-adapters.md).
Decision: Depend on it unchanged from `rust/app`; port only the TS that talks to it.
Consequences: Its own tests and versioning stay as they are; the TS runner bridge units port to
calls into it.

## ADR-016: Split server/src/services/ by import cycles
Status: accepted (2026-12-05)
Context: One 346,813-line unit (1,405 files + 16 subdirectories).
Decision: Split into strongly connected import groups, each ported as one piece; each
subdirectory is its own unit. The split is porting order only; behavior is unchanged. The new
unit list is shown to the user before porting starts.

## ADR-017: Node only out of process (supersedes the consequence of ADR-009)
Status: accepted (2026-12-05)
Context: Default Claude/Codex lanes spawn Node programs (`claude-agent-acp`, `codex-acp`); plugin
manifests are JS modules; 1Password ships no Rust SDK; third-party adapters and cursor-cloud are
in-process JS (research/agent-adapters.md, plugin-protocol.md, dependencies.md).
Decision: Node stays a runtime requirement, only for child processes: agent tools, plugin
workers, manifest loading, third-party adapters, cursor-cloud (`@cursor/sdk`) and the 1Password
connector, each a Node helper speaking newline-delimited JSON-RPC like the plugin protocol. The
Rust server never runs JS in process.
Consequences: ADR-009's "Node only when a JS plugin is installed" no longer holds.

## ADR-018: Rust ACP client replaces the acpx engine
Status: accepted (2026-12-05)
Context: The default lane loads patched `acpx@0.22.0` in process.
Decision: A Rust client on the `agent-client-protocol` crate (protocol V1, as today) spawns
`claude-agent-acp`, `codex-acp`, `gemini --acp`, `kimi acp` directly, reproducing the patch's
behavior, proven by cases recorded from the acpx lane.

## ADR-019: Postgres binaries: zonky 18.1, as today
Status: accepted (2026-12-05)
Context: theseus binaries need glibc 2.36 (no Ubuntu 22.04, RHEL 9, Debian 11).
postgresql_embedded defaults (temporary=true, fsync off, `postgres` superuser) would damage data
(research/embedded-postgres.md).
Decision: Use the same zonky Postgres 18.1 binaries as the Node app, downloaded on first run and
checked by hash. Use postgresql_embedded only for start/stop helpers, with temporary off and fsync
on; initdb flags, port walking, supervision and the migration runner are Paperclip's own code.
Before touching any real data dir, a test must create a cluster with Node, open it with Rust and
reopen it with Node.
Consequences: Supported hosts stay the same as today. The Rust migration runner reproduces
`packages/db/src/client.ts` exactly (hash-based `drizzle.__drizzle_migrations`, non-transactional
list, advisory lock, special cases); `sqlx::migrate` is not used.

## ADR-020: zod-compatible errors, frozen tool schemas
Status: accepted (2026-12-05)
Decision: A small Rust issue builder emits exactly zod's issue format in HTTP 400 bodies; the 23
`z.toJSONSchema` tool schemas are exported once from the TS build as fixed JSON.

## ADR-021: Chat integrations ported last
Status: accepted (2026-12-05)
Context: ~80k lines across chat + 5 adapters + `@discordjs/ws`, heavily patched.
Decision: Last wave; until then the front door sends them to the original. Slack, Discord,
GitHub, Telegram on existing crates plus ports of Paperclip's patches; Teams and the Chat SDK
core (incl. markdown converters) ported by hand.

## ADR-022: Images compare by pixels, not bytes
Status: accepted (2026-12-05)
Context: `image` + `resvg` replace `sharp`; encoded bytes and new asset hashes differ.
Decision: Accepted known difference: images must decode to the same pixels; bytes may differ.
Already stored assets keep their hashes. Replay compares image outputs by decoded pixels.

## ADR-023: HEIF via dynamically linked system libheif
Status: accepted (2026-12-05)
Decision: libheif-rs linked dynamically, behind a default-on cargo feature (LGPL). Without
libheif, HEIF uploads fail the way unsupported formats do today.

## ADR-024: Known bugs are ported as they are
Status: accepted (2026-12-05)
Context: Session refresh never sends the refreshed cookie (logout after 7 days); rate limits key
only on `x-forwarded-for`; routes match case-insensitively and ignore trailing slashes.
Decision: Port them as they are; fix each afterwards in its own change, after the unit's gate
passes and with the user's yes. Exception: constant-time password comparison, which changes no
recorded result.

## ADR-025: CLI output matches commander and clack exactly
Status: accepted (2026-12-05)
Decision: clap only parses; help, usage errors and exit codes (1, not clap's 2) are rendered to
match commander. Prompts write to stdout like clack. dotenv's parser is ported (no `$VAR`
expansion, backtick quotes kept); dotenvy is not used.

## ADR-026: Separately shipped binaries are out of scope
Status: accepted (2026-12-05)
Decision: `paperclip-mcp-server` and `paperclip-tailscale-https-broker` are not part of this
port; each can be ported later on its own. `three` is not shipped (nothing in the CLI imports it).

## ADR-027: The services core is one crate, ported module by module
Status: accepted (2026-12-05)
Context: `server/src/services/` has one runtime import cycle of 369 files, 286,932 lines (hubs
`heartbeat.ts`, `issues.ts`, `heartbeat/*`, `native-runtime/*`, `recovery/*`); see MAP.md.
Decision: One crate `paperclip-core`. Modules may reference each other (Rust allows it inside a
crate). Port order: fewest in-cycle imports first, `heartbeat.ts` last. Every pure function is
still recorded, diffed and gated. A route leaves the fallback only when all core code it
reaches is Rust. The 1,433 pre-core groups and earlier waves go first.

## ADR-028: The product is Clippy, a clean-break remake
Status: accepted (2026-12-05)
Context: The user: "no original, we are remaking this" and "rename PAPERCLIP > CLIPPY". The Rust
app is a new product, not a drop-in for Paperclip installs. The Paperclip source in this worktree
stays only as the behavior oracle that cases are recorded from.
Decision: Rename everything, with no fallback to the old names:
- product and output text `Paperclip`/`paperclip` → `Clippy`/`clippy`; binary `paperclipai` → `clippy`
- env vars `PAPERCLIP_*` → `CLIPPY_*`; home `~/.paperclip` → `~/.clippy`
- cookie prefix `paperclip-<instanceId>` → `clippy-<instanceId>`; API key prefixes `pcp_`,
  `pcp_board_` → `clp_`, `clp_board_`
- crates `clippy-*` (`clippy-app`, `clippy-core`, ...): a crate or module named just `clippy` would
  be confused with Rust's lint tool, which `gate` runs
Behavior stays 1:1 otherwise (ADR-004). Replay maps the old names to the new ones in its
comparison; that mapping is the only allowed difference in names.
Consequences: Supersedes ADR-005: no drop-in on existing Paperclip instances, no reading
`~/.paperclip`, and the Node→Rust→Node data-dir test of ADR-019 is dropped. Supersedes ADR-014's
shadow on the user's real instance: shadow runs against a scratch Clippy instance instead, and
cutover means switching to Clippy, not replacing a running Paperclip. ADR-010 keeps the password,
token and cookie formats (only the names change). ADR-008 keeps the existing migrations as the
schema source. The MIT copyright and license notice of Paperclip ship with Clippy, since it is a
derivative work.

## ADR-029: The published repo is Clippy only
Status: accepted (2026-12-05)
Context: The user: "NO FORK this is a new repo", "no reference to paperclip", "remove all paperclip
references". The port workspace (`rust/`: decisions, research, recorded cases, scratch instance,
tools) is built around the original and only works next to it.
Decision: `einyx/clippy` is a new repository with its own history, holding only the product: the
Cargo workspace (`clippy` binary, `clippy-*` crates), the embedded UI bundle and Clippy's own docs.
No name, path, package name, history or doc of the original appears in it, with one exception:
`LICENSES/THIRD-PARTY.md` carries the original's MIT copyright and permission notice, which the
license requires for a derived work. The port workspace stays local and is never pushed. The
repo is created private once the front door passes replay; pushing needs the user's go-ahead.
Consequences: Product code is written Clippy-only from the start (RULES.md naming rule). Whatever
moves from the workspace into the product repo is checked for leftover references first (a
`grep -ri paperclip` that must come back empty outside `LICENSES/`).

## ADR-030: The UI ships as renamed source, by codemod
Status: accepted (2026-12-05)
Context: `ui/` has 5,852 references to the original in 1,512 files and imports TS workspace
packages (`shared`, adapter UI parsers, `plugin-sdk`). ADR-029 allows none in the product repo.
Decision: `einyx/clippy` holds `ui/` and the TS packages it imports as source, renamed to
`@clippy/*` by `rust/tools/rebrand.py` with one fixed mapping, checked by ADR-029's grep. Upstream
UI changes come in by running the codemod again.

## ADR-031: Wire and data identifiers are renamed too (amends ADR-015)
Status: accepted (2026-12-05)
Decision: Identifiers shared by server, UI, runner and database (`paperclip_runner`,
`paperclip.prp.event.v*`, `paperclip.tool.execution.v*`, `paperclip.question_set.v*`, ...) become
`clippy_*` / `clippy.*` consistently. The existing Rust runner is renamed by the same codemod
(crates `clippy-runner-*`), behavior unchanged; ADR-015's "unchanged" now means behavior only.
Consequences: Replay's `brand` normalizer maps old to new names, so recorded cases stay valid.

## ADR-032: Placeholder artwork, no paperclip imagery
Status: accepted (2026-12-05)
Context: The original's logo and icons are a paperclip; Microsoft's Clippy is a paperclip
character.
Decision: A generated "Clippy" wordmark and plain geometric icon (SVG + PNG favicons) replace all
brand artwork until the user supplies real art. Illustrations (`*-thinking.svg`, `brands/`) get
placeholders; no original artwork is copied.

## ADR-033: The demo runs the renamed tree

The front door's launcher (`rust/tools/run-original.sh`) runs the tree named by `CLIPPY_SOURCE`,
default this worktree. Recording and replay leave it unset and run the original. A demo sets it to the
renamed export built by `rust/tools/export-clippy.sh`, so everything a person sees, including text the
server stores such as the onboarding greeting, says Clippy.

The export renames source and then regenerates the runner's generated files and digests, because the
rename changes text they hash. Third-party license files ship unchanged. The original's own license
and its notes on third-party files go to `LICENSES/THIRD-PARTY.md`. lucide's `Paperclip` icon
becomes `FilePlus` (ADR-032).
