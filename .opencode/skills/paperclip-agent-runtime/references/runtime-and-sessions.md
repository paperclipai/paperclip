# Runtime and sessions

## 1. Two runtime modes

`heartbeat_runs.runtime_mode` records how a run executes:

- **`legacy`** — the heartbeat calls `adapter.execute(ctx)` (`ServerAdapterModule`). The adapter runs the
  harness locally, over SSH, or in a sandbox, and returns an `AdapterExecutionResult`.
- **native / Runner** — Paperclip prepares a native execution input and drives the Paperclip Runner,
  which owns provider processes, durable checkpoints, and evidence. The public surface is exported from
  `server/src/services/native-runtime/index.ts`.

Selection and reason are recorded on the run (`runtime_mode`, `runtime_mode_resolver_version`,
`runtime_mode_reason`, `runtime_mode_resolved_at`). Read them before assuming a path.

## 2. Native execution surface

`native-runtime/index.ts` re-exports:

- `runtime-mode` — mode resolution.
- `completion-contracts` — the completion contract for a native turn.
- `native-execution-input` — the prepared input handed to the runner.
- `runtime-context` — normalized run context.
- `native-session-executor` / `native-session-resume` — start and resume provider turns.
- `native-interaction-bridge` — question/interaction transport.
- `paperclip-control-plane-port` — the control-plane RPC surface.
- `native-run-finalizer` / `native-finalization-reconciler` — settle results and reconcile unfinished
  finalizations.
- `native-restart-recovery` — restart-time reconciliation.
- `native-workspace-sync` — workspace copy-back for native runs.
- `status-arbiter`, `predecessor-retirement` — competing-run and takeover rules.

Related schemas: `native_run_results`, `native_run_finalizations`, `native_runner_checkpoints`,
`native_provider_artifacts`, `native_harness_backups`, `completion_contracts`, `run_identity_contexts`.

## 3. Sessions

`agent_task_sessions` stores the per-agent/per-task session projection; `heartbeat_runs` carries
`session_id_before` / `session_id_after`, `native_session_id`, and session outcome fields.

- Resume is adapter-specific: `sessionCodec` (`serialize`, `deserialize`, `getDisplayId`) and
  `sessionManagement` (`ServerAdapterModule`).
- `session-preparation.ts` selects fresh vs resumable sessions from effective config and managed-account
  identity. Session identity and compaction resolve after workspace preparation.
- `session-fingerprint-inputs.ts` classifies every input that can change what the provider saw or may do.
  A new agent-revision field, runner config field, provider permission key, or environment config key
  must be classified, or the tests fail. Unknown adapter/runtime keys are hashed.
- Excluded by design: agent config revision row identity/time, display fields read live, turn timeouts,
  legacy kill grace, permission keys of an unselected provider, wake scheduling, environment row update
  time, and the environment's release/log/RPC settings.
- Included: lifecycle policy, warm idle windows, lease reuse, and anything that becomes part of the
  session digest.
- A session saved with the previous fingerprint composition is accepted once for the same inputs, so an
  upgrade does not drop saved sessions.

Reset a session when the effective execution configuration changes materially, the provider thread is
confused, or a fresh start is explicitly required — not because a task row was touched.

## 4. Completion contracts

`completion_contracts` and `heartbeat_runs.completion_contract_id` / `completion_contract_sha256` bind a
run to the contract it was admitted under. Completion must be evaluated against that contract, not the
current configuration. A new configuration belongs to a new admission decision.

## 5. Finalization and evidence

Finalization obligations are independent:

1. Provider work stopped (with evidence).
2. Result accepted and persisted (bounded `result_json`, usage, error).
3. Accounting settled (`cost_events`, run accounting projections).
4. Workspace copied back and finalized (`workspace_finalize` outcome).
5. Evidence/artifacts persisted and retained per policy.
6. Resources released (leases, sandboxes, runtime services, instruction copies).

`native-run-finalizer.ts` and `native-finalization-reconciler.ts` own native finalization; the heartbeat
`run-completion.ts` / `run-lifecycle.ts` own shared settlement. A lost finalization is recovered from
durable state, not by re-running the provider turn.

## 6. Failure codes and retryability

- Failures carry `errorCode`, `errorFamily`, `retryNotBefore`, and metadata on the result/run.
- `rules/upgrade-safe-run-state.mdc` requires saved state from one release to resume on the next or fail
  with a permanent, named code — never a generic retryable one.
- Provider-limit waits resume after `retryNotBefore`.
- Uncertain provider termination stays pending; it is not a success and not a safe-to-delete state.
- Workspace-busy and preparation waits are explicit retry reasons handled by run-dispatch.

## 7. The Runner package

`packages/paperclip-runner/` is a private workspace package:

- `packages/paperclip-runner/docs/architecture.md` — dependency direction, public surfaces, language ownership (TS control plane,
  Rust `runner/` for the binary), allowed/forbidden dependencies.
- `packages/paperclip-runner/docs/durable-recovery.md`, `packages/paperclip-runner/docs/protocol-compatibility.md` — recovery and version rules.
- `packages/paperclip-runner/docs/adding-a-harness.md` — driver requirements, permission catalog, compatibility, conformance.
- `runner/` — Rust workspace and `paperclip-runnerd` binary.
- `protocol/` — protocol types; `src/` — host/control-plane code.

Build order matters: `build:typescript` runs profile and protocol checks, then tsc for both surfaces;
`build:rust` builds the cargo workspace; `build:stamp` scripts stage binaries for release. Server builds
vendor the runner (`server/scripts/prepare-runner-vendor.mjs`).

## 8. Debug a native run

1. `heartbeat_runs`: status, `native_phase`, `native_session_id`, error/`errorCode`, `runtime_mode_reason`.
2. `native_run_results` / `native_run_finalizations`: accepted result and finalization state.
3. `native_runner_checkpoints`: last durable checkpoint.
4. Run events / run log: bounded, redacted.
5. `native_restart_recovery` paths: controller ownership, leases, orphan cleanup.
6. Only then decide whether the correct action is retry, resume, reconstruct workspace, or fail
   permanently with a named code.

## 9. Relevant suites

```bash
pnpm test:runner-recovery
pnpm test:runner-acceptance
pnpm test:e2e:runner:unit
pnpm test:runner-workflow-evals
pnpm --filter @paperclipai/paperclip-runner exec vitest run runnerd-codex-transport
```

Native runtime unit suites live beside the modules as `*.test.ts` under
`server/src/services/native-runtime/`.
