# Agent adapters: how each one reaches its agent

Scope: ADR-006 (`rust/DECISIONS.md:58-65`). Rust owns the adapter logic and protocol handling. The agent tools stay external processes. Any adapter that exists only as an npm SDK running inside the server process comes back to the user as a separate decision.

Paths are relative to the repo root. `pa/` = `packages/adapters/`, `au/` = `packages/adapter-utils/src/`, `pr/` = `packages/paperclip-runner/`, `nm/` = `node_modules/.pnpm/`.

## 1. Built-in adapter types

The server registers these adapter types (`server/src/adapters/builtin-adapter-types.ts:4-21`): `acpx_local`, `claude_local`, `codex_local`, `paperclip_runner`, `cursor_cloud`, `cursor`, `gemini_local`, `grok_local`, `hermes_gateway`, `hermes_local`, `kimi_local`, `openclaw_gateway`, `opencode_local`, `pi_local`, `process`, `http`.

- `acpx_local` is retired. It stays registered only so stale rows fail clearly, with `errorCode: "acpx_local_retired"` (`server/src/adapters/registry.ts:222-350`).
- `acpx-engine` is not an adapter package. It is a shared engine in `au/acpx-engine/` (there is no `pa/acpx-engine`).

## 2. Per-adapter transport

"Engine" refers to the `config.engine` switch. Unless noted, the default is `acp` and `cli` must be chosen explicitly.

| Adapter (type) | Default lane | Agent reached via | Binary and args | Citation |
|---|---|---|---|---|
| claude-local (`claude_local`) | **ACP** (default). Engine selection: `pa/claude-local/src/server/acp.ts:94-96` | ACP over stdio via the shared acpx engine. The agent command is the `claude-agent-acp` bin, found in an ancestor `node_modules/.bin` (`au/acpx-engine/execute.ts:903-909`). | `claude-agent-acp`. This is Node: `@agentclientprotocol/claude-agent-acp@0.73.0`, whose bin is `dist/index.js`. It wraps `@anthropic-ai/claude-agent-sdk` (pinned to 0.3.328 by override, `package.json:131`), and that SDK ships a native `claude` binary (`nm/@anthropic-ai+claude-agent-sdk-linux-x64@0.3.328/.../claude`). `CLAUDE_CODE_EXECUTABLE` overrides it (`pa/claude-local/src/server/cli-capabilities.ts:64-67`, `acp.ts:436-457`). | `pa/claude-local/package.json:56` |
| claude-local | CLI lane | Spawns the CLI and parses stream-json from stdout | `claude --print --output-format stream-json --verbose [--resume id] [--model] [--effort] [--max-turns] [--append-system-prompt-file] [--mcp-config f --strict-mcp-config] --add-dir d` | `pa/claude-local/src/server/execute.ts:185, 881-907, 1003`; `claude login` at `:393` |
| codex-local (`codex_local`) | **ACP** (default), `acp.ts:79-81` | ACP over stdio via acpx engine → `codex-acp` (Node, `@agentclientprotocol/codex-acp@1.6.2`). That process spawns `codex app-server`, the native binary from `@openai/codex@0.170.0` (`nm/@agentclientprotocol+codex-acp@1.6.2*/.../dist/index.js:22073-22076`). | `codex-acp` | `pa/codex-local/package.json:55`; `au/acpx-engine/execute.ts:903` |
| codex-local | CLI lane | Spawns the CLI, which writes JSONL | `codex [-c …overrides] exec --json [-c sandbox_mode=…] … <prompt\|->` | `pa/codex-local/src/server/execute.ts:610, 1363-1368, 1466`; `codex-args.ts:47-71` |
| codex-local (quota) | side channel | JSON-RPC to `codex app-server` over stdio | `codex -s read-only -a on-request app-server` | `pa/codex-local/src/server/quota.ts:474-479` |
| gemini-local (`gemini_local`) | **ACP** (default), `acp.ts:62-64` | Spawns `gemini --acp` and speaks ACP over stdio. Before Gemini CLI 0.33 the flag is rewritten to `--experimental-acp`. | `gemini --acp` | `au/acpx-engine/execute.ts:895-896, 913-958`; `pa/gemini-local/src/server/acp.ts:96-98, 344-347` |
| gemini-local | CLI lane | Spawns the CLI and parses stream-json | `gemini --output-format stream-json [--resume] [--model] --approval-mode yolo [--sandbox\|--sandbox=none] --prompt <p>` | `pa/gemini-local/src/server/execute.ts:243, 606-616, 656` |
| kimi-local (`kimi_local`) | **ACP** (default), `acp.ts:55-57` | Spawns `kimi acp`, an ACP subcommand on stdio | `kimi acp` | `au/acpx-engine/execute.ts:898-901`; `pa/kimi-local/src/server/acp.ts:89-91` |
| kimi-local | CLI lane | Spawns the CLI and parses stream-json | `kimi --output-format stream-json [--add-dir] [--skills-dir] -p <p>` | `pa/kimi-local/src/server/execute.ts:222, 525-544, 611` |
| grok-local (`grok_local`) | CLI only | Spawns the CLI and parses streaming-json | `grok --cwd d --output-format streaming-json [--resume] [--model] [--reasoning-effort] [--max-turns] [--permission-mode] [--always-approve] [--disable-web-search] [--rules @f] --single <p>` | `pa/grok-local/src/server/execute.ts:269, 572-588, 641` |
| cursor-local (`cursor`) | CLI only | Spawns the Cursor CLI (`agent`) and parses stream-json | `agent -p --output-format stream-json --workspace d [--resume] [--model] [--mode] [--yolo]` | `pa/cursor-local/src/server/execute.ts:210, 604-608, 673` |
| opencode-local (`opencode_local`) | CLI only | Spawns the CLI and parses JSON events | `opencode run --format json [--print-logs] [--session] [--model] [--variant] [--dir d]`; model listing: `opencode models [--refresh]` | `pa/opencode-local/src/server/execute.ts:243, 627-637, 677`; `models.ts:182-185` |
| pi-local (`pi_local`) | CLI only | Spawns the CLI in JSON mode | `pi --mode json -p --append-system-prompt … [--provider] [--model] [--thinking] --tools read,bash,edit,write,grep,find,ls --session f --skill d [--extension f]`; `pi --list-models` | `pa/pi-local/src/server/execute.ts:245, 668-683, 779`; `models.ts:113-116` |
| hermes (`hermes_local`) | CLI only | Spawns the CLI. Output is scraped text, with `session_id: <id>` parsed by regex. | `hermes chat -q <prompt> [-Q] [-m model] [--provider] [--max-turns] [--checkpoints] --source tool --yolo [--resume id]` | `pa/hermes/src/server/execute.ts:84-86, 461-498, 588`; `HERMES_CLI="hermes"` `pa/hermes/src/shared/constants.ts:12`; regex `execute.ts:229` |
| hermes-gateway (`hermes_gateway`) | HTTP + SSE | Thin re-export of `@paperclipai/hermes-paperclip-adapter/gateway/server` (`pa/hermes-gateway/src/server/index.ts:1-9`). Calls `POST /v1/runs`, `GET /v1/runs/:id/events` (SSE, `accept: text/event-stream`), `GET /v1/runs/:id`, and `POST /v1/runs/:id/stop`, all with Bearer auth. | n/a (remote gateway) | `pa/hermes/src/gateway/server/execute.ts:328, 624, 656, 821, 982-991` |
| openclaw-gateway (`openclaw_gateway`) | WebSocket | `ws` client using JSON `{type:"req",method,…}` frames. Flow: wait for the `connect.challenge` event → send a `connect` request signed with an Ed25519 device key (`minProtocol: PROTOCOL_VERSION`, `PROTOCOL_VERSION = 4`) → `device.pair.list` → `agent`. | n/a (remote gateway) | `pa/openclaw-gateway/package.json:55`; `src/server/execute.ts:94, 581, 631, 672, 722-725, 794, 876, 896, 1334` |
| cursor-cloud (`cursor_cloud`) | **in-process npm SDK** | `import { Agent } from "@cursor/sdk"`, then `Agent.create`/`Agent.resume` → `sdkAgent.send` → `run.stream()`, all inside the server process. The SDK uses Connect-RPC (`@connectrpc/connect-node`) to reach Cursor's cloud. Its platform package ships only `rg`, not an agent CLI. | none | `pa/cursor-cloud/package.json:53`; `src/server/execute.ts:3-11, 326, 353, 535-537`; `command: "@cursor/sdk"` at `:482`; `nm/@cursor+sdk@1.0.28` deps; `nm/@cursor+sdk-linux-x64@1.0.28/.../package.json` bin `rg` |
| process (`process`) | generic | Runs the configured `command` with `args` | user-supplied | `server/src/adapters/process/execute.ts:40-43` |
| http (`http`) | generic | Sends a request to the configured `url` and `method` (POST by default) through a guarded fetch | n/a | `server/src/adapters/http/execute.ts:7-10, 37` |
| paperclip_runner | native runner | Delegates to the Rust `paperclip-runnerd`. Fails without the coordinator (`paperclip_runner_coordinator_required`). | `paperclip-runnerd` | `server/src/adapters/registry.ts:399-409`; `server/src/services/native-runtime/native-codex-runner.ts:176` |

How the shared spawn paths work:

- CLI lanes go through `runAdapterExecutionTargetProcess` (`au/execution-target.ts:918`), which can target local, SSH or sandbox.
- Older paths use `runChildProcess` (`au/server-utils.ts:4847`).
- On remote targets, the ACP agent is launched as `sh -lc "exec <agentCommandShell>"` (`au/acpx-engine/execute.ts:2556`).

### 2.1 The acpx engine (`au/acpx-engine/`)

- It runs `acpx@0.22.0` **as a library inside the server process**, through `import … from "acpx/runtime"` (`au/acpx-engine/execute.ts:104-119`; `createAgentRegistry` at `:2745`; `createAcpRuntime` at `:4218`). Dependency: `au/../package.json:47`.
- acpx spawns the agent command (`agentCommand` from config, or the built-in command from `resolveBuiltInAgentCommand`, `:889-910, 2247-2254`) and acts as the ACP **client** over the child's stdio.
- acpx itself imports `PROTOCOL_VERSION` from `@agentclientprotocol/sdk` and sends it in `initialize` (`nm/acpx@0.22.0*/.../dist/queue-owner-runtime-ucHvXJ33.js:14, 3085`).

The engine also contains a lot of Paperclip-specific logic that a Rust port would have to re-own:

- It writes `.claude/settings.local.json` into the worktree to override the user's settings (`execute.ts:1661-1675`).
- It accounts usage per turn (`:3563`).
- It maps the generic `acpx_auth_required` error to adapter-specific codes (`pa/claude-local/src/server/acp.ts:397-413`).
- It manages the session store, run coordinator and fault matrix (file list in `au/acpx-engine/`).

### 2.2 Packages patched at install time

pnpm patches modify the runtime behaviour of what gets spawned:

- `acpx@0.22.0`: 484 lines across 4 dist files
- `claude-agent-acp@0.73.0`: 271 lines (`acp-agent.js`, `settings.js`)
- `codex-acp@1.6.2`: 135 lines
- `pi-acp@0.0.33`: 1,472 lines

Sources: `pnpm-workspace.yaml:18-23`; `package.json:116-131`; `patches/`.

## 3. ACP: Rust crate vs. the TS SDK in node_modules

Versions installed in this repo:

- TS SDK: `@agentclientprotocol/sdk` **1.9.0** (used by acpx and paperclip-runner, `pr/package.json:182`) and **1.4.0** (pinned by claude-agent-acp).
- Both define `PROTOCOL_VERSION = 1` (`nm/@agentclientprotocol+sdk@1.9.0*/.../dist/schema/index.js:39`; `…@1.4.0…/schema/index.js:51`).
- Both also ship a `v2` module with `PROTOCOL_VERSION = 2` (`…1.9.0…/dist/v2/schema/index.js:30`; `…1.4.0…/v2/schema/index.js:42`).
- The latest TS SDK on npm is 2.12.1 (https://registry.npmjs.org/@agentclientprotocol/sdk/latest). The repo is a major version behind.

The Rust crate:

- **`agent-client-protocol`**, latest **5.6.1** (2026-11-25). Repo: https://github.com/agentclientprotocol/rust-sdk (https://crates.io/api/v1/crates/agent-client-protocol).
- Its docs show `ProtocolVersion::V1` as the stable path. `V2` sits behind the `unstable_protocol_v2` feature and may change in a minor release.
- Transports include `Stdio` (feature `stdio`) and `AcpAgent` (feature `process`, which spawns an agent process). Roles are `Client`, `Agent`, `Proxy` and `Conductor`. (https://docs.rs/agent-client-protocol/latest/agent_client_protocol/)
- Types live in a separate crate, `agent-client-protocol-schema` 1.22.0 (2026-11-23, https://crates.io/api/v1/crates/agent-client-protocol-schema).
- The spec repo (formerly zed-industries/agent-client-protocol, now served from github.com/agentclientprotocol/agent-client-protocol) states: "The current stable ACP protocol version is `1`" (https://github.com/zed-industries/agent-client-protocol).

Verdict: the protocol matches. Both sides speak wire version 1. Crate and SDK version numbers are independent; there is no 1.9 ↔ 5.6 mapping. The Rust crate can act as the ACP client toward `claude-agent-acp`, `codex-acp`, `gemini --acp` and `kimi acp`.

What it does not replace is **acpx**. acpx is a Node runtime with its own session store and queue owner, and it carries patches. Paperclip behaviour that lives inside acpx (and inside its patch) must be re-implemented or kept in Node.

## 4. adapter-utils transport pieces

- **duplex-frame-codec** (`au/duplex-frame-codec.ts`):
  - NDJSON frames, one per line, `DUPLEX_FRAME_VERSION = 2` (`:20`), maximum 262,144 bytes (`:29`).
  - Frame types are `ready{nonce}`, `heartbeat`, `close` and `error{code,message}` (`:40-70`). The decoder never throws; it returns typed protocol errors (`:73-78`).
  - In production only the single READY line is decoded, by the `http2_v1` readiness gate (`:13-16`).
  - The vectors in `au/duplex-frame-vectors.json` are the conformance fixture a Rust port should test against.
- **http2-bridge-server** (`au/http2-bridge-server.ts`): the host side of the sandbox → host callback bridge. Details:
  - It runs one plaintext HTTP/2 session over a `CommandManagedDuplexChannel`, i.e. the sandbox exec's stdin/stdout (`:1-13`).
  - Streams go one way only, sandbox → host.
  - Each stream is checked in order: constant-time bridge-token compare, then canonical `:path` parse, then route and header allowlist (`:15-26`).
  - Ten `http2.createServer` limits are bounded. Body budgets are 4 streams × 4 × ~10.06 MiB per route, with a 1 GiB process-wide cap (`:43-70`).
- **sandbox-callback-bridge** (`au/sandbox-callback-bridge.ts`): the in-sandbox gateway script `paperclip-bridge-server.mjs` (`:90`). Details:
  - It has two modes: `queue_v1` (a soft-deprecated file queue that polls `requests/` and `responses/`) and `http2_v1` (preferred) (`:94-103, 458-468`).
  - The route allowlist is the set of control-plane endpoints the in-sandbox agent skill may call (`:122-247`).
  - Env contract: `PAPERCLIP_BRIDGE_{QUEUE_DIR,TOKEN,HOST,PORT,POLL_INTERVAL_MS,RESPONSE_TIMEOUT_MS,MAX_QUEUE_DEPTH,MAX_BODY_BYTES}` (`:470-499`).
  - Timeouts: response 30 s, iteration 10 s, watchdog 20 s, handler grace 5 s (`:28-87`).
  - The gateway source is generated as a string and shipped into the sandbox (`:2073-2119`), so it stays JS that runs inside the sandbox.
- **bridge-transport-contract** (`au/bridge-transport-contract.ts:18-61`): error code `duplex_channel_lost` and nested budgets (forward 30 s, response 32 s, gateway wait 35 s).

## 5. paperclip-runner and how it fits

- `pr/` is the "native runner". Its README says: "Rust owns the production runner under `runner/`; TypeScript provides the control-plane reference, browser SDK, scenario tools, and conformance oracle" (`pr/README.md:10-13`).
- The Rust workspace `pr/runner/Cargo.toml` (tokio 1.50, `:41`) builds `paperclip-runnerd` plus fakes (`pr/runner/crates/runner-core/Cargo.toml:40-60`).
- The server launches the `paperclip-runnerd` binary (`server/src/services/native-runtime/native-codex-runner.ts:176`; `remote-opencode-runtime.ts:52`). runnerd and Core talk PRP v1 over WebSocket (`pr/README.md:28-40`).

Providers in runnerd, and how each is reached:

- **Codex**: runnerd spawns `codex app-server` directly from Rust (`runner-core/src/provider_backend.rs:6901-8580`; `runtime_notifications.rs:725` `app-server --stdio --strict-config`).
- **OpenCode**: Node proxy `dist/cli/opencode-app-server-proxy.cjs` over `opencode` (`server/src/services/native-runtime/native-session-executor.ts:14636-14643`).
- **ACPX profiles** (claude, codex, grok, gemini/antigravity, kimi, pi): a Node sidecar, `paperclip-runner-acpx-sidecar` (`pr/package.json` bin; `pr/src/cli/acpx-runtime-sidecar.ts`). It hosts acpx. Rust talks to it with a bounded JSON frame protocol: `GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION`, 1 MiB frames (`runner-core/src/acpx_sidecar_transport.rs:9-21`).
- **Cursor Cloud**: Node proxy `pr/src/cli/cursor-cloud-app-server-proxy.ts`, which wraps `@cursor/sdk` behind JSON-RPC on stdio (`:1-40`, 2 MiB frames). Rust side: `runner-core/src/cursor_cloud_proxy.rs`.
- **Claude Managed Agents**: Rust `reqwest` against `https://api.anthropic.com` (`runner-core/src/claude_managed_provider.rs:13-27`).
- **AWS AgentCore**: `aws_agentcore_provider.rs`.

Why this matters for ADR-006: runnerd already uses the pattern of **Rust owning the logic and keeping a small Node sidecar for SDK-only providers** (acpx, `@cursor/sdk`). The legacy `pa/*` adapters are the "compatibility boundary" (`pr/README.md:3-8`).

## 6. ADR-006 follow-up decisions (SDK-only or in-process JS)

1. **cursor-cloud (`cursor_cloud`)**: runs `@cursor/sdk` in process, with no CLI or documented protocol in the repo. Options:
   - (a) a Node sidecar like runnerd's `cursor-cloud-app-server-proxy`;
   - (b) a Rust client for Cursor's Connect-RPC or a public Cloud Agents HTTP API (needs primary-source research);
   - (c) route it only through `paperclip_runner`.
2. **acpx engine (claude/codex/gemini/kimi ACP lanes, the default lane)**: the agents are spawnable, but the ACP client is the in-process npm library `acpx/runtime`, patched. Options:
   - (a) Rust ACP client on `agent-client-protocol` 5.x (V1), re-implementing acpx's session store and queue plus the patch semantics;
   - (b) spawn the existing `paperclip-runner-acpx-sidecar` (Node) the way runnerd does.
3. **claude-local ACP lane depends on Node**: `claude-agent-acp` is itself a Node wrapper around `@anthropic-ai/claude-agent-sdk`. It can be spawned as a process, so it is ADR-006-compliant, but Node becomes a runtime requirement for the default Claude lane. `codex-acp` likewise: Node around the native `codex app-server`.
4. **External adapter plugins**: `loadExternalAdapterPackage` dynamically `import()`s third-party JS adapter modules **into the server process** (`server/src/adapters/plugin-loader.ts:185-205`). There is no wire protocol, so a Rust host cannot load them without a new decision: a Node adapter host process, a new protocol, or dropping support.

Not flagged:

- grok, cursor-local, opencode, pi and hermes are CLI-only.
- hermes-gateway and openclaw are network protocols.
- `@anthropic-ai/sdk` is declared by claude-local (`package.json:57`) but no import was found in `pa/claude-local/src`; model and quota calls use plain `fetch` (`models.ts:89`, `quota.ts:268`).

## Semantic traps

- **Default lane is ACP, not CLI**, for claude, codex, gemini and kimi (`acp.ts` normalizeEngine in each). A missing `engine` means ACP. A port that defaults to CLI changes behaviour.
- **The Claude version comes from the SDK.** In the ACP lane the Claude Code version is the one bundled in `@anthropic-ai/claude-agent-sdk` (forced to 0.3.328 by override), not the user's `claude` on PATH. The engine refuses models that need a newer version unless `CLAUDE_CODE_EXECUTABLE` is set (`pa/claude-local/src/server/acp.ts:436-457`).
- **Built-in agent bins are resolved with `findAncestorBin` from the package root** (`au/acpx-engine/execute.ts:907`). A Rust host has no `node_modules/.bin` beside it, so it must locate an installed `claude-agent-acp` and `codex-acp` by some other means.
- **Gemini's flag depends on its version**: `--acp` vs `--experimental-acp` (< 0.33.0), probed with `gemini --version` under a 2 s timeout (`execute.ts:913-958`).
- **Kimi's ACP is a subcommand** (`kimi acp`), not a flag.
- **Three binaries named "agent" or "cursor"**: Cursor's CLI binary is `agent` (cursor-local), the adapter type is `cursor`, and `cursor_cloud` is a different adapter.
- **Hermes local output is not JSON.** The session id is scraped from `session_id:` text in quiet mode (`pa/hermes/src/server/execute.ts:229`).
- **OpenClaw requires a persistent Ed25519 device identity.** The device id is the sha256 of the public key, and pairing goes through `device.pair.list`. Key material in config (`devicePrivateKeyPem`) must keep verifying, otherwise pairing is lost (`openclaw-gateway/src/server/execute.ts:581-636`).
- **The `codex` CLI lane passes the prompt as the last argv or `-`**, and it is redacted in metadata (`codex-local/src/server/execute.ts:1380-1381`).
- **Patches change upstream wire behaviour** (acpx, claude-agent-acp, codex-acp, pi-acp). Testing against unpatched upstream gives different results.
- **Two ACP SDK versions (1.4.0 and 1.9.0) coexist.** Both are on wire v1, and both ship an unstable v2 module. Don't enable the Rust `unstable_protocol_v2` feature.
- **The `duplex_v1` broker is retired.** Only `http2_v1` and `queue_v1` remain, and the gateway rejects any other mode (`au/sandbox-callback-bridge.ts:94-103`).
- **The sandbox bridge gateway is JS generated at run time and executed inside the sandbox.** It needs Node in the sandbox no matter what the host is written in.

## Open questions for the user

1. **cursor-cloud**: keep a Node sidecar (as runnerd does), build a Rust client (only after primary-source research on Cursor's API), or reach it only through `paperclip_runner`?
2. **ACP client**: should the Rust host replace acpx with the `agent-client-protocol` crate (V1), or spawn the existing `paperclip-runner-acpx-sidecar`? With the crate, who owns the semantics of the acpx patch?
3. **Node for the default lanes**: is Node an accepted runtime requirement for the default Claude and Codex ACP lanes (`claude-agent-acp` and `codex-acp` are Node)? ADR-009 currently limits Node to "when a JS plugin is installed".
4. **External adapter plugins**: support them in the Rust host, and if so through what out-of-process protocol?
5. **Legacy adapters vs. runnerd**: should the Rust port re-own the legacy `packages/adapters/*` lanes at all, or converge on the existing Rust `paperclip-runnerd` (which already covers codex, opencode, acpx profiles, cursor cloud, claude managed and agentcore) and treat the legacy adapters as a compatibility shim?
6. **`queue_v1`**: may the soft-deprecated file-queue bridge mode be dropped in the port?
