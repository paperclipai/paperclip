# Adapters port plan (packages/adapters/* + packages/adapter-utils)

Scope: ADR-006 (`rust/DECISIONS.md:58-65`) — Rust owns adapter logic and protocol handling; agent
tools stay external processes. ADR-017 (`DECISIONS.md:138-147`) — Node only out of process; ADR-018
(`DECISIONS.md:149-154`) — the Rust ACP client on `agent-client-protocol` replaces the acpx engine.
Clean rename per ADR-028/RULES: product code never mentions the original; wire names rename per
ADR-031. Builds on `rust/research/agent-adapters.md` (transport table, acpx analysis, traps) — that
doc covers *how each adapter reaches its agent*; this doc covers *the contract and port order*.

Paths: `pa/` = `packages/adapters/`, `au/` = `packages/adapter-utils/src/`.

## 1. The adapter contract

Every built-in adapter exports a **`ServerAdapterModule`** (`au/types.ts:508-591`). There is no
class: the module is a plain object whose members the server registry calls. Members:

Required:
- `type: string` — the adapter type id, e.g. `"claude_local"` (`pa/claude-local/src/index.ts:30`).
- `execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult>` — one run
  (`au/types.ts:509`).

Optional capability members (all observed in the built-ins):
- `testEnvironment(ctx)` → `AdapterEnvironmentTestResult` (`au/types.ts:510`; env checks are
  `AdapterEnvironmentCheck` level info/warn/error, `au/types.ts:305-315`).
- `acp?: AcpTargetDescriptor` — declares the adapter can run as an ACP agent
  (`{agentId, skillsMode, prerequisites}`, `au/types.ts:499-505`).
- `models` / `listModels` / `refreshModels` (`au/types.ts:518-533`) — static catalog vs discovery
  (claude ships a static ordered list, `pa/claude-local/src/index.ts:36-53`; opencode and pi
  discover by spawning `opencode models` / `pi --list-models`, per `agent-adapters.md:31-32`).
- `sessionCodec?: AdapterSessionCodec` — serialize/deserialize session params + display id
  (`au/types.ts:177-181`).
- `sessionManagement` (compaction), `supportsToolRefreshOnResume`, `supportsLocalAgentJwt`,
  `runtimeToolDelivery: "native_mcp" | "environment" | "invocation_context"` (`au/types.ts:513-516`).
- `listSkills` / `syncSkills` → `AdapterSkillSnapshot` (`au/types.ts:511-512`).
- `getConfigSchema` → declarative `AdapterConfigSchema` for UI forms (`au/types.ts:555-558`).
- `onHireApproved`, `getQuotaWindows`, `detectModel`, `agentConfigurationDoc`
  (`au/types.ts:535-554`).
- `getRuntimeCommandSpec`, `loginCapability`, `supportsInstructionsBundle`,
  `instructionsPathKey`, `requiresMaterializedRuntimeSkills` (`au/types.ts:562-591`).

Note: these module members are NOT the plugin protocol. Adapters are **in-process TS modules**
imported by the server registry; the ADR-009 Node-worker boundary applies to *plugins*
(`packages/plugins/sdk/src/protocol.ts`), not to adapters (`DECISIONS.md:82-88`). Third-party
*adapter* plugins are dynamically `import()`ed into the server process with no wire protocol
(`agent-adapters.md:139`) — an open decision for the Rust host, separate from this slice's built-ins.

### Execute payload: in (`AdapterExecutionContext`, `au/types.ts:237-297`)

Identity/scope: `runId`, `agent: AdapterAgent` (`au/types.ts:11-17`), `runtime: AdapterRuntime`
(sessionId/sessionParams/sessionDisplayId/taskKey, `au/types.ts:19-25`), `config`, `context`.

Secrets and host services: `agentIdentity` (Ed25519 keypair, never persisted,
`au/types.ts:231-235`), `observability` launch, `runtimeMcp` (connections MCP servers with bearer
tokens, `au/types.ts:195-204`), `runtimeTools` (the run-scoped control tools: guidance + endpoint +
`connections_search`/`connection_request`, `au/types.ts:208-221`), `authToken`.

Streaming sinks (the event surface):
- `onLog(stream: "stdout"|"stderr", chunk)` (`au/types.ts:276`)
- `onEvent(AdapterRuntimeEvent)` — `{eventType, stream, level, color, message, payload}`
  (`au/types.ts:222-228`)
- `onMeta(AdapterInvocationMeta)` — command, args, env, prompt (redaction is the adapter's job,
  `au/types.ts:183-193`; e.g. codex redacts the prompt from metadata, `agent-adapters.md:157`)
- `onUsage(AdapterUsageCheckpoint)` — accounting-only snapshot, "never include prompt, response, or
  credentials" (`au/types.ts:43-60`)
- `onRuntimeProgress(RuntimeStatusUpdate)` — throttled phase updates
  (`git_sync|config_sync|adapter_startup|restore|export|finalize`, `au/runtime-progress.ts:26-47`)
- `onDispatch()`, `onSpawn({pid, processGroupId, startedAt})` (`au/types.ts:266-275`)
- `onExecutionPhase` (diagnostic scope sink), `onLog` is the only non-optional callback
  (`au/types.ts:241-275`)

Lifecycle control: `signal: AbortSignal` ("run-scoped operator cancellation; adapters must settle
before returning"), `onCancellationReady`, `stopRemoteStartup`, `onProviderStopped`
(`au/types.ts:244-253`), plus `executionTarget`/`executionTransport` (local/SSH/sandbox targeting)
and `getFreshSessionHandoff` (`au/types.ts:254-275`).

### Execute payload: out (`AdapterExecutionResult`, `au/types.ts:102-175`)

Terminal outcome: `exitCode`, `signal`, `timedOut`, `errorMessage/errorCode/errorFamily` (family is
`configuration|transient_upstream|provider_quota|model_refusal|refresh_token_*`,
`au/types.ts:93-100`), `retryNotBefore`, `errorMeta`, and `executionRecovery` bootstrap/interrupted
evidence (`au/types.ts:103-117`).

Session and billing: `sessionParams`/`sessionDisplayId`/`clearSession`, `provider`, `biller`,
`model`, `billingType`, `costUsd(+Exact)`, `pricingProvenance`, `usage` + `usageByModel` +
`usageBasis: "per_run"|"session_cumulative"` (`au/types.ts:125-160`).

Run content: `summary`, `resultJson`, `question?: {prompt, choices[{key,label,description}]}` (the
adapter asks the operator a question through the result, `au/types.ts:168-175`),
`runtimeServices`, `referencedProjectStagingFailures`, `nativeFinalization`
(`au/types.ts:147-176`).

### Wire protocol per adapter (summary; detail in `agent-adapters.md` §2)

- **ACP over stdio** (default lane for claude, codex, gemini, kimi): JSON-RPC, ACP protocol V1,
  agent spawned as a child process (`agent-adapters.md:20-27, 71-90`). Rust side: the
  `agent-client-protocol` crate as client (ADR-018). The acpx engine currently in process owns
  session store, queue, `.claude/settings.local.json` writes, per-turn usage accounting
  (`agent-adapters.md:47-58`) — the Rust port re-owns all of it.
- **CLI + stream-json/JSONL on stdout** (claude/codex/gemini/kimi CLI lanes, grok, cursor-local,
  opencode, pi): each adapter has its own `parse.ts` mapping the vendor's event stream into log
  lines, usage, session ids and terminal classification (error_max_turns, model_refusal,
  error-prefixed subtypes — `pa/claude-local/src/server/parse.ts:91-135, 321-345`).
- **Plain text scraping** (hermes local): not JSON; `session_id:` regex
  (`agent-adapters.md:33, 155`).
- **HTTP + SSE** (hermes-gateway): `POST /v1/runs`, `GET /v1/runs/:id/events` (SSE), stop
  (`agent-adapters.md:34`).
- **WebSocket JSON frames + Ed25519 challenge** (openclaw-gateway): `{type:"req",method,…}`,
  `connect.challenge`, protocol version 4 (`agent-adapters.md:35, 156`).
- **In-process npm SDK** (cursor-cloud): `@cursor/sdk` Connect-RPC inside the server process
  (`agent-adapters.md:36`) — the one adapter that violates ADR-017 as written and needs a sidecar
  or Rust client decision (`agent-adapters.md:131-137`).

## 2. Shared (adapter-utils) vs per-adapter

`adapter-utils` is 39,780 non-test lines. The port-relevant pieces:

Shared, must port (or already have a Rust home):
- `acpx-engine/` — 8,800+ lines: the ACP client lane used by 4 adapters (execute.ts 6,134;
  startup-timing 879; run-contracts 518; session-reuse-store 189; settlement-sequence 204; …).
  ADR-018 replaces it with a Rust ACP client; its Paperclip-specific semantics are the port's job
  (`agent-adapters.md:47-58`).
- `execution-target.ts` (5,075) + `server-utils.ts` (5,166) — spawn plumbing, `runAdapterExecutionTargetProcess`
  (`au/execution-target.ts:918`), local/SSH/sandbox targets (`agent-adapters.md:43-45`).
- Sandbox bridge: `sandbox-callback-bridge.ts` (2,785), `http2-bridge-server.ts` (1,388),
  `duplex-frame-codec.ts` (221, conformance vectors in `duplex-frame-vectors.json`,
  `agent-adapters.md:94-98`), `command-managed-runtime.ts` (709), `local-process-sandbox.ts` (509).
- Workspace: `git-workspace-sync.ts` (1,227), `workspace-restore-merge.ts` (814),
  `workspace-manifest/checkpoint/seed-cache/diagnostics`.
- `ssh.ts` (2,293), `command-redaction.ts` (323), `runtime-progress.ts` (174),
  `session-compaction.ts` (199), `login-capability.ts` + `login-pty-transport.ts` (300),
  `types.ts` (835 — the contract itself).
- The generated JS gateway script inside `sandbox-callback-bridge.ts` stays JS (runs in the
  sandbox, `agent-adapters.md:161`).

Per-adapter: everything under `pa/<adapter>/src/server/` — config schema/validation, command line
assembly, output parsing, model catalogs, auth/login flows, quota, skills sync. `src/ui/` is small
UI parsing helpers that stay with the renamed UI bundle (ADR-030).

## 3. Per-adapter complexity table

(server = non-test lines in `src/server/`; counts from this worktree. Note: the task brief said
claude-local's server dir is 5,813 lines; measured here it is 7,297 non-test / 15,403 with tests.)

| Adapter (type) | server LOC | Lanes | Complexity | What the server/ dir does |
|---|---|---|---|---|
| claude-local (`claude_local`) | 7,297 (28 files) | ACP default + CLI | **High** | acp.ts (1,049) engine select + version gate; execute.ts (1,488) CLI lane; parse.ts (607) stream-json; models/order (185+); quota.ts (604, keychain); setup-token login (parse/runner, characterized by tests); permissions; skills; prompt-cache; probes; config-schema |
| codex-local (`codex_local`) | 8,510 (34 files) | ACP default + CLI + quota side channel | **Highest** | Everything claude has plus auth machinery (auth-precedence, auth-cache, copyback, merge via .cjs/.sh helpers, seed-write, home management), device login, inactivity/process monitors, ssh-host runtime, quota via `codex app-server` JSON-RPC (`agent-adapters.md:24`) |
| grok-local (`grok_local`) | 2,500 (18 files) | CLI only | Medium | CLI execute/parse, auth copyback + merge scripts (same pattern as codex), grok-home, device login, skills |
| hermes (`hermes_local`) | 1,711 (25 files incl. gateway/client) | CLI + remote gateway client | Medium | Text-scraping execute, config schema, detect-model, skills; `src/gateway/server/` holds the HTTP+SSE client (`agent-adapters.md:34`) |
| opencode-local (`opencode_local`) | 2,371 (14 files) | CLI only | Medium | execute/parse JSON events, model discovery (`opencode models`), runtime-config, sandbox-tool-memory, skills |
| pi-local (`pi_local`) | 2,256 (15 files) | CLI only | Medium | execute/parse JSON mode, model discovery, openrouter-extension generation, stdout-compaction, skills |
| gemini-local (`gemini_local`) | 2,230 (14 files) | ACP default + CLI | Medium | acp.ts (flag rewrite <0.33, `agent-adapters.md:152`), execute/parse, config schema, skills |
| kimi-local (`kimi_local`) | 1,933 (13 files) | ACP default + CLI | Medium | acp.ts (`kimi acp` subcommand), execute/parse, skills |
| cursor-local (`cursor`) | 1,813 (14 files) | CLI only | Medium | execute/parse stream-json of the `agent` binary, remote-command, skills |
| openclaw-gateway (`openclaw_gateway`) | 1,855 (10 files) | WebSocket | Medium-High | WS client, Ed25519 device pairing, protocol v4 frames (`agent-adapters.md:156`) |
| cursor-cloud (`cursor_cloud`) | 904 (10 files) | in-process SDK | Low LOC / **open decision** | execute.ts wraps `@cursor/sdk` (`agent-adapters.md:36, 131-137`) |
| hermes-gateway (`hermes_gateway`) | 9 (4 files) | — | Trivial | re-export of `@paperclipai/hermes-paperclip-adapter/gateway/server` (`pa/hermes-gateway/src/server/index.ts:1-9`) |

Thin wrappers: hermes-gateway (9 lines), cursor-cloud (904, but blocked on a decision). Everything
else is a real port. The two auth-heavy adapters (codex, grok) carry shell/JS merge helpers
(`codex-auth-merge-decision.cjs`, `*.sh`) that must be re-owned in Rust or kept as subprocesses.

## 4. Session lifecycle (one `execute` call)

1. **Start**: registry resolves the module by `adapterType`, builds `AdapterExecutionContext`
   (identity, MCP/tools access, execution target). Adapter prepares workspace (worktree strategy,
   sync — progress via `onRuntimeProgress` `git_sync`/`config_sync`), validates environment,
   resolves the command (engine select: ACP default for claude/codex/gemini/kimi, `agent-adapters.md:149`).
2. **Spawn/dispatch**: `onMeta` reports the invocation (redacted), `onSpawn` reports pid/pgid
   (`au/types.ts:266-275`); ACP lane: initialize handshake with PROTOCOL_VERSION 1
   (`agent-adapters.md:51`); `onDispatch` marks the dispatch boundary (`au/types.ts:266-270`).
3. **Prompt streaming**: stdout/stderr chunks → `onLog`; parsed vendor events → `onEvent`
   (assistant text, tool activity); per-turn usage → `onUsage` checkpoints (`au/types.ts:43-60`);
   phase/status → `onRuntimeProgress` (`au/runtime-progress.ts:26-47`).
4. **Permission requests**: not a round trip in the local lanes — local runs default to
   `dangerouslySkipPermissions: true` (claude config doc, `pa/claude-local/src/index.ts:70-73`);
   in the ACP lane permission requests surface as ACP `session/request_permission` handled by the
   engine (now the Rust ACP client); hermes uses `--yolo`, cursor `--yolo`, gemini
   `--approval-mode yolo` (`agent-adapters.md:21-32`). There is no interactive prompt path in the
   built-ins; the operator question path is the result's `question` field (`au/types.ts:168-175`).
5. **Tool calls**: agent-native tools run inside the agent; Paperclip's run-scoped control tools
   reach the agent per `runtimeToolDelivery` — native_mcp / environment / invocation_context —
   with the `runtimeTools` bearer endpoint (`au/types.ts:206-221`); connections MCP via
   `runtimeMcp` (`au/types.ts:195-204`).
6. **Completion**: process exit or ACP session end → result classified by `parse.ts` (init /
   assistant text / `result` event, `pa/claude-local/src/server/parse.ts:91-135`); session params
   persisted via `sessionCodec` semantics; usage finalized (`usageBasis`, `usageComplete`).
7. **Errors**: `errorFamily` classification (max-turns, refusal, transient, quota, auth-token
   families) drives server retry/pause (`au/types.ts:93-100`); `executionRecovery` records whether
   provider work verifiably started/stopped (`au/types.ts:103-117`).
8. **Cancellation**: `ctx.signal` aborts; adapter must settle (kill child, verify stop) before
   returning; `onCancellationReady` opts into signal-based kill, `stopRemoteStartup` /
   `onProviderStopped` are host-owned stop/collection hooks (`au/types.ts:244-253`).

## 5. The shared Rust trait to extract

One crate `clippy-adapters` (ADR-028 naming), with the contract as a trait mirroring
`ServerAdapterModule`; async, `dyn`-friendly, no DB types (the TS contract already keeps drizzle
out, `au/types.ts:5-8`):

```rust
#[async_trait]
pub trait Adapter: Send + Sync {
    fn adapter_type(&self) -> &'static str;

    async fn execute(&self, ctx: &mut ExecContext) -> Result<ExecResult, ExecError>;

    // Capability methods with default "unsupported" impls, mirroring the optional members:
    async fn test_environment(&self, ctx: &EnvTestCtx) -> Option<EnvTestResult> { None }
    fn acp_target(&self) -> Option<AcpTargetDescriptor> { None }
    fn static_models(&self) -> Option<Vec<AdapterModel>> { None }
    async fn list_models(&self) -> anyhow::Result<Vec<AdapterModel>> { /* default: static_models */ }
    async fn refresh_models(&self) -> anyhow::Result<Vec<AdapterModel>> { self.list_models().await }
    fn session_codec(&self) -> Option<&dyn SessionCodec> { None }
    async fn list_skills(&self, ctx: &SkillCtx) -> anyhow::Result<SkillSnapshot> { /* unsupported */ }
    async fn sync_skills(&self, ctx: &SkillCtx, desired: &[String]) -> anyhow::Result<SkillSnapshot> { /* unsupported */ }
    fn config_schema(&self) -> Option<ConfigSchema> { None }
    async fn quota_windows(&self) -> Option<ProviderQuotaResult> { None }
    async fn detect_model(&self) -> Option<DetectedModel> { None }
    fn login_capability(&self) -> Option<LoginCapability> { None }
    fn runtime_command_spec(&self, config: &Json) -> Option<RuntimeCommandSpec> { None }
    // capability flags: supports_instructions_bundle, instructions_path_key,
    // requires_materialized_runtime_skills, runtime_tool_delivery, supports_local_agent_jwt, ...
}
```

`ExecContext` carries the sinks as channels/callbacks (`on_log`, `on_event`, `on_meta`, `on_usage`,
`on_status`), a `CancellationToken` + settle hooks for `signal`/`onCancellationReady`/
`onProviderStopped`, the identity/secret structs (excluded from Debug/Serialize), and the
execution-target enum (local/ssh/sandbox). `ExecResult`/`ExecError` mirror
`AdapterExecutionResult`/`AdapterExecutionErrorFamily` field for field. Two supporting traits:
`SessionCodec` (params serialize/deserialize/display id) and an `AcpClient` abstraction (the
ADR-018 Rust ACP client) that the four ACP adapters share instead of acpx.

Under the trait, common engines become free code in the same crate: an `acp` engine (replacing
`au/acpx-engine/`), a `stream_json` CLI engine with per-adapter `Parser` implementations (the
`parse.ts` files), and a spawn/target layer (execution-target + ssh + sandbox bridge).

## 6. Wave plan

Wave 0 — contract + spawn plumbing: `types.ts` → Rust types; `execution-target.ts`/`command-redaction.ts`
local path; `duplex-frame-codec.ts` against its JSON vectors (`agent-adapters.md:98`). No adapter yet.
Why first: everything else compiles against it, and it is testable without any agent binary.

Wave 1 — one simple CLI adapter to prove the whole pipeline: **cursor-local** (1,813 lines, CLI
only, no auth machinery, no ACP). Port execute + parse + workspace plumbing; record against the
real `agent` binary.
Why: smallest full path from prompt → streamed events → result → session params, with zero
protocol risk. (Alternative: kimi-local, but it drags the ACP engine in.)

Wave 2 — the Rust ACP client (ADR-018) on `agent-client-protocol` V1, re-owning the acpx patch
semantics (settings.local.json write, per-turn usage, session reuse store). Prove it with **kimi-local**
(smallest ACP adapter, 1,933 lines) before claude/codex. Then **gemini-local** (adds the version
probe/flag rewrite, `agent-adapters.md:152`).

Wave 3 — **claude-local** (7,297) then **codex-local** (8,510): the heavyweights, sharing the
now-proven ACP engine; codex adds the auth merge machinery and the `codex app-server` quota
JSON-RPC side channel (`agent-adapters.md:24`). Highest-value lanes (defaults), so they come after
the engine is stable, not before.

Wave 4 — remaining CLI adapters: **pi-local**, **opencode-local** (model discovery),
**grok-local** (auth copyback shares codex patterns), **hermes** local (text scraping).

Wave 5 — network adapters: **openclaw-gateway** (WS + Ed25519 pairing — needs a Rust ed25519 key
format compatibility check against existing config), **hermes-gateway** client (HTTP+SSE; the
adapter package itself is a 9-line re-export, so the client in `pa/hermes/src/gateway/` is the
port). **cursor-cloud** is blocked on the ADR-006 follow-up decision (`agent-adapters.md:165`) —
Node sidecar vs Rust Connect-RPC client vs runner-only; do not schedule until answered.

Ordering rationale: complexity per wave grows monotonically; each wave's engine is reused by the
next; the two default-lane giants (claude, codex) land only after their engine has two shakedown
adapters.

## 7. Recorded cases needed (what proves a port)

Per ADR-004, cases compare observable behavior (normalized ids/timestamps). Per adapter:

1. **Config/schema cases**: `getConfigSchema` output for a fixed config; `agentConfigurationDoc`
   rendering; env-check (`testEnvironment`) results with the tool present/absent/wrong-version.
2. **Command-line assembly** (pure, the highest-value cases): given config + runtime, the exact
   argv and env the adapter builds. claude CLI (`--print --output-format stream-json …` flags per
   config: model, effort, max-turns, mcp-config, add-dir — `agent-adapters.md:21`), codex
   (`-c` overrides, sandbox flags, prompt as last argv or `-`, prompt redacted in metadata —
   `agent-adapters.md:23, 157`), gemini (approval-mode/sandbox), kimi, grok, cursor, opencode, pi,
   hermes (`agent-adapters.md:26-33`). Engine default must show ACP, not CLI
   (`agent-adapters.md:149`).
3. **Parse/classification cases** (pure): recorded vendor stdout fixtures (the `__fixtures__/`
   dirs, e.g. `pa/claude-local/src/server/__fixtures__/`) → expected log events, usage checkpoints,
   session id extraction, and terminal classification (`error_max_turns`, `model_refusal`,
   error-subtype detection, `pa/claude-local/src/server/parse.ts:244-345`).
4. **ACP lifecycle cases** (recorded from the acpx lane, replayed against the Rust client):
   initialize handshake version, session/new + prompt ordering, permission-request handling,
   tool-call events, per-turn usage accounting, session reuse store contents
   (`agent-adapters.md:47-58`). `claude-agent-acp`/`codex-acp`/`gemini --acp`/`kimi acp` spawned
   with the same commands and patches installed (`agent-adapters.md:62-69`).
5. **Model cases**: static list order (claude, `pa/claude-local/src/index.ts:36-53`), discovery
   output (opencode/pi), refresh path, effort lists per model
   (`pa/claude-local/src/index.ts:14-28`).
6. **Auth cases**: codex auth precedence/merge/copyback on fixture auth homes; grok equivalents;
   claude setup-token parse; openclaw Ed25519 signature/challenge against a recorded exchange.
7. **Quota cases**: claude and codex quota-window results from recorded provider/app-server
   responses.
8. **Cancellation cases**: kill mid-run → settled result with `executionRecovery` interrupted
   evidence, exit code/signal, session preserved.
9. **Bridge conformance**: `duplex-frame-vectors.json` decode cases; sandbox route allowlist
   decisions (`agent-adapters.md:94-110`).

A case proves an adapter when replay of the same inputs (config, fixtures, spawned agent with
scripted stdio) yields the same events, usage, result fields and session params — not merely the
same exit code.

## 8. Open items to carry to the user

Already framed in `agent-adapters.md:163-170` (cursor-cloud lane, acpx patch ownership, Node for
default lanes, third-party adapter plugins, legacy-vs-runnerd convergence, queue_v1 drop). To that,
this slice adds none: the trait above keeps every option open, and the wave plan sequences around
the undecided cursor-cloud rather than through it.
