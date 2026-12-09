# Plugin worker protocol (host side, for ADR-009)

Scope: what the Rust host must do to keep running existing JS plugins as Node worker
processes, unchanged. All paths are relative to the repo root. `PWM` =
`server/src/services/plugin-worker-manager.ts`, `PROTO` = `packages/plugins/sdk/src/protocol.ts`,
`WRH` = `packages/plugins/sdk/src/worker-rpc-host.ts`, `LOADER` = `server/src/services/plugin-loader.ts`.

## 1. Process model

- One worker process per installed plugin; JSON-RPC over stdio (doc/plugins/PLUGIN_SPEC.md:573-582; PWM:6-19).
- The host never loads plugin code in-process. `server/src/services/plugin-runtime-sandbox.ts` (a `node:vm`
  loader) exists but is referenced by nothing outside itself (grep of `server/src` and `packages` finds no importer),
  so it is dead code and need not be ported.

## 2. Spawning a worker

Host call: `fork(options.entrypointPath, [], { stdio: ["pipe","pipe","pipe","ipc"], execArgv, env: workerEnv, detached: false })` (PWM:3112-3118).

| Aspect | Value | Source |
|---|---|---|
| Binary | Node's `fork` = `process.execPath` (the node that runs the server) | PWM:3112 |
| argv | `node <execArgv...> <entrypointPath>` with no script args | PWM:3112-3114 |
| execArgv | `--import <repo>/cli/node_modules/tsx/dist/loader.mjs` for local-path dev installs if the file exists; `--import <resolveBundledPluginRuntimeLoader()>` for prebuilt/bundled image plugins; otherwise empty | LOADER:93, LOADER:2464-2468; `server/src/services/bundled-plugin-runtime.ts:5-30` |
| Entrypoint | `path.resolve(packageRoot, manifest.entrypoints.worker)`, or `resolveWorkerEntrypoint` (record `packagePath` first, else `<localPluginDir>/node_modules/<pkg>/<worker>`) | LOADER:2383-2385, LOADER:2713-2738 |
| cwd | Not set, so the worker inherits the server's cwd | PWM:3112-3118 |
| stdin | host→worker NDJSON | PWM:3126-3133 |
| stdout | worker→host NDJSON, read with `readline` | PWM:3124-3128 |
| stderr | line-split, logged as `[plugin stderr]`, last 8,000 chars kept and appended to failure messages | PWM:133-134, PWM:3137-3143, PWM:369-378 |
| fd 3 `ipc` | Opened because `fork` requires it, never used: no `child.send`/`process.send`/`on("message")` in PWM or WRH | grep result, PWM, WRH |

Environment (PWM:3100-3110). Host `process.env` is NOT inherited. The env is
`{...options.env, PATH, NODE_PATH, PAPERCLIP_PLUGIN_ID, NODE_ENV (default "production"), TZ (default "UTC")}`;
the five fixed keys override `options.env`. `options.env` comes from `buildPluginWorkerEnv` (LOADER:158-213):
- always `PAPERCLIP_DEPLOYMENT_MODE`, `PAPERCLIP_DEPLOYMENT_EXPOSURE` (LOADER:174-177);
- host vars named in the managed config grant `plugins.workerEnv[<key>]` (LOADER:178-181; `server/src/services/managed-plugin-worker-env.ts:23-25`);
- only if the manifest has capability `environment.drivers.register`: `ADAPTER_ENV_PASSTHROUGH`
  (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, LOADER:105-111),
  the k8s in-cluster vars, the sandbox-provider credential vars when the install origin is trusted, and the verified
  distribution's `workerCredentialEnv` (LOADER:182-212). Empty or whitespace values are skipped.

The worker starts its RPC loop only if `realpath(process.argv[1]) === realpath(<worker module file>)`
(`runWorker`, WRH:301-321, `isWorkerEntrypoint` WRH:264-268). All example plugins end with
`runWorker(plugin, import.meta.url)` (e.g. `packages/plugins/examples/plugin-hello-world-example/src/worker.ts:27`).
The Rust host must therefore pass the entrypoint path itself as the first script argument.

## 3. Framing

- NDJSON: one JSON object per line, `JSON.stringify(msg) + "\n"` (PROTO:2710-2721).
- Parse: trim, reject empty, `JSON.parse`, must be an object with `jsonrpc === "2.0"` (PROTO:2733-2762).
- Classification: response (has `id`, has `result` or `error`, no `method`), request (`id` + `method`), notification
  (`method`, no `id`) (PROTO:2640-2700; dispatch at PWM:1200-1208 and WRH:2464-2517).
- Host bound: a stdout line longer than 128 Mi chars is dropped before parsing (PWM:149, PWM:1183-1186);
  unparsable lines are logged and ignored, with no error sent back (PWM:1188-1198).
- Worker: an unparsable line gets an error response with `id: null`, code -32700 (WRH:2448-2461). The worker's
  `readline` uses `crlfDelay: Infinity` (WRH:2551-2554).
- Bytes: duplex channel chunks are base64 strings in JSON; decoding is strict (re-encode must round-trip, else
  `null` = protocol error) (PROTO:1264-1306).

## 4. Envelope and correlation

- JSON-RPC 2.0 request `{jsonrpc, id, method, params}`, plus optional Paperclip extensions
  `paperclipInvocation` (host→worker: `{id, scope:{companyId, agentOrigin?, projectGit?}, traceparent?}`) and
  `paperclipInvocationId` (worker→host echo of the id only) (PROTO:127-146, PROTO:288-312).
- Responses `{jsonrpc, id, result}` / `{jsonrpc, id|null, error:{code,message,data?}}` (PROTO:151-190).
- Ids: each side keeps its own numeric counter starting at 1. Host: `nextRequestId++` per worker handle (PWM:1003, PWM:3641).
  Worker: `nextOutboundId`, wraps before `MAX_SAFE_INTEGER - 1` (WRH:398-401, WRH:436-439). The two id spaces overlap.
  They are told apart by message kind: a response is matched against the receiver's own pending table
  (PWM:1214-1223, WRH:2426-2439).
- Host success replies to worker requests always send `result: result ?? null` (PWM:2944-2948); the worker does the
  same (WRH:1668).
- Invocation scope: for scoped calls (`deriveInvocationScope`, e.g. `onEvent` takes `event.companyId`, PWM:1314-1317),
  the host mints `{id: randomUUID(), scope, traceparent?}` (PWM:1322-1340). The worker runs the handler inside
  `AsyncLocalStorage` (WRH:1664-1667) and echoes `paperclipInvocationId` on nested worker→host calls and
  notifications (WRH:478-482, WRH:495-503). The host resolves the id back to the scope; an unknown id gets
  `INVOCATION_SCOPE_DENIED` (PWM:2929-2932). For notifications the invocation lives for a TTL of
  `MAX_RPC_TIMEOUT_MS` (PWM:3909-3913).

## 5. Message types

### 5.1 Host → worker requests (`HostToWorkerMethods`, PROTO:1437-1585)

Required: `initialize`, `health`, `shutdown` (PROTO:1591-1595). Optional ones are only called if the worker listed
them in `initialize.result.supportedMethods` (PROTO:1598-1647; worker builds the list from `definePlugin` hooks, WRH:1886-1966).

| Group | Methods |
|---|---|
| Lifecycle | `initialize(InitializeParams{manifest, config, instanceInfo{instanceId, hostVersion}, apiVersion, databaseNamespace?}) -> {ok, supportedMethods?}` (PROTO:350-377); `health({}) -> PluginHealthDiagnostics`; `shutdown({}) -> void`; `prepareIdleSleep({ownerId, expiresAt}) -> {ownerId, expiresAt, backgroundWork: "none"/"present"/"unknown"}`; `releaseIdleSleep({ownerId})` |
| Config | `validateConfig({config})`, `configChanged({config, companyId?})` (PROTO:383-399) |
| Events / jobs / HTTP | `onEvent({event})`, `runJob({job})`, `handleWebhook`, `handleApiRequest`, `agentLifecycle`, `resourceLifecycle` |
| UI bridge | `getData({key, companyId?, params, renderEnvironment?})`, `performAction({key, companyId?, params, actorContext?, renderEnvironment?})` (PROTO:423-478) |
| Tools / connectors | `executeTool`, `listConnectorTools`, `routeAiConnection`, `detectExternalObjects`, `resolveExternalObject`, `refreshExternalObjects` |
| Workspaces / tasks | `workspacePrepare`, `workspaceOperation`, `environmentTask` |
| Environment driver | `environmentValidateConfig`, `environmentProbe`, `environment{Acquire,Resume,Release,Stop,Destroy,Inspect}Lease`, `environmentRealizeWorkspace`, `environmentExecute`, `environmentRunnerIngressEndpoint`, `environmentSync{In,Out}`, `environment{Start,Get}InteractiveSetup`, `environmentCaptureTemplate`, `environmentCancelInteractiveSetup`, `environmentDeleteTemplate` (params PROTO:614-1060) |
| Login PTY | `loginPtyOpen{hostRouteId, driverKey, companyId, environmentId, providerLeaseId, loginCommandKey: claude/codex/grok, sessionHome, expiresAt?} -> {workerSessionId}`, `loginPtyInput{workerSessionId, data, companyId?, inputId?}`, `loginPtyReadCredential -> {kind:"auth-file", content}`, `loginPtyStop`, `loginPtyClose{hostRouteId, workerSessionId?} -> {hostRouteId}` (PROTO:1120-1258) |
| Duplex channel | `duplexChannelOpen{hostRouteId, driverKey, companyId, environmentId, providerLeaseId, command[]} -> {hostRouteId, workerSessionId}`, `duplexChannelWrite{hostRouteId, workerSessionId, data(base64)}`, `duplexChannelStop`, `duplexChannelClose{hostRouteId, workerSessionId?}` (PROTO:1326-1398) |

### 5.2 Host → worker notifications

The worker handles exactly three (WRH:2489-2517): `onEvent` (events are pushed as notifications, not requests:
`server/src/services/plugin-host-services.ts:1778`), `agents.sessions.event` (plugin-host-services.ts:3656-3700),
and `releaseIdleSleep`. Sent through `handle.notify`, which drops silently unless status is `running` and throws while
held for idle sleep (PWM:3906-3925).

### 5.3 Worker → host requests (`WorkerToHostMethods`, PROTO:1671-2428)

About 120 methods, grouped: `config.get`; `localFolders.*`; `state.get/set/delete`; `db.namespace/query/execute`;
`entities.upsert/list`; `events.emit/subscribe/listLifecycle/acknowledgeLifecycle`; `http.fetch`; `secrets.resolve`;
`activity.log`; `environmentTasks.reportStartupStage`; `metrics.write`; `telemetry.track`; `log`; `span.record`;
`companies.*`; `projects.*` (incl. `resolveGitCredential`, `getInstanceSecrets`, `readSnapshots`, workspaces,
`managed.*`); `executionWorkspaces.get`; `routines.managed.*`; `skills.managed.*`; `issues.*` (CRUD, relations,
checkout owner, subtree, wakeups, comments, interactions, attachments, documents, orchestration summary);
`approvals.*`; `agents.*` (incl. `invoke`, `managed.*`, `sessions.create/list/sendMessage/close`); `goals.*`;
`access.members.*`, `access.invites.*`; `authorization.*` (PROTO line list 1673-2413).
Each is gated by `METHOD_CAPABILITY_MAP` (`packages/plugins/sdk/src/host-client-factory.ts:391`, check at :698-705,
wrapper :713-720). Denial throws `CapabilityDeniedError`, which goes on the wire as code -32001. The host wiring is
`createHostClientHandlers(...)` in `server/src/app.ts:1114`.
An unknown method gets -32601 `Host does not handle method "<m>"` (PWM:2919-2935).

### 5.4 Worker → host notifications

Typed: `streams.open/emit/close {channel, companyId, event?}`, `execute.log {stream, chunk}` (PROTO:2442-2508).
Also `log {level, message, meta}` (PWM:2978-3012), `loginPty.output/exit` (PROTO:1260-1262), `duplexChannel.data/exit`
(PROTO:1426-1428). Handling: PWM:2978-3088. Stream notifications are dropped if the echoed invocation scope is invalid or its
`companyId` differs (PWM:3049-3065). Open stream channels are tracked so that a synthetic `streams.close` can be sent on crash
(PWM:3068-3073, PWM:3218-3228).

## 6. Lifecycle

1. Spawn (section 2), then `initialize` with timeout `INITIALIZE_TIMEOUT_MS = 15_000` (PWM:102, PWM:3398-3416).
   If the result is missing or `ok` is false, the host SIGKILLs the worker, sets status `crashed` and throws (PWM:3417-3425). On success the
   consecutive-crash counter resets, the status becomes `running` and `ready` is emitted (PWM:3428-3431). The worker
   calls `definition.setup(ctx)` only inside `initialize` (WRH:337-339), so `setup()` can already make worker→host calls
   before `initialize` returns. Because of that, the loader seeds `proactiveCompanyScopes` before spawning (LOADER:2409-2427, 2459).
2. Config is not in `initialize` (`config: {}`), and stored company configs are delivered afterwards through
   `configChanged` (LOADER:2400-2406, 2478+).
3. Activation-timeout retry: retries at 5/15/45/120 s, then status `error`, then on-demand re-activation at most once a minute
   (LOADER:339-341; PLUGIN_SPEC.md:604-620).
4. Health: the host never calls the `health` RPC in production (grep finds it only in a doc example, PWM:4066, and in a
   test fixture). `GET /api/plugins/:pluginId/health` only checks the DB status and manifest (`server/src/routes/plugins.ts:2165-2200`).
   The worker's default answer is `{status:"ok"}` (WRH:1970-1976).
5. Idle drain. Host `prepareIdleSleep(hold)` (PWM:3781-3812): the call is refused unless a task-drain owner matches, the worker
   is `running` with `totalCrashes == 0`, the worker supports the method, and there are no unsettled calls, host handlers, PTY or
   duplex routes. It then calls the worker with timeout `min(5000, expiresAt-now)`. While held, every non-idle
   call is rejected with "Plugin is held for idle sleep" (PWM:3624-3629) and worker→host requests get -32000 (PWM:2905-2911).
   Worker side `createPluginIdleDrain` (`packages/plugins/sdk/src/idle-drain.ts:1-67`) rejects holds whose expiry is
   more than 300 s away. Each worker→host call takes a token that is released only by the actual response, not by a timeout
   (idle-drain.ts:5-6, WRH:440-442). Background work counts as `present` if not initialized or any agent
   session callback is live (WRH:1704-1710).
6. Shutdown (PWM:3434-3497): `shutdown` RPC raced with an exit wait (10 s, `SHUTDOWN_DRAIN_MS`), then a 500 ms wait,
   then SIGTERM with a 5 s grace (`SIGTERM_GRACE_MS`), then SIGKILL with 2 s. The worker runs `onShutdown`, then
   `cleanup()` + `process.exit(0)` on `setImmediate` (WRH:1978-1993). The worker also exits 0 when stdin closes
   (WRH:2558-2566).
7. Crash recovery (PWM:3245-3290, 3334-3369): on an unexpected exit, all pending calls get -32000 with the stderr excerpt (PWM:3375-3391).
   The backoff is `1000 * 2^(n-1)` ±25% jitter, capped at 5 min (PWM:110-117), with at most 10 consecutive crashes in a 10 min window
   (PWM:120-123). Fail-closed "retirements" (SIGKILL on a route violation) are capped at 5 per window (PWM:131, 3299-3326).
   A restart is deferred while an idle hold is active (PWM:3357-3361). Events `plugin.worker.crashed` / `plugin.worker.restarted`
   are emitted (PWM:4176-4196).
8. Status machine in the DB: `installed→ready|error|uninstalled`, `ready→ready|disabled|error|upgrade_pending|uninstalled`,
   `disabled→ready|uninstalled`, `error→ready|uninstalled`, `upgrade_pending→ready|error|uninstalled`,
   `uninstalled→installed` (`server/src/services/plugin-lifecycle.ts:79-86`).

## 7. Errors and timeouts

- Codes: JSON-RPC -32700/-32600/-32601/-32602/-32603 (PROTO:232-243); Paperclip -32000 WORKER_UNAVAILABLE, -32001
  CAPABILITY_DENIED, -32002 WORKER_ERROR, -32003 TIMEOUT, -32004 METHOD_NOT_IMPLEMENTED, -32005
  INVOCATION_SCOPE_DENIED, -32006 CROSS_TENANT_CONFIG, -32099 UNKNOWN (PROTO:256-279).
- The worker maps a thrown error to `err.code` if it is numeric, else -32002, and fills method-specific `error.data` for environment methods
  (`environmentAcquireErrorData`, `environmentSyncErrorData`, etc.) (WRH:1669-1690). The Rust host must preserve
  `error.data` verbatim, because callers parse it.
- Host RPC timeout: default 30 s (PWM:82). An explicit caller timeout is used as given (clamped to 1..2^31-1 ms), while the
  default path is capped at 15 min (PWM:85-99, PWM:382-403). A timeout rejects locally with -32003 but leaves the call
  "unsettled" for idle accounting until the real reply arrives (PWM:952-954, PWM:3707-3716).
- `environmentExecute` / `environmentCaptureTemplate` use the requested timeout or config `timeoutMs`, plus 30 s
  (`server/src/services/plugin-environment-driver.ts:747-756, 864-879`).
- Worker→host default timeout 30 s, error -32003 (WRH:227, WRH:454-462).
- Route limits (login PTY, duplex channel, execute log): see the constants at PWM:139-311, e.g. duplex chunk 262,144
  chars, 256 pending requests, 256 MiB total, 1 h max duration, 30 s open, 10 s close timeouts.

## 8. Manifest discovery and loading

- Sources: local dir `~/.paperclip/plugins` (`DEFAULT_LOCAL_PLUGIN_DIR`, LOADER:87-91), npm dirs
  (`<cwd>/node_modules` and `<localPluginDir>/node_modules`, LOADER:1707-1720). The registry source is not implemented
  (LOADER:1597-1604).
- A package is a plugin if its `package.json` has a `paperclipPlugin` key, or the name starts with `paperclip-plugin-`, or
  the package is scoped with a local part starting with `plugin-` (LOADER:1527-1533, LOADER:720-728).
- Manifest path: `paperclipPlugin.manifest`, else `dist/manifest.js`, else `manifest.js` (LOADER:1015-1046).
  The `paperclipPlugin` keys are `manifest`, `worker`, `ui` (LOADER:788-813), e.g. `./dist/manifest.js`, `./dist/worker.js`,
  `./dist/ui/` in the examples.
- The manifest is a JS module that the host loads with dynamic `import()` (`?mtime=` cache-buster). It uses `default`
  or the module namespace, validated by `manifestValidator.parseOrThrow` (LOADER:1444-1464).
- Install: `npm install <spec> --prefix <dir> --save --ignore-scripts` with a 120 s timeout (LOADER:1344-1350).
  Local plugins can be autobuilt with `pnpm --filter <name> build` (LOADER:66, LOADER:748-752).
- At activation the manifest is re-read from the package and, if it differs, written back to the registry (LOADER:1478-1513).

## 9. UI bundle serving

`GET /_plugins/:pluginId/ui/*filePath` (`server/src/routes/plugin-ui-static.ts:233`, mounted from `server/src/app.ts:1194`):
- The plugin is looked up by UUID (braces are tolerated) or by key. The route returns 404 if the plugin is unknown, 403 if its status is not `ready`, and 404 if there is no
  `entrypoints.ui` (plugin-ui-static.ts:246-276).
- With `?companyId=` it enforces company access. In non-production, if company config has `devUiUrl`, it proxies to loopback
  only with a 10 s timeout and `no-store` (plugin-ui-static.ts:278-387).
- Static: the dir is `resolve(packageRoot, entrypoints.ui)`. The file path is checked with realpath containment (403 otherwise)
  (plugin-ui-static.ts:405-453).
- Cache: names matching `/[.-][a-fA-F0-9]{8,}\.\w+$/` get `public, max-age=31536000, immutable`. Others get
  `public, max-age=0, must-revalidate` plus an ETag `"md5("v2:<size>-<mtimeMs>")[0..16]"` and a 304 on `If-None-Match`
  (plugin-ui-static.ts:55-69, 173-181, 461-480).
- MIME table (plugin-ui-static.ts:74-94), `Access-Control-Allow-Origin: *`, dotfiles allowed (plugin-ui-static.ts:489-496).
- The frontend imports `/_plugins/<id>/ui/index.js`. `uiEntryFile` is hard-coded to `"index.js"`
  (LOADER:1124-1142, `server/src/routes/plugins.ts:131-135`).

## Semantic traps

1. `fork()` uses the server's own node binary (`process.execPath`). The Rust host has no such binary and must find `node`
   (PATH or config). This is the "Node only when a JS plugin is installed" requirement of ADR-009.
2. The `ipc` fd is opened but unused. A Rust `Command` with three pipes is wire-compatible, but Node sets
   `NODE_CHANNEL_FD` only under `fork`, so `process.send` will be undefined in workers. No SDK code uses it, but a third-party
   plugin could.
3. The worker env drops `HOME`, `USER`, and everything else not listed. Replicate it exactly (`env_clear()` and then the explicit keys),
   including the fixed-key-overrides-`options.env` order (PWM:3103-3110).
4. cwd is inherited from the server. The Rust binary's cwd differs from the Node server's, and relative paths inside plugins will change.
5. `argv[1]` must be the entrypoint path, or `runWorker` silently does nothing and `initialize` times out after 15 s.
6. Dev and bundled plugins need `--import <tsx loader.mjs>` under `cli/node_modules`. The Rust host must locate that file the same way
   (`bundled-plugin-runtime.ts` walks up looking for `@paperclipai/server`'s package.json).
7. The manifest is executable JS (LOADER:1452-1455). Rust cannot read it without running node, for example a tiny `node -e`
   helper that imports and prints JSON. That makes node necessary even for discovery and install, not just for workers.
8. The two id spaces overlap: both sides start at 1. Route by message kind (response vs request), never by id alone.
9. `onEvent` is listed as a method but delivered as a notification. A worker never replies to it.
10. Responses carry `result: null` for void. Some TS code treats `undefined` and `null` alike. Serialize `null`, never omit the field.
11. A host-side timeout does not free the idle-drain token. Only a late reply does (PWM:952-954).
12. Plugin `console.log` goes to stdout and is dropped as an "unparsable message" (PWM:1188-1198). It is not forwarded as a log.
13. Host stdout line limit is 128 Mi *UTF-16 chars* (`line.length`), not bytes.
14. Base64 validity is a strict round-trip check. Lenient Rust decoders (padding-optional) would accept frames the TS host rejects.
15. ETag hashes `mtimeMs`, a float with sub-ms precision in Node. Rust must format it the same way (JS `String(number)`), or
    every cached ETag changes once after migration.
16. The `health` RPC is required by the protocol but never called by the host. Do not invent a health poller.

## Open questions for the user

1. How should the Rust host find `node`: `PATH` lookup, a configured path, or a bundled runtime? And what is the minimum Node version
   (the tsx `--import` loader needs Node >= 20.6/18.19)?
2. Manifest loading needs JS execution. Is a small Node helper script (`import(manifest)` and print JSON) acceptable, or
   should manifests be read only from the DB `manifest_json` once installed?
3. Should `npm install` and the `pnpm --filter` autobuild stay as shelled-out commands under the Rust host?
4. Should the worker cwd stay "server cwd", or be pinned (for example to the package root)? Pinning changes behaviour for existing plugins.
5. Should the unused `ipc` channel be dropped (simplest in Rust), accepting that `process.send` disappears for workers?
6. `plugin-runtime-sandbox.ts` looks dead. Confirm it can be left unported.
