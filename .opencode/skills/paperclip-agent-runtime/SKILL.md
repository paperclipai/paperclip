---
name: paperclip-agent-runtime
description: >-
  Understand and change where and how a Paperclip agent actually runs: legacy
  adapter execution versus the native Runner runtime, runtime-mode selection,
  sessions and resume fingerprints, completion contracts, run evidence and
  finalization, execution environments and leases, execution workspaces,
  snapshots, restore points, and workspace copy-back. Use for provider/runtime
  failures, session resets, workspace recovery, or runner-side changes.
  Trigger paths: `server/src/services/native-runtime/`, `server/src/services/heartbeat/runtime-execution.ts`, `packages/paperclip-runner/`.
---

# Paperclip Agent Runtime

A heartbeat decides *that* work runs. The runtime decides *where and how*. Paperclip keeps both
`legacy` adapter execution and a native Runner path on the same `heartbeat_runs` row, recorded in
`runtime_mode`.

## Purpose and scope

This skill governs runtime selection, provider sessions, execution environments, workspaces, evidence,
and finalization. It delegates wake/queue/retry policy to `paperclip-heartbeat`, harness package
authoring to `paperclip-adapters`, and sandbox-provider plugins to `paperclip-plugins`.

## Activation and collaboration

Load this skill when a run fails inside the harness/provider, when a session resumes incorrectly or must
be reset, when a workspace is missing/stale/failed to finalize, when an environment lease misbehaves, or
when changing the Runner. Load `paperclip-heartbeat` first if the run never reached preparation. Read
[references/runtime-and-sessions.md](references/runtime-and-sessions.md) for runtime modes, sessions,
completion contracts, evidence, and finalization. Read
[references/workspaces-and-environments.md](references/workspaces-and-environments.md) for workspace and
environment mechanics.

## Verified source map

```text
server/src/services/heartbeat/runtime-selection.ts   choose legacy vs native and build input
server/src/services/heartbeat/runtime-execution.ts   dispatch prepared work, settle result
server/src/services/heartbeat/session-preparation.ts session select/resume/compaction
server/src/services/heartbeat/session-fingerprint-inputs.ts  hashed/excluded session inputs
server/src/services/heartbeat/workspaces.ts, workspace-preparation.ts
server/src/services/heartbeat/environment-selection.ts
server/src/services/native-runtime/                  native execution, finalization, recovery
server/src/services/native-runtime/index.ts          public runtime surface
server/src/services/workspace-runtime.ts, workspace-recovery*.ts, workspace-runtime-leases.ts
server/src/services/environments.ts, environment-runtime.ts, sandbox-provider-runtime.ts
packages/paperclip-runner/                           Runner (TS host, Rust runner/, protocol/)
packages/paperclip-runner/docs/                      architecture, adding-a-harness, durable-recovery
packages/adapter-utils/src/types.ts                  AdapterExecutionContext/Result contracts
packages/db/src/schema/agent_task_sessions.ts, native_*.ts, completion_contracts.ts
packages/db/src/schema/environments.ts, environment_leases.ts
packages/db/src/schema/execution_workspaces.ts, execution_workspace_snapshots.ts,
  execution_workspace_restore_points.ts, execution_workspace_runtime_leases.ts
doc/runner-internals.md, doc/workspace-*.md, doc/AGENT-LIFECYCLE.md
rules/upgrade-safe-run-state.mdc
```

## Verified commands

```bash
pnpm --filter @paperclipai/paperclip-runner build              # runner build (TS + scripts)
pnpm --filter @paperclipai/paperclip-runner build:typescript    # TS surfaces + generated checks
pnpm --filter @paperclipai/paperclip-runner build:rust          # cargo workspace bins
pnpm test:runner-recovery                                       # native replacement/Stopped-turn suites
pnpm test:runner-acceptance                                     # runner acceptance suite
pnpm test:e2e:runner:unit                                       # runner e2e unit harness
pnpm test:runner-workflow-evals                                 # eval kernel + runner workflow evals
pnpm test:e2e:runner                                            # full runner e2e (heavy; opt-in)
pnpm verify
```

The full runner e2e needs container/host capabilities. Do not claim it ran unless it did.

## Execution workflow

1. Read the run row: `runtime_mode`, `runtime_mode_reason`, `native_phase`, session before/after, error
   code, and whether finalization/evidence rows exist.
2. Identify the owning layer: selection (`runtime-selection.ts`), session
   (`session-preparation.ts`), workspace (`workspaces.ts` / `workspace-recovery*`), environment
   (`environment-selection.ts` / `environment-runtime.ts`), provider execution
   (`native-runtime/*` or adapter `execute`), or finalization (`native-run-finalizer.ts`).
3. Read the corresponding doc before changing behavior: `doc/runner-internals.md` for native runs,
   `doc/workspace-*.md` for workspace lifecycle, `packages/paperclip-runner/docs/` for Runner protocol.
4. Preserve upgrade safety: saved run/session/launch/pack state from one release must resume on the next
   or fail with a permanent named code (`rules/upgrade-safe-run-state.mdc`).
5. Change the owning module; keep provider-specific protocol details inside it.
6. Test through the public heartbeat path when lifecycle ordering could change, plus the focused runner
   or recovery suite.

## Guardrails and verification

- **Upgrade-safe state.** Never introduce a generic retryable failure for state that cannot resume.
  Permanent incompatibility gets a named, permanent code.
- **Sessions are hashed contracts.** `session-fingerprint-inputs.ts` classifies every input. A new field
  that reaches a hashed category without a test fails CI. Do not reset sessions for generic row timestamp
  changes; reset only for inputs that change what the provider saw or may do.
- **No remote-git persistence.** The local execution workspace is the only cross-run boundary. Never
  `git push` from adapter/runtime code; use the adapter-utils workspace transport helpers and surface
  restore failures (`packages/adapters/AUTHORING.md`, `scripts/check-no-git-push.mjs`).
- **Finalization is separate from result.** Provider stop, workspace copy-back, evidence persistence,
  accounting, and cleanup are distinct obligations. Preserve uncertainty until reconciled.
- **Evidence and redaction.** Run logs and evidence are stored through bounded, redacted stores
  (`run-log.ts`, `run-evidence-storage.ts`). Never add a path that writes raw credentials or provider
  error bodies.
- **Provider protocols stay in their module.** Shared code uses narrow normalized contracts
  (`rules/module-boundaries.mdc`, `rules/runtime-dependency-boundaries.mdc`).
- **Environment leases.** Reuse is bounded by provider capability and expiry. Do not treat a released
  lease as stopped without provider evidence.
- **Verification honesty.** Runner work usually needs CI coverage beyond local suites; report exactly
  which suites ran and which were deferred.
