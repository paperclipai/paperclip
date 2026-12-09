# Port map: Clippy (Rust remake of paperclip)

**Goal:** Clippy: `paperclipai` (CLI + server + the packages they load) remade as a pure Rust app,
binary `clippy`, renamed throughout (ADR-028), behavior 1:1 (ADR-004), React UI embedded as static
assets. The Paperclip source stays only as the behavior oracle in this worktree (`~/leeroy/paperclip`, pinned `306437a2a5`).

Start a session here, then read `HANDOFF.md` if it exists. Claim a unit before porting it
(`claimed by <session> <date>`), mark it `done` with its gate and replay results.
Measured state: `rust/PORT_MAP.md` (`rust-anything map --write`). Plan: `rust/plan.md`,
`rust/plan.json`; scope filter: `rust/scope.jq`.

## Decisions
See `DECISIONS.md`: ADR-001 worktree · 002 scope · 003 UI stays React · 004 equivalence bar ·
005 drop-in · 006 adapters · 007 tokio/axum/tracing · 008 sqlx + postgresql_embedded ·
009 JS plugins as Node workers · 010 better-auth subset · 011 external SDKs · 012 targets ·
013 checkpoints · ~~014~~ · 015–027 runner, split, Node, ACP, Postgres, zod, chat, images,
HEIF, bugs, CLI output, out-of-scope bins, core crate · **028 Clippy, clean break** (supersedes 005, 014). Terms: `GLOSSARY.md`. Rules: `RULES.md`.

## Phases
| # | Phase | State |
| ---: | --- | --- |
| 1 | Grill the user (rounds 1–4 done: ADR-001..027) | done |
| 2 | Research: `research/` embedded-postgres, better-auth, plugin-protocol, agent-adapters, dependencies | done |
| 3 | Record the whole app (CLI + HTTP, scratch `--data-dir`) | done (1116 HTTP cases) |
| 4 | Front door (`rust/app`, axum, proxy to original) — replay 1112/1116 (4 open decisions) | in progress |
| 5 | Port units, wave by wave (below); first route `GET /api/companies` in Rust, see HANDOFF.md | in progress |
| 6 | Lift | open |
| 7 | Shadow on a scratch Clippy instance, switch to Clippy (ADR-028) | open |

## Open questions (round 4)
- none (Q27 → ADR-027)

## services/ split (ADR-016)
`rust/tools/split_services.py . server/src/services --runtime-only --json rust/services-split.json`
(type-only imports ignored; all subdirectories included: 2,007 files, 645,650 lines):
- before the core: 1,433 groups, 260,790 lines (leaves; ordinary units)
- **core**: 369 files, 286,932 lines, one runtime cycle; hubs `heartbeat.ts` (imports 101 in-cycle
  files), `issues.ts` (imported by 45), `heartbeat/*`, `native-runtime/*`, `recovery/*`; 78 of
  its 1,392 in-cycle edges are lazy `import()`
- after the core: 194 groups, 97,928 lines
Group list: `rust/services-split.json`.

## Out of scope (ADR-002, 003, 009)
`ui/` and every UI dir (embedded bundle) · JS plugins incl. sandbox providers, llm-wiki,
workspace-diff (Node workers) · `scripts/`, `server/scripts/`, `evals/`, `tests/`, `docker/`,
`tools/experimental/`, devtools, fixtures, demo/smoke servers · create-paperclip-plugin,
eval-kernel, demo MCP servers · `paperclip-runner/runner` (already Rust).

## Units in scope
538 units, 1008059 lines. State: open unless noted.

### Run-reads route wave (route-level ledger; the table above tracks directories)
| Route | Status | State |
| --- | --- | --- |
| `GET /api/agents/:id/runtime-state` | done (earlier) | replay green |
| `GET /api/agents/:id/task-sessions` | done (opencode-overnight 2026-12-08) | replay green (TASK_SESSIONS switch) |
| `GET /api/companies/:companyId/heartbeat-runs` | done (opencode-overnight 2026-12-08) | replay 1114/1114 green (HEARTBEAT_RUNS switch); recorded body compared and matched |
| `GET /api/issues/:issueId/live-runs` | done (opencode-overnight 2026-12-08) | replay 1114/1114 green (ISSUE_LIVE_RUNS switch); answers only the empty-`[]` + 404 envelope, live-run cases proxy |
| `GET /api/heartbeat-runs/:runId/issues` | done (opencode-overnight 2026-12-08) | replay 1114/1114 green (RUN_ISSUES switch); anti-oracle `[]` + local-implicit-board envelope only |
| `GET /api/heartbeat-runs/:runId` detail + `/events` + `/log` | done (opencode-overnight 2026-12-08 2nd session) | replay 1114/1114 green (HEARTBEAT_RUN_DETAIL/EVENTS/LOG switches); events ported fully for default+conversation views; detail/log = 400+404 envelope, existing runs proxy; plugin-panels view proxies |
| `GET /api/companies/:companyId/live-runs` | done (opencode-overnight 2026-12-08) | replay 1114/1114 green (COMPANY_LIVE_RUNS switch); empty-envelope only, distinctTasks/padding proxy |
| `GET /api/companies/:companyId/agent-commentary` + `/:id` | done (opencode-overnight 2026-12-08 2nd session) | replay 1114/1114 green (AGENT_COMMENTARY switch); board ladder ported incl. commentary:view; agent actors + invalid zod queries proxy |
| `GET /api/companies/:companyId/chats` | done (opencode 2026-12-09) | replay 1114/1114 green (COMPANY_CHATS switch); empty-list envelope, non-empty lists proxy |
| `bearer-case recording` | BLOCKED (opencode 2026-12-09) | BLOCKER (environment): port 54329 is held by the Dec-5 leftover postgres (`rust/scratch/try2`) whose DB IS the replay oracle (all 1114 recorded bodies live there); any new record/replay start port-walks 54329→54330→54331 and lands on the user's REAL `~/.paperclip` instance DB (54331) or the clippy export demo (54330) — recording bearer cases would run the original against the user's real instance and record its data. Needs the user to either bless killing the 54329 leftover (breaks existing replay until re-anchored) or provide a clean recording port/data-dir. The `clp_board_…` fixture key is already inserted into the 54329 oracle DB for when this unblocks. |
| `auth W5 bearer credentials` (agent JWTs, board keys, agent keys, run-revocation family, audit rows) | done (opencode 2026-12-09) | `clippy_core::auth::credentials`, 7 tests; callable core — no route wiring yet (no recorded case reaches credentialed envelopes) |
| `auth W4 session subset` (cookie parse + auth_sessions lookup + board actor) | done (opencode 2026-12-09) | `clippy_core::auth::session`, 7 tests; groundwork only — no route answer changes in local_trusted |
| `provider-trace reads` (run trace + download + company list) | done (opencode-overnight 2026-12-08 2nd session) | replay 1114/1114 green (PROVIDER_TRACE/DOWNLOAD/TRACES switches); 400+404 envelope + empty-`[]` metadata list with the `provider_trace.metadata_listed` receipt insert; existing traces (object store) proxy |
| `chat-endpoint reads` (detail/conversations/activity) | done (opencode-overnight 2026-12-08 2nd session) | replay 1114/1114 green (CHAT_ENDPOINT* switches); the guard's identifier 400 + missing-endpoint 404; existing endpoints proxy |
| `packages/shared wave-0 fillers` (agent-url-key, heartbeat-inbox, agent-appearance) | done (opencode-overnight 2026-12-08 2nd session) | `clippy_core::agent_shared`, 7 tests; library-only, no HTTP answer change, no replay needed |
| `GET /api/agents/:id` + config-revisions | done (opencode-overnight 2026-12-08 2nd session) | replay 1114/1114 green (AGENTS_DETAIL switch); full detail port (`clippy_core::agent_detail`): normalized row, org chain health, month spend, chainOfCommand, access state, adapter-config redaction; self-trust/restricted agent-only paths proxy. Earlier note: | needs `agentService.getById` (full public columns + enrichment), `buildAgentDetail` (lifecycle holds, orgChainHealth full chain, budget spend, config-restriction views), `resolveAgentSelfTrustPreset`, `actorCanReadConfigurationsForCompany`, `normalizeAgentPermissions`, `urlKey`/`avatarUrl`. A full unit on its own (~2-3h); the recorded case compares a real 4,559-byte body, so partial porting cannot go green. Question for the user: none — pure scope. |


### @paperclipai/adapter-claude-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/claude-local/src/index.ts` | ready | 89 | open |
| 1 | `packages/adapters/claude-local/src/server/` | caution | 5813 | open |
| 2 | `packages/adapters/claude-local/src/cli/` | ready | 244 | open |

### @paperclipai/adapter-codex-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/codex-local/src/index.ts` | ready | 237 | open |
| 1 | `packages/adapters/codex-local/src/server/` | caution | 6562 | open |
| 2 | `packages/adapters/codex-local/src/cli/` | ready | 313 | open |

### @paperclipai/adapter-cursor-cloud

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/cursor-cloud/src/index.ts` | ready | 29 | open |
| 0 | `packages/adapters/cursor-cloud/src/server/` | caution | 828 | open |
| 1 | `packages/adapters/cursor-cloud/src/cli/` | caution | 42 | open |

### @paperclipai/adapter-cursor-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/cursor-local/src/index.ts` | ready | 88 | open |
| 0 | `packages/adapters/cursor-local/src/shared/` | ready | 23 | open |
| 1 | `packages/adapters/cursor-local/src/cli/` | ready | 277 | open |
| 1 | `packages/adapters/cursor-local/src/server/` | caution | 1676 | open |

### @paperclipai/adapter-gemini-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/gemini-local/src/cli/` | ready | 207 | open |
| 0 | `packages/adapters/gemini-local/src/index.ts` | ready | 62 | open |
| 1 | `packages/adapters/gemini-local/src/server/` | caution | 2004 | open |

### @paperclipai/adapter-grok-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/grok-local/src/cli/` | ready | 51 | open |
| 0 | `packages/adapters/grok-local/src/index.ts` | ready | 47 | open |
| 0 | `packages/adapters/grok-local/src/shared/` | ready | 38 | open |
| 1 | `packages/adapters/grok-local/src/server/` | caution | 1975 | open |

### @paperclipai/adapter-hermes-gateway

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/hermes-gateway/src/cli/` | ready | 1 | open |
| 0 | `packages/adapters/hermes-gateway/src/index.ts` | ready | 7 | open |
| 0 | `packages/adapters/hermes-gateway/src/server/` | ready | 9 | open |
| 0 | `packages/adapters/hermes-gateway/ui-parser.cjs` | ready | 1 | open |

### @paperclipai/adapter-kimi-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/kimi-local/src/cli/` | ready | 83 | open |
| 0 | `packages/adapters/kimi-local/src/index.ts` | ready | 59 | open |
| 1 | `packages/adapters/kimi-local/src/server/` | caution | 1697 | open |

### @paperclipai/adapter-openclaw-gateway

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/openclaw-gateway/src/cli/` | ready | 19 | open |
| 0 | `packages/adapters/openclaw-gateway/src/index.ts` | ready | 42 | open |
| 0 | `packages/adapters/openclaw-gateway/src/server/` | caution | 1645 | open |
| 0 | `packages/adapters/openclaw-gateway/src/shared/` | ready | 14 | open |

### @paperclipai/adapter-opencode-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/opencode-local/src/cli/` | ready | 104 | open |
| 0 | `packages/adapters/opencode-local/src/index.ts` | ready | 88 | open |
| 1 | `packages/adapters/opencode-local/src/server/` | caution | 2089 | open |

### @paperclipai/adapter-pi-local

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/pi-local/src/cli/` | ready | 93 | open |
| 0 | `packages/adapters/pi-local/src/index.ts` | ready | 47 | open |
| 1 | `packages/adapters/pi-local/src/server/` | caution | 1961 | open |

### @paperclipai/adapter-utils

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapter-utils/src/agent-observability.ts` | ready | 91 | open |
| 0 | `packages/adapter-utils/src/billing.ts` | ready | 33 | open |
| 0 | `packages/adapter-utils/src/chat-file-delivery.ts` | ready | 55 | open |
| 0 | `packages/adapter-utils/src/connection-failure.ts` | ready | 49 | open |
| 0 | `packages/adapter-utils/src/duplex-frame-codec.ts` | ready | 119 | open |
| 0 | `packages/adapter-utils/src/duplex-observability.ts` | caution | 214 | open |
| 0 | `packages/adapter-utils/src/env-bindings.ts` | ready | 68 | open |
| 0 | `packages/adapter-utils/src/exclude-patterns.ts` | ready | 28 | open |
| 0 | `packages/adapter-utils/src/execution-phase.ts` | caution | 23 | open |
| 0 | `packages/adapter-utils/src/github-launcher.ts` | ready | 280 | open |
| 0 | `packages/adapter-utils/src/local-process-sandbox.ts` | caution | 474 | open |
| 0 | `packages/adapter-utils/src/login-capability.ts` | caution | 73 | open |
| 0 | `packages/adapter-utils/src/login-pty-transport.ts` | caution | 57 | open |
| 0 | `packages/adapter-utils/src/login-runner-lifecycle.ts` | caution | 53 | open |
| 0 | `packages/adapter-utils/src/managed-ai-runtime-env.ts` | ready | 45 | open |
| 0 | `packages/adapter-utils/src/model-facing-history.ts` | ready | 49 | open |
| 0 | `packages/adapter-utils/src/openrouter-attribution.ts` | ready | 1 | open |
| 0 | `packages/adapter-utils/src/paperclip-runner-permissions.ts` | ready | 249 | open |
| 0 | `packages/adapter-utils/src/provider-stopped-boundary.ts` | caution | 17 | open |
| 0 | `packages/adapter-utils/src/remote-execution-env.ts` | ready | 57 | open |
| 0 | `packages/adapter-utils/src/remote-pid-lock.ts` | ready | 34 | open |
| 0 | `packages/adapter-utils/src/runtime-progress.ts` | caution | 122 | open |
| 0 | `packages/adapter-utils/src/sandbox-callback-bridge-body.ts` | ready | 32 | open |
| 0 | `packages/adapter-utils/src/sandbox-install-command.ts` | ready | 38 | open |
| 0 | `packages/adapter-utils/src/sandbox-shell.ts` | ready | 6 | open |
| 0 | `packages/adapter-utils/src/session-compaction.ts` | ready | 179 | open |
| 0 | `packages/adapter-utils/src/sigv4-presigned-url.ts` | ready | 116 | open |
| 0 | `packages/adapter-utils/src/sync-operation-schedule.ts` | caution | 40 | open |
| 0 | `packages/adapter-utils/src/test-support/` | ready | 83 | open |
| 0 | `packages/adapter-utils/src/workspace-manifest.ts` | ready | 195 | open |
| 1 | `packages/adapter-utils/src/bridge-transport-contract.ts` | ready | 20 | open |
| 1 | `packages/adapter-utils/src/codex-observability-home.ts` | ready | 49 | open |
| 1 | `packages/adapter-utils/src/codex-observability-profile.ts` | ready | 43 | open |
| 1 | `packages/adapter-utils/src/codex-shell-environment.ts` | ready | 28 | open |
| 1 | `packages/adapter-utils/src/command-redaction.ts` | ready | 259 | open |
| 1 | `packages/adapter-utils/src/workspace-git-stream.ts` | caution | 87 | open |
| 1 | `packages/adapter-utils/src/workspace-restore-diagnostics.ts` | caution | 251 | open |
| 2 | `packages/adapter-utils/src/git-workspace-sync.ts` | caution | 890 | open |
| 3 | `packages/adapter-utils/src/acpx-engine/` | caution | 6673 | open |
| 3 | `packages/adapter-utils/src/command-managed-runtime.ts` | caution | 521 | open |
| 3 | `packages/adapter-utils/src/execution-target.ts` | caution | 3446 | open |
| 3 | `packages/adapter-utils/src/http2-bridge-server.ts` | caution | 729 | open |
| 3 | `packages/adapter-utils/src/remote-managed-runtime.ts` | ready | 281 | open |
| 3 | `packages/adapter-utils/src/remote-text-file-sync.ts` | caution | 130 | open |
| 3 | `packages/adapter-utils/src/runner-connectivity.ts` | ready | 170 | open |
| 3 | `packages/adapter-utils/src/sandbox-callback-bridge.ts` | caution | 2006 | open |
| 3 | `packages/adapter-utils/src/sandbox-managed-runtime.ts` | caution | 1708 | open |
| 3 | `packages/adapter-utils/src/sandbox-run-log-stream.ts` | caution | 226 | open |
| 3 | `packages/adapter-utils/src/server-utils.ts` | caution | 4680 | open |
| 3 | `packages/adapter-utils/src/ssh.ts` | caution | 1995 | open |
| 3 | `packages/adapter-utils/src/startup-reuse.ts` | caution | 94 | open |
| 3 | `packages/adapter-utils/src/types.ts` | ready | 561 | open |
| 3 | `packages/adapter-utils/src/workspace-checkpoint.ts` | ready | 191 | open |
| 3 | `packages/adapter-utils/src/workspace-restore-merge.ts` | caution | 656 | open |
| 3 | `packages/adapter-utils/src/workspace-restore-teardown.ts` | caution | 30 | open |
| 3 | `packages/adapter-utils/src/workspace-seed-cache.ts` | caution | 281 | open |
| 3 | `packages/adapter-utils/src/workspace-snapshot-thread.ts` | ready | 74 | open |
| 4 | `packages/adapter-utils/src/api-billing-type.ts` | ready | 16 | open |
| 4 | `packages/adapter-utils/src/directory-merge-lock-diagnostics.ts` | caution | 49 | open |
| 4 | `packages/adapter-utils/src/log-redaction.ts` | ready | 88 | open |
| 4 | `packages/adapter-utils/src/skill-library-manifest.ts` | ready | 32 | open |
| 4 | `packages/adapter-utils/src/ssh-conversation-state.ts` | caution | 46 | open |
| 4 | `packages/adapter-utils/src/usage-checkpoint.ts` | caution | 110 | open |
| 4 | `packages/adapter-utils/src/workspace-restore-result.ts` | caution | 67 | open |
| 4 | `packages/adapter-utils/src/workspace-snapshot-thread-worker.ts` | ready | 26 | open |
| 5 | `packages/adapter-utils/src/index.ts` | ready | 163 | open |

### @paperclipai/db

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/db/src/backup-lib.ts` | caution | 995 | open |
| 0 | `packages/db/src/check-migration-numbering.ts` | ready | 75 | open |
| 0 | `packages/db/src/embedded-postgres-error.ts` | ready | 83 | open |
| 0 | `packages/db/src/embedded-postgres-lifecycle.ts` | caution | 41 | open |
| 0 | `packages/db/src/embedded-postgres-native.ts` | ready | 72 | open |
| 0 | `packages/db/src/migration-compatibility.ts` | caution | 565 | open |
| 0 | `packages/db/src/migration-safety-baseline.ts` | ready | 156 | open |
| 0 | `packages/db/src/prepared-queries.ts` | ready | 173 | open |
| 0 | `packages/db/src/response-capture.ts` | caution | 354 | open |
| 0 | `packages/db/src/run-event-payload.ts` | ready | 49 | open |
| 0 | `packages/db/src/runtime-config.ts` | caution | 202 | open |
| 0 | `packages/db/src/statement-count.ts` | ready | 10 | open |
| 0 | `packages/db/src/table-size-estimates.ts` | ready | 164 | open |
| 0 | `packages/db/src/test-postgres-owner.ts` | caution | 178 | open |
| 0 | `packages/db/src/test-process-tree.ts` | caution | 71 | open |
| 0 | `packages/db/src/work-signal-debug.ts` | ready | 122 | open |
| 1 | `packages/db/src/backup.ts` | ready | 84 | open |
| 1 | `packages/db/src/check-migration-safety.ts` | caution | 904 | open |
| 1 | `packages/db/src/lazy-transaction-queries.ts` | caution | 54 | open |
| 1 | `packages/db/src/schema/` | caution | 12946 | open |
| 1 | `packages/db/src/work-signals.ts` | ready | 230 | open |
| 2 | `packages/db/src/client.ts` | caution | 1399 | open |
| 3 | `packages/db/src/migration-runtime.ts` | caution | 178 | open |
| 3 | `packages/db/src/test-postgres-admin.ts` | ready | 62 | open |
| 4 | `packages/db/src/migrate.ts` | ready | 23 | open |
| 4 | `packages/db/src/migration-status.ts` | ready | 52 | open |
| 4 | `packages/db/src/test-embedded-postgres.ts` | caution | 535 | open |
| 5 | `packages/db/src/index.ts` | ready | 71 | open |
| 5 | `packages/db/src/test-postgres-command.ts` | ready | 51 | open |

### @paperclipai/hermes-paperclip-adapter

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/adapters/hermes/gateway-ui-parser.cjs` | ready | 66 | open |
| 0 | `packages/adapters/hermes/skills/paperclip-task-bridge/` | ready | 321 | open |
| 0 | `packages/adapters/hermes/src/cli/` | ready | 35 | open |
| 0 | `packages/adapters/hermes/src/gateway/cli/` | ready | 14 | open |
| 0 | `packages/adapters/hermes/src/gateway/shared/` | ready | 6 | open |
| 0 | `packages/adapters/hermes/src/gateway/ui/` | caution | 66 | open |
| 0 | `packages/adapters/hermes/src/shared/` | ready | 46 | open |
| 0 | `packages/adapters/hermes/ui-parser.cjs` | ready | 170 | open |
| 1 | `packages/adapters/hermes/src/gateway/server/` | caution | 1447 | open |
| 1 | `packages/adapters/hermes/src/server/` | caution | 1277 | open |
| 2 | `packages/adapters/hermes/src/gateway/` | caution | 62 | open |
| 3 | `packages/adapters/hermes/src/index.ts` | caution | 132 | open |

### @paperclipai/paperclip-runner

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/paperclip-runner/src/crash-point.ts` | caution | 56 | open |
| 0 | `packages/paperclip-runner/src/drivers/claude-managed/` | caution | 69 | open |
| 0 | `packages/paperclip-runner/src/executable-digest-cache.ts` | ready | 66 | open |
| 0 | `packages/paperclip-runner/src/generated/` | ready | 41 | open |
| 0 | `packages/paperclip-runner/src/github-credential-environment.ts` | caution | 70 | open |
| 0 | `packages/paperclip-runner/src/governance-events.ts` | ready | 307 | open |
| 0 | `packages/paperclip-runner/src/protocol/generated/` | caution | 7172 | open |
| 0 | `packages/paperclip-runner/src/providers/grok/` | ready | 57 | open |
| 0 | `packages/paperclip-runner/src/steering-delivery.ts` | caution | 38 | open |
| 0 | `packages/paperclip-runner/src/tool-file-changes.ts` | ready | 203 | open |
| 0 | `packages/paperclip-runner/test-support/` | ready | 92 | open |
| 1 | `packages/paperclip-runner/src/protocol-actions/` | caution | 10664 | open |
| 2 | `packages/paperclip-runner/src/catalog/` | caution | 1709 | open |
| 2 | `packages/paperclip-runner/src/claude-subagent-lineage.ts` | ready | 129 | open |
| 2 | `packages/paperclip-runner/src/configured-environment.ts` | caution | 94 | open |
| 2 | `packages/paperclip-runner/src/contracts/` | caution | 3989 | open |
| 2 | `packages/paperclip-runner/src/control-plane/` | caution | 5360 | open |
| 2 | `packages/paperclip-runner/src/drivers/` | caution | 2770 | open |
| 2 | `packages/paperclip-runner/src/drivers/acpx/` | caution | 24123 | open |
| 2 | `packages/paperclip-runner/src/drivers/codex/` | caution | 7887 | open |
| 2 | `packages/paperclip-runner/src/drivers/opencode/` | caution | 6023 | open |
| 2 | `packages/paperclip-runner/src/live/` | caution | 15539 | open |
| 2 | `packages/paperclip-runner/src/protocol/` | caution | 1430 | open |
| 2 | `packages/paperclip-runner/src/provider-events.ts` | caution | 1684 | open |
| 2 | `packages/paperclip-runner/src/reducer/` | caution | 416 | open |
| 2 | `packages/paperclip-runner/src/scenarios/` | caution | 3121 | open |
| 2 | `packages/paperclip-runner/src/semantic-tools/` | caution | 3104 | open |
| 2 | `packages/paperclip-runner/src/test-support/` | caution | 425 | open |
| 2 | `packages/paperclip-runner/src/tools/` | caution | 2116 | open |
| 3 | `packages/paperclip-runner/src/compatibility.ts` | caution | 135 | open |
| 3 | `packages/paperclip-runner/src/conformance/` | caution | 1599 | open |
| 3 | `packages/paperclip-runner/src/drivers/cursor-cloud/` | caution | 1760 | open |
| 3 | `packages/paperclip-runner/src/issue-thread/` | caution | 3131 | open |
| 3 | `packages/paperclip-runner/src/native-provider-turn-wait.ts` | ready | 120 | open |
| 3 | `packages/paperclip-runner/src/tracer/` | ready | 150 | open |
| 4 | `packages/paperclip-runner/src/backends/` | caution | 1576 | open |
| 4 | `packages/paperclip-runner/src/drivers/dot/` | ready | 224 | open |
| 4 | `packages/paperclip-runner/src/drivers/external/` | caution | 365 | open |
| 4 | `packages/paperclip-runner/src/drivers/muse/` | ready | 11 | open |
| 4 | `packages/paperclip-runner/src/eval/` | caution | 4378 | open |
| 4 | `packages/paperclip-runner/src/evals/` | caution | 1093 | open |
| 4 | `packages/paperclip-runner/src/standalone/` | caution | 179 | open |
| 5 | `packages/paperclip-runner/src/cli/` | caution | 5796 | open |
| 5 | `packages/paperclip-runner/src/native-session-runtime.ts` | caution | 3405 | open |
| 6 | `packages/paperclip-runner/src/index.ts` | ready | 155 | open |
| 7 | `packages/paperclip-runner/src/testing.ts` | ready | 16 | open |

### @paperclipai/plugin-sdk

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/plugins/sdk/src/bundlers.ts` | ready | 136 | open |
| 0 | `packages/plugins/sdk/src/dev-server.ts` | ready | 179 | open |
| 0 | `packages/plugins/sdk/src/environment-creation-cleanup.ts` | caution | 102 | open |
| 0 | `packages/plugins/sdk/src/environment-resume-error.ts` | ready | 54 | open |
| 0 | `packages/plugins/sdk/src/environment-runner-ingress-error.ts` | caution | 35 | open |
| 0 | `packages/plugins/sdk/src/environment-stop-error.ts` | caution | 41 | open |
| 0 | `packages/plugins/sdk/src/environment-sync-error.ts` | ready | 114 | open |
| 0 | `packages/plugins/sdk/src/environment-task-error.ts` | ready | 64 | open |
| 0 | `packages/plugins/sdk/src/idle-drain.ts` | caution | 59 | open |
| 0 | `packages/plugins/sdk/src/workspace-operation-error.ts` | caution | 48 | open |
| 0 | `packages/plugins/sdk/src/workspace-provider.ts` | ready | 192 | open |
| 1 | `packages/plugins/sdk/src/define-plugin.ts` | caution | 206 | open |
| 1 | `packages/plugins/sdk/src/dev-cli.ts` | ready | 39 | open |
| 1 | `packages/plugins/sdk/src/environment-acquire-error.ts` | ready | 43 | open |
| 1 | `packages/plugins/sdk/src/environment-tasks.ts` | ready | 298 | open |
| 1 | `packages/plugins/sdk/src/protocol.ts` | caution | 1773 | open |
| 1 | `packages/plugins/sdk/src/types.ts` | ready | 1145 | open |
| 2 | `packages/plugins/sdk/src/host-client-factory.ts` | caution | 818 | open |
| 2 | `packages/plugins/sdk/src/invocation-tracer.ts` | caution | 48 | open |
| 2 | `packages/plugins/sdk/src/testing.ts` | caution | 2796 | open |
| 3 | `packages/plugins/sdk/src/worker-rpc-host.ts` | caution | 2051 | open |
| 4 | `packages/plugins/sdk/src/index.ts` | ready | 403 | open |

### @paperclipai/server

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `server/src/attachment-types.ts` | ready | 128 | open |
| 0 | `server/src/build-commit.ts` | ready | 38 | open |
| 0 | `server/src/build-version.ts` | ready | 32 | open |
| 0 | `server/src/chat-webhook-public-url.ts` | ready | 22 | open |
| 0 | `server/src/database-retry.ts` | ready | 29 | open |
| 0 | `server/src/db-errors.ts` | ready | 32 | open |
| 0 | `server/src/dev-server-status.ts` | ready | 307 | open |
| 0 | `server/src/dev-watch-ignore.ts` | caution | 37 | open |
| 0 | `server/src/embedded-postgres-owner.ts` | ready | 9 | open |
| 0 | `server/src/embedded-postgres-supervisor.ts` | caution | 84 | open |
| 0 | `server/src/env-file-policy.ts` | caution | 10 | open |
| 0 | `server/src/errors.ts` | ready | 36 | open |
| 0 | `server/src/event-loop-stall-monitor.ts` | ready | 246 | open |
| 0 | `server/src/first-admin-claim.ts` | caution | 48 | open |
| 0 | `server/src/google-workspace-rest-tools/` | caution | 1015 | open |
| 0 | `server/src/google-workspace-rest-tools/calendar/` | caution | 1833 | open |
| 0 | `server/src/google-workspace-rest-tools/docs/` | ready | 789 | open |
| 0 | `server/src/google-workspace-rest-tools/drive/` | caution | 1219 | open |
| 0 | `server/src/google-workspace-rest-tools/gmail/` | caution | 1371 | open |
| 0 | `server/src/google-workspace-rest-tools/sheets/` | caution | 800 | open |
| 0 | `server/src/google-workspace-rest-tools/slides/` | ready | 519 | open |
| 0 | `server/src/home-paths.ts` | ready | 74 | open |
| 0 | `server/src/log-redaction.ts` | ready | 120 | open |
| 0 | `server/src/modules/active-run-watchdog/domain/` | ready | 62 | open |
| 0 | `server/src/modules/agent-lifecycle/domain/` | ready | 59 | open |
| 0 | `server/src/modules/execution-admission/domain/` | ready | 77 | open |
| 0 | `server/src/peer-version-check.ts` | ready | 70 | open |
| 0 | `server/src/redaction.ts` | caution | 993 | open |
| 0 | `server/src/runtime-api.ts` | ready | 202 | open |
| 0 | `server/src/sentry-dsn.ts` | caution | 17 | open |
| 0 | `server/src/sentry-dynamic-import-provenance.ts` | ready | 54 | open |
| 0 | `server/src/sentry-run-failure-policy.ts` | caution | 5 | open |
| 0 | `server/src/services/connectors/braintrust/` | caution | 35 | open |
| 0 | `server/src/services/connectors/browser-use-cloud/` | ready | 27 | open |
| 0 | `server/src/services/connectors/enterpret/` | caution | 6 | open |
| 0 | `server/src/services/connectors/slack/evals/` | ready | 39 | open |
| 0 | `server/src/services/runtime-exposure/` | caution | 995 | open |
| 0 | `server/src/services/tool-access/applications/` | caution | 22 | open |
| 0 | `server/src/shutdown.ts` | caution | 301 | open |
| 0 | `server/src/startup-recovery-state.ts` | ready | 25 | open |
| 0 | `server/src/startup-recovery-timing.ts` | caution | 21 | open |
| 0 | `server/src/startup-refusals.ts` | ready | 31 | open |
| 0 | `server/src/static-ui-cache.ts` | ready | 5 | open |
| 0 | `server/src/telemetry-company-scope.ts` | ready | 47 | open |
| 0 | `server/src/tracing-instance-host.ts` | caution | 5 | open |
| 0 | `server/src/types/` | ready | 6 | open |
| 0 | `server/src/ui-branding.ts` | caution | 196 | open |
| 0 | `server/src/url-utils.ts` | ready | 30 | open |
| 0 | `server/src/vendor/paperclip-runner/` | blocked | 307 | open |
| 0 | `server/src/vendor/paperclip-runner/live/` | blocked | 19 | open |
| 0 | `server/src/vite-html-renderer.ts` | caution | 54 | open |
| 0 | `server/src/worktree-seed-manifest.ts` | ready | 45 | open |
| 1 | `server/src/agent-auth-jwt.ts` | ready | 176 | open |
| 1 | `server/src/agent-run-cancellation.ts` | ready | 42 | open |
| 1 | `server/src/dev-runner-worktree.ts` | ready | 130 | open |
| 1 | `server/src/instrumentation.ts` | caution | 345 | open |
| 1 | `server/src/modules/active-run-watchdog/application/` | caution | 546 | open |
| 1 | `server/src/modules/execution-admission/application/` | caution | 35 | open |
| 1 | `server/src/run-task-ownership.ts` | caution | 23 | open |
| 1 | `server/src/runtime-tools-token.ts` | ready | 88 | open |
| 1 | `server/src/secrets/` | caution | 1875 | open |
| 1 | `server/src/server-info.ts` | ready | 194 | open |
| 1 | `server/src/static-index-html.ts` | ready | 6 | open |
| 1 | `server/src/version.ts` | ready | 186 | open |
| 2 | `server/src/adapters/` | blocked | 1952 | open |
| 2 | `server/src/adapters/http/` | caution | 250 | open |
| 2 | `server/src/adapters/process/` | caution | 222 | open |
| 2 | `server/src/auth/` | caution | 873 | done W1–W3 (opencode 2026-12-08): `clippy_core::auth` (actor/boundary/authz/bearer), 51 core tests; W4–W7 open |
| 2 | `server/src/board-claim.ts` | ready | 146 | open |
| 2 | `server/src/browser-tracing-config.ts` | caution | 81 | open |
| 2 | `server/src/config-file.ts` | caution | 66 | open |
| 2 | `server/src/config.ts` | caution | 431 | open |
| 2 | `server/src/http/` | caution | 28 | open |
| 2 | `server/src/lib/` | caution | 1209 | open |
| 2 | `server/src/managed-cloud-prerequisites.ts` | caution | 67 | open |
| 2 | `server/src/middleware/` | caution | 3619 | boundary + actorMiddleware slice done (opencode 2026-12-08, `clippy_core::boundary` + `auth`); rest open |
| 2 | `server/src/modules/active-run-watchdog/` | caution | 56 | open |
| 2 | `server/src/modules/active-run-watchdog/adapters/` | caution | 658 | open |
| 2 | `server/src/modules/agent-lifecycle/` | caution | 221 | open |
| 2 | `server/src/modules/agent-lifecycle/adapters/` | caution | 762 | open |
| 2 | `server/src/modules/agent-lifecycle/application/` | ready | 219 | open |
| 2 | `server/src/modules/execution-admission/` | caution | 10 | open |
| 2 | `server/src/modules/execution-admission/adapters/` | caution | 151 | open |
| 2 | `server/src/modules/external-agents/` | caution | 2143 | open |
| 2 | `server/src/modules/run-dispatch/` | caution | 85 | open |
| 2 | `server/src/modules/run-dispatch/adapters/` | caution | 1619 | open |
| 2 | `server/src/modules/run-dispatch/application/` | caution | 178 | open |
| 2 | `server/src/modules/run-dispatch/domain/` | ready | 759 | open |
| 2 | `server/src/modules/wake-queue/` | caution | 147 | open |
| 2 | `server/src/modules/wake-queue/adapters/` | caution | 2475 | open |
| 2 | `server/src/modules/wake-queue/application/` | caution | 2267 | open |
| 2 | `server/src/modules/wake-queue/domain/` | ready | 458 | open |
| 2 | `server/src/paths.ts` | ready | 29 | open |
| 2 | `server/src/realtime/` | caution | 2363 | open |
| 2 | `server/src/routes/` | caution | 83894 | open |
| 2 | `server/src/sentry-links.ts` | caution | 90 | open |
| 2 | `server/src/sentry.ts` | caution | 387 | open |
| 2 | `server/src/services/` | blocked | 346813 | open |
| 2 | `server/src/services/chat-channels/` | caution | 11223 | open |
| 2 | `server/src/services/chat-channels/discord/` | caution | 2119 | open |
| 2 | `server/src/services/chat-channels/github/` | caution | 6007 | open |
| 2 | `server/src/services/chat-channels/imessage-photon/` | caution | 1497 | open |
| 2 | `server/src/services/chat-channels/inbound/` | caution | 4659 | open |
| 2 | `server/src/services/chat-channels/interactions/` | caution | 3180 | open |
| 2 | `server/src/services/chat-channels/microsoft-teams/` | caution | 2110 | open |
| 2 | `server/src/services/chat-channels/publications/` | caution | 3950 | open |
| 2 | `server/src/services/chat-channels/runtime/` | caution | 619 | open |
| 2 | `server/src/services/chat-channels/slack/` | caution | 8575 | open |
| 2 | `server/src/services/chat-channels/speko/` | ready | 85 | open |
| 2 | `server/src/services/chat-channels/telegram/` | caution | 2410 | open |
| 2 | `server/src/services/connectors/` | caution | 3658 | open |
| 2 | `server/src/services/connectors/aws/` | ready | 525 | open |
| 2 | `server/src/services/connectors/onepassword/` | ready | 167 | open |
| 2 | `server/src/services/connectors/slack/` | ready | 191 | open |
| 2 | `server/src/services/connectors/slack/setup/` | caution | 1030 | open |
| 2 | `server/src/services/connectors/supabase/` | ready | 218 | open |
| 2 | `server/src/services/connectors/tailscale/` | caution | 635 | open |
| 2 | `server/src/services/connectors/unikraft/` | ready | 88 | open |
| 2 | `server/src/services/connectors/vercel/` | ready | 276 | open |
| 2 | `server/src/services/grok-bot/` | ready | 483 | open |
| 2 | `server/src/services/heartbeat/` | caution | 38527 | open |
| 2 | `server/src/services/native-runtime/` | blocked | 85587 | open |
| 2 | `server/src/services/native-runtime/providers/` | ready | 40 | open |
| 2 | `server/src/services/photon/` | caution | 2010 | open |
| 2 | `server/src/services/posthog-direct/` | caution | 993 | open |
| 2 | `server/src/services/public-mcp/` | caution | 3794 | open |
| 2 | `server/src/services/recovery/` | caution | 14639 | open |
| 2 | `server/src/services/tool-access/` | caution | 2656 | open |
| 2 | `server/src/services/tool-access/activity/` | caution | 659 | open |
| 2 | `server/src/services/tool-access/catalog/` | caution | 3273 | open |
| 2 | `server/src/services/tool-access/connections/` | caution | 4685 | open |
| 2 | `server/src/services/tool-access/oauth/` | caution | 7553 | open |
| 2 | `server/src/services/tool-access/profiles/` | caution | 1557 | open |
| 2 | `server/src/services/tool-access/runtime/` | caution | 595 | open |
| 2 | `server/src/services/tool-access/token-broker/` | caution | 1671 | open |
| 2 | `server/src/services/voice/` | caution | 3075 | open |
| 2 | `server/src/storage/` | caution | 1666 | open |
| 2 | `server/src/telemetry.ts` | ready | 204 | open |
| 2 | `server/src/worktree-config.ts` | ready | 534 | open |
| 3 | `server/src/dev-native-runner-status.ts` | ready | 69 | open |
| 3 | `server/src/maintenance/` | caution | 637 | open |
| 3 | `server/src/qualify-cloud-configuration.ts` | caution | 45 | open |
| 3 | `server/src/qualify-sandbox-runtime.ts` | ready | 70 | open |
| 3 | `server/src/retained-ui-assets.ts` | ready | 127 | open |
| 3 | `server/src/startup-banner.ts` | caution | 157 | open |
| 3 | `server/src/startup-timeline.ts` | caution | 74 | open |
| 4 | `server/src/app.ts` | blocked | 1359 | open |
| 5 | `server/src/index.ts` | blocked | 2187 | open |

### @paperclipai/shared

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/shared/src/account-handle.ts` | ready | 11 | open |
| 0 | `packages/shared/src/adapter-auth-check-code.ts` | ready | 1 | open |
| 0 | `packages/shared/src/adapter-login.ts` | ready | 22 | open |
| 0 | `packages/shared/src/agent-appearance.ts` | ready | 50 | open |
| 0 | `packages/shared/src/agent-avatar-upload.ts` | ready | 8 | open |
| 0 | `packages/shared/src/agent-interaction-permissions.ts` | caution | 35 | open |
| 0 | `packages/shared/src/agent-observability.ts` | ready | 99 | open |
| 0 | `packages/shared/src/agent-runner.ts` | ready | 61 | open |
| 0 | `packages/shared/src/agent-setup-progress.ts` | ready | 69 | open |
| 0 | `packages/shared/src/agent-url-key.ts` | ready | 19 | open |
| 0 | `packages/shared/src/aggregator-app-catalog.ts` | ready | 80 | open |
| 0 | `packages/shared/src/ai-provider-routing.ts` | ready | 159 | open |
| 0 | `packages/shared/src/analytics-consent.ts` | ready | 76 | open |
| 0 | `packages/shared/src/announcements.ts` | ready | 62 | open |
| 0 | `packages/shared/src/antigravity-models.generated.ts` | ready | 205 | open |
| 0 | `packages/shared/src/api.ts` | ready | 68 | open |
| 0 | `packages/shared/src/asana-connectors.ts` | caution | 8 | open |
| 0 | `packages/shared/src/browser-use.ts` | ready | 169 | open |
| 0 | `packages/shared/src/company-import-transfer.ts` | ready | 71 | open |
| 0 | `packages/shared/src/composio-app-setup.ts` | ready | 53 | open |
| 0 | `packages/shared/src/connection-intent-guidance.ts` | ready | 18 | open |
| 0 | `packages/shared/src/connection-search.ts` | ready | 67 | open |
| 0 | `packages/shared/src/constants.ts` | ready | 1497 | open |
| 0 | `packages/shared/src/crash-point-registry.ts` | caution | 166 | open |
| 0 | `packages/shared/src/customer-success.ts` | ready | 379 | open |
| 0 | `packages/shared/src/env-file.ts` | ready | 143 | open |
| 0 | `packages/shared/src/environment-custom-images.ts` | ready | 103 | open |
| 0 | `packages/shared/src/external-agent-guidance.ts` | ready | 3 | open |
| 0 | `packages/shared/src/frontmatter.ts` | caution | 552 | open |
| 0 | `packages/shared/src/github-connectors.ts` | caution | 18 | open |
| 0 | `packages/shared/src/github-skill-repository.ts` | ready | 25 | open |
| 0 | `packages/shared/src/google-workspace-connectors.ts` | ready | 232 | open |
| 0 | `packages/shared/src/heartbeat-inbox.ts` | ready | 15 | open |
| 0 | `packages/shared/src/home-paths.ts` | ready | 77 | open |
| 0 | `packages/shared/src/humanize-connection.ts` | ready | 54 | open |
| 0 | `packages/shared/src/issue-activity-identity.ts` | ready | 20 | open |
| 0 | `packages/shared/src/issue-context-usage.ts` | ready | 22 | open |
| 0 | `packages/shared/src/issue-references.ts` | ready | 155 | open |
| 0 | `packages/shared/src/leading-user-command.ts` | ready | 31 | open |
| 0 | `packages/shared/src/link-preview.ts` | ready | 36 | open |
| 0 | `packages/shared/src/mcp-apps.ts` | ready | 278 | open |
| 0 | `packages/shared/src/mcp-config-help-prompt.ts` | ready | 29 | open |
| 0 | `packages/shared/src/mcp-remote-headers.ts` | ready | 88 | open |
| 0 | `packages/shared/src/mcp-skills.ts` | ready | 124 | open |
| 0 | `packages/shared/src/memory-connectors.ts` | caution | 5 | open |
| 0 | `packages/shared/src/money.ts` | ready | 46 | open |
| 0 | `packages/shared/src/node-version.ts` | ready | 44 | open |
| 0 | `packages/shared/src/oauth-endpoint-url.ts` | ready | 102 | open |
| 0 | `packages/shared/src/onboarding-telemetry.ts` | ready | 358 | open |
| 0 | `packages/shared/src/openrouter-attribution.ts` | ready | 33 | open |
| 0 | `packages/shared/src/portability-fidelity.ts` | caution | 56 | open |
| 0 | `packages/shared/src/portability-hash.ts` | ready | 20 | open |
| 0 | `packages/shared/src/primary-agent.ts` | ready | 11 | open |
| 0 | `packages/shared/src/project-mentions.ts` | ready | 226 | open |
| 0 | `packages/shared/src/project-url-key.ts` | ready | 29 | open |
| 0 | `packages/shared/src/provider-failure.generated.ts` | ready | 101 | open |
| 0 | `packages/shared/src/provider-rate-limits.ts` | ready | 167 | open |
| 0 | `packages/shared/src/public-mcp.ts` | ready | 52 | open |
| 0 | `packages/shared/src/railway-connection.ts` | ready | 13 | open |
| 0 | `packages/shared/src/remote-mcp-connectors.ts` | ready | 13 | open |
| 0 | `packages/shared/src/remote-workspace.ts` | ready | 50 | open |
| 0 | `packages/shared/src/responsibility-runs.ts` | ready | 17 | open |
| 0 | `packages/shared/src/responsibility-status-reports.ts` | ready | 122 | open |
| 0 | `packages/shared/src/responsible-user-denial.ts` | ready | 58 | open |
| 0 | `packages/shared/src/retired-composio.ts` | ready | 9 | open |
| 0 | `packages/shared/src/routine-suggestions.ts` | ready | 161 | open |
| 0 | `packages/shared/src/run-diagnostics.ts` | caution | 52 | open |
| 0 | `packages/shared/src/run-failure-cause.ts` | ready | 28 | open |
| 0 | `packages/shared/src/runner-configuration-warnings.ts` | ready | 28 | open |
| 0 | `packages/shared/src/runtime-exposure/` | ready | 85 | open |
| 0 | `packages/shared/src/slack-tools.ts` | ready | 484 | open |
| 0 | `packages/shared/src/standing-checks.ts` | ready | 28 | open |
| 0 | `packages/shared/src/telemetry/generated/` | ready | 782 | open |
| 0 | `packages/shared/src/tool-call-progress.ts` | ready | 41 | open |
| 0 | `packages/shared/src/trust-policy.ts` | ready | 67 | open |
| 0 | `packages/shared/src/upstream-failure-codes.ts` | ready | 81 | open |
| 0 | `packages/shared/src/workspace-preferences.ts` | ready | 27 | open |
| 0 | `packages/shared/src/workspace-provider.ts` | ready | 22 | open |
| 0 | `packages/shared/src/workspace-restore.ts` | ready | 21 | open |
| 0 | `packages/shared/src/worktree-port-registry.ts` | ready | 382 | open |
| 1 | `packages/shared/src/accounting.ts` | ready | 115 | open |
| 1 | `packages/shared/src/adapter-type.ts` | ready | 13 | open |
| 1 | `packages/shared/src/agent-eligibility.ts` | caution | 236 | open |
| 1 | `packages/shared/src/aggregator-apps.ts` | ready | 46 | open |
| 1 | `packages/shared/src/ai-connections.ts` | ready | 302 | open |
| 1 | `packages/shared/src/antigravity-models.ts` | ready | 125 | open |
| 1 | `packages/shared/src/cliplab/` | caution | 3901 | open |
| 1 | `packages/shared/src/crash-points.ts` | caution | 148 | open |
| 1 | `packages/shared/src/external-objects.ts` | caution | 46 | open |
| 1 | `packages/shared/src/headless/` | caution | 1706 | open |
| 1 | `packages/shared/src/issue-creation-source.ts` | ready | 28 | open |
| 1 | `packages/shared/src/issue-write-denial.ts` | caution | 270 | open |
| 1 | `packages/shared/src/mcp-setup.ts` | ready | 59 | open |
| 1 | `packages/shared/src/network-bind.ts` | ready | 92 | open |
| 1 | `packages/shared/src/telemetry/` | caution | 967 | open |
| 1 | `packages/shared/src/tool-catalog-availability.ts` | caution | 11 | open |
| 1 | `packages/shared/src/worktree-seed-source.ts` | ready | 178 | open |
| 2 | `packages/shared/src/ai-connection-usage.ts` | ready | 46 | open |
| 2 | `packages/shared/src/cloud-inference.ts` | ready | 227 | open |
| 2 | `packages/shared/src/config-schema.ts` | ready | 302 | open |
| 2 | `packages/shared/src/decision-models.ts` | caution | 70 | open |
| 2 | `packages/shared/src/external-objects-server.ts` | ready | 185 | open |
| 2 | `packages/shared/src/sdk/` | caution | 4248 | open |
| 2 | `packages/shared/src/subscriptions.ts` | ready | 98 | open |
| 3 | `packages/shared/src/ai-connection-router.ts` | ready | 88 | open |
| 3 | `packages/shared/src/fast-response.ts` | ready | 69 | open |
| 3 | `packages/shared/src/prompt-injection-prevention.ts` | ready | 58 | open |
| 4 | `packages/shared/src/app-definitions.generated.ts` | ready | 115 | open |
| 4 | `packages/shared/src/app-definitions.ts` | ready | 247 | open |
| 4 | `packages/shared/src/connection-instructions.ts` | ready | 54 | open |
| 4 | `packages/shared/src/feature-catalog.ts` | ready | 454 | open |
| 4 | `packages/shared/src/plugin-apps.ts` | ready | 57 | open |
| 4 | `packages/shared/src/question-set.ts` | caution | 70 | open |
| 4 | `packages/shared/src/responsibility-automation.ts` | ready | 530 | open |
| 4 | `packages/shared/src/responsibility-bars.ts` | ready | 597 | open |
| 4 | `packages/shared/src/responsibility-dashboard.ts` | ready | 476 | open |
| 4 | `packages/shared/src/responsibility-metrics.ts` | ready | 281 | open |
| 4 | `packages/shared/src/routine-variables.ts` | ready | 113 | open |
| 4 | `packages/shared/src/self-serve-mcp-research.ts` | ready | 9 | open |
| 4 | `packages/shared/src/types/` | caution | 13073 | open |
| 4 | `packages/shared/src/validators/` | caution | 11202 | open |
| 5 | `packages/shared/src/adapter-auth-session.ts` | caution | 33 | open |
| 5 | `packages/shared/src/agent-configuration-resources.ts` | ready | 82 | open |
| 5 | `packages/shared/src/attention-audience.ts` | ready | 49 | open |
| 5 | `packages/shared/src/board-bootstrap.ts` | caution | 45 | open |
| 5 | `packages/shared/src/case-handoffs.ts` | ready | 136 | open |
| 5 | `packages/shared/src/connection-routing.ts` | ready | 355 | open |
| 5 | `packages/shared/src/connection-setup-state.ts` | caution | 62 | open |
| 5 | `packages/shared/src/connector-availability.ts` | caution | 33 | open |
| 5 | `packages/shared/src/connector-identity.ts` | caution | 7 | open |
| 5 | `packages/shared/src/document-anchors.ts` | ready | 411 | open |
| 5 | `packages/shared/src/dot-invitations.ts` | ready | 24 | open |
| 5 | `packages/shared/src/environment-support.ts` | ready | 226 | open |
| 5 | `packages/shared/src/execution-workspace-guards.ts` | caution | 15 | open |
| 5 | `packages/shared/src/google-sign-in-deployment.ts` | caution | 12 | open |
| 5 | `packages/shared/src/issue-attribution.ts` | caution | 38 | open |
| 5 | `packages/shared/src/markdown-work-products.ts` | ready | 73 | open |
| 5 | `packages/shared/src/muse-protocol.ts` | ready | 139 | open |
| 5 | `packages/shared/src/paperclip-peer.ts` | caution | 79 | open |
| 5 | `packages/shared/src/portability-zip.ts` | ready | 226 | open |
| 5 | `packages/shared/src/runner-goal.ts` | ready | 119 | open |
| 5 | `packages/shared/src/setting-defaults.ts` | caution | 92 | open |
| 5 | `packages/shared/src/settings-visibility.ts` | caution | 122 | open |
| 5 | `packages/shared/src/slack-app-manifest.ts` | ready | 139 | open |
| 5 | `packages/shared/src/workspace-commands.ts` | ready | 218 | open |
| 6 | `packages/shared/src/agent-configuration.ts` | ready | 61 | open |
| 6 | `packages/shared/src/grok-bot.ts` | ready | 37 | open |
| 6 | `packages/shared/src/muse-invitations.ts` | ready | 52 | open |
| 6 | `packages/shared/src/workflows.ts` | ready | 16 | open |
| 7 | `packages/shared/src/index.ts` | caution | 3139 | open |

### @paperclipai/skills-catalog

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/skills-catalog/src/frontmatter.ts` | ready | 8 | open |
| 0 | `packages/skills-catalog/src/types.ts` | ready | 53 | open |
| 1 | `packages/skills-catalog/src/catalog-builder.ts` | caution | 767 | open |
| 1 | `packages/skills-catalog/src/index.ts` | ready | 30 | open |

### @paperclipai/teams-catalog

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `packages/teams-catalog/src/frontmatter.ts` | ready | 135 | open |
| 0 | `packages/teams-catalog/src/types.ts` | ready | 103 | open |
| 1 | `packages/teams-catalog/src/catalog-builder.ts` | blocked | 834 | open |
| 1 | `packages/teams-catalog/src/index.ts` | ready | 32 | open |

### paperclipai

| Wave | Unit | Status | Lines | State |
| ---: | --- | --- | ---: | --- |
| 0 | `cli/src/adapters/http/` | ready | 10 | open |
| 0 | `cli/src/adapters/process/` | ready | 10 | open |
| 0 | `cli/src/sdk.ts` | ready | 1 | open |
| 1 | `cli/src/adapters/` | caution | 86 | open |
| 3 | `cli/src/config/` | ready | 696 | open |
| 3 | `cli/src/utils/` | ready | 70 | open |
| 4 | `cli/src/client/` | caution | 897 | open |
| 4 | `cli/src/install-store.ts` | ready | 455 | open |
| 4 | `cli/src/prompts/` | ready | 635 | open |
| 4 | `cli/src/runtime-info.ts` | ready | 75 | open |
| 4 | `cli/src/services/` | ready | 319 | open |
| 5 | `cli/src/checks/` | caution | 943 | open |
| 5 | `cli/src/version.ts` | ready | 27 | open |
| 6 | `cli/src/telemetry.ts` | caution | 41 | open |
| 7 | `cli/src/commands/` | blocked | 10467 | open |
| 7 | `cli/src/commands/board/` | caution | 4131 | open |
| 7 | `cli/src/commands/client/` | caution | 12221 | open |
| 7 | `cli/src/onboard-service.ts` | ready | 250 | open |
| 7 | `cli/src/update-notice.ts` | ready | 20 | open |
| 8 | `cli/src/index.ts` | ready | 285 | open |
