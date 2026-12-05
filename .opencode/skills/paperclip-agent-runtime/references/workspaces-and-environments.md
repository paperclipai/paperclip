# Workspaces and environments

## 1. Two workspace layers

| Layer | Table | Meaning |
| --- | --- | --- |
| Project workspace | `project_workspaces` | The project's repository source and default workspace configuration |
| Execution workspace | `execution_workspaces` | The concrete workspace a run/task uses, with provider, strategy, state, delivery, and runtime leases |

Related tables: `execution_workspace_repositories` (+ access/roots), `execution_workspace_snapshots`,
`execution_workspace_restore_points`, `execution_workspace_runtime_leases`,
`workspace_runtime_services`, `workspace_operations`.

Types live in `packages/shared/src/types/workspace-runtime.ts`:

```ts
type ExecutionWorkspaceMode = "inherit" | "shared_workspace" | "isolated_workspace"
  | "operator_branch" | "reuse_existing" | "agent_default";
type ExecutionWorkspaceStrategyType = "project_primary" | "git_worktree" | "adapter_managed" | "cloud_sandbox";
type ExecutionWorkspaceStatus = "active" | "idle" | "in_review" | "archived" | "cleanup_failed";
type ExecutionWorkspaceDeliveryState = "merged_via_pr" | "merged_by_ancestry" | "unmerged" | "unknown";
```

## 2. Workspace preparation

`server/src/services/heartbeat/workspaces.ts` and `workspace-preparation.ts` own resolution, reuse,
validation, and preparation; `environment-selection.ts` chooses where it runs.

Rules:

- The local execution workspace cwd is the only cross-run persistence boundary. No adapter or runtime may
  depend on a git remote (`packages/adapters/AUTHORING.md`).
- An explicit `reuse_existing` workspace keeps its recorded source repository, even after the project
  workspace row is deleted or the project primary changes. The server verifies company, project,
  repository origin, and worktree registration before reuse.
- A conflicting explicit selection, missing source identity, or unverified legacy checkout blocks the
  run. Do not silently fall back to current project defaults.
- Missing worktrees are reconstructed only from the verified original source.
- A workspace-provider plugin owns the files of the workspace it prepares; the environment only decides
  where execution happens.
- Failed copy-back is a run-level error (`workspace_finalize=failed`) and gates dependent wakes.
- Workspace git operations are serialized per workspace (`workspace-git-operation-scheduler.ts`).

## 3. Runtime services

`workspace_runtime_services` tracks managed processes and preview servers for a project/execution
workspace or task: `serviceName`, `status`, `lifecycle`, `reuseKey`, `command`, `cwd`, `port`, `url`,
`provider`, `providerRef`, owner agent/run, `stopPolicy`, `exposure`, `healthStatus`.

- Desired state: `running`, `stopped`, `manual`.
- Command kinds: `service` or `job`.
- `heartbeat/runtime-services.ts` validates intents, starts services, records adapter-managed services and
  primary URLs, and posts workspace-ready notices.
- Process registries and leases stay in `workspace-runtime.ts`; the executor keeps release ordering.
- HTTPS exposure state (`exposure`, `exposureHandle`, `backendUrl`) is separate from process status.
- Close readiness and close actions (`archive_record`, `stop_runtime_services`, cleanup/teardown commands,
  `remove_provider_workspace`, `git_worktree_remove`, branch delete, directory removal) are modeled in the
  shared workspace-runtime types. Reuse them; do not invent ad-hoc cleanup.

## 4. Recovery, snapshots, restore points

- `execution_workspace_snapshots` and `execution_workspace_restore_points` record recoverable state.
- Capture policy and backfill live in `workspace-recovery-capture-policy.ts`,
  `workspace-recovery-backfill.ts`.
- Recovery work is registered durably (`workspace-recovery-work.ts`), not polled.
- `native-workspace-finalization-recovery.md` covers unverified copy-back after controller replacement,
  automatic cloud recovery, unsafe archive recovery, and repairing a failed export without re-running the
  agent.
- `workspace-restore-locks.md` covers restore serialization; `workspace-storage.md` covers remote storage
  and admission.
- Preserve recoverable work through failures; do not delete a workspace to clear an error.

## 5. Environments and leases

| Table | Purpose |
| --- | --- |
| `environments` | A configured execution target (local, SSH, sandbox provider) |
| `environment_leases` | Active provider lease for reuse/cleanup, with status and cleanup status |
| `environment_custom_image_templates`, `environment_custom_image_setup_sessions` | Custom sandbox images |
| `environment_custom_image_*` | Image build/session state |

- `environmentService` (`services/environments.ts`) and `environmentRuntimeService`
  (`services/environment-runtime.ts`) own configuration and runtime.
- Sandbox providers are plugins (`packages/plugins/sandbox-providers/*`, `sandbox-provider-runtime.ts`).
  Provider capability flags decide whether a lease can be reused, resumed, or must be recreated.
- A released lease is not proof the provider stopped the resource. Stop errors carry a closed reason
  (`resource_unrecoverable`, `recovery_failed`, `recovery_incomplete`) with a terminal flag
  (`packages/plugins/sdk/README.md`).
- Environments are board-only to manage; agents cannot probe or change them.
- Environment cleanup is durable work (`environment-cleanup-work.ts`) and bounded by expiry.

## 6. Workspace copy-back contract

For remote execution:

1. `prepareWorkspaceForSshExecution` bundles the local cwd to the remote directory (no git remote).
2. The harness runs in the remote directory.
3. `restoreWorkspaceFromSshExecution` integrates the remote git head back into the local cwd, including
   new commits.
4. A failed restore is a run-level error; dependent wakes wait for a successful finalize.

The invariant is pinned by the "no-remote-git contract" case in
`packages/adapter-utils/src/ssh-fixture.test.ts`, and `scripts/check-no-git-push.mjs` enforces it
statically (`pnpm check:no-git-push`).

## 7. Investigation checklist

| Symptom | Read first |
| --- | --- |
| Run has no workspace | `execution_workspaces` row, `workspace-preparation.ts`, workspace readiness |
| Wrong branch / stale files | workspace strategy, source repository, `workspace-source-*`, git operation log |
| Changes missing after run | `workspace_finalize` outcome, copy-back restore, `native-workspace-sync` |
| Preview URL dead | `workspace_runtime_services` status/health/exposure, runtime-service release |
| Sandbox leak or stuck lease | `environment_leases` status/cleanup status, provider stop evidence |
| Repeated workspace restore | `workspace-recovery*`, restore locks, capture policy |

## 8. Docs

- `doc/workspace-storage.md`, `doc/workspace-repositories.md`, `doc/workspace-restore-locks.md`,
  `doc/native-workspace-finalization-recovery.md`, `doc/workspace-activity-query-performance.md`, and the terminal-workspace-compaction
  section of `doc/workspace-repositories.md` (implementation: `server/src/services/workspace-compaction.ts`).
- `docs/guides/board-operator/execution-workspaces-and-runtime-services.md` for the operator view.
