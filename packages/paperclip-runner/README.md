# Paperclip Native Runner

To add a harness/provider to native Runner, start with
[create-runner-adapter](../../.agents/skills/create-runner-adapter/SKILL.md), the
[Runner integration playbook](../../doc/RUNNER-INTEGRATION-PLAYBOOK.md), and
[acceptance/evidence templates](../../doc/runner-integration-templates.md).
They cover the new Runner integration path; legacy adapters are preserved as a
compatibility boundary.

This package is the standalone development boundary for Paperclip's native
runner protocol, process supervision, durable transport, provider drivers, and
normalized session backends. Rust owns the production runner under `runner/`;
TypeScript provides the control-plane reference, browser SDK, scenario tools,
and conformance oracle.

The package includes one coherent set of capabilities: PRP v1 validation and
replay, a supervised local runner with a scripted fake harness, durable
WebSocket delivery and recovery, qualified Codex, OpenCode, ACPX, Claude
Managed, and AWS AgentCore drivers, live
session and issue-thread surfaces, a public browser/React SDK, a standalone
adapter demo, and a deterministic mock control plane. None of these surfaces
imports or starts Paperclip's server, UI, CLI, or production database.

## Execution environment lifecycle

`RunnerExecutionDriver` defines the environment hooks shared by coding harnesses
and external bot harnesses. The server's `createNativeRunnerExecutionDriver`
supplies this contract for local, SSH, and sandbox execution. Provider-specific
session setup stays separate from environment selection.

Connection registration prepares remote resources and returns the process's
connection configuration before launch. Local Runners connect to Core over
loopback WS. SSH Runners and eligible sandboxes connect to the configured Core
WSS endpoint. Sandboxes with authorized WebSocket ingress listen inside the
sandbox; Core connects through the provider endpoint after process dispatch.
Ingress selection fails closed and does not fall back to outbound WSS.

The returned activation, readiness, failure, checkpoint, and release hooks feed
the existing shared PRP control plane. PRP owns authentication, commands, replay,
tool authority, and run transitions. Process ownership hooks provide launch,
verified adoption, and durable state access. A lost connection does not prove
process termination, and a required checkpoint failure must prevent lease release.

The driver is an in-process interface. Its filesystem paths and process launch
specifications are internal to built-in execution; they are not a plugin wire
contract. Existing flat transport options remain compatible through this shared
interface. This refactor does not add Launcher APIs or change harness capabilities.

An execution owner can supply `prepareLaunch`, a Runner artifact identity, and
process and connection hooks. Core supplies the launch requirements. The owner
returns a provider descriptor bound to those requirements. Core checks the policy
and assigned resources. See [Runner launch preparation](../../doc/runner-launch-preparation.md)
for the contract and recovery record.

Connection continuations inspect the harness descriptor's optional
`toolRefreshOnResume` capability. Native Codex, Claude Managed Agents, AgentCore,
OpenCode, and qualified Claude/Codex/Grok ACPX profiles expose it; unqualified
harnesses leave it false or absent. Changing tools can replace a provider process while retaining
the provider conversation. Company, agent, task, workspace, model, instruction,
and skill compatibility still gate recovery. An MCP-only assignment change can
resume only when the selected harness explicitly supports refreshing tools.

Compact continuation messages include the active completion revision and criterion
IDs plus a reminder to obtain an accepted `paperclip_finish` or `paperclip_block`
result for this turn. Reports from earlier turns do not finish the new turn.
Provider final text alone remains insufficient; governed waits and strict native
completion validation keep their existing behavior. This reminder changes the
resumed model input, not the tool catalog or automatic retry policy.

When recovery needs a fresh conversation, the server supplies a deterministic
handoff through a lazy history loader at the fresh attempt boundary.
It includes the original request, recent messages, resolved interaction
summaries, agent replies, and document excerpts, with source identities and
retrieval instructions. Reads and excerpts are bounded; the handoff has a
24,000-byte ceiling and explicit truncation/omission markers. Conversation
reset boundaries, deleted messages, source quarantine, and secret redaction
apply before model submission. Successful recovery does not fetch or replay the
handoff.

Legacy adapters advertise `supportsToolRefreshOnResume` for their selected
harness: Claude and Codex CLI/ACP, Grok CLI, Gemini/Kimi CLI/ACP, and
Cursor/OpenCode/Pi CLI. CLI adapters using environment tool delivery start each
invocation with current endpoints and credentials, including resumed turns. ACP reloads
current MCP bindings, including run-scoped credentials, while preserving the
conversation; an unqualified/custom harness retains its restart fence.
Legacy fresh attempts receive the same bounded handoff, including resume-failure
fallbacks. Provider
authentication repairs retain their existing fresh-session recovery behavior.

## ACPX release declarations

`acpx-profiles.json` owns the package versions, command/profile digests, and
required execution policies used by TypeScript and Rust. It contains no models.
After changing it, run `pnpm --filter @paperclipai/paperclip-runner generate:acpx-profiles`.
Normal build and typecheck reject stale generated declarations. Generation also
checks installed dependency pins and agreement with Cursor's distribution manifest
and immutable release attestation (`cursor-contract.json`). Cursor's per-platform
closure pins are generated from `cursor-distributions.json`.

Codex startup and browser login prefer the CLI from the installed dependency
graph. If that dependency is absent, they use an executable `codex` from the
selected execution host's `PATH`. An explicit execution command takes precedence,
and resumed sessions retain their recorded command. Older or newer CLI versions
are allowed. Relative PATH entries use the selected process working directory.
Compatibility is established by the actual protocol or login attempt.
Missing executables and real protocol failures still return actionable errors.
Package identity and executable containment remain checked. Browser login keeps
its provider-specific credential home and resolves the installed Codex CLI on
64-bit Linux and macOS independently of the daemon's libc requirements.

Exact dependency pins remain release and ACPX artifact-qualification checks.
They make published builds reproducible and verify sandbox artifacts; they do not
add a version-number gate to ordinary native Codex startup or browser login.

Release packages retain the pinned Codex JavaScript dependency graph, but do not
bundle Codex native binaries. The published manifest declares the official,
exact-version platform packages as optional dependencies. npm installs the
package for the consumer's operating system and architecture. Those declarations
belong to the published server manifest; the bundled JavaScript wrapper delegates
platform installation there so npm can keep native and legacy versions separate.
The wrapper code and patched ACP bridge stay unchanged.
Codex sandbox read roots include the separately installed native vendor resources
without granting access to enclosing npm directories or credential homes.
This packaging does not change agent defaults or
the selected runner of an existing agent.

Every ACPX harness accepts an explicit caller-selected model without a Paperclip
model allowlist. The adapter sends that ID unchanged and verifies the provider's
effective model before prompting. An incomplete discovery catalog does not block
selection; a provider rejection or mismatch fails without choosing a fallback.
Qualification model selections live in test catalogs, separately from optional
product defaults. The legacy resolved snapshot field `qualificationModel` contains
the caller's selected model; its serialized name preserves recovery identities.
Historical profile fixtures remain immutable evidence, not release declarations.

Pi credentials are selected from the explicit run environment and remain session-bound.
The native Rust launcher forwards the controller-bound credential names, including
custom provider references, without restricting Pi to an OpenRouter credential.
Built-in providers can use their usual API-key environment variables. Custom Pi
providers are supported through `PAPERCLIP_PI_PROVIDERS`: a JSON object containing
the native `models.json` provider entries (without the outer `providers` key).
The runner writes that configuration to the private Pi agent directory and binds
its digest to recovery. API-key and header environment references are forwarded
only from the explicit run environment; command-based credential resolution is
unsupported. Select the provider/model ID explicitly in the agent configuration.
The bundled ACPX package tests exercise unlisted model selection, rejection,
exact acknowledgement, and replay on a loaded connection. Catalog membership
and Cursor model-alias expansion do not determine the selected model.
Provider activity adapters own native tool identities, evidence, and diagnostic
usage projection; the shared driver and sidecar consume those hooks.

## Public package surfaces

- `@paperclipai/paperclip-runner` — production contracts, clients/backends,
  PRP validation/replay, canonical catalog/dispatcher, and compatibility check.
- `@paperclipai/paperclip-runner/testing` — deterministic mocks plus PRP and
  semantic conformance kits. Tests and external conformance consumers import
  this explicitly.
- `@paperclipai/paperclip-runner/evals` — versioned native-attempt metadata,
  fail-closed package/binary compatibility checks, and explicit runnerd
  artifact resolution for eval consumers.

The package root has no mock or scenario exports. Generic credential-free
matrix orchestration lives in the workspace-private
`@paperclipai/paperclip-eval-kernel`; scenario content and provider-backed eval
campaigns remain outside the runtime package.
See [ADR 0001](docs/adr/0001-runner-testing-eval-package-boundaries.md).

The two conformance surfaces intentionally prove different contracts. The
existing `runControlPlanePortConformance` suite checks narrow PRP run/event
persistence. `CAPABILITY_HIGH_RISK_SEMANTIC_VECTORS` and
`runSemanticConformanceKit` compare normalized tool authorization, state,
effects, audit, retries, conflicts, redaction, continuation, and terminal
decisions. The production adapter stays App-owned and invokes Paperclip's real
route/service authorities; it does not copy those rules into this package.

## Quick start

Native provider debug-trace correlation uses an incremental index owned by its transport. Pending
event lookups read only newly appended bytes, with a 1 MiB read budget per lookup;
they retry until the observed suffix is indexed. Partial records remain pending,
and trace replacement or truncation invalidates the index. Closing a transport
clears its index. Other active transports cannot evict its progress. Records over
64 KiB are skipped by the correlation index without buffering or parsing their
full contents; the original trace file retains them. Do not restore a full
synchronous trace scan for each pending event: it blocks event delivery and can
leave the app showing an active run after the provider turn has already ended.

The package also builds `paperclip-runner-acpx-sidecar`. This bounded v2
stdin/stdout bridge admits the pinned Claude, Codex, Grok and Cursor ACPX profiles.
It validates the exact model, session identity, tool catalog, structured input,
and terminal settlement at the process boundary. Copilot and Pi remain gated.
Verified distributions are build-owned; no provider accepts an arbitrary executable.
See [the rich ACP capability report](../../doc/architecture/runner-rich-acp-capabilities.md).

On stdin EOF, SIGTERM, SIGINT, or an internal shutdown request, the sidecar emits
`sidecar_shutdown_requested` once through `runtime.diagnostic` and stderr before
cleanup removes pending calls. The JSON message gives the shutdown reason,
pending tool/input/permission counts, completion-normalization count, and at most
16 oldest tool calls with elapsed milliseconds and SHA-256 call IDs. Hash a
`runtime.tool_called` call ID to correlate it with this snapshot. Arguments,
results, operation names, and raw call IDs are excluded. This diagnostic records
the local trigger; stdin EOF alone does not identify why the controller stopped.
A broken output pipe can prevent event delivery; consult retained stderr too.
It does not change retries, cancellation, or tool authorization. No saved session
shape changes; sessions from the previous release retain their existing behavior.

If the controller sends assigned MCP tools in the PRP catalog, the sidecar uses
its authenticated tool bridge.
Isolated provider admission accepts this route without a separate native MCP endpoint.
When the runtime context names an assigned MCP binding, direct runtime-host callers
must select PRP tool delivery and supply the semantic tool bridge.
PRP delivery keeps the controller's exact operation names, including compact MCP catalog tools.
The selected permission and read-only policies still apply.

Install Cursor explicitly with `paperclipai runtime setup cursor`; npm installation
does not download it. Run setup as the OS user that runs Paperclip (the service
account for a managed service). Setup writes to that account's
`~/.paperclip/runtimes/cursor/<platform>-<arch>/<closure-sha256>`, so a system-wide
npm installation can remain read-only. Isolated provider HOME/XDG settings do not
redirect this cache. Container images continue to use their packaged assets.
Configure a company secret binding for `CURSOR_API_KEY` or
`CURSOR_AUTH_TOKEN`, select Cursor in the Runner configuration, and select an exact
model ID. Agent is the default; Plan and Ask are explicit modes. Paperclip semantic
questions are supported. Native AskQuestion and authoritative per-run dollar usage
are unavailable. Accepting a native plan ends the planning run successfully while
the task waits for the next instruction. See the
[Cursor release report](../../doc/plans/2026-10-03-cursor-production-readiness.md).

Cursor Cloud is a separate experimental native provider (`cursor_cloud`, driver
`cursor_cloud_api`). In Cursor Cloud agent setup, select **Paperclip Runner** under
Advanced, bind `CURSOR_API_KEY`, choose an explicit model, and supply a repository
or named Cursor Cloud environment. Existing Cursor Cloud agents keep their saved
Legacy selection. The initial controller target is local; Cursor executes tools
in its hosted VM. Native Cloud requires per-turn Runner lifecycle.
For direct Runner use, configure `NativeProviderConfig` with
`kind: "cursor_cloud"`, an explicit `model`, and a `cursorCloud` object using
`paperclip.cursor-cloud.config.v1`. Supply a repository list or a named Cursor
Cloud environment; the launch environment provides `CURSOR_API_KEY` and the
scoped tool relay configuration.
Agent environment bindings support `CURSOR_API_KEY` only. Configure hosted shell
secrets in the Cursor Cloud environment. Other selected process variables are
rejected; they are not silently omitted from the hosted run.

Paperclip native tools use the injected `paperclip` MCP server with
controller-managed authentication; they need no Paperclip REST credentials in the
Cloud VM. Cursor also loads account and team MCP servers. The driver directs
Paperclip operations to the run-bound server; Cursor controls the other account
tools. See [Cloud MCP configuration](https://cursor.com/docs/sdk/typescript).

The hosted agent needs a reachable HTTPS callback origin from the server's public
URL configuration (for example `PAPERCLIP_PUBLIC_URL`). Forward only
`POST /mcp/native-runs/:runId` through a callback proxy; keep the local trusted
application private. The callback requires an expiring run capability and current
company/run authority, then passes tool calls through normal PRP/Core dispatch.
**Test** checks configuration, callback reachability and account/model access
without launching a paid prompt. A passing Test does not qualify task completion.

Cloud v1 provides no independent acknowledgment of the effective model or exact
instruction digest. Paperclip records submitted inputs and treats this support as
experimental. Cursor manages its own shell permissions; native permission,
question and plan callbacks and fixed per-run dollar limits are unavailable.
Paperclip planning tasks retain their pinned planning context and existing tool
restrictions while using Cloud's default harness. Plan documents and
revision-bound Paperclip confirmations use the normal semantic tools; this does
not enable Cursor's native Plan API or native plan-decision callbacks.
Production usage and dollar cost remain unknown; the Cloud usage API is not yet
projected through the Runner facade.
Budget policies can block further work after an unpriced run. If you accept
unknown charges, clear **Block new work when usage has no reliable price** in
both company and agent policies under **Costs → Budgets → Advanced settings**.
Known-cost hard stops remain active, but cannot cap charges Cursor does not report.
Paperclip semantic tools use their existing authorization. Stop cancels the exact
Cloud run and requires a terminal provider receipt. Unknown cancellation remains
unconfirmed. Recovery reuses the saved Agent/Run and stream cursor, keeps the
original deadline, and does not replay an ambiguous paid mutation.

Tool callbacks require the capability of the current turn, including fresh MCP
initialization. Recovery retains that capability in the private checkpoint.
Older active checkpoints without it permit cleanup, but cannot resume tool
access. Read-only observation retries transient stream failures within the
original deadline, with bounded backoff.

Checkpoint acquisition and dead-owner takeover share a private, bounded local
acquisition guard; no network work runs while it is held. Ordinary dead main-owner
recovery remains automatic when that guard is absent. An abandoned or
ownership-changed acquisition guard blocks reuse and archival as ambiguous state.
It is retained for reconciliation, never reclaimed from its age or PID alone.

Cloud deliverables use `cursor-artifact:<listed relative path>` with the exact
byte count and SHA-256. Runner downloads the provider artifact to its private
artifact root before normal deliverable registration. Fully verified bytes publish
atomically without replacing an existing final file; existing files must match the
claim. A crashed writer can leave an unreferenced private temporary file, which is
retained rather than mistaken for a completed artifact. A completed publication
alias is removed only for a proven inactive publisher and the exact verified
private final inode. Active or unknown aliases remain fenced; successful handoff
requires a single final link. A remote path never grants access to the controller's
project files. Staging is experimental and bounded to 256 MiB and 256 new
allocations/import attempts per artifact root, including zero-byte attempts.
A durable reservation precedes each new download. Rejected, aborted or uncertain
registration retains the charge and verified file for recovery. The bound survives
session changes and seeds existing retained usage. Exact existing-file recovery
still verifies current provider bytes without another body/temp allocation at
capacity. An uncertain ledger, retained pending reservation or ownership lock
blocks new imports rather than resetting the budget. See the
[local qualification record](../../doc/plans/2026-10-28-cursor-cloud-native-runner.md)
for runnable acceptance cells and the remaining live qualification gates.

Google Antigravity is a **qualified** (profile revision `2`, `recovery:
"unverified"`) native ACPX integration on Google's official ACP server 1.5.2
with Paperclip's owned admission patch (`1.5.2-paperclip.2`). The explicit
`paperclipai runtime setup antigravity` command installs it on macOS ARM64,
Linux x64 and Linux ARM64; macOS Intel stays inventory-only (no native host).
Setup verifies both the official vendor closure and the separately pinned
patched closure; npm installation downloads no Antigravity runtime. The Core
image's `linux-x64` remote provider pack includes the patched Linux x64 closure
under `providers.antigravity` without any candidate flag.

Two connection routes exist: a Gemini API key (`gemini-api-key`, locally and in
a cloud environment) and personal Google sign-in (Paperclip host only, one turn
at a time). Agent save and Test refuse any other combination in plain language.
Models are the server's own catalog. The 1.5.2 catalog lists Gemini 4 families
only for Agent Platform, but patch `1.5.2-paperclip.2` admits an exact
requested model ID under an API key, so Gemini 4 (Neon included) runs on the
API-key route with a paid key; a refused model is named with its fix. Release
qualification was flipped on 2026-11-25 under an owner waiver of the
`runner-e2e-paid` gate so Antigravity can be tested on staging; no operator
candidate grant is accepted or needed, candidate-era v1 saved state is refused
as `provider_state_incompatible`, and paid-key qualification suites remain
deferred/NOT RUN in the ledger. Google Workspace OAuth does not substitute for
a runtime credential. See the
[current qualification plan](../../doc/plans/2026-11-22-antigravity-qualification.md)
and the [October integration record](../../doc/plans/2026-10-28-antigravity-integration.md).

### Antigravity CLI route (experimental)

`antigravity-cli-distributions.json` pins Google's Antigravity CLI (`agy`)
1.5.15 for darwin-arm64, linux-x64 and linux-arm64. Each pin has the archive URL,
size, SHA-512 and SHA-256, plus the extracted executable's digests.
`paperclipai runtime setup antigravity-cli` downloads the archive from Google,
verifies it, and installs `agy` under `~/.paperclip/runtimes/antigravity-cli/`.
A mismatch installs nothing. Re-running setup verifies the installed copy and
replaces it if it was changed. The binary is never packed into npm, the
provider pack or an image.

A driver gets a launch from one call:

```ts
resolveAntigravityCliLaunch(options?: {
  arguments?: readonly string[];  // driver flags, appended after the pinned `acp`
  platform?: NodeJS.Platform; architecture?: string; home?: string;
}): Promise<AntigravityCliLaunch>
```

The result has `version`, `build`, `target`, `commandDigest`, the exact
`arguments`, the pinned `environment` (`AGY_CLI_DISABLE_AUTO_UPDATE=1`),
`environmentFor(base)`, which merges the pins over a driver environment, and
`installation`. `installation.openCommand()` admits the sealed verified store
copy, and each spawn re-hashes the executable it runs. The call fails with
`AntigravityCliRuntimeError` (`ANTIGRAVITY_CLI_UNSUPPORTED_PLATFORM` or
`ANTIGRAVITY_CLI_RUNTIME_MISSING`, both permanent). The endpoint, modes,
`--gemini-dir` and route selection are the driver's choices.

A release includes all four platform daemons and the Linux provider-pack identity
from its matching Daytona image. Run `stage:release-binaries` with a manifest that
binds each daemon path and SHA-256, plus `remoteProviderPacks: {"linux-x64": {path, sha256}, "linux-arm64": {path, sha256}}` for
the actual image's `provider-pack.json`. Assemble these assets after the normal
build and include them in the server's vendored Runner output before npm packing.
Assembly requires the provider pack's source revision to match `sourceRevision`
and its ACPX profiles and Cursor distribution to match the current source pins.
An independently rehashed older pack is rejected.
Provider-pack builds replace the installed Copilot platform wrappers with relative
launchers. These wrappers remain usable after the pack moves into an image. The
build still rejects any wrapper that retains its temporary deployment path.
Ordinary remote Cursor startup uses the packaged Linux daemon and verifies every
image asset against that manifest. A mismatched image fails before the provider
starts; install the matching package and image together.

### Native binary platform baseline

Release packages contain Paperclip daemons for `linux-x64`, `linux-arm64`,
`darwin-arm64`, and `darwin-x64`. Codex native binaries are installed separately
through the official optional npm platform dependencies described above.

The shipped Linux daemons target **GNU libc 2.39 or newer**, on x86-64 or AArch64.
Their ELF version requirements include `GLIBC_2.39`; both depend on `libc.so.6`,
`libm.so.6`, `libgcc_s.so.1`, and the matching GNU dynamic loader. The ARM64
loader is `/lib/ld-linux-aarch64.so.1`; x64 uses
`/lib64/ld-linux-x86-64.so.2`. This is a binary compatibility baseline, not a
promise that every Linux distribution or kernel has been qualified.

Hosted native producers use Ubuntu 24.04 for both Linux architectures. Clean npm
install checks use the pinned Debian 13 Node image; the cloud Dockerfile uses
Debian 13 (`node:24-trixie-slim`). macOS binaries build on the existing macOS 15
Apple Silicon and Intel hosts. Actual task and follow-up acceptance is performed
on Apple Silicon; Intel qualification covers build, installation, and protocol
startup.

For sandbox environments, the existing explicit environment probe can measure
OS, architecture and libc from its allocated lease. It records those facts only
for an image pinned with `@sha256`, after confirmed lease cleanup. The record is
server-owned and bound to the company, effective provider/image configuration
and active custom-image identity. Creation and discovery read this record without
allocating a sandbox. Configuration or image changes invalidate it. Mutable tags,
provider defaults and unverified snapshot names do not establish compatibility;
they keep automatic Legacy selection until there is verifiable immutable image
or Daytona snapshot-ID evidence. See managed snapshot qualification below.
A connection-only success does not establish native readiness.

### Managed Daytona snapshot qualification

Claude's automatic Connect flow can qualify a named Daytona snapshot through the
existing administrator-only saved environment probe. The bundled Daytona plugin
resolves the name to its provider snapshot ID, creates the probe sandbox by ID,
and returns its account and creation identity. OS, architecture and libc facts
are recorded only after confirmed cleanup. Native execution uses that same
snapshot ID; discovery does not allocate or perform provider lookups. A deleted
snapshot fails at the provider rather than silently selecting a replacement with
the same name. Configuration, resolved credentials and active captured-template
changes require another probe. Other named provider templates and mutable OCI
tags remain unqualified. A provider plugin without snapshot identity support
returns an actionable setup failure; it cannot certify a native default.


On Linux, Codex's sandboxed filesystem modes also require the host to permit its
unprivileged namespaces. A no-privilege Docker container can prohibit nested
namespace creation even when installation and binary compatibility pass.
Qualification therefore retains the restricted Docker install/lifecycle checks
and exercises the same installed graph's read-only native startup on the actual
ARM host. This does not qualify arbitrary container or managed setup targets;
their selected runtime must pass setup in that environment.

Ubuntu 24.04 also needs system `bubblewrap` and the stock
`bwrap-userns-restrict` AppArmor profile described in
[Codex's Linux prerequisites](https://learn.chatgpt.com/docs/sandboxing#prerequisites).
The qualified ARM64 host uses that distribution helper/profile while retaining
AppArmor enforcement and global namespace restrictions. Hosted qualification
materializes authenticated stock package files without running maintainer
scripts; it verifies native startup and package continuity separately from the
restricted Docker installation check. This does not prove a normal OS package
installation journey or a paid provider task on ARM64.

Automatic creation selects legacy execution when a Linux host has musl, unknown
libc, or a measured GNU libc version below the baseline. Existing agents retain
their stored runner. Windows, 32-bit ARM, and Alpine/musl native qualification
remain deferred. The `Runner Windows` workflow builds and tests the Rust
workspace on Windows x64. It does not qualify Windows agent runs.

Native release jobs cache Cargo dependencies per platform and OS baseline,
including compiler, lockfile, and external generated-contract inputs. Workspace
crates and released binaries are rebuilt and verified every time. Only canonical
exact-source master pushes may save trusted caches; preview qualification can
restore them. JavaScript preparation and native compilation run concurrently,
and both must succeed before artifact metadata and source-bound hashes are
recorded. Run Docker and native qualification on hosted CI rather than a local
developer machine.

Pi, Claude, and Antigravity cold provider admission have an absolute 60-second budget, and
the runner's ACPX sidecar bounds their `session.open` at 60 seconds too (matching Pi and Claude's 60-second provider session handshake and Antigravity's 60-second runtime request timeout). Cold
Claude and Antigravity `session.open` handshakes timed out at the earlier 30-second bound on loaded hosts. Warm run attachment
checkpoints the old ACPX sidecar and starts a new one, so it uses that same budget
while retaining the existing Runner authority. Live adoption and ordinary
commands retain their 30-second bounds. Closing the transport cancels admission;
an acknowledgement received after the admission deadline cannot revive it.

The app’s transcript parser coalesces consecutive identical Pi runtime-failure
display rows within one run, turn and session, including the exit handler and
its late prompt rejection. Both original PRP facts remain in the run log.
Distinct failure details, intervening retry activity and later turns remain
visible. The profile-14 notice projection, wrapper bytes and terminal settlement
remain unchanged.

Cursor candidate configuration accepts `acpxSessionMode: "agent" | "plan" | "ask"`
(default `agent`). This selects the native Cursor mode independently of
`acpxPermissionMode` and Paperclip task planning or company approvals. The mode
is validated at the API boundary and is bound to provider admission and recovery;
changing it cannot reuse an incompatible warm session. Other providers reject
this setting. Cursor configuration requires an explicit model. Pending providers retain
operator-controlled qualification admission.


New native sessions that support apps expose `paperclip_search_assigned_tools`
and `paperclip_call_assigned_tool`, even before the first grant. The model
can use a direct action immediately. Search covers direct actions, inherited
access and overflow. Restricted runs keep their existing limits.
OpenCode also lists `search_assigned_tools` and `call_assigned_tool` when each
name is free and its operation is public. OpenCode adds the server prefix,
so both spellings reach the same authorized operation.

Core reserves space for required tools and the execution context. It then
selects authorized actions that fit the harness and Runner limits. Individual
agent grants take priority, followed by connections assigned to the agent,
newest first. Deferred-only harnesses receive just the two app wrappers.

Search with `{"query":"github"}` or browse with an empty query. Free-text search
treats hyphens, underscores and spaces as word separators. For example,
`pull-request-read`, `pull_request_read` and `pull request read` give the same
matches. Full gateway names and direct aliases use exact lookup. The default
limit is 5 and the maximum is 20. Only pages with a non-null `nextCursor`
include `guidance` on continuing or refining the search. To continue, pass
`nextCursor` as `cursor` with the same query, even after an empty page.
Start again to see new matches before the
cursor. For a large schema, pass `inputSchemaRef` as `schemaTool` with an empty
query. Follow `nextSchemaOffset` as `schemaOffset` and concatenate the JSON
chunks. Call with the returned `name`, `ref` and matching `arguments`.

Each call checks current permissions, work mode, required instructions and
operation identity. Approvals and audit still apply. Rediscover a changed
operation. Earlier sessions keep their original contract. A confirmed initial
capacity rejection permits one attempt without direct app definitions if the
server can safely retire the rejected launch before any work starts.

Native Claude skill assignments travel in the runtime-context snapshot through
runnerd to the ACPX sidecar. After acquiring the provider lifetime lease, the
host materializes the assigned bundles under the isolated Claude home's
`skills/` directory before launch. Reopening a provider refreshes that snapshot;
project and ambient host settings remain excluded. This path is separate from
the legacy `claude_local` adapter's remote skill staging.

The isolated Claude settings pin both `model` and `availableModels` to the
user's requested ID. This keeps ACP from replacing an exact ID with a picker
alias during selection and verification. Users can keep selecting models from
the normal Claude catalog or entering custom IDs; unavailable models still fail
at the provider rather than silently falling back.

ACPX Claude defaults to `approve-all`, shown as **Full auto (approve all)**.
OpenCode defaults to `allow`; native Codex defaults to `never` (no approval
pauses). These defaults cover all assigned tools and connections, including
provider-native operations. Full auto is resolved consistently for agent
creation, adapter conversion, direct driver launches, and fresh/resumed turns.
Explicitly stored restrictive modes still apply.

Native OpenCode forwards incremental text and reasoning parts as they arrive;
the final full snapshot selects the final response without repeating streamed
text. Delta parts must match an observed message and part identity. Identical
chunks without event IDs remain distinct tokens. Each isolated launch disables
automatic updates, remote model-catalog refreshes, and default plugins; the
runner supplies the pinned executable, selected model, and assigned MCP tools.
Provider inference and reasoning still contribute to time to first text. These
startup settings do not disable model reasoning.

An interrupted OpenCode turn does not request a replacement final answer.
This also applies when an unanswered native question moves to a durable wait.
The driver reports an interrupted idle as a cancelled terminal so the wait can
settle. An abort acknowledgement alone does not prove that the provider stopped.
A later authorized turn can use normal answer recovery.

On macOS, the verified OpenCode executable keeps its private launch pathname
until the provider process exits. Removing that pathname immediately after
spawn can kill or stall the signed binary before its health check succeeds.
Ownership, permissions, and file-identity checks remain enforced; cleanup also
runs on failed launches, and retries create a fresh launch snapshot.

Call `session.startTurn({ message, reasoningMode: "disabled" })` to disable
reasoning for one OpenCode/OpenRouter turn. `CapabilityLiveSession.sendMessage`
accepts the same option in its second argument. The choice travels in the durable
`turn.start` command and selects an OpenCode model variant for that prompt only.
Omitting it (or passing `"default"`) on the next turn restores provider defaults,
including on a warm or recovered session. It is not an environment variable or
agent-wide setting. No automatic decision policy selects it. The model must
support disabling reasoning; other runner providers reject an explicit selection
before starting work. Native sessions expose support through the
`perTurnReasoning` capability.

For the native `openrouter/` route, the parent-held provider proxy retains the
upstream OpenRouter key. The child config keeps the selected `openrouter` provider
and exact model, using a random loopback token restricted to that model's chat
completions endpoint. The proxy and token expire when the session closes. The
local token remains a credential and is redacted from diagnostics; this does not
claim isolation for every child credential or persisted value.

OpenCode's proxy sends agent instructions once per turn through the system prompt. The
task envelope retains task-specific constraints and the completion contract,
without repeating the system instructions. This applies to all users of the
proxy; already-recorded conversation history is not rewritten.

The runner's authenticated bridge and controller still enforce company access,
action claims, task modes, and governed approvals. Provider permission defaults
do not change workspace isolation or grant credentials or connection access.
`approve-paperclip` remains an optional narrower mode for assigned planning and
task tools; `approve-reads` allows assigned reads; `deny-all` rejects requests.
None of these restrictive modes is the default.

For Claude, the automatic rules apply to the exact tools assigned to the run
on its Paperclip connection:

| Mode | Examples of automatic actions when assigned |
| --- | --- |
| `approve-reads` | `get_task_context`, `get_task_history`, `read_document`, `get_approval` |
| `approve-paperclip` | The same reads, plus workflow actions such as `report_progress`, `write_document`, `finish_task`, and `block_task` |

Use `get_task_context` and `get_task_history` for the run's assigned task.
The generic `call_api` tool still requires a permission decision, including
for a GET request. The automatic workflow list also excludes
`comment_on_task`. Company scope and action authorization apply to
every call, including the automatic actions.

`prepare_repository` requires a provider permission decision in restrictive
modes, including `approve-paperclip`: repository acquisition can clone onto the
controller and is not automatically approved as a planning action. Full auto
still allows it; repository acquisition currently has no cumulative disk quota.

Restrictive profiles route supported permission decisions through durable runtime
requests and the existing task interaction controls. Requests are persisted
before presentation; answers are checked against the offered decisions and
acknowledged by the sidecar before settlement. Unknown, stale and duplicate
responses fail. Missing provider decision support remains a blocked disposition,
not implicit approval. Company access checks still run for each Paperclip tool.
Provider death expires pending promises; approvals are never replayed into a
replacement process.

Automatic Paperclip/read allowances currently require the Claude SDK dispatch
boundary. Grok preserves these restricted settings, but its ACP requests lack
independently bound tool authority. Those operations require a supported operator
permission decision; a missing interactive responder stops with
`approval_required`. An explicitly selected `approve-all` policy permits unattended
Grok work in an assigned sandbox. Paperclip authorization and governed approvals
still apply.

Runnerd selects only qualified provider profiles. Claude Managed and AWS
AgentCore receive immutable company-profile snapshots with explicit retention,
spend, and invocation limits. No provider process receives a Paperclip API
credential or unrestricted server environment.

Claude Managed resolves its API key from the company secret bound to the
selected profile. AWS AgentCore uses workload identity only; long-lived static
AWS access keys are intentionally removed from the runner environment.

The Rust core includes a bounded client for the sidecar protocol. It enforces
request identity, event order, frame and queue limits, timeouts, redacted
diagnostics, and process-group cleanup. Runnerd selects this package-local
transport only through an exact qualified provider descriptor.

Before a later provider adapter consumes a valid sidecar event, the Rust core
also requires its optional or mandatory run and turn scope to match the active
execution. Process and diagnostic events can remain global. All operational,
tool, input, permission, and terminal events require the exact active binding.

A package-local payload boundary decodes events only after that scope check. It
validates control identities, terminal status, question sets, and the admitted
runtime event types and bounded fields. It redacts diagnostic and retained
event values again before they can enter provider state. Authoritative semantic
tool arguments are validated for transport bounds and forwarded unchanged,
including credential-bearing document and instruction content. The provider
harness owns credential policy; redaction of logs and audit previews must not
reject or rewrite execution arguments. Diagnostic detection requires explicit
credential fields/assignments or recognizable key, Bearer, JWT, or PEM formats,
not ordinary prose such as "credential handling" or dotted filenames.

Human question tools accept one complete `payload.questionSet` for text and
choice questions. The control plane generates legacy `questions` entries with
stable free-text option IDs. Legacy callers remain supported. Calls that supply
both forms must describe the same complete form; partial forms remain invalid.
The native recovery bridge uses the same projection for answer delivery.

OpenCode 1.18.34 native questions allow a written answer by default when `custom`
is omitted. The driver preserves that default and explicit `custom:false`; the
native flag takes precedence over the legacy `allowCustom` alias. Choice options
remain intact. Questions without options remain text-only, without a separate
custom-answer field. See the [pinned native question contract](https://github.com/anomalyco/opencode/blob/v1.18.34/packages/schema/src/v1/question.ts).

The server validates canonical answer constraints before persistence. Regex
matching runs in isolated workers with a one-second deadline and at most four
active workers. A timeout or capacity error leaves the question pending. The
ordinary and native answer paths both await this validation before persistence.
Saved native answer delivery does not repeat regex matching.

Validated ACPX runtime events normalize into the same provider-neutral activity
families as the direct Codex transport. Reasoning contents stay private. Tool
targets are resolved within the workspace under the provider host's path
semantics and receive a versioned sidecar boundary marker before becoming
bounded, display-only PRP safe paths. Raw or unmarked provider locations fail
closed. URI-scheme and Windows drive-shaped values require a separate sidecar
attestation backed by an existing in-workspace entry or, for a not-yet-created
edit target, an existing in-workspace parent. This preserves real POSIX colon
filenames without treating arbitrary URI text as a path. Windows separators
are canonicalized, and consumers must not reinterpret the display value as
file-access authority. Operational semantic-result and terminal events remain
reserved for the stateful adapter rather than being duplicated.

The ACPX provider reducer preserves that order while it tracks one
active turn, bounded assistant text, semantic results, and pending tool or input
correlations. Terminal events flush the final assistant message first and clear
unresolved turn-scoped requests.

The package-local session bootstrap starts the bounded sidecar transport,
verifies the qualified capability handshake and effective model, opens one
identity-bound session, and confirms its run attachment. Any failed bootstrap
terminates the process; session shutdown preserves persistent provider state.
The session can then start one immutable-workspace turn, request interruption,
and reduce polled events through the scope-first state boundary. A mismatched
command acknowledgement or invalid event terminates the session fail closed.
Polled semantic calls pass through the run-scoped authorized tool bridge before
they can be returned to a caller. Before a follow-up turn releases settled tool
receipts, runner-core suspends and reaps the idle sidecar/provider generation,
then resumes the same verified persistent identity in a fresh generation. This
prevents a late session-lifetime MCP callback from inheriting the next turn's
event authority.

The Rust question-response validator checks the versioned response envelope
against the exact persisted question IDs, answer modes, options, required
answers, custom-answer policy, and text constraints before provider delivery.
Tool results and structured question responses then use two-phase resolution:
validate retained identity and schema, require the exact sidecar
acknowledgement, and only then clear pending local state. Codex permission
requests violate its pinned sidecar policy and terminate the session fail
closed.
Safe suspension is available only with no active turn or pending request. The
sidecar must return the exact persistent session identity before runnerd
terminates the local process.
Already validated ACPX reducer events project into provider-neutral durable
events only with an exact run, session, turn, and item binding. Raw sidecar
envelopes and permission requests are not admitted at this boundary.
A safely suspended session can be recorded as a bounded private checkpoint.
The checkpoint binds the exact provider identity, run, catalog revision, and
catalog digest and is replaced atomically before a later recovery attempt.
Recovery releases the stored identity only after those bindings match the
prospective session configuration exactly.

Run the complete contract gate with:

```sh
pnpm install --filter @paperclipai/paperclip-runner --lockfile=false --offline --ignore-scripts --dev
pnpm --filter @paperclipai/paperclip-runner verify
```

The verification command requires a stable Rust toolchain with `cargo` on
`PATH`, in addition to Node.js 24.11+ and pnpm 9+.

Rust development builds use `debug = "line-tables-only"` to reduce build storage
while retaining file names and line numbers in backtraces. The default test
profile inherits this setting. Incremental compilation remains enabled, and
release profiles keep their existing settings. For full debugger support,
including local variables and types, set `CARGO_PROFILE_DEV_DEBUG=2` and
`CARGO_PROFILE_TEST_DEBUG=2` for the build or test command.

Minimal Debian/Ubuntu hosts without root access can extract the required
Playwright browser libraries into a user-owned cache and run the same acceptance
sequence with:

```sh
pnpm --filter @paperclipai/paperclip-runner verify:rootless
```

The tracer's final line is stable:

```json
{
  "schemaVersion": "paperclip.runner.conformance.output.v1",
  "runIdentity": {
    "runId": "run_conformance_0001",
    "sessionId": "session_conformance_0001"
  },
  "result": {
    "status": "succeeded",
    "summary": "Standalone Conformance fixture accepted."
  }
}
```

Run only the tracer with:

```sh
pnpm --filter @paperclipai/paperclip-runner trace:conformance
```

Replay the Replay happy path, run a Local session, or open the browser
devtool:

```sh
pnpm --filter @paperclipai/paperclip-runner replay:fixture
pnpm --filter @paperclipai/paperclip-runner trace:local-runner -- --scenario happy-path
pnpm --filter @paperclipai/paperclip-runner trace:codex
pnpm --filter @paperclipai/paperclip-runner demo:live-console -- --host 127.0.0.1 --port 4174

# Live console: chat with a live session in the browser.
pnpm --filter @paperclipai/paperclip-runner console:live-console
pnpm --filter @paperclipai/paperclip-runner browser:dev --host 127.0.0.1 --port 4179

# SDK: open the public-SDK reference console and mini consumer.
pnpm --filter @paperclipai/paperclip-runner console:sdk

# Standalone: run the standalone legacy/native/kill-switch tracer and page.
pnpm --filter @paperclipai/paperclip-runner trace:standalone
pnpm --filter @paperclipai/paperclip-runner trace:standalone -- --feature-flag enabled
pnpm --filter @paperclipai/paperclip-runner trace:standalone -- --feature-flag enabled --kill-switch enabled
pnpm --filter @paperclipai/paperclip-runner demo:standalone

```

The normal `test:rust` command covers the complete Rust workspace in two package
partitions. Other crates keep the default test parallelism; `paperclip-runner-core`
runs with the standard Rust harness `--test-threads=1`. Its process-lineage tests
inspect the process-global same-user orphan census, while other core fixtures
deliberately create orphaned children. Running those fixtures concurrently would
make an unrelated orphan correctly prevent a clean-lineage proof. Every existing
test and ignored-test policy stays in place; this does not relax orphan ownership
or change reaper deadlines. Both partitions use the same release target cache.

Live console provider-backed routes are loopback-only and reject wildcard/LAN
binds. Browser mutations require same-origin Fetch Metadata, matching Origin,
and JSON content; see the protocol-server tutorial for direct `curl` examples.

The runtime activity publisher has an offline final-command regression against the
qualified Codex executable. Run it on a host that supports Codex's OS sandbox,
with the pinned executable and the matching freshly built Runner helper:

```sh
CODEX_NOTIFICATION_SANDBOX_COMMAND=/absolute/path/to/pinned/codex \
PAPERCLIP_RUNTIME_NOTIFICATION_HELPER=/absolute/path/to/paperclip-runnerd \
cargo test --release --manifest-path runner/Cargo.toml --locked -p paperclip-runner-core --lib \
  publisher_crosses_real_codex_tool_boundary_without_runner_state_access -- --ignored
```

This uses `app-server command/exec` without credentials or a model call. It checks
actual shell discovery, successful durable activity recording, and denial of unrelated
Runner state, descriptor writes and ambient secrets. The normal suite covers
bounded framing, concurrent publishers, fixed-path cleanup and attachment fencing.

Codex receives write access to Runner's private activity-channel directory, with
the lock file explicitly read-only. The FIFO itself must not be a writable
filesystem root: Codex adds protected metadata children to writable roots, which
cannot exist beneath a FIFO. The helper and discovery descriptor remain read-only;
the activity grant does not expose Runner state or change workspace/network policy.

To check restrictive Plan mode without credentials or a model call, run the
actual channel/policy producer against the pinned Linux Codex sandbox:

```sh
CODEX_NOTIFICATION_SANDBOX_COMMAND=/absolute/path/to/pinned/codex \
CODEX_NOTIFICATION_SANDBOX_RESOURCES=/absolute/path/to/pinned/executable/resources \
cargo test --manifest-path runner/Cargo.toml --locked -p paperclip-runner-core --lib \
  read_only_codex_opens_with_runtime_activity -- --ignored
```

This checks instruction reads, FIFO writes, and denial of workspace writes,
unrelated Runner-state reads, descriptor writes, and lock writes/removal. An
isolated non-Linux host can instead set `CODEX_NOTIFICATION_FIXTURE_EXPORT` to a
JSON file and omit `CODEX_NOTIFICATION_SANDBOX_COMMAND`; that only exports a
synthetic producer fixture for a separately controlled Linux sandbox. Exporting
the fixture does not execute or verify the sandbox.

## Direct live protocol qualification

The canonical direct live protocol suite lives in the separate
`paperclip-evals` repository under `evals/paperclip-runner/`. Its
`live-mini.json` roster is the complete 35-case Codex qualification lane. Build
this package's TypeScript output, release `paperclip-runnerd`, package tarball,
and `dist-issue-thread` viewer, then use the roster runner documented in that
repository. The package ships the required orchestration entry point as
`paperclip-runner-eval-session` (`dist/cli/eval-session.js`). Evalbook owns the
consistent HTML matrix and read-only attempt drill-down pages.

The hosted full-campaign workflow, parallel matrix, credential boundaries,
canonical report merge, and versioned S3 index are documented in
[`docs/runner-protocol-live-evals.md`](docs/runner-protocol-live-evals.md).

This direct protocol qualification is separate from the stress-derived Runner
workflow schedule below and from the full-stack browser model E2E suite.

## Stress-derived workflow, chaos, and AWS AgentCore operations

The deterministic workflow scorer and the chaos schedule do not require
provider credentials:

```sh
pnpm --filter @paperclipai/paperclip-runner test:runner-workflow-evals
pnpm --filter @paperclipai/paperclip-runner report:runner-chaos-evals
```

`report:runner-live-evals` is a paid, provider-backed command. Native Codex
requires `OPENAI_API_KEY`; ACPX Claude requires
`ANTHROPIC_API_KEY`; OpenCode candidates require `OPENROUTER_API_KEY`. The live
matrix remains qualified-only and does not persist credential values. Candidate
qualification uses `eval-session --candidate-profile <pi|cursor|copilot>` with an
explicit model and a separately materialized pinned candidate pack. This option
is a constructor-bound diagnostic opt-in; session JSON cannot enable a candidate.
Missing credentials or unverifiable spend block paid qualification. Set
`PAPERCLIP_EVAL_MAX_CAMPAIGN_COST_USD` to a positive finite number to bound
additional scheduling after the observed campaign total reaches that value:

```sh
PAPERCLIP_EVAL_MAX_CAMPAIGN_COST_USD=12 \
  PAPERCLIP_EVALS_ROOT=/path/to/paperclip-evals \
  pnpm --filter @paperclipai/paperclip-runner report:runner-live-evals

# Run two scheduled native Codex executions only.
PAPERCLIP_EVALS_ROOT=/path/to/paperclip-evals \
  pnpm --filter @paperclipai/paperclip-runner report:runner-live-evals -- \
  --candidate codex-luna --limit 2
```

GitHub-hosted live campaigns additionally require the default branch, an
allowlisted numeric actor ID, the protected `runner-e2e-paid` environment, and
an explicit repository variable before scheduled runs are enabled. Manual
dispatches accept the same candidate, case, and execution-limit selectors. The
paid job uses the reviewed RunsOn Fleet label when `RUNNER_E2E_AWS_ENABLED=true`
and otherwise stays on `ubuntu-latest`. Uploaded reports contain redacted
observations and trace digests, not raw provider
frames, prompts, credentials, tool arguments, or hidden reasoning.

The AgentCore proof-of-concept uses an AWS CLI v2 profile to provision a
dedicated invocation role and scoped resources. Its local mode-`0600` metadata
file contains no access keys; probes assume short-lived STS credentials and
clear them after use. Validate locally, provision or inspect the stack, run the
bounded lab/smoke, and tear it down explicitly with:

```sh
pnpm --filter @paperclipai/paperclip-runner test:aws-agentcore-provisioning
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:provision -- --dry-run
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:provision
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:probe
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:lab
pnpm --filter @paperclipai/paperclip-runner smoke:capability:aws-agentcore
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:destroy -- --yes
```

To admit the hosted direct-eval workflow, provision with the account-local
GitHub Actions OIDC provider and keep the default exact repository and protected
environment binding:

```sh
pnpm --filter @paperclipai/paperclip-runner aws-agentcore:provision -- \
  --aws-profile paperclip-dev \
  --github-oidc-provider-arn arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com
```

This adds only `repo:paperclipai/paperclip:environment:runner-e2e-paid` as a
web-identity subject on the scoped invocation role. The generated nonsecret
profile records that role as both the local invocation role and the hosted
execution role.

Provisioning can incur Bedrock, AgentCore Runtime/Memory, storage, and private
networking charges. Provisioning refuses to modify a colliding stack unless its
Paperclip ownership tags and template description match. A verified
`ROLLBACK_COMPLETE` stack still requires `--replace-failed-stack` plus an
interactive confirmation (or `--yes`) before it can be deleted and recreated.
Destruction requires `--yes` and refuses to remove a stack with an active
recorded lab unless `--force` is also supplied.

## Package-owned commands

| Command                                                 | Purpose                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`                                                 | Compile the TypeScript public surface, Rust workspace, and browser devtool.                                                                 |
| `typecheck`                                             | Check TypeScript, Rust, generated schema sources, and browser types.                                                                        |
| `test`                                                  | Run Rust/TypeScript fixture, supervisor, fake-driver, live/replay, and boundary tests.                                                      |
| `check:forbidden-imports`                               | Reject TypeScript imports and Cargo path dependencies that cross into Paperclip core.                                                       |
| `check:tracked-imports`                                 | Reject tracked imports and `package.json` entry points that only resolve against untracked files, so a clean checkout of any commit builds. |
| `check:numbered-milestones`                             | Reject numbered construction-milestone names in tracked package paths and source.                                                           |
| `check:package-boundaries`                              | Enforce the acyclic runtime/testing/eval dependency and manifest boundary.                                                                  |
| `check:clean-consumers`                                 | Pack the runner and install its root, evals, and testing exports in a clean consumer.                                                       |
| `test:eval-slice`                                       | Run the credential-free eval bundle, scoring, and behavior/fault slice.                                                                     |
| `test:runner-workflow-evals`                            | Run the deterministic provider-neutral workflow matrix.                                                                                     |
| `report:runner-workflow-evals`                          | Validate deterministic fail-closed results and write JSON, Markdown, JUnit, and GitHub-safe reports.                                        |
| `report:runner-live-evals`                              | Execute the paid provider schedule and render its immutable attempts with the canonical `paperclip-evals` HTML grid.                        |
| `report:runner-chaos-evals`                             | Write the credential-free eight-scenario chaos schedule.                                                                                    |
| `test:aws-agentcore-provisioning`                       | Validate the AgentCore template and wrapper safety contracts without provisioning.                                                          |
| `aws-agentcore:provision` / `probe` / `lab` / `destroy` | Manage the scoped AgentCore proof-of-concept lifecycle.                                                                                     |
| `smoke:capability:aws-agentcore`                        | Exercise the qualified AgentCore profile through the capability harness.                                                                    |
| `check:conformance-parity`                              | Require byte-for-byte equivalent Rust and TypeScript tracer output.                                                                         |
| `check:replay-goldens`                                  | Require all reducer snapshots and cross-language summaries to match checked goldens.                                                        |
| `check:replay-parity`                                   | Run TypeScript and Rust against the same Replay fixture summaries.                                                                          |
| `check:browser-tokens`                                  | Reject component-local visual literals and require the standalone token layer.                                                              |
| `docs:validate`                                         | Validate local documentation links.                                                                                                         |
| `trace:conformance`                                     | Run the Rust mock-core tracer, print the stable result, and exit.                                                                           |
| `trace:conformance:typescript`                          | Run the TypeScript reference tracer directly.                                                                                               |
| `replay:fixture`                                        | Validate and reduce a fixture to a final snapshot.                                                                                          |
| `trace:local-runner`                                    | Run one native local session through the Rust runner and fake harness.                                                                      |
| `trace:codex`                                           | Run the mock core with a real, local skillless Codex app-server session.                                                                    |
| `demo:live-console`                                     | Start the package-local HTTP/SSE server with server-only Codex authentication.                                                              |
| `console:live-console`                                  | Start the standalone browser devtool with the Live console on `127.0.0.1:4180`.                                                             |
| `console:sdk`                                           | Start the public-SDK reference console and mini consumer on `127.0.0.1:4181`.                                                               |
| `test:sdk`                                              | Run targeted browser-client, reducer-projection, and React component contract tests.                                                        |
| `test:browser:sdk`                                      | Exercise both consumers with the fake driver, keyboard/a11y checks, reconnect/replay, measurements, and screenshots.                        |
| `record:sdk:codex`                                      | Run both public consumers against a safe real Codex session and capture live screenshots.                                                   |
| `check:capability-contract`                             | Verify the generated capability, legacy MCP, and eval traceability contract.                                                                |
| `check:semantic-contracts`                              | Verify the provider-neutral semantic tool contract is current.                                                                              |
| `trace:live-runner`                                     | Run the real runnerd/Codex semantic loop against the mock control plane.                                                                    |
| `demo:scenarios`                                        | Start the Capability scenario explorer over the mock control plane on `127.0.0.1:4183`.                                                     |
| `console:issue-thread`                                  | Start the Paperclip-style issue thread on `127.0.0.1:4184`.                                                                                 |
| `test:scenarios`                                        | Run the scenario index, run-artifact, parity, explorer component, and route tests.                                                          |
| `test:browser:scenarios`                                | Exercise both the scenario explorer and issue-thread browser contracts.                                                                     |
| `browser:dev`                                           | Start the standalone live/replay browser devtool.                                                                                           |
| `test:browser`                                          | Exercise static replay and live scenarios, then capture temporary screenshots under ignored test output.                                    |
| `verify`                                                | Run the complete deterministic Conformance through SDK acceptance sequence.                                                                 |
| `verify:rootless`                                       | Extract Debian/Ubuntu browser libraries without root, then run `verify`.                                                                    |

## Navigate

- [Architecture and dependency boundary](docs/architecture.md)
- [ADR 0001: runner and testing package boundaries](docs/adr/0001-runner-testing-eval-package-boundaries.md)
- [Tutorial index](docs/index.md)
- [Conformance hand-run tutorial](docs/tutorials/conformance-standalone-tracer.md)
- [Replay hand-run tutorial](docs/tutorials/replay.md)
- [Local runner hand-run tutorial](docs/tutorials/local-runner.md)
- [Local protocol reference](docs/local-runner.md)
- [Durable transport reference](docs/durable-recovery.md)
- [Codex skillless Codex tutorial](docs/tutorials/codex.md)
- [Codex skillless Codex driver reference](docs/codex-driver.md)
- [Live console protocol/server tutorial](docs/tutorials/live-console-protocol-server.md)
- [Live console protocol/server reference](docs/live-console-protocol-server.md)
- [Live console tutorial](docs/tutorials/live-console.md)
- [Live console reference](docs/live-console.md)
- [SDK console tutorial](docs/tutorials/sdk-console.md)
- [SDK browser SDK reference](docs/sdk.md)
- [SDK component decision record](docs/design/sdk-component-decisions.md)
- [Capability semantic catalog and authorization](docs/capability-semantic-catalog.md)
- [Capability live runnerd/Codex loop](docs/capability-live-runnerd-codex.md)
- [Capability issue-thread UI](docs/capability-issue-thread-ui.md)
- [PRP compatibility/versioning policy](docs/protocol-compatibility.md)
- [Adding a harness and permission-mode requirements](docs/adding-a-harness.md)
- [PRP v1 expressiveness audit](spec/prp-v1-expressiveness-audit.md)
- [Cumulative end-to-end tutorial](docs/tutorials/end-to-end.md)

Codex adds the package-local real-model reference driver, Live console adds the
package-local browser console, and SDK extracts a reusable public SDK plus
two standalone consumers. Runtime production Paperclip integration remains
deferred; the App-owned production conformance adapter is test-only.

The SDK reference console opens in direct chat mode. Enter a normal prompt,
then open the protocol inspector to review events and reducer state. Expand a
Terminal row and its nested **Debug details** disclosure to inspect every
canonical event retained for that command. The header marker `🖇️ v0.1.2`
identifies the current console iteration.

`create_task` accepts an optional initial `status` of `backlog` or `todo`. Use `backlog` when the user wants a saved task or plan without execution: assignment and the initial plan are committed without scheduling a wake, even when dependencies are already complete. Omitting status preserves immediate delegation (`todo`, or `blocked` for unresolved dependencies).


Linux provider-pack producers run on the corresponding native Linux target and
retain `provider-pack.json` with a relocatable `provider-pack.tar.gz`. Release
assembly binds both identities to the same source as its four daemons. The
historical `remoteProviderPack` field remains the Linux x64 identity. Linux
ARM64 packs do not qualify Pi, Cursor or Copilot on that target.

For an installed SSH host, install the same release producer's pack at
`$HOME/.local/share/paperclip-runner/provider-pack` or
`/opt/paperclip-runner/provider-pack`. A Mac controller selects its packaged
Linux target identity after probing the selected host. The runtime verifies the
installed pack before prompting. No development pack override is needed. A
missing or mismatched pack fails clearly. Existing explicit overrides remain
authoritative. ARM64 cloud-image production remains deferred.

### Oversized OpenCode events

The OpenCode driver keeps SSE frames up to 1,048,576 characters exact. It compacts longer
frames while retaining tool identity, status, and bounded output excerpts. This
also applies when a complete large frame arrives inside one network chunk.
Canonical tool rows mark shortened output, report its original byte count, and
do not claim a digest for text that was not retained. A structure that cannot
fit the compacted bound produces a diagnostic; the event stream continues.

Tool output and error fields have reserved retention space and size records,
so large input values cannot consume their output tails or make excerpts look
complete. A separator split between reads does not count against the frame limit.
### OpenCode MCP tool results

The Runner-owned MCP bridge sends complete JSON tool results up to 1 MiB of
UTF-8 output. It does not slice JSON text. This includes the native server's
bounded 500 KB app-tool results and saved-result pages. OpenCode can put a long
result in its own output file; that file must still contain the complete JSON.
The existing `read_tool_result` artifact protocol handles larger app results.

Serialization has a bounded traversal budget and checks escaped UTF-8 output.
If delivery exceeds the limit, the bridge reports an error without a partial
success value. The action may already have completed. Reconcile its saved
result or receipt instead of repeating it. Replaying the same MCP call identity
reuses the original handler execution, including when delivery failed.

## Prepared harness storage

An execution environment can supply an existing Claude configuration directory
through `PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME`, using an absolute, non-symlinked
path. Runner derives `CLAUDE_CONFIG_DIR` from this value, overriding any separately
supplied value. This selects persistent harness storage without
changing the run's permission mode or enabling preconfigured-home behavior.
`HOME` remains the execution account's home. Each account must use its own
configuration directory. The environment must publish the selected skills before
admission; Runner does not copy or delete skills in this directory.
On Unix, the directory must belong to the Runner user and use mode `0700`;
the provider lifetime lease rejects group/world access or another owner.

Runner binds the home into recovery identity and uses its existing provider
lifetime lease. After acquiring that lease, it replaces Core-owned Claude settings
with the current launch settings. History remains in the account directory.
Task control files remain in the session runtime directory. Separate directories
under one OS user are not a credential isolation boundary.

## Harness state directory

By default each ACPX and OpenCode session keeps its whole tree in the harness's
runtime directory. A host that keeps that directory on storage that does not
outlive the session can name a separate harness state directory with
`harnessStateDirectory` (native backend factory, runnerd transport, and
`createRunnerProviderLaunch` options). The Runner then keeps only the state a
later process needs to continue a session there. `<session>` is a readable form
of the session id followed by a digest of the whole id, so two sessions never
share a directory:

| Location | Contents |
| --- | --- |
| `<dir>/acpx/<session>/acpx-state` | ACPX session records |
| `<dir>/acpx/<session>/<agent>-home` | The agent's configuration directory, including its conversation history |
| `<dir>/acpx/<session>/data` | The agent's XDG data directory (Cursor's data directory) |
| `<dir>/opencode/<session>/data` | OpenCode's XDG data directory, including its session store |
| `<dir>/opencode/<session>/workspace` | The session's workspace record, read when OpenCode reopens the session |

Caches, rewritten configuration, per-launch homes, the ACPX workspace record and
the turn dispatch journal stay in the runtime directory. The directory must already
exist and be named by an absolute, normalized path with no symbolic link on it;
it must not overlap the task workspace. The Runner creates private (`0700`)
children below it and protects it from tools like the runtime directory. The
OpenCode proxy reads it from `PAPERCLIP_RUNNER_HARNESS_STATE_DIR`, which a host
that launches runnerd itself sets in the Runner's environment. Changing the
directory for an existing session is refused as a changed provider contract:
an ACPX or OpenCode session records the directory in its saved snapshot, and
recovery with a different, cleared or newly set directory fails with
`provider_attach_refused` and leaves the saved state in place. A runnerd-launched
OpenCode session has no saved snapshot of its own and reads the directory runnerd
launches it with.

## Host credential file

An execution environment can supply the login for an ACPX agent whose
credential is one `auth.json` document, currently `codex` and `grok`, through
`PAPERCLIP_ACPX_AUTH_JSON_FILE`. The value is the absolute path of the host's
credential file in the agent's own format. The provider keeps running in its
Runner-owned isolated home: Runner copies the credential in at admission and
copies fresher refreshes back. It never points the provider at the host file or
its directory. The host sets the variable on the Runner process. Core's server
never sets it and removes it from the environment it hands to the Runner, so
configuration bindings cannot supply it.

Admission fails closed when:

- the session's agent is not ACPX `codex` or `grok`;
- the path is relative or names the isolated home's own `auth.json`;
- the variable is combined with the inline credential
  (`PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET`, `PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET`)
  or the provider API key (`OPENAI_API_KEY`/`CODEX_API_KEY`, `XAI_API_KEY`);
- the file is a symlink, is not a regular file, is empty or larger than
  256 KiB, is not owned by the Runner user, or grants group or other access;
- the document does not match the agent's format. A Codex document carries
  either `OPENAI_API_KEY` or `tokens.account_id` with token material. A Grok
  document has exactly one `<issuer>::<uuid>` key whose value has a non-empty
  `key` and `refresh_token`.

Seeding reads the file once and stages those exact bytes into the isolated
home through the same crash-safe staging, cleanup and provider lifetime lease
as the inline credential. The variable crosses the Runner to the ACPX sidecar
only; the provider process never receives it.

Write-back runs during the session, not only at close. Runner watches the
isolated `auth.json` (and the final `auth-refresh.json` snapshot at close).
When the provider refreshes it, Runner replaces the host file only if the
refreshed credential is strictly fresher for the same identity:

- Codex: the same `tokens.account_id` and a later `last_refresh` (RFC 3339)
  that is no more than five minutes past the Runner clock. API-key documents
  are never written back.
- Grok: the same `<issuer>::<uuid>` key and a later `expires_at` (ISO 8601
  string, epoch seconds below 10^12, or epoch milliseconds) that is no more
  than 400 days past the Runner clock. Both expiries must be present and
  readable.

Runner never replaces a newer host file, never writes a different account, and
never creates a missing host file. The replacement is a synced temporary file
in the host file's directory, renamed over the host file and followed by a
directory sync. It keeps the host file's mode and, where the Runner user may
set it, its group. If the host file changed while the replacement was prepared,
Runner discards it, reads the host file again and decides at once, up to three
times. Any other failure to settle a refresh against the host file, or a host
file that keeps changing, fails the command or turn that observed it: a rotated
refresh token must never be lost quietly. When the consumer opted in to credential observation, the
`auth.credentials.updated` event follows the write-back as before.

For Antigravity, Runner reads either native Google token format and updates
the refresh token in the bound host file. If a second rotation arrives while
an update event is pending, Runner saves the token immediately and leaves that
event available for replay. After acknowledgment, Runner sends one follow-up
event for the latest rotation. This also applies to the final poll at shutdown.

The host directory must allow the Runner user to create and rename files.

Both providers rotate the refresh token when they refresh, and a rotated token
stops working:

- Codex saves the new refresh token that a refresh returns. A rotated token is
  refused with `refresh_token_reused`, and the user must sign in again
  ([Codex CI/CD authentication](https://learn.chatgpt.com/docs/auth/ci-cd-auth)).
  Codex refreshes when `last_refresh` is older than about eight days, or after
  a request is refused.
- Grok Build expects xAI's identity provider to accept a rotated refresh token
  for about a minute at most, then to refuse it (`invalid_grant`). Presenting a
  rotated token can also make the identity provider revoke the newer token that
  another holder received.

Each provider coordinates its own processes through its home: Codex re-reads
`auth.json` before it refreshes after a refused request, and Grok Build
serializes refreshes with `auth.json.lock`. Each session's provider runs in its
own isolated home, so that coordination never reaches the host file or another
session, and Runner does not lock the host file either.

Every copy of one sign-in holds the same refresh token, whichever host file or
session it is in. When two copies refresh separately, the later refresh
presents a token the earlier one already rotated. The provider can refuse it,
which fails the command or turn that refreshed. It can also revoke the
sign-in, and the user then signs in again. Sessions on separate sign-ins do not
affect each other.

## Preconfigured home

Set `homeMode: "preconfigured"` in a `paperclip_runner` agent's adapter config
(or the runnerd transport options) to use the execution account's existing home.
The default is `"isolated"`. The initial supported providers are native Codex
and ACPX Claude. Preconfigured ACPX Codex fails before launch until its session
permissions can enforce denial of Runner state; use native Codex or isolated mode.
An operator must select this mode on the agent/Runner
configuration. Task-level overrides are rejected, and agent credentials cannot
set or inherit this option. Other providers reject this option. The internal ACPX task bridge uses a stable
session name so an existing user MCP server named `paperclip` remains available.

Prepare authentication, skills, and external MCP servers on the execution machine
before launching. Runner does not install skills, copy or remove credentials, or
rewrite user configuration in this mode. ACPX preconfigured and prepared Claude
launches preserve `USER` and `LOGNAME` (falling back to the execution account's
OS username) for host credential stores such as macOS Keychain, and forward
`CLAUDE_CONFIG_DIR` only when explicitly configured. Providers can still refresh credentials
and update their own metadata. Runner still supplies the requested
model, task instructions, and its internal task/completion tools. Claude session
loads and resumes receive the same native session options as session creation,
including allowed tools and the selected settings sources. Runner does not write
a configured Claude effort into the user settings. A new Claude process can
report the settings default when it loads or resumes the session, so ACPX sends
the selected effort again on that connection. Runner admits no prompt until
Claude acknowledges that effort. Local permission
rules and hooks apply. Native Codex tools can read and modify the execution home
(read-only for planning); credentials in that home are not isolated from tools.
Native Codex separately denies Runner-owned protocol state; ACPX Claude retains
its existing provider trust boundary. Execution is unattended: native Codex uses `never`, and
ACPX honors `acpxPermissionMode: "approve-all"` so default Claude Code permission
settings can run shell and workspace tools without stalling on interactive prompts,
while local deny rules and hooks still apply. When Claude starts in its home directory,
its native user settings retain user trust even if the SDK also reports that
same file as project settings. Other project settings keep the native trust filter.
The initial ACPX mode requires the Runner
setting `acpxPermissionMode: "approve-all"` (its default); other Runner modes are
unqualified here and fail before launch. Local deny rules and hooks still apply.
Preconfigured ACPX read-only/planning tasks also fail before provider launch
until a read-only launch is qualified; use isolated mode or native Codex for planning.
If local settings block a task, change them
and retry. Existing blocked results and failure diagnostics report the outcome;
a hook that also blocks the reporting tool can leave only a generic diagnostic.

Runner retains private protocol/session state and a fence for each session.
Different sessions may share the same home. Mode and home bindings fence recovery;
switching either requires a new session. Backups never include the external home.
Recovering a run uses its saved mode even if the agent configuration has changed.
Remote execution discovers the execution account's home on the remote machine
using `getent`; it does not copy the controller's HOME, XDG paths, or login state.
The external provider history must still exist to resume a session after a remote
machine is replaced. Missing history fails recovery rather than importing an
isolated home. OpenCode and the remaining ACPX profiles require separate
qualification before this mode can be enabled for them.

## Assigned local MCP servers

An execution host can assign local stdio MCP servers. Assigned gateway tools reach
the provider through the controller's PRP relay, not as a server here. This is general transport
support for local MCP implementations that satisfy the executable-verification
and private Unix socket requirements below. Runner uses each server's own tool
schemas and responses. Set
`PAPERCLIP_NATIVE_MCP_STDIO` to a JSON array of bindings with these fields:

```json
[{"name":"local_tools","command":"/opt/local-tools/bin/mcp-server","args":[],"env":{"HOME":"/home/agent"},"sha256":"sha256:<64 lowercase hex digits>","serialResource":"/home/agent/.local/state/local-tools/runtime/service.sock"}]
```

`serialResource` identifies the shared resource for cross-process call locking;
the MCP transport itself uses stdio. It must name an existing private Unix socket
with the ownership and path requirements below.

Set `PAPERCLIP_NATIVE_MCP_PROXY` to the assigned Runner executable. These are
execution-host inputs, excluded from configurable task environment and provider
shell inheritance. Names use letters, digits, underscores or hyphens and cannot
replace the internal task server. Commands are verified against their
assigned digest before execution. The backend receives only its assigned environment.

Runner supplies these session-local bindings to native Codex and through the
shared ACPX runtime. ACPX clients must support stdio MCP assignments.
User or project MCP files are never rewritten. Read-only sessions omit these
bindings. Host assignment authorizes native Codex to use these local tools without
a new per-call prompt, matching execution-host utilities available through shell.
ACPX adapters use the existing ACPX permission policy. Explicit native Codex tool
deny/prompt rules remain effective; requested approvals use the existing PRP
permission request, bound to the active thread and turn. Only one-time accept, decline or cancel
decisions are accepted. Shell escalation stays disabled.
Preconfigured Claude remains unattended under `acpxPermissionMode: "approve-all"`, while local deny rules and hooks still apply.

The relay forwards tool schemas and native MCP content. For native Codex
0.160/0.162, image-bearing results put structured metadata in a text block instead of
`structuredContent`, because those clients otherwise discard the image blocks.
ACPX adapters receive the original response unchanged. Tool schemas and actions
are forwarded without provider-specific translation.

Provider-client smoke tests exercised native Codex 0.160.0 and Claude SDK
0.3.286 with local MCP servers and loopback model APIs. This records the clients
used to verify image delivery and approvals; it is not an exhaustive adapter
compatibility test.

All `tools/call` requests for the same private Unix socket are serialized across
sessions and processes, including reads. Metadata requests stay responsive.
Cancelling a queued request prevents dispatch. An active request retains its fence
until the backend acknowledges it; client cancellation cannot prove daemon work
stopped. If a relay exits with an unacknowledged call, later calls fail closed until
the host restarts that resource with a new socket. Do not remove its lock marker
while daemon work might still be running. The socket and its parent must be private,
canonical paths owned by the same account. Local stdio assignment requires Unix;
other platforms retain the HTTP path.
Under [the Claude sandbox on Linux](#claude-sandbox-on-linux), Claude starts
these servers inside the sandbox.

## Claude sandbox on Linux

On Linux, Runner starts Claude through ACPX inside bubblewrap, the boundary Codex
uses for its commands. The whole provider process runs inside the sandbox, so
Claude's Read, Write and Edit tools are confined as well as Bash.

- **Requirements:** `/usr/bin/bwrap` with `--disable-userns` (bubblewrap 0.8 or
  later), on a host that allows unprivileged user namespaces. Ubuntu 24.04 needs
  the stock `bwrap-userns-restrict` AppArmor profile, as Codex does. Before the
  first Claude launch Runner checks that bubblewrap can start the sandbox. If it
  cannot, Claude fails with `claude_sandbox_unavailable` and bubblewrap's error.
  There is no unconfined fallback.
- **Writable:** the workspace, the run's own directories, a preconfigured or
  prepared home, the instructions working copy, Git metadata roots, the brokered
  `GH_CONFIG_DIR`, the folder of each assigned stdio MCP server's
  `serialResource`, and a private, empty `/tmp`. `TMPDIR`, `TMP` and `TEMP`
  point there unless they name a writable folder.
- **Read-only:** system folders, skill and instruction bundles, package-manager
  trees on `PATH`, host-mode Git and GitHub files, the GitHub launcher, the stdio
  MCP proxy and servers, and configured CA files. The rest of the host is hidden.
- **Read-only tasks:** the workspace and Git metadata are read-only, and no stdio
  MCP servers start.
- **Network:** follows Runner's network setting, as Codex does. With
  `PAPERCLIP_RUNNER_NETWORK_ACCESS=enabled` the sandbox shares the host network.
  Otherwise it has its own empty network, and an allowlist proxy outside the
  sandbox lets it reach only `api.anthropic.com`, the `ANTHROPIC_BASE_URL` and
  the Runner tool bridge. The proxy goes through the host's `HTTPS_PROXY`
  (HTTPS) or `HTTP_PROXY` (plain HTTP) when set, except for loopback and
  `NO_PROXY` hosts; a non-HTTP host proxy such as `socks5://` is ignored.
  `localhost` still resolves. Unlike Codex, the sandbox applies to everything
  Claude starts: its commands can also reach these endpoints, and assigned stdio
  MCP servers have no other network, so one that calls a remote API fails while
  one that uses its `serialResource` socket works. Git and `gh` cannot reach
  GitHub, as for Codex commands. Claude on Bedrock (`CLAUDE_CODE_USE_BEDROCK`
  set to `1`, `true`, `yes` or `on`) needs network access and fails with
  `claude_sandbox_network_required` without it.
- **Local MCP servers:** assigned stdio MCP servers start inside the sandbox, so
  a server that reads files outside these folders fails.

A Runner that already runs inside an external sandbox
(`PAPERCLIP_RUNNER_EXTERNAL_SANDBOX=1`, as on Daytona) does not nest bubblewrap.
Claude on macOS runs without this sandbox.

## Kimi Code

Kimi Code uses the pinned `@moonshot-ai/kimi-code@2.3.3` distribution through
ACPX through the qualified native profile. Ordinary selection and Runtime Test
require no candidate grant.
The installation targets are macOS ARM64 and Linux x64. Platform startup,
authenticated driver checks, and product acceptance are separate evidence levels.

Run `paperclipai runtime setup kimi` on the execution host to install its complete
verified runtime. Setup downloads public pinned dependencies without model calls
or provider credentials. An invalid existing installation fails without ambient
Kimi fallback. Bind a company secret as `KIMI_API_KEY` and select an exact model.
This release uses the global Code endpoint at `https://api.kimi.ai/coding/v1`.
Model suggestions are empty; a compatible typed model is decided by the provider.
The account needs Kimi Code entitlement. Runtime Test verifies installation and
queries the authenticated Code model catalog for the exact selected model. It
sends no model prompt; an actual task verifies inference and tool execution.

The qualified native profile uses ordinary setup, hiring, metadata Test and task
startup on these two supported targets without operator admission flags. Protected
candidate startup records remain reserved for future pending profiles; saved agent
configuration and public requests cannot supply that authority.

Existing legacy Kimi agents retain their runtime and history. Managed Kimi connections,
ambient login borrowing, other regions/platforms, steering, native child work,
and per-run token/dollar accounting are outside this release. Read-only Kimi work
uses scoped Paperclip tools; native filesystem and shell tools are denied.
The provider-owned patch binds native instructions, preserves permission arguments,
and removes provider auth from tool subprocesses. See the
[protocol dossier](src/providers/kimi/README.md) and
[release ledger](../../doc/plans/2026-10-28-kimi-code-runner-integration.md) for
current evidence and limits.

## ACPX controller replacement regression tests

`src/control-plane/acpx-controller-recovery.test.ts` runs the production Rust
Runner and authenticated PRP controller with a scripted ACPX peer. It covers
active-turn reconnection, checkpoint restoration after deleting controller
storage, native transport adoption and old-controller finalization, completion
while disconnected, a provider crash, and an explicitly closed provider.
It builds the debug Runner before execution and requires Cargo and a POSIX host.
No model credentials, provider requests, application server or database are used.

```sh
pnpm --filter @paperclipai/paperclip-runner exec vitest run \
  src/control-plane/acpx-controller-recovery.test.ts --maxWorkers=1
```

Set `PAPERCLIP_ACPX_REPRO_BINARY` to an existing Runner executable to skip the
Cargo build. All five tests still run. Set `PAPERCLIP_ACPX_REPRO_PROFILES` to an
alternate `acpx-profiles.json` when that executable uses a different profile
manifest. Both overrides are optional.

The failure controls distinguish a lost provider from a controller outage;
matching a diagnostic after explicit close does not identify the cause of a
hosted failure. Real Claude/ACPX acceptance, server/Postgres recovery, and
Daytona deployment continuity need their own evidence. See the
[remote continuity guide](../../doc/testing-native-remote-continuity.md) and the
[Daytona Product E2E suite](../../tests/runner-e2e/README.md).
