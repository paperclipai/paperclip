# Model-free heartbeat preparation gap

**Configuration-first investigation:** an explicit external Codex home passes the existing early readiness predicate without reading auth; an empty managed home does not. A no-master-key, no-auth-mount, no-shared-auth, network-isolated configuration has not yet been qualified end to end. The proposed new stopping point is therefore not selected for implementation while that existing configuration route remains open. This issue and draft retain the guard reproducer, not a completed fix.

## Problem

There is no preparation-only stopping point in the inspected heartbeat entry points before credential readiness and adapter/runner/provider dispatch. This prevents qualifying effective run inputs and run-bound tool access without executing a model or consuming provider credentials.

This report does **not** request weakening restore suppression or the delegated effective-profile management check. Restore suppression must continue to prevent both admission and execution. A future preparation-only run must use ordinary admission after suppression has been separately cleared.

## Reproduction on stock

Inspected commit: `ca2107583786f80800be3a895edaa33e21204b73`.

1. Set a synthetic `PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS=1` control in isolated dependencies.
2. Execute the stock suppression resolver and the wake-admission prefix: admission records `database_restore_in_progress` and returns null before creating a run.
3. Execute the stock execution prefix with ordinary, native lease, portable preparation lease, and restart recovery options: each releases the claim and returns before preparation.
4. With ordinary admission instead, inspect the preparation ordering: `prepareHeartbeatExecutionConfiguration` calls `resolveExecutionRunAdapterConfig` (which can perform local credential readiness) before skill/connector assignment. `executeHeartbeatRuntime` then calls `buildPaperclipRuntimeMcpServers` and subsequently dispatches the adapter/runtime.

The first three observations are executable, isolated guard checks with spies. The fourth is source inspection, not a live credential-consumption test. The environment-test route probes adapters and does not provide the same genuine heartbeat attribution.

A standalone Node 24+ reproducer is offered in the accompanying draft PR. It runs without a database, credentials, network, adapter, runner, model, or temporary Docker container. Its four PASS results reproduce the current guard behavior; they do **not** mean the missing preparation capability passes.

## Expected capability

An explicit, bounded preparation-only mode inside the existing execution component, with:

- Ordinary admission, restore-suppression guards, tenant/actor/task checks and run/lease ownership unchanged.
- Genuine newly admitted run attribution, never a fabricated or borrowed run header.
- Effective skill/tool/input resolution before credential readiness, credential vending, home auth seeding, runner acquisition, or adapter/provider dispatch.
- Actual isolated home/workspace checks and exclusion of copied/shared authentication.
- Run-bound gateway observation while that run is genuinely active; no tokens in responses or logs.
- A finite stop, normal token revocation and normal run/task/lease cleanup on success, cancellation, failure, and restart. No recovery path may dispatch a provider for a preparation-only run.
- Existing scope checks for any publication; no management-resource visibility relaxation.

## Status

This is a stock capability gap and a test-first draft, not a completed implementation or a security bypass report. No runtime change is installed. A source refactor alone or a stored diagnostic setting would not establish the capability. The required implementation needs integration tests for the normal admission path and stop/cleanup behavior, in addition to the retained suppression checks.
