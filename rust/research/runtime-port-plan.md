# Runtime port plan: run execution substrate (analysis)

Scope: how a spawned run actually executes — heartbeat admission → workspace prep →
runnerd invocation (PRP) → streaming results → workspace teardown — plus restart
recovery, stranded-run detection, and the runtime-config pieces that gate it.
Written for the Clippy port (ADR-028 naming; ADR-031 renames wire ids).
All citations are to this worktree unless noted. ADRs: rust/DECISIONS.md
(ADR-006, 015–017, 027, 028, 031).

---

## 1. Execution map

### 1.1 Who owns which process

| Process | Owner | Notes |
| --- | --- | --- |
| Node server (Express) | — | The control plane: admission, workspace prep, PRP controller ("Core"), recovery sweeps. |
| `paperclip-runnerd` (already Rust, `packages/paperclip-runner/runner/crates/runner-core/src/bin/paperclip-runnerd.rs`) | spawned per run/session by the server | Durable PRP v1 client/executrix. For remote targets it runs inside a sandbox; for plugin (JS sandbox) targets it is managed by the plugin environment worker. |
| Plugin worker (`node`, ADR-009/017) | server | Only for JS-plugin-hosted environments; speaks the plugin task protocol (`submit`/`resume`/`status`/`connection`), which the server uses as a launcher RPC for runnerd. |
| Agent provider CLIs (`codex`, ACP sidecars, …) | runnerd | Per ADR-006/018: external processes; Rust ACP client replaces acpx. |
| Embedded Postgres | server | ADR-008/019, not part of this slice. |

### 1.2 The cycle, step by step

1. **Admission (heartbeat).** The heartbeat queue claims queued runs per agent and
   caps concurrency with `policy.maxConcurrentRuns - runningCount`
   (server/src/services/heartbeat/queue.ts:2640). The same limit is recomputed in
   SQL for slot admission (server/src/services/heartbeat/run-slot-admission.ts:22 →
   `maxConcurrentRunsSql()` in server/src/services/heartbeat/timer-policy.ts:21-35:
   `runtimeConfig->'heartbeat'->'maxConcurrentRuns'`, clamped 1..50, forced to 1 for
   `paperclip_runner` agents with single-run providers `openai_dot|grok_bot|muse`).
   Policy well-formedness: timer-policy.ts:37-55.
2. **Run preparation (native mode).** `prepareNativeHeartbeatRun`
   (server/src/services/native-runtime/prepare-native-run.ts:39-179) locks the
   `heartbeat_runs` row `FOR UPDATE`, assigns/normalizes `runnerInstanceId`,
   `nativeSessionId`, `turnId`, `itemId`, binds a completion contract (revision +
   criterion ids validated at :19-37), and persists the runner profile
   `paperclip.runner.profile.v1` with fencing version
   (prepare-native-run.ts:134-156; fence constant in native-active-runs.ts:11).
   Runtime mode constants: runtime-mode.ts:12-19
   (`NATIVE_RUNTIME_RESOLVER_VERSION = "paperclip-runner-v1"`,
   profile resolver `"phase6-v1"`).
3. **Workspace prep.** `prepareProjectRepositoryWorkspaces` and friends
   (server/src/services/heartbeat/workspaces.ts:449, :503): managed project
   workspace creation, git worktree validation
   (`assertGitWorktreeBaseWorkspaceReady` :928, push-capability checkout :1056,
   sensitive-adapter workspace :1102), low-trust isolation preflight :367,
   multi-project sync env flags :1487/:1540, workspace config snapshot persisted on
   the run (:278) and stripped before persistence (:270, :344). Teardown/finalization
   is the workspace-finalizer family in native-runtime
   (`native-workspace-finalizer.ts`, `native-workspace-finalization-*.ts`,
   `native-workspace-export-*.ts`) — a run's workspace is kept for recovery and
   exported/quarantined on terminal states rather than deleted eagerly.
4. **PRP session + runner launch.** `runnerPrpCoordinator().prepare`
   (server/src/services/native-runtime/runner-prp-coordinator.ts:140-460):
   - re-authorizes the run against `heartbeat_runs`/`issues`/`agents`/
     `completion_contracts` (:166-227, fail closed `runner_prp_run_not_authorized`);
   - constructs the **controller-side durable state** `DurablePrpControlPlane`
     under `stateRoot/<runId>` with the six-part identity (runnerInstanceId,
     environmentLeaseId, runId, normalizedSessionId, turnId, itemId) and expected
     runner version+digest (:270-305);
   - registers a WebSocket route and gets `connectUrl` (:309, via
     server/src/realtime/runner-prp-ws.ts:104-160);
   - issues a one-use `bootstrapTicket` (:338, TTL clamp :153-164: 30s default,
     1s–60s; connection lease 1h default, 1min–24h).
   The execution driver
   (server/src/services/native-runtime/native-runner-execution-driver.ts:101-344)
   picks the transport: **local** → runnerd dials the server
   (`local_loopback`, :131-163); **remote dial_wss** → runnerd dials out (:171-260);
   **remote sandbox ingress (`listen_ws`)** → the *server* dials into the sandbox
   (:262-339) via `connectRunnerPrpIngress`
   (server/src/realtime/runner-prp-outbound.ts:317). Mode selection:
   native-runner-execution-driver.ts:56-72.
   - Local spawn: runnerd is always launched with `--run-id <runId>`; durable state
     per session under `PAPERCLIP_RUNNER_STATE_DIR` or
     `<instance>/runtime/paperclip-runner/durable-sessions/<sha256(scope)>`
     (native-session-executor.ts:2649-2657, :2773-2782). Remote sandbox launch:
     stage a runnerd artifact (`ensureArtifact`), then launch via the sandbox
     command runner with a process-identity file + nonce, and signal only after
     re-validating the identity script
     (native-session-executor.ts:16313-16433, env injection of
     `PAPERCLIP_RUNNER_BOOTSTRAP_TICKET` at :16433). Plugin-environment launch:
     a `submit`/`resume` task RPC carrying bootstrapTicket, runner identity and
     launch limits (plugin-runner-task.ts:357-470).
5. **Streaming results back.** All run traffic is durable PRP v1 over that single
   WebSocket: runner→core events (outbox + cumulative ACK), core→runner commands
   (contiguous controllerSeq), semantic tool calls, runtime request resolutions.
   The controller callbacks are
   runner-prp-coordinator.ts:283-305 (`onCommittedEvent` →
   `nativeStore.appendEvent` + terminal reconciliation; `onSemanticToolInput` →
   `PaperclipRunnerSemanticAuthority.dispatch`). Completion: `completeRun` +
   `waitForTerminal` (runner-prp-coordinator.ts:363-397) persist the structured
   result through `NativeRunCoordinatorStore`. UI-facing call_api tool traffic goes
   over REST with a run bearer token (`X-Paperclip-Run-Id` header,
   runner-api-client.ts:275; header constant :39) — that is the *runner→server API*
   plane, separate from PRP.
6. **Teardown.** Terminal event → workspace finalization/export/quarantine
   (§1.2.3), PRP authority release (runner-prp-coordinator.ts:450-456), run slot
   freed (heartbeat run-completion), runnerd process group killed on stop with
   TERM→KILL and identity-verified signals (native-session-executor.ts:16350-16400;
   process-group supervision described in packages/paperclip-runner/docs/local-runner.md
   "Cleanup and credential boundary").

---

## 2. Runner-facing protocol spec (already-Rust side)

Transport and crypto are fully documented in
packages/paperclip-runner/runner/DURABLE_TRANSPORT.md; the wire schemas are
versioned JSON Schema files under packages/paperclip-runner/protocol/schemas
(manifest `paperclip.prp.contract_manifest.v1`, protocolVersion 3,
protocol/manifest.json:1-5).

### 2.1 Connection

- Endpoints: runner dials `--connect-url <ws-url>`, or listens with
  `--listen-address 0.0.0.0 --listen-path /api/runner/v1/connect/<run-id>`
  (`--listen-port` default 43127). Required arg: `--run-id <runId>`
  (paperclip-runnerd.rs:395-412, :496; DURABLE_TRANSPORT.md "Durable PRP transport").
- Server side owns the URL path prefix `/api/runner/v1/connect/`
  (runner-prp-ws.ts:17, upgrade handling :71-102; route registration :104-160,
  connectUrl = `ws://<local-runtime-api-origin>/api/runner/v1/connect/<runId>`).
- Auth: one-use `PAPERCLIP_RUNNER_BOOTSTRAP_TICKET` env (removed from env after
  read; never on the socket), HMAC-SHA-256 possession proofs, connection-bound
  expiring lease, then AES-256-GCM frames with direction keys + counters
  (DURABLE_TRANSPORT.md "Trust boundary"). Ticket TTLs set at
  runner-prp-coordinator.ts:153-164.
- Liveness: core pings every 20s; runner drops a silent controller after 90s and
  accepts the next (DURABLE_TRANSPORT.md).

### 2.2 Messages

- **Commands (core→runner)** `paperclip.prp.command.v*`: types include
  `run.prepare, run.attach, session.open, turn.start, turn.steer, turn.interrupt,
  turn.stop, request.resolve, interaction.receipt, semantic_tool.result,
  session.snapshot, session.close, ...` (protocol/schemas/command-v2.schema.json:13-14).
  Contiguous `controllerSeq` from 1; duplicates by `commandId` return the stored
  result; gaps and same-id-different-content fail closed (docs/local-runner.md
  "Command rules"; DURABLE_TRANSPORT.md).
- **Events (runner→core)** `paperclip.runner.stream.v1` / PrP events v1–v3:
  lifecycle (`harness.starting/ready/exited`, `run.terminal`), turns, artifacts,
  interaction requests (`interaction.request.*`, `attention.request.*`),
  runtime requests, usage, provider events, semantic results
  (protocol/schemas/event-v3.schema.json; result/terminal/usage/workspace-diff
  schemas sibling). Events enter a durable outbox; ACK is cumulative and only
  advances to produced sequences; redelivery after reconnect keeps identity and
  source sequence (DURABLE_TRANSPORT.md "Recovery contract").
- **Controller-side persistence**: `DurablePrpControlPlane` state dir per runId
  (runner-prp-coordinator.ts:270-271); the Node controller currently uses the
  TypeScript implementation vendored from the runner package
  (server/src/vendor/paperclip-runner/index.ts:44-108 — `DurablePrpControlPlane`,
  `RUNNER_PRP_PROTOCOL_MIN/MAX`, digest helpers). **The Rust runner-core crate
  already contains this protocol; the Rust server can reuse runner-core (or the
  extracted control-plane half) instead of porting the TS.** ADR-015/031: reuse as
  crate `clippy-runner-*`, behavior unchanged, ids renamed.

### 2.3 What exists on each side today

| Piece | Node today | Rust today |
| --- | --- | --- |
| runnerd binary, durable outbox/ACK, executors, supervision | — | complete (runner-core + paperclip-runnerd) |
| PRP controller (authority, bootstrap tickets, WS upgrade route) | TS `DurablePrpControlPlane` vendored + runner-prp-ws.ts | none (this is the gap the Rust server must fill) |
| Transport modes (local loopback / dial_wss / sandbox ingress dial-in) | native-runner-execution-driver.ts + runner-prp-outbound.ts | runnerd supports both dial and listen modes (DURABLE_TRANSPORT.md) |
| call_api REST proxy for the run | runner-api-client.ts | none |
| Recovery/heartbeat around runnerd | services/native-runtime + recovery | none |

---

## 3. native-runtime/* and recovery/*: the core cycle members

### 3.1 Observation of runner state

- **In-process liveness**: `activeNativeExecutionRunIds` set
  (native-active-runs.ts:1-11) — the server's own memory of which runs it is
  driving; recovery consults `liveRunExecutions` (recovery/service.ts:1057).
- **Process-level proof**: `noLocalRunnerProcessForRun(runId)` scans `ps -axww`
  for `--run-id <runId>`; absence of the flag in a listing proves nothing
  (native-session-executor.ts:2721-2731). Remote sandboxes use a process-identity
  file + nonce + pid re-validated in-sandbox before signalling
  (native-session-executor.ts:16350-16400).
- **Durable state proof**: runnerd's state root
  (`PAPERCLIP_RUNNER_STATE_DIR` or `<instance>/runtime/paperclip-runner/durable-sessions/<sha256(sessionScope)>`,
  native-session-executor.ts:2649-2657, :2773-2782) is classified by lifecycle:
  `runnerdAuthorityLifecycle` → absent / suspended / ... with a verified backup
  copy (:2934-3010); incomplete-bootstrap/no-provider-turn proofs decide whether a
  found state is restartable or quarantined (`identity_indeterminate`,
  :2660-2740, :6371-6398; quarantine dirs at :2683, :3660, :5322).
- **Checkpoint authority**: server-side checkpoint registration over the PRP
  authority (native-runner-checkpoint.ts via driver
  native-runner-execution-driver.ts:104-126), so a reattach can adopt the single
  active turn (DURABLE_TRANSPORT.md last paragraph).

### 3.2 Restart recovery (native-restart-recovery.ts, 2,331 lines)

- Controller identity per process boot (`currentNativeControllerIdentity`,
  :401; takeover evaluation `evaluateNativeControllerTakeover` :453 and
  `evaluateNativeProviderProcesses` :593 — a new server proves the old owner's
  boot/pid is gone before taking a run).
- Provider process identities are recovered from saved checkpoints plus recent run
  events (`NATIVE_PROVIDER_PROCESS_EVENT_TYPES` :648, `nativeProviderProcessIdentities`
  :664) and `proveNativeLocalRunnerStopped` :719.
- Attempt budgeting: `NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT = 3` (:77), progress
  credit generations and no-progress restart limits (:199-200), `restartResumeKeepsAttempt`
  (:308), clean-drain suspension check (:166).
- On restart, `native-startup-requeue.ts` / `native-startup-cleanup.ts` requeue
  interrupted runs; `native-execution-lease.ts` re-acquires leases;
  `native-runner-restart-*.integration.test.ts` files enumerate the restart
  scenarios (lease renewal, diskless direct, prepared task, recovery).

### 3.3 recovery/* (sweep side)

- Entry: `recoveryService(db, deps)` (recovery/service.ts:1022) — one service with
  injected effects (`enqueueWakeup`, `scheduleRecoveryRetry`,
  `settleLostRunProcess`, `liveRunExecutions`, ...). It is the largest single
  cycle member (7,181 lines) and ports per ADR-027 inside `clippy-core`.
- **Stranded-run detection**: active-run output staleness thresholds 5min/15min
  with 30min re-arm (service.ts:255-257); stranded escalation exempted when the
  assignee posted progress within `STRANDED_RECENT_PROGRESS_EXEMPTION_MS`
  (default 30min, env-overridable, service.ts:277-284); `stranded-notice.ts`
  formats board notices; `stranded-hold-continuation.ts` holds/continues;
  board escalation policy `board_escalation_no_takeover_v1` (service.ts:261).
- **Ownership registry / invariants**: ownership-registry.ts (1,209 lines) and
  ownership-invariant-report.ts (898 lines) track which server/process owns which
  run/workspace; `owner-gone-attestation.ts` proves the owner dead;
  `run-liveness-continuations.ts` continues runs whose liveness was lost;
  `stalled-queued-run-sql.ts` finds queued runs stuck past a deadline.
- Related heartbeat-side sweep members: heartbeat/recovery.ts,
  process-settlement.ts, live-runner-adoption.ts, shutdown-handoff.ts.

---

## 4. What the Node side must hand over first (order within this slice)

The Rust server cannot run a single native run until these exist, in order:

1. **PRP controller authority in Rust** — the TS `DurablePrpControlPlane`
   equivalent (bootstrap ticket issuance, lease, outbox/ACK journal, command
   queue). Best path: extract/reuse runner-core's protocol code (ADR-015) so
   runner and controller share one implementation, renamed per ADR-031.
   prereq: `PAPERCLIP_RUNNER_BOOTSTRAP_TICKET` → `CLIPPY_RUNNER_BOOTSTRAP_TICKET`
   and the state-dir rename must change together on both sides (single cutover
   flag).
2. **WS route `/api/runner/v1/connect/<runId>`** on the axum server
   (runner-prp-ws.ts equivalent) with the same upgrade semantics (uuid check,
   404 when unregistered, generation-guarded release).
3. **Run admission + `prepare-native-run`** DB transaction (fencing, completion
   contract binding) and `maxConcurrentRunsSql` semantics (timer-policy.ts:21-35
   incl. the single-run provider override).
4. **Workspace prep/validation** for the modes actually exercised first (git
   worktree local), leaving remote/plugin staging to a later wave.
5. **Runnerd launcher**: local spawn (`--run-id`, connect-url, state dir layout,
   quarantine) before sandbox/plugin launches.
6. **Terminal settlement + workspace finalization** and the `call_api` REST proxy
   (runner-api-client.ts) — needed as soon as agents use tools against the server.

## 5. Wave plan

- **W1 — PRP controller crate (`clippy-runner-control`)**: authority, tickets,
  durable state, WS route. Cases: bootstrap success/failure, replayed ticket,
  outbox redelivery, command dedupe/gap, terminal adoption.
- **W2 — Admission & preparation**: heartbeat queue claim + slots +
  prepare-native-run + completion contracts. Cases: maxConcurrentRuns clamp and
  single-run override, fencing conflict, contract revision mismatch.
- **W3 — Local runnerd launch + local workspaces**: spawn/args/state-dir,
  git-worktree prep/validation, terminal settlement, teardown. Cases: happy run,
  runnerd crash mid-turn + restart recovery, quarantine of indeterminate state,
  workspace validation failure codes.
- **W4 — Recovery sweeps**: restart recovery (takeover, attempt limits, process
  proofs), stranded detection + notices, ownership registry, stalled queued runs.
  Cases: stale output thresholds, owner-gone takeover, exemption window,
  stranded escalation to board.
- **W5 — Remote/plugin launch paths**: sandbox ingress (server dials in),
  dial_wss, plugin task RPC launcher, artifact staging, disk reserve. Cases:
  ingress acquisition failure, identity-verified kill, disk-full restage.
- **W6 — call_api REST proxy + runner API responses**: runner-api-client.ts
  family (limits, artifacts, pagination headers, sensitive responses).

W1–W2 are on the ADR-027 critical path: `heartbeat.ts` itself is ported last;
these modules are the fewest-in-cycle members the split orders first.

## 6. Recorded cases needed

Replay cases (recorded from the original; `app record --normalize` for ids/ts):

1. **PRP handshake** (needs a runnerd-driven run, not plain HTTP): record the
   server-side observable effects — run row transitions, nativePhase updates,
   completion contract rows, activity entries — since the WS frames themselves are
   not HTTP-replayable; add a runner-core parity test instead (the package already
   has a TS↔Rust parity gate: DURABLE_TRANSPORT.md "Trust boundary").
2. **Admission**: queued → running under `maxConcurrentRuns` (default, clamped
   low, clamped high, single-run provider), run rejected when agent paused.
3. **Preparation fencing**: double-prepare with a different runnerInstanceId →
   `native_runtime_binding_conflict`; contract revision mismatch →
   `native_completion_contract_binding_invalid`.
4. **Workspace failure**: `workspace_validation_failed` code on a run and its API
   projection.
5. **Restart recovery**: kill server mid-run, restart, observe requeue/takeover
   activity-log actions and final run status; stranded threshold firing with and
   without a recent comment (time-window fields wildcarded per HANDOFF.md
   practice).
6. **call_api**: inline JSON response, artifact spill >24 KiB, saveResponse,
   responseText paging incl. invalid offset/utf8 errors, pagination headers,
   mutation-uncertainty (5xx after write).
7. **Terminal**: run.terminal → structured result persisted, workspace
   finalization artifacts, PRP release.

Note: cases 1–3 and 5 need the recording harness to drive an actual run
(heartbeat tick + runnerd present); they cannot be captured as pure HTTP
request/response pairs, so plan `app record` sessions around a scratch instance
(ADR-028 shadow model).
