# Soatrix fork non-regression inventory

This file records what the Soatrix fork changes relative to upstream
`paperclipai/paperclip`, why, and which tests protect each change. Read it
before an upstream integration, and update it in the same pull request as any
fork-specific change.

Baseline: fork master `3a1fa712` diverged from upstream at `508f8552`
(2026-12-07). PR #24 integrates upstream through `6c09f057` (2026-12-15).

The two blocks at the end are machine-checked by
`.github/scripts/tests/soatrix-fork-inventory.test.mjs`, which runs in the
`ci / policy` job. An integration that deletes a listed test file, or a listed
fork test by name, fails that job. If a fork behavior is deliberately retired,
remove its entries here in the same commit and say why in the PR.

## How to integrate upstream without losing fork behavior

1. Merge upstream into a branch from fork master (keep ancestry; never reset).
2. For every file that both sides changed since the merge base, compare the
   result with a three-way merge (`git merge-file fork base upstream`). A file
   whose result equals one side exactly lost the other side's change. PR #24's
   first attempt lost upstream code in 9 files this way and lost the fork's
   chat-provenance rule in one file, which caused most of its CI failures.
3. Never delete a test to make CI pass. When an upstream test reads a workflow
   that the fork retired, point it at `.github/retired-workflows/` instead.
   When upstream edits a retired workflow, git reports a modify/delete
   conflict. Resolve it by applying the edit to the copy in
   `.github/retired-workflows/` and keeping the file deleted from
   `.github/workflows/`. Never restore a retired workflow, and never add a
   macOS, Windows or arm64 job: production is linux/amd64.
   `.github/scripts/tests/soatrix-retired-workflows.test.mjs` fails the
   `ci / policy` job if either happens.
4. When an upstream test contradicts a deliberate fork behavior, change only
   the assertion that differs and mark it with a `Soatrix` comment.
5. Run `node --test .github/scripts/tests/soatrix-fork-inventory.test.mjs .github/scripts/tests/soatrix-retired-workflows.test.mjs`.

## Fork behaviors by area

### Native and ACPX runner recovery
- Missing active turns with unknown outcomes stay fenced for operator
  reconciliation instead of being replaced (`e3c53e073`, `8d3db8bd0`,
  `9543728a3`). Tests: `native-session-runtime.test.ts`,
  `codex-app-server-driver.recovery.test.ts`.
- Codex stop receipts are drained behind a durable stop fence so usage is not
  lost at a suspension boundary (`b481a26e8`, `1a74fc22b`). Since PR #24 the
  drain skips the interrupt terminal that the stop itself caused, so suspension
  stays transparent to upstream's restart continuation. Tests:
  `runner-core/tests/codex_provider.rs` (durable stop),
  `runnerd-restart-continuation.test.ts` (upstream).
- ACPX turn stall watchdog, bounded receipt drain and owned shutdown
  (`db3615eef`, `b34459c70`, `6253b9fdc`, `0864bcc4e`, `b82753113`). Tests:
  `turn-stall-watchdog.test.ts`, `acpx-sidecar-watchdog.test.ts`,
  `turn-cancellation.test.ts`, `acpx_provider_turns.rs`.
- Claude custom gateway retries are bounded and the cap survives launch
  sanitization (`636353726`, `78ef34d14`). Tests: `claude-gateway-retry.test.ts`.
- Provider failures report their closed classification (provider, phase,
  category, retryability) without private text (`326e461f1`). Tests:
  `runnerd-codex-transport.test.ts`, `provider-failure.test.ts`.
- Claude ACP rate-limit terminals keep their evidence; unobserved provider
  terminals are not continued automatically (`f9a2c9796`, `6b6e0ee29`,
  `125e22a16`). Tests: `acpx_event_projection.rs`, `native-provider-failure.test.ts`.
- A prior run's Codex skills snapshot is replaced on a fresh launch
  (`978bbe815`). Tests: `runnerd-codex-transport-skills-home.test.ts`.

### Task retry, disposition and recovery
- Automatic task Retry is refused after an unknown provider outcome or a
  recorded operator Stop, revalidated before wake admission, and fenced at the
  final provider handoff (`779c02dba`, `ae19ba171`, `eead59905`, `6ce74cab1`,
  `7d3a5d97b`). Tests: `task-retry.test.ts`, `execution-recovery-attempt.test.ts`,
  `github-retry-and-recovery.integration.test.ts`.
- Provider-limit retries bind to canonical runner receipts and keep their budget
  across restarts; refused-resume continuation budgets persist (`1145a7749`,
  `cf6b600f4`, `c130c7613`, `d9036f00e`). Tests:
  `native-provider-limit-cooldown.integration.test.ts`,
  `native-resume-refused-continuation.integration.test.ts`,
  `fresh-continuation-fallback.test.ts`.
- Disposition repairs reuse admission-rejected repairs, guide owners to update
  the task disposition, and duplicate bounded retries coalesce (`4c1b816a3`,
  `cb78262b6`, `13b0f0f89`). Tests: `disposition-repair-admission.test.ts`,
  `heartbeat-retry-scheduling.test.ts`.
- Stale stalled-dependency wakes are revalidated before dispatch; dependency
  wakes respect an active Board escalation (`f5cde06a7`, `b9750ca4d`). Tests:
  `heartbeat-stale-queue-invalidation.test.ts`,
  `heartbeat-issue-liveness-escalation.test.ts`.
- A hard crash or container replacement can leave a legacy run `running` with
  `process_detached` forever when its controller boot is gone and its child's
  process proof is unprovable due to a different container / PID namespace. The
  reaper now treats that child as gone and finishes the run as `process_lost`
  with `controllerReplaced`, so the restart lane requeues the task. Tests:
  `recovery-stale-issue-lock-sweep.test.ts`.

### Authorization and chat provenance
- A continued ancestor's message from another task withholds chat tools without
  failing the run's provenance (`738ede15c`; ported to upstream's SQL walk in
  PR #24). Tests: `run-origin-cross-task.test.ts`.
- Agent HTTP denials are correlated without private payloads (`1f962ca31`).
  Tests: `http-log-redaction.test.ts`, `issue-agent-mutation-ownership-routes.test.ts`.
- Personal MCP OAuth: explicit renewable consent and offline scope (`fe52a91e9`,
  `49859ee53`, `abadc90a6`). Tests: `public-mcp.test.ts`, `discovery.test.ts`.

### Tool gateway
- Test-fixture MCP tools (`mcp-remote-fixture`, `mcp-stdio-fixture`) are hidden
  from agents unless explicitly enabled with `PAPERCLIP_ENABLE_TOOL_FIXTURES=true`
  (or `NODE_ENV=test`); production agents never see them, and a disabled fixture
  resolves like any other unknown tool (`e892a8a8f4`). Tests:
  `server/src/__tests__/tool-gateway.test.ts`.

### Import, export and skills
- Re-importing a company updates routines from the earlier import instead of
  duplicating them (`66eceff1e`). Tests: `company-import-routines-update.test.ts`.
- Import replaces saved managed agent instructions through the agent-file sync
  and resolves built-in skill stubs to the instance's own copy (`f31902898`).
  Tests: `company-import-replace-instructions.test.ts`, `company-portability.test.ts`.
- Stale Paperclip skill symlinks are repaired; foreign symlinks are preserved
  (`7268a39e9`, `ae3d9e5e9`, `bffeb1455`). Tests: `adapter-utils/src/server-utils.test.ts`.

### Database
- Backups use `pg_dump` (client 18 from the PostgreSQL repository) instead of
  streaming rows through the server (`0494fb8a8`). Tests:
  `packages/db/src/backup-client-connection.test.ts`.
- Query text is written without repeated class checks (`8fd622e53`). Tests:
  `packages/db/src/fast-query-text.test.ts`.

### Images, CI and release
- Both Docker variants ship the audited `@sentry/node` optional peer; the SDK
  loads only with a backend DSN (`a81b30265`). Tests: `cloud-image-sentry.test.ts`,
  `docker-build-stamp.test.ts`, `docker-cache-export-policy.test.mjs`.
- ACPX providers stay admissible in the image (no `server/node_modules/.pnpm`)
  (`6bf52d973`). Tests: `cloud-image-sentry.test.ts`.
- Upstream-only, duplicate and paid workflows are retired to
  `.github/retired-workflows/` (`5d63fbdb3`); tests of those definitions read
  the snapshots. Matched server/runner images are qualified and published by
  `soatrix-paired-images.yml`, gated on exact-SHA qualification (`48aa7bec7`,
  `edc2993a0`, `556fc530c`). See `docs/soatrix-controlled-release.md`.
- Lockfile refresh PRs and the lockfile bot run only upstream; a fork's
  upstream merge may carry upstream's exact lockfile bytes (`41d0d770e`,
  `9da1be4b2`). Tests: `lockfile-trust.test.mjs`, `lockfile-refresh-merge.test.mjs`.

### Known divergences kept on purpose
- `headless-e2e-sdk-cli.test.ts`: the fork's split of the CLI scenario is kept;
  upstream made an equivalent split.
- `scripts/application-node-policy.mjs` omits the retired `docker.yml`,
  `docker-merge-group.yml` and `macos-runner-runtime.yml`.
- CI runs on Linux only: macOS, Windows and arm64 checks plus upstream-only
  merge-queue, benchmark, lockfile-bot and agent-image workflows are retired
  (see `.github/retired-workflows/README.md`). `runner-image.yml` builds only
  linux/amd64 on pull requests.

## Guarded test files

```text
.github/scripts/soatrix-vitest-qualification.test.mjs
.github/scripts/tests/ci-profile.test.mjs
.github/scripts/tests/ci-routing.test.mjs
.github/scripts/tests/cloud-readiness.test.mjs
.github/scripts/tests/docker-canary-promotion.test.mjs
.github/scripts/tests/docker-pid1-prewarm.test.mjs
.github/scripts/tests/lockfile-refresh-workflows.test.mjs
.github/scripts/tests/lockfile-trust.test.mjs
.github/scripts/tests/soatrix-retired-workflows.test.mjs
.github/scripts/tests/notify-pr-merge-review.test.mjs
.github/scripts/tests/post-merge-runner-routing.test.mjs
.github/scripts/tests/runner-loss-rerun.test.mjs
packages/adapter-utils/src/server-utils.test.ts
packages/db/src/backup-client-connection.test.ts
packages/db/src/fast-query-text.test.ts
packages/paperclip-runner/runner/crates/runner-core/tests/acpx_event_projection.rs
packages/paperclip-runner/runner/crates/runner-core/tests/acpx_provider_turns.rs
packages/paperclip-runner/runner/crates/runner-core/tests/codex_provider.rs
packages/paperclip-runner/runner/crates/runner-core/tests/listener_accept.rs
packages/paperclip-runner/scripts/runner-protocol-eval-workflow-security.test.mjs
packages/paperclip-runner/src/catalog/semantic-action-catalog.test.ts
packages/paperclip-runner/src/cli/acpx-runtime-sidecar.provider-turn.test.ts
packages/paperclip-runner/src/cli/acpx-sidecar-watchdog.test.ts
packages/paperclip-runner/src/drivers/acpx/acpx-runtime-adapter.claude-provider-turn.test.ts
packages/paperclip-runner/src/drivers/acpx/claude-gateway-retry.test.ts
packages/paperclip-runner/src/drivers/acpx/claude-provider-turns.test.ts
packages/paperclip-runner/src/drivers/acpx/codex-acpx-driver.test.ts
packages/paperclip-runner/src/drivers/acpx/turn-cancellation.test.ts
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts
packages/paperclip-runner/src/drivers/codex/codex-app-server-driver.recovery.test.ts
packages/paperclip-runner/src/drivers/provider-failure.test.ts
packages/paperclip-runner/src/drivers/runtime-context-materializer.test.ts
packages/paperclip-runner/src/live/runnerd-codex-transport-skills-home.test.ts
packages/paperclip-runner/src/live/runnerd-codex-transport.test.ts
packages/paperclip-runner/src/native-session-runtime.test.ts
packages/paperclip-runner/src/tools/capability-semantic-tools.test.ts
scripts/__tests__/docker-cache-export-policy.test.mjs
scripts/__tests__/eval-schedule-monitor.test.mjs
scripts/__tests__/merge-queue-checks-workflow.test.mjs
scripts/__tests__/release-verify-workflow.test.mjs
scripts/__tests__/storybook-deploy.test.mjs
scripts/ci/test-selection-pr-timings.test.mjs
scripts/ci/test-selection-timings.test.mjs
scripts/cloud-migrator-artifacts.test.mjs
scripts/cloud-readiness-runner-loss.test.mjs
scripts/docker-image-metadata.test.mjs
scripts/macos-runner-runtime-workflow.test.mjs
scripts/merge-group-image.test.mjs
scripts/preview-artifacts.test.mjs
scripts/release-lib.test.mjs
scripts/reuse-canary-image.test.mjs
scripts/service-onboard-smoke.test.mjs
server/src/__tests__/chat-channels/github-retry-and-recovery.integration.test.ts
server/src/__tests__/cloud-image-bundled-plugins.test.ts
server/src/__tests__/cloud-image-sentry.test.ts
server/src/__tests__/codex-local-execute.test.ts
server/src/__tests__/company-import-replace-instructions.test.ts
server/src/__tests__/company-import-routines-update.test.ts
server/src/__tests__/company-portability.test.ts
server/src/__tests__/container-init-reaping.test.ts
server/src/__tests__/disposition-repair-admission.test.ts
server/src/__tests__/docker-build-stamp.test.ts
server/src/__tests__/docker-runner-workflows.test.ts
server/src/__tests__/dot-runner.test.ts
server/src/__tests__/headless-e2e-sdk-cli.test.ts
server/src/__tests__/heartbeat-issue-liveness-escalation.test.ts
server/src/__tests__/heartbeat-retry-scheduling.test.ts
server/src/__tests__/heartbeat-stale-queue-invalidation.test.ts
server/src/__tests__/http-log-redaction.test.ts
server/src/__tests__/issue-agent-mutation-ownership-routes.test.ts
server/src/__tests__/legacy-continuation-authority.test.ts
server/src/__tests__/public-mcp.test.ts
server/src/__tests__/runner-image-workflow.test.ts
server/src/__tests__/runner-lockfile-guards.test.ts
server/src/modules/run-dispatch/adapters/postgres.test.ts
server/src/services/chat-channels/run-origin-cross-task.test.ts
server/src/services/execution-recovery-attempt.test.ts
server/src/services/fresh-continuation-fallback.test.ts
server/src/services/native-runtime/native-provider-failure.test.ts
server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts
server/src/services/native-runtime/native-resume-refused-continuation.integration.test.ts
server/src/services/native-runtime/native-session-executor.test.ts
server/src/services/native-runtime/paperclip-runner-tool-authority.test.ts
server/src/services/native-runtime/runner-bridge-tools.test.ts
server/src/services/native-runtime/status-arbiter.test.ts
server/src/services/public-mcp/discovery.test.ts
server/src/services/task-retry.test.ts
tests/e2e/chat-adapters-ui-providers.spec.ts
tests/runner-e2e/agent-filesystem-sandbox.test.ts
tests/runner-e2e/chat-catalog-testops-streaming.test.mjs
tests/runner-e2e/chat-completion-testops-contract.test.mjs
tests/runner-e2e/codex-ci-sandbox.test.ts
tests/runner-e2e/daytona-image.test.ts
tests/runner-e2e/legacy-claude-cli.test.ts
tests/runner-e2e/manual-private-workflow.test.ts
tests/runner-e2e/paid-runner-routing.test.mjs
tests/runner-e2e/private-trust-workflow-security.test.ts
tests/runner-e2e/product-regression-testops.test.mjs
tests/runner-e2e/reliability-testops.test.mjs
tests/runner-e2e/workflow-image-only.test.ts
tests/runner-e2e/workflow-security.test.ts
tests/runner-e2e/workflow-target.test.ts
```

## Guarded fork tests

Each line is `path :: test name` for a test that the fork added.

```text
.github/scripts/tests/soatrix-retired-workflows.test.mjs :: no retired workflow is active again
.github/scripts/tests/soatrix-retired-workflows.test.mjs :: active workflows run only on Linux x64 in this fork
.github/scripts/soatrix-vitest-qualification.test.mjs :: requires each named suite, with passing tests
.github/scripts/soatrix-vitest-qualification.test.mjs :: checks filtered tests without treating intentional exclusions as failures
.github/scripts/tests/lockfile-trust.test.mjs :: pr command admits the exact lock content of a merged upstream commit
.github/scripts/tests/lockfile-trust.test.mjs :: pr command blocks ${name}
packages/adapter-utils/src/server-utils.test.ts :: creates a symlink when the target does not exist
packages/adapter-utils/src/server-utils.test.ts :: skips a symlink that already points to the current source
packages/adapter-utils/src/server-utils.test.ts :: repoints a stale symlink to the same skill in another existing Paperclip checkout
packages/adapter-utils/src/server-utils.test.ts :: preserves an existing custom skill even when its name and skills directory match
packages/adapter-utils/src/server-utils.test.ts :: preserves a live link to a different skill in a Paperclip checkout
packages/adapter-utils/src/server-utils.test.ts :: repairs a dangling symlink
packages/adapter-utils/src/server-utils.test.ts :: skips a non-symlink target without clobbering it
packages/db/src/backup-client-connection.test.ts :: moves the decoded password from the arguments to the environment
packages/db/src/backup-client-connection.test.ts :: leaves a connection without a password unchanged
packages/db/src/fast-query-text.test.ts :: writes ${name} exactly as Drizzle does
packages/db/src/fast-query-text.test.ts :: keeps parameter types
packages/paperclip-runner/runner/crates/runner-core/tests/acpx_event_projection.rs :: local_acpx_stream_failure_preserves_unknown_provider_terminal_provenance
packages/paperclip-runner/src/cli/acpx-runtime-sidecar.provider-turn.test.ts :: holds a silent provider-started Claude turn until the host retires
packages/paperclip-runner/src/cli/acpx-sidecar-watchdog.test.ts :: native sidecar retains unsettled turn until owned cleanup (%s)
packages/paperclip-runner/src/drivers/acpx/acpx-runtime-adapter.claude-provider-turn.test.ts :: isolates gateway faults from auxiliary Claude requests
packages/paperclip-runner/src/drivers/acpx/claude-gateway-retry.test.ts :: preserves the lower custom gateway retry ceiling %s
packages/paperclip-runner/src/drivers/acpx/claude-gateway-retry.test.ts :: does not inherit an ambient cap or leak the explicit cap to unrelated provider launches
packages/paperclip-runner/src/drivers/acpx/claude-provider-turns.test.ts :: keeps background state unknown after a failed foreground prompt with %i tracked live shells
packages/paperclip-runner/src/drivers/acpx/codex-acpx-driver.test.ts :: fails a stalled provider turn only after its cancellation settles
packages/paperclip-runner/src/drivers/acpx/codex-acpx-driver.test.ts :: keeps the checkpoint when a stalled provider's termination cannot be proven
packages/paperclip-runner/src/drivers/acpx/codex-acpx-driver.test.ts :: defers the stall watchdog while a runtime input is pending
packages/paperclip-runner/src/drivers/acpx/codex-acpx-driver.test.ts :: treats steady provider streaming as activity rather than a stall
packages/paperclip-runner/src/drivers/acpx/turn-cancellation.test.ts :: coalesces concurrent and repeated Stop requests into one owned cancellation and retirement
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: does not convert out-of-range configured timeouts to a 1 ms timer
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: defers the start and stream clocks while blocked and re-arms on activity
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: does not re-arm after disposal or a late prompt acknowledgement
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: preserves the start deadline and sticky failure after late activity
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: rejects all outstanding waits with one stream stall and observes late provider rejection
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: arms exactly one stream deadline for the first provider event
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: preserves a transport failure before the stall deadline without synthesizing a stall
packages/paperclip-runner/src/drivers/acpx/turn-stall-watchdog.test.ts :: preserves an outstanding provider receipt after watchdog disposal
packages/paperclip-runner/src/drivers/provider-failure.test.ts :: retains the pinned adapter's rate-limited recovery action even with opaque provider wording
packages/paperclip-runner/src/drivers/provider-failure.test.ts :: reads the HTTP status in a typed terminal title instead of losing it behind generic ACPX prose
packages/paperclip-runner/src/drivers/provider-failure.test.ts :: does not upgrade retry warnings or override explicit quota evidence
packages/paperclip-runner/src/live/runnerd-codex-transport-skills-home.test.ts :: replaces a prior run's skills snapshot when a fresh Codex launch reuses the session state directory
packages/paperclip-runner/src/live/runnerd-codex-transport.test.ts :: reports a provider failure's closed classification while keeping its explanation private
packages/paperclip-runner/src/tools/capability-semantic-tools.test.ts :: creates a document when the caller omits baseRevisionId instead of sending null
server/src/__tests__/cloud-image-sentry.test.ts :: installs the audited SDK in a shared stage before production
server/src/__tests__/cloud-image-sentry.test.ts :: keeps the isolated store out of server/node_modules/.pnpm so ACPX providers stay admissible
server/src/__tests__/cloud-image-sentry.test.ts :: copies the isolated SDK into production and its verify stage after the app files, and lets cloud inherit it
server/src/__tests__/cloud-image-sentry.test.ts :: checks installed version and both runtime resolution modes as an unprivileged user
server/src/__tests__/codex-local-execute.test.ts :: omits providerFailure retryAt when codex reports no reset so quota hold routes to billing review
server/src/__tests__/company-import-replace-instructions.test.ts :: replaces an existing agent's instruction files on a replace import
server/src/__tests__/company-import-replace-instructions.test.ts :: resolves exported built-in skill stubs to the instance's own copy
server/src/__tests__/company-import-routines-update.test.ts :: updates the routine an earlier import created instead of adding a duplicate
server/src/__tests__/company-import-routines-update.test.ts :: adopts a routine created by an import from before routines carried an origin
server/src/__tests__/company-import-routines-update.test.ts :: leaves the existing routine alone with the skip strategy
server/src/__tests__/company-import-routines-update.test.ts :: creates a new routine when the only match is archived
server/src/__tests__/disposition-repair-admission.test.ts :: reuses an unspent cancelled repair across rejected %s checks and later admission
server/src/__tests__/disposition-repair-admission.test.ts :: does not let a stale rejected check cancel a reopened repair that was admitted
server/src/__tests__/headless-e2e-sdk-cli.test.ts :: drives pc CLI identity, passive posts, channels, labels and schemas
server/src/__tests__/headless-e2e-sdk-cli.test.ts :: drives pc CLI task listing, approval and tasks run lease wrapper end-to-end
server/src/__tests__/headless-e2e-sdk-cli.test.ts :: drives pc CLI scheduling, live wait and registered agent identity
server/src/__tests__/heartbeat-retry-scheduling.test.ts :: coalesces a duplicate max-turn continuation scheduled after the first successor took the issue lock
server/src/__tests__/heartbeat-retry-scheduling.test.ts :: still rejects a max-turn continuation when the issue lock moved to an unrelated run
server/src/__tests__/heartbeat-retry-scheduling.test.ts :: rejects a duplicate max-turn continuation after the issue execution lock is force-released, leaving the live sibling untouched
server/src/__tests__/heartbeat-retry-scheduling.test.ts :: rejects a duplicate max-turn continuation when the lock moved to an unrelated run while the live sibling remains
server/src/__tests__/heartbeat-retry-scheduling.test.ts :: rejects a non-continuation retry whose lock moved to an unrelated run even when a stale sibling exists
server/src/__tests__/heartbeat-stale-queue-invalidation.test.ts :: preserves a still-current system notification
server/src/__tests__/heartbeat-stale-queue-invalidation.test.ts :: preserves an undelivered person's comment carried on a stale notification
server/src/__tests__/http-log-redaction.test.ts :: does not attribute an anonymous 403 to request-supplied agent identity
server/src/__tests__/issue-agent-mutation-ownership-routes.test.ts :: tells the owning agent to set the task state instead of resolving its own repair
server/src/__tests__/legacy-continuation-authority.test.ts :: reuses one rejected repair action for an unchanged fingerprint across sweeps
server/src/__tests__/public-mcp.test.ts :: does not grant ongoing personal access for scope %s
server/src/__tests__/public-mcp.test.ts :: allows explicit ongoing personal consent for a refresh-capable client that omitted offline_access
server/src/__tests__/public-mcp.test.ts :: rejects ongoing personal consent for a client without refresh support
server/src/__tests__/public-mcp.test.ts :: renews explicitly consented personal access after expiry without expanding authority
server/src/__tests__/public-mcp.test.ts :: rotates with reordered scope tokens while rejecting changes to the consented set
server/src/__tests__/runner-image-workflow.test.ts :: does not schedule or automatically publish Runner images on Soatrix master
server/src/services/chat-channels/run-origin-cross-task.test.ts :: withholds chat tools from a same-task continuation whose ancestor carries a comment of another task
server/src/services/chat-channels/run-origin-cross-task.test.ts :: withholds chat tools from a same-task continuation whose ancestor links to another task's chat
server/src/services/execution-recovery-attempt.test.ts :: recovers a spent allowance from the original retry row, even with an older ledger
server/src/services/execution-recovery-attempt.test.ts :: does not lower an already recorded count
server/src/services/fresh-continuation-fallback.test.ts :: bounds repeated uncertain provider continuations across runs (saved progress: %s)
server/src/services/native-runtime/native-provider-failure.test.ts :: does not infer an unobserved Codex capacity refusal from transport loss
server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts :: keeps a settled gateway 429 recoverable when the reset offset is %s ms
server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts :: keeps an elapsed quota reset out of automatic recovery, but retains a short startup 429
server/src/services/native-runtime/native-resume-refused-continuation.integration.test.ts :: does not reopen the spent fresh-session allowance after a workspace wait (%s)
server/src/services/native-runtime/native-session-executor.test.ts :: waits for an in-flight reassignment Stop to save its acknowledgement before judging the failed turn it caused
server/src/services/native-runtime/native-session-executor.test.ts :: ends a run at once when the provider installation fails admission, without same-run retries
server/src/services/native-runtime/runner-bridge-tools.test.ts :: lets write_task_document create a document when the caller omits baseRevisionId
server/src/services/native-runtime/status-arbiter.test.ts :: respects Stop, newer ownership and workspace failure over an uncertain provider terminal
server/src/services/native-runtime/status-arbiter.test.ts :: preserves the existing automatic retry when there is no Stop
server/src/services/native-runtime/status-arbiter.test.ts :: does not discard completed work or skip workspace repair when Stop was recorded
server/src/__tests__/tool-gateway.test.ts :: hides fixture tools from agents unless explicitly enabled
```
