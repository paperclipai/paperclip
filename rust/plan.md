# Rust migration plan: paperclip (TypeScript/JavaScript)

46 packages, 5467 source files (1624347 lines), 5954 test files, 1643 UI files, grouped into 943 units.

| Ready | Caution | Blocked | Keep in source language |
| ---: | ---: | ---: | ---: |
| 434 | 301 | 16 | 192 |

## Start here

Best first ports: safe to port (readiness) and worth porting (loops and string work, tests, size).

| # | Unit | Lines | Priority | Readiness | Tests | Bridge | Main risks |
| ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `server/src/db-errors.ts` | 32 | 81 | 99 | 1 | napi-rs | - |
| 2 | `packages/adapter-utils/src/env-bindings.ts` | 68 | 80 | 95 | 1 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (2) |
| 3 | `packages/adapter-utils/src/managed-ai-runtime-env.ts` | 45 | 79 | 100 | 1 | napi-rs | Insertion-ordered maps and object keys (1) |
| 4 | `packages/adapter-utils/src/remote-execution-env.ts` | 57 | 79 | 99 | 1 | napi-rs | Insertion-ordered maps and object keys (3); State outside the arguments (globals, environment) (1) |
| 5 | `packages/plugins/sandbox-providers/kubernetes/src/utils.ts` | 45 | 78 | 98 | 1 | napi-rs | String offsets and slicing (2); Callback-shaped APIs (1); Number semantics (1) |
| 6 | `packages/shared/src/agent-appearance.ts` | 50 | 78 | 97 | 1 | napi-rs | String offsets and slicing (1) |
| 7 | `ui/src/pages/org-chart/` | 173 | 78 | 90 | 1 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1); Insertion-ordered maps and object keys (6) |
| 8 | `packages/adapter-utils/src/duplex-frame-codec.ts` | 119 | 77 | 100 | 3 | napi-rs | Insertion-ordered maps and object keys (1); JSON round-trips (4); Exceptions (1) |
| 9 | `packages/adapter-utils/src/codex-observability-home.ts` | 49 | 77 | 96 | 1 | napi-rs | Async and promises (20); Exceptions (8) |
| 10 | `packages/adapter-utils/src/codex-observability-profile.ts` | 43 | 77 | 95 | 1 | napi-rs | String offsets and slicing (2); Async and promises (5); Exceptions (4) |

### `server/src/db-errors.ts`

32 lines in 1 file, wave 0, priority 81, readiness 99, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.

### `packages/adapter-utils/src/env-bindings.ts`

68 lines in 1 file, wave 0, priority 80, readiness 95, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.
- String offsets and slicing x3: `packages/adapter-utils/src/env-bindings.ts:73`, `packages/adapter-utils/src/env-bindings.ts:75`, `packages/adapter-utils/src/env-bindings.ts:76`
- Insertion-ordered maps and object keys x2: `packages/adapter-utils/src/env-bindings.ts:29`, `packages/adapter-utils/src/env-bindings.ts:93`

### `packages/adapter-utils/src/managed-ai-runtime-env.ts`

45 lines in 1 file, wave 0, priority 79, readiness 100, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.
- Insertion-ordered maps and object keys x1: `packages/adapter-utils/src/managed-ai-runtime-env.ts:24`

### `packages/adapter-utils/src/remote-execution-env.ts`

57 lines in 1 file, wave 0, priority 79, readiness 99, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.
- Insertion-ordered maps and object keys x3: `packages/adapter-utils/src/remote-execution-env.ts:1`, `packages/adapter-utils/src/remote-execution-env.ts:23`, `packages/adapter-utils/src/remote-execution-env.ts:36`
- State outside the arguments (globals, environment) x1: `packages/adapter-utils/src/remote-execution-env.ts:33`

### `packages/plugins/sandbox-providers/kubernetes/src/utils.ts`

45 lines in 1 file, wave 0, priority 78, readiness 98, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.
- String offsets and slicing x2: `packages/plugins/sandbox-providers/kubernetes/src/utils.ts:22`, `packages/plugins/sandbox-providers/kubernetes/src/utils.ts:23`
- Callback-shaped APIs x1: `packages/plugins/sandbox-providers/kubernetes/src/utils.ts:30`
- Number semantics x1: `packages/plugins/sandbox-providers/kubernetes/src/utils.ts:35`

## Order by package

Packages come after the workspace packages they use. Inside a package, port by wave: a unit's imports are in earlier waves.

### 1. paperclip (`.`, node, 2112 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `integrations/assistant-plugins/` | ready | 28 | 94 | napi-rs | Async and promises (7); URL and encoding APIs (1) |
| 0 | `docker/openclaw-smoke/` | ready | 88 | 89 | napi-rs | State outside the arguments (globals, environment) (4); Async and promises (3) |
| 0 | `scripts/lib/` | ready | 163 | 87 | napi-rs | String offsets and slicing (1); Async and promises (12) |
| 0 | `skills/paperclip/scripts/` | ready | 45 | 86 | napi-rs | String offsets and slicing (1); Async and promises (5) |
| 0 | `scripts/mcp-fixtures/` | ready | 513 | 76 | napi-rs | Date parsing (1); Async and promises (3) |
| 0 | `scripts/sleep-qualification/` | caution | 335 | 39 | napi-rs | Date parsing (44); String offsets and slicing (2) |
| 0 | `doc/plans/` | caution | 3144 | 10 | napi-rs | Insertion-ordered maps and object keys (7); Dynamic typing (4) |
| 0 | `doc/plans/chat-adapters/` | caution | 6583 | 0 | napi-rs | String offsets and slicing (50); Regex features the `regex` crate lacks (31) |
| 0 | `scripts/ci-profile/` | caution | 636 | 0 | napi-rs | String offsets and slicing (16); Regex features the `regex` crate lacks (10) |
| 0 | `scripts/scale-ramp/` | caution | 2646 | 0 | napi-rs | String offsets and slicing (33); Date parsing (19) |
| 0 | `tools/experimental/channels-viewer/src/` | blocked | 1727 | 0 | napi-rs | String offsets and slicing (11); Regex features the `regex` crate lacks (10) |
| 0 | `tools/experimental/channels-viewer/src/public/` | caution | 1368 | 0 | napi-rs | String offsets and slicing (12); Date parsing (11) |
| 1 | `tools/experimental/channels-viewer/bin/` | caution | 158 | 89 | napi-rs | String offsets and slicing (1); Async and promises (7) |
| 1 | `scripts/mcp-fixtures/servers/` | caution | 796 | 40 | napi-rs | Regex features the `regex` crate lacks (2); Async and promises (47) |
| 5 | `scripts/smoke/` | caution | 4232 | 0 | napi-rs | Regex features the `regex` crate lacks (49); Date parsing (18) |
| 8 | `scripts/local-verify/` | ready | 301 | 76 | napi-rs | Insertion-ordered maps and object keys (32); Async and promises (9) |
| 8 | `scripts/` | blocked | 36277 | 0 | napi-rs | String offsets and slicing (402); Regex features the `regex` crate lacks (184) |
| 8 | `scripts/ci/` | caution | 2201 | 0 | napi-rs | String offsets and slicing (32); Regex features the `regex` crate lacks (22) |

### 2. @paperclipai/google-sheets-mcp-server (`packages/google-sheets-mcp-server`, node, 5 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/google-sheets-mcp-server/src/config.ts` | ready | 154 | 85 | napi-rs | String offsets and slicing (2); State outside the arguments (globals, environment) (2) |
| 1 | `packages/google-sheets-mcp-server/src/google-client.ts` | caution | 244 | 75 | napi-rs | String offsets and slicing (1); Async and promises (22) |
| 2 | `packages/google-sheets-mcp-server/src/tools.ts` | caution | 227 | 82 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (11) |
| 3 | `packages/google-sheets-mcp-server/src/index.ts` | caution | 48 | 99 | napi-rs | Async and promises (2) |
| 4 | `packages/google-sheets-mcp-server/src/stdio.ts` | ready | 6 | 100 | napi-rs | - |
| 4 | `packages/google-sheets-mcp-server/src/http.ts` | caution | 113 | 83 | napi-rs | String offsets and slicing (1); Async and promises (9) |
| 5 | `packages/google-sheets-mcp-server/src/http-server.ts` | ready | 23 | 100 | napi-rs | Async and promises (2) |

### 3. @paperclipai/kv-demo-mcp-server (`packages/kv-demo-mcp-server`, node, 4 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/kv-demo-mcp-server/src/config.ts` | caution | 33 | 97 | napi-rs | State outside the arguments (globals, environment) (1); Exceptions (1) |
| 0 | `packages/kv-demo-mcp-server/src/slow-progress.ts` | caution | 38 | 96 | napi-rs | Async and promises (4); JSON round-trips (1) |
| 0 | `packages/kv-demo-mcp-server/src/store.ts` | caution | 46 | 96 | napi-rs | Intl and locale-aware strings (1); Insertion-ordered maps and object keys (1) |
| 0 | `packages/kv-demo-mcp-server/src/tasks/` | caution | 603 | 43 | napi-rs | String offsets and slicing (6); Date parsing (3) |
| 1 | `packages/kv-demo-mcp-server/src/render.ts` | ready | 102 | 99 | napi-rs | JSON round-trips (1) |
| 1 | `packages/kv-demo-mcp-server/src/tools.ts` | caution | 120 | 92 | napi-rs | Async and promises (2); Callback-shaped APIs (2) |
| 2 | `packages/kv-demo-mcp-server/src/index.ts` | caution | 39 | 100 | napi-rs | - |
| 2 | `packages/kv-demo-mcp-server/src/http.ts` | caution | 130 | 81 | napi-rs | String offsets and slicing (1); Async and promises (9) |
| 3 | `packages/kv-demo-mcp-server/src/main.ts` | ready | 22 | 100 | napi-rs | Async and promises (2) |

### 4. @paperclipai/paperclip-eval-kernel (`packages/paperclip-eval-kernel`, portable, 1 test file)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/paperclip-eval-kernel/src/index.ts` | caution | 84 | 83 | wasm-bindgen | Async and promises (4); Reflection and prototypes (3) |

### 5. @paperclipai/paperclip-runner (`packages/paperclip-runner`, node, 531 test files, uses @paperclipai/paperclip-eval-kernel)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/paperclip-runner/src/generated/` | ready | 41 | 100 | napi-rs | - |
| 0 | `packages/paperclip-runner/test-fixtures/forbidden-ui-runtime/devtools/browser/` | keep | 2 | 100 | keep | - |
| 0 | `packages/paperclip-runner/test-fixtures/untracked-import/` | ready | 3 | 100 | napi-rs | - |
| 0 | `packages/paperclip-runner/test-support/` | ready | 92 | 100 | napi-rs | String offsets and slicing (1); URL and encoding APIs (1) |
| 0 | `packages/paperclip-runner/src/steering-delivery.ts` | caution | 38 | 99 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (3) |
| 0 | `packages/paperclip-runner/src/drivers/claude-managed/` | caution | 69 | 97 | napi-rs | State outside the arguments (globals, environment) (2) |
| 0 | `packages/paperclip-runner/src/executable-digest-cache.ts` | ready | 66 | 90 | napi-rs | Async and promises (16); Dynamic typing (2) |
| 0 | `packages/paperclip-runner/devtools/issue-thread/` | ready | 131 | 89 | napi-rs | Async and promises (9); Insertion-ordered maps and object keys (1) |
| 0 | `packages/paperclip-runner/src/github-credential-environment.ts` | caution | 70 | 89 | napi-rs | Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (2) |
| 0 | `packages/paperclip-runner/src/tool-file-changes.ts` | ready | 203 | 85 | napi-rs | String offsets and slicing (4); Insertion-ordered maps and object keys (2) |
| 0 | `packages/paperclip-runner/src/crash-point.ts` | caution | 56 | 82 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 0 | `packages/paperclip-runner/test-fixtures/pi-acp/` | ready | 161 | 81 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (26) |
| 0 | `packages/paperclip-runner/src/providers/grok/` | ready | 57 | 78 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 0 | `packages/paperclip-runner/src/governance-events.ts` | ready | 307 | 70 | napi-rs | String offsets and slicing (6); Regex features the `regex` crate lacks (2) |
| 0 | `packages/paperclip-runner/test-fixtures/antigravity-cli/` | ready | 224 | 61 | napi-rs | String offsets and slicing (6); Async and promises (45) |
| 0 | `packages/paperclip-runner/scripts/contracts/` | caution | 464 | 31 | napi-rs | String offsets and slicing (43); Regex features the `regex` crate lacks (19) |
| 0 | `packages/paperclip-runner/scripts/lib/` | caution | 1014 | 11 | napi-rs | String offsets and slicing (26); Regex features the `regex` crate lacks (15) |
| 0 | `packages/paperclip-runner/src/protocol/generated/` | caution | 7172 | 0 | napi-rs | Regex features the `regex` crate lacks (3); Dynamic typing (467) |
| 1 | `packages/paperclip-runner/src/protocol-actions/` | caution | 10664 | 0 | napi-rs | Insertion-ordered maps and object keys (1); Reflection and prototypes (1) |
| 2 | `packages/paperclip-runner/src/configured-environment.ts` | caution | 94 | 88 | napi-rs | Insertion-ordered maps and object keys (8); Exceptions (9) |
| 2 | `packages/paperclip-runner/src/claude-subagent-lineage.ts` | ready | 129 | 81 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 2 | `packages/paperclip-runner/src/reducer/` | caution | 416 | 77 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (2) |
| 2 | `packages/paperclip-runner/src/test-support/` | caution | 425 | 42 | napi-rs | String offsets and slicing (4); Async and promises (71) |
| 2 | `packages/paperclip-runner/src/protocol/` | caution | 1430 | 27 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (21) |
| 2 | `packages/paperclip-runner/src/catalog/` | caution | 1709 | 14 | napi-rs | String offsets and slicing (4); Intl and locale-aware strings (2) |
| 2 | `packages/paperclip-runner/src/tools/` | caution | 2116 | 3 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (26) |
| 2 | `packages/paperclip-runner/src/contracts/` | caution | 3989 | 0 | napi-rs | String offsets and slicing (6); Regexes built at runtime (3) |
| 2 | `packages/paperclip-runner/src/control-plane/` | caution | 5360 | 0 | napi-rs | String offsets and slicing (22); Date parsing (6) |
| 2 | `packages/paperclip-runner/src/drivers/` | caution | 2770 | 0 | napi-rs | String offsets and slicing (50); Regex features the `regex` crate lacks (13) |
| 2 | `packages/paperclip-runner/src/drivers/acpx/` | caution | 24123 | 0 | napi-rs | String offsets and slicing (141); Regex features the `regex` crate lacks (51) |
| 2 | `packages/paperclip-runner/src/drivers/codex/` | caution | 7887 | 0 | napi-rs | String offsets and slicing (45); Regex features the `regex` crate lacks (10) |
| 2 | `packages/paperclip-runner/src/drivers/opencode/` | caution | 6023 | 0 | napi-rs | String offsets and slicing (87); Regex features the `regex` crate lacks (17) |
| 2 | `packages/paperclip-runner/src/live/` | caution | 15539 | 0 | napi-rs | String offsets and slicing (67); Regex features the `regex` crate lacks (17) |
| 2 | `packages/paperclip-runner/src/mock-core/` | caution | 6902 | 0 | napi-rs | String offsets and slicing (24); Regex features the `regex` crate lacks (9) |
| 2 | `packages/paperclip-runner/src/provider-events.ts` | caution | 1684 | 0 | napi-rs | String offsets and slicing (49); Regex features the `regex` crate lacks (16) |
| 2 | `packages/paperclip-runner/src/scenarios/` | caution | 3121 | 0 | napi-rs | String offsets and slicing (14); Intl and locale-aware strings (4) |
| 2 | `packages/paperclip-runner/src/semantic-tools/` | caution | 3104 | 0 | napi-rs | String offsets and slicing (20); Intl and locale-aware strings (5) |
| 3 | `packages/paperclip-runner/test-fixtures/forbidden-import/` | ready | 2 | 100 | napi-rs | - |
| 3 | `packages/paperclip-runner/src/native-provider-turn-wait.ts` | ready | 120 | 96 | napi-rs | Async and promises (3); Callback-shaped APIs (3) |
| 3 | `packages/paperclip-runner/src/compatibility.ts` | caution | 135 | 91 | napi-rs | Reflection and prototypes (5); Insertion-ordered maps and object keys (4) |
| 3 | `packages/paperclip-runner/src/devtools/` | caution | 206 | 91 | napi-rs | Regex features the `regex` crate lacks (2); Insertion-ordered maps and object keys (2) |
| 3 | `packages/paperclip-runner/src/tracer/` | ready | 150 | 91 | napi-rs | Async and promises (10); JSON round-trips (4) |
| 3 | `packages/paperclip-runner/devtools/browser/src/components/ui/` | keep | 724 | 70 | keep | String offsets and slicing (2); Callback-shaped APIs (6) |
| 3 | `packages/paperclip-runner/src/browser/` | ready | 693 | 58 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (21) |
| 3 | `packages/paperclip-runner/src/conformance/` | caution | 1599 | 2 | napi-rs | String offsets and slicing (3); Intl and locale-aware strings (2) |
| 3 | `packages/paperclip-runner/devtools/browser/src/live/` | keep | 2285 | 0 | keep | String offsets and slicing (3); Date parsing (2) |
| 3 | `packages/paperclip-runner/scripts/controlled-evals/` | blocked | 1282 | 0 | napi-rs | Date parsing (28); String offsets and slicing (6) |
| 3 | `packages/paperclip-runner/src/drivers/cursor-cloud/` | caution | 1760 | 0 | napi-rs | String offsets and slicing (11); Regexes built at runtime (3) |
| 3 | `packages/paperclip-runner/src/issue-thread/` | caution | 3131 | 0 | napi-rs | String offsets and slicing (7); Intl and locale-aware strings (1) |
| 4 | `packages/paperclip-runner/src/drivers/muse/` | ready | 11 | 100 | napi-rs | Class inheritance (1) |
| 4 | `packages/paperclip-runner/src/standalone/` | caution | 179 | 94 | napi-rs | Callback-shaped APIs (5); Async and promises (4) |
| 4 | `packages/paperclip-runner/src/drivers/dot/` | ready | 224 | 64 | napi-rs | Date parsing (1); Async and promises (30) |
| 4 | `packages/paperclip-runner/src/react/components/` | keep | 989 | 63 | keep | String offsets and slicing (5); Callback-shaped APIs (12) |
| 4 | `packages/paperclip-runner/devtools/browser/src/` | keep | 613 | 57 | keep | String offsets and slicing (4); Async and promises (8) |
| 4 | `packages/paperclip-runner/src/drivers/external/` | caution | 365 | 53 | napi-rs | Async and promises (64); Insertion-ordered maps and object keys (5) |
| 4 | `packages/paperclip-runner/src/evals/` | caution | 1093 | 43 | napi-rs | Async and promises (14); Insertion-ordered maps and object keys (13) |
| 4 | `packages/paperclip-runner/src/react/` | keep | 1637 | 24 | keep | String offsets and slicing (3); Date parsing (2) |
| 4 | `packages/paperclip-runner/src/backends/` | caution | 1576 | 13 | napi-rs | String offsets and slicing (2); Async and promises (38) |
| 4 | `packages/paperclip-runner/devtools/issue-thread/src/` | keep | 4605 | 0 | keep | String offsets and slicing (15); Date parsing (2) |
| 4 | `packages/paperclip-runner/src/eval/` | caution | 4378 | 0 | napi-rs | Regex features the `regex` crate lacks (17); String offsets and slicing (11) |
| 5 | `packages/paperclip-runner/src/cli/` | caution | 5796 | 0 | napi-rs | String offsets and slicing (38); Regex features the `regex` crate lacks (13) |
| 5 | `packages/paperclip-runner/src/native-session-runtime.ts` | caution | 3405 | 0 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 6 | `packages/paperclip-runner/src/index.ts` | ready | 155 | 100 | napi-rs | - |
| 7 | `packages/paperclip-runner/src/testing.ts` | ready | 16 | 100 | napi-rs | - |
| 8 | `packages/paperclip-runner/scripts/` | blocked | 15576 | 0 | napi-rs | String offsets and slicing (169); Regex features the `regex` crate lacks (94) |

### 6. @paperclipai/plugin-boxd (`packages/plugins/sandbox-providers/boxd`, node, 2 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/boxd/src/manifest.ts` | ready | 80 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/boxd/src/plugin.ts` | caution | 670 | 19 | napi-rs | String offsets and slicing (11); Date parsing (3) |
| 1 | `packages/plugins/sandbox-providers/boxd/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/sandbox-providers/boxd/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 7. @paperclipai/plugin-cloudflare-sandbox (`packages/plugins/sandbox-providers/cloudflare`, portable, 2 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/cloudflare/src/manifest.ts` | ready | 95 | 100 | wasm-bindgen | - |
| 0 | `packages/plugins/sandbox-providers/cloudflare/src/types.ts` | ready | 90 | 100 | wasm-bindgen | - |
| 1 | `packages/plugins/sandbox-providers/cloudflare/src/config.ts` | ready | 69 | 96 | wasm-bindgen | Insertion-ordered maps and object keys (1); URL and encoding APIs (1) |
| 1 | `packages/plugins/sandbox-providers/cloudflare/src/bridge-client.ts` | ready | 324 | 74 | wasm-bindgen | String offsets and slicing (2); Async and promises (11) |
| 2 | `packages/plugins/sandbox-providers/cloudflare/src/plugin.ts` | ready | 324 | 84 | wasm-bindgen | Async and promises (18); Dynamic typing (1) |
| 3 | `packages/plugins/sandbox-providers/cloudflare/src/index.ts` | ready | 2 | 100 | wasm-bindgen | - |
| 3 | `packages/plugins/sandbox-providers/cloudflare/src/worker.ts` | ready | 4 | 100 | wasm-bindgen | - |

### 8. paperclip-cloudflare-sandbox-bridge-template (`packages/plugins/sandbox-providers/cloudflare/bridge-template`, portable, 4 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/helpers.ts` | ready | 31 | 100 | wasm-bindgen | String offsets and slicing (1); Clock and random numbers (1) |
| 0 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/auth.ts` | caution | 30 | 91 | wasm-bindgen | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 1 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/sandboxes.ts` | caution | 44 | 94 | wasm-bindgen | Async and promises (3); JSON round-trips (1) |
| 2 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/sessions.ts` | caution | 70 | 84 | wasm-bindgen | Regex features the `regex` crate lacks (1); Async and promises (8) |
| 3 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/exec.ts` | ready | 132 | 84 | wasm-bindgen | String offsets and slicing (2); Async and promises (6) |
| 4 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/routes.ts` | caution | 432 | 79 | wasm-bindgen | Async and promises (41); URL and encoding APIs (2) |
| 5 | `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/index.ts` | ready | 23 | 95 | wasm-bindgen | Async and promises (2); Exceptions (1) |

### 9. @paperclipai/plugin-createos (`packages/plugins/sandbox-providers/createos`, node, 4 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/createos/src/manifest.ts` | ready | 43 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/createos/src/config.ts` | ready | 57 | 96 | napi-rs | Dynamic typing (2); URL and encoding APIs (1) |
| 0 | `packages/plugins/sandbox-providers/createos/src/request-pacer.ts` | caution | 32 | 96 | napi-rs | Async and promises (7); Insertion-ordered maps and object keys (1) |
| 1 | `packages/plugins/sandbox-providers/createos/src/client.ts` | ready | 118 | 88 | napi-rs | Async and promises (20); Class inheritance (1) |
| 2 | `packages/plugins/sandbox-providers/createos/src/execute.ts` | ready | 205 | 65 | napi-rs | String offsets and slicing (4); Async and promises (12) |
| 3 | `packages/plugins/sandbox-providers/createos/src/file-sync.ts` | ready | 157 | 81 | napi-rs | Async and promises (35); Dynamic typing (4) |
| 4 | `packages/plugins/sandbox-providers/createos/src/plugin.ts` | caution | 184 | 80 | napi-rs | Async and promises (32); Insertion-ordered maps and object keys (4) |
| 5 | `packages/plugins/sandbox-providers/createos/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 5 | `packages/plugins/sandbox-providers/createos/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 10. @paperclipai/plugin-daytona (`packages/plugins/sandbox-providers/daytona`, node, 17 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/daytona/src/manifest.ts` | ready | 162 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/daytona/src/lease-tracing.ts` | ready | 46 | 98 | napi-rs | Async and promises (3); Insertion-ordered maps and object keys (1) |
| 0 | `packages/plugins/sandbox-providers/daytona/src/pty-chunked-input.ts` | caution | 19 | 97 | napi-rs | Async and promises (2); Callback-shaped APIs (2) |
| 0 | `packages/plugins/sandbox-providers/daytona/src/session-stream-exit.ts` | caution | 47 | 91 | napi-rs | Async and promises (6); Callback-shaped APIs (3) |
| 0 | `packages/plugins/sandbox-providers/daytona/src/idle-activity.ts` | caution | 130 | 87 | napi-rs | Insertion-ordered maps and object keys (12); Async and promises (2) |
| 1 | `packages/plugins/sandbox-providers/daytona/src/login-pty.ts` | ready | 170 | 83 | napi-rs | Callback-shaped APIs (18); Async and promises (12) |
| 2 | `packages/plugins/sandbox-providers/daytona/src/duplex-command-stream.ts` | ready | 134 | 87 | napi-rs | Async and promises (14); Callback-shaped APIs (10) |
| 3 | `packages/plugins/sandbox-providers/daytona/src/archive-stream.ts` | caution | 139 | 81 | napi-rs | String offsets and slicing (5); Async and promises (22) |
| 4 | `packages/plugins/sandbox-providers/daytona/src/file-sync.ts` | caution | 1031 | 16 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (4) |
| 4 | `packages/plugins/sandbox-providers/daytona/src/plugin.ts` | caution | 3251 | 0 | napi-rs | Date parsing (6); String offsets and slicing (5) |
| 5 | `packages/plugins/sandbox-providers/daytona/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 5 | `packages/plugins/sandbox-providers/daytona/src/worker.ts` | ready | 4 | 100 | napi-rs | - |
| 5 | `packages/plugins/sandbox-providers/daytona/src/runner-ingress.sdk-integration.ts` | ready | 76 | 86 | napi-rs | Async and promises (10); Dynamic typing (1) |

### 11. @paperclipai/plugin-e2b (`packages/plugins/sandbox-providers/e2b`, node, 1 test file)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/e2b/src/manifest.ts` | ready | 54 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/e2b/src/plugin.ts` | ready | 397 | 71 | napi-rs | Async and promises (50); Insertion-ordered maps and object keys (2) |
| 1 | `packages/plugins/sandbox-providers/e2b/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/sandbox-providers/e2b/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 12. @paperclipai/plugin-exe-dev (`packages/plugins/sandbox-providers/exe-dev`, node, 1 test file)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/exe-dev/src/manifest.ts` | ready | 183 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/exe-dev/src/plugin.ts` | caution | 884 | 21 | napi-rs | String offsets and slicing (10); Regex features the `regex` crate lacks (5) |
| 1 | `packages/plugins/sandbox-providers/exe-dev/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/sandbox-providers/exe-dev/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 13. @paperclipai/plugin-kubernetes (`packages/plugins/sandbox-providers/kubernetes`, node, 23 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/adapter-registry.ts` | ready | 14 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/cilium-network-policy.ts` | ready | 63 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/manifest.ts` | ready | 118 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/network-policy.ts` | caution | 97 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/pod-spec-builder.ts` | ready | 91 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-builder.ts` | ready | 108 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/utils.ts` | ready | 45 | 98 | napi-rs | String offsets and slicing (2); Callback-shaped APIs (1) |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/image-allowlist.ts` | ready | 46 | 93 | napi-rs | String offsets and slicing (4); Regexes built at runtime (1) |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/kube-client.ts` | caution | 40 | 92 | napi-rs | Exceptions (1) |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/upload-interceptor.ts` | caution | 80 | 84 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (2) |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/pod-exec.ts` | ready | 285 | 78 | napi-rs | String offsets and slicing (2); Async and promises (6) |
| 0 | `packages/plugins/sandbox-providers/kubernetes/src/file-sync.ts` | caution | 602 | 42 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (2) |
| 1 | `packages/plugins/sandbox-providers/kubernetes/src/secret-manager.ts` | caution | 50 | 100 | napi-rs | Async and promises (2); Dynamic typing (1) |
| 1 | `packages/plugins/sandbox-providers/kubernetes/src/adapter-defaults.ts` | ready | 96 | 98 | napi-rs | Insertion-ordered maps and object keys (2); State outside the arguments (globals, environment) (1) |
| 1 | `packages/plugins/sandbox-providers/kubernetes/src/sandbox-orchestrator.ts` | ready | 42 | 93 | napi-rs | Callback-shaped APIs (9) |
| 1 | `packages/plugins/sandbox-providers/kubernetes/src/tenant-orchestrator.ts` | caution | 260 | 88 | napi-rs | Async and promises (38); Exceptions (18) |
| 1 | `packages/plugins/sandbox-providers/kubernetes/src/scoped-network-egress.ts` | ready | 100 | 84 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (1) |
| 2 | `packages/plugins/sandbox-providers/kubernetes/src/types.ts` | ready | 60 | 100 | napi-rs | Regex features the `regex` crate lacks (1) |
| 2 | `packages/plugins/sandbox-providers/kubernetes/src/job-orchestrator.ts` | caution | 104 | 90 | napi-rs | Async and promises (15); Class inheritance (1) |
| 2 | `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-orchestrator.ts` | caution | 220 | 86 | napi-rs | Async and promises (17); Class inheritance (1) |
| 3 | `packages/plugins/sandbox-providers/kubernetes/src/lease-lifecycle.ts` | ready | 137 | 95 | napi-rs | Async and promises (13); Exceptions (9) |
| 4 | `packages/plugins/sandbox-providers/kubernetes/src/plugin.ts` | ready | 796 | 62 | napi-rs | String offsets and slicing (2); Async and promises (36) |
| 5 | `packages/plugins/sandbox-providers/kubernetes/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 5 | `packages/plugins/sandbox-providers/kubernetes/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 14. @paperclipai/plugin-modal (`packages/plugins/sandbox-providers/modal`, node, 1 test file)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/modal/src/manifest.ts` | ready | 100 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/modal/src/plugin.ts` | caution | 585 | 45 | napi-rs | String offsets and slicing (5); Async and promises (54) |
| 1 | `packages/plugins/sandbox-providers/modal/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/sandbox-providers/modal/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 15. @paperclipai/plugin-novita-sandbox (`packages/plugins/sandbox-providers/novita`, node, 1 test file)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sandbox-providers/novita/src/manifest.ts` | ready | 81 | 100 | napi-rs | - |
| 0 | `packages/plugins/sandbox-providers/novita/src/plugin.ts` | ready | 456 | 68 | napi-rs | Async and promises (48); Dynamic typing (3) |
| 1 | `packages/plugins/sandbox-providers/novita/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/sandbox-providers/novita/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 16. @paperclipai/shared (`packages/shared`, node, 717 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/shared/src/account-handle.ts` | ready | 11 | 100 | napi-rs | - |
| 0 | `packages/shared/src/adapter-auth-check-code.ts` | ready | 1 | 100 | napi-rs | - |
| 0 | `packages/shared/src/agent-avatar-upload.ts` | ready | 8 | 100 | napi-rs | - |
| 0 | `packages/shared/src/agent-runner.ts` | ready | 61 | 100 | napi-rs | Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/agent-url-key.ts` | ready | 19 | 100 | napi-rs | - |
| 0 | `packages/shared/src/antigravity-models.generated.ts` | ready | 205 | 100 | napi-rs | - |
| 0 | `packages/shared/src/api.ts` | ready | 68 | 100 | napi-rs | - |
| 0 | `packages/shared/src/asana-connectors.ts` | caution | 8 | 100 | napi-rs | - |
| 0 | `packages/shared/src/company-import-transfer.ts` | ready | 71 | 100 | napi-rs | - |
| 0 | `packages/shared/src/composio-app-setup.ts` | ready | 53 | 100 | napi-rs | - |
| 0 | `packages/shared/src/connection-intent-guidance.ts` | ready | 18 | 100 | napi-rs | - |
| 0 | `packages/shared/src/crash-point-registry.ts` | caution | 166 | 100 | napi-rs | - |
| 0 | `packages/shared/src/external-agent-guidance.ts` | ready | 3 | 100 | napi-rs | - |
| 0 | `packages/shared/src/github-connectors.ts` | caution | 18 | 100 | napi-rs | - |
| 0 | `packages/shared/src/issue-activity-identity.ts` | ready | 20 | 100 | napi-rs | Dynamic typing (2); Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/issue-context-usage.ts` | ready | 22 | 100 | napi-rs | - |
| 0 | `packages/shared/src/mcp-config-help-prompt.ts` | ready | 29 | 100 | napi-rs | - |
| 0 | `packages/shared/src/memory-connectors.ts` | caution | 5 | 100 | napi-rs | - |
| 0 | `packages/shared/src/portability-fidelity.ts` | caution | 56 | 100 | napi-rs | - |
| 0 | `packages/shared/src/portability-hash.ts` | ready | 20 | 100 | napi-rs | Intl and locale-aware strings (1); Insertion-ordered maps and object keys (2) |
| 0 | `packages/shared/src/primary-agent.ts` | ready | 11 | 100 | napi-rs | - |
| 0 | `packages/shared/src/project-url-key.ts` | ready | 29 | 100 | napi-rs | String offsets and slicing (1) |
| 0 | `packages/shared/src/public-mcp.ts` | ready | 52 | 100 | napi-rs | - |
| 0 | `packages/shared/src/railway-connection.ts` | ready | 13 | 100 | napi-rs | - |
| 0 | `packages/shared/src/remote-mcp-connectors.ts` | ready | 13 | 100 | napi-rs | - |
| 0 | `packages/shared/src/remote-workspace.ts` | ready | 50 | 100 | napi-rs | - |
| 0 | `packages/shared/src/responsibility-runs.ts` | ready | 17 | 100 | napi-rs | - |
| 0 | `packages/shared/src/responsible-user-denial.ts` | ready | 58 | 100 | napi-rs | - |
| 0 | `packages/shared/src/retired-composio.ts` | ready | 9 | 100 | napi-rs | - |
| 0 | `packages/shared/src/runner-configuration-warnings.ts` | ready | 28 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/standing-checks.ts` | ready | 28 | 100 | napi-rs | - |
| 0 | `packages/shared/src/upstream-failure-codes.ts` | ready | 81 | 100 | napi-rs | Insertion-ordered maps and object keys (4) |
| 0 | `packages/shared/src/workspace-provider.ts` | ready | 22 | 100 | napi-rs | - |
| 0 | `packages/shared/src/workspace-restore.ts` | ready | 21 | 100 | napi-rs | - |
| 0 | `packages/shared/src/agent-setup-progress.ts` | ready | 69 | 99 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/browser-use.ts` | ready | 169 | 98 | napi-rs | - |
| 0 | `packages/shared/src/trust-policy.ts` | ready | 67 | 98 | napi-rs | - |
| 0 | `packages/shared/src/agent-appearance.ts` | ready | 50 | 97 | napi-rs | String offsets and slicing (1) |
| 0 | `packages/shared/src/analytics-consent.ts` | ready | 76 | 97 | napi-rs | Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (5) |
| 0 | `packages/shared/src/home-paths.ts` | ready | 77 | 97 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (2) |
| 0 | `packages/shared/src/link-preview.ts` | ready | 36 | 97 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/workspace-preferences.ts` | ready | 27 | 97 | napi-rs | Intl and locale-aware strings (1); Exceptions (1) |
| 0 | `packages/shared/src/adapter-login.ts` | ready | 22 | 96 | napi-rs | Insertion-ordered maps and object keys (2) |
| 0 | `packages/shared/src/ai-provider-routing.ts` | ready | 159 | 96 | napi-rs | Regex features the `regex` crate lacks (1); URL and encoding APIs (1) |
| 0 | `packages/shared/src/leading-user-command.ts` | ready | 31 | 95 | napi-rs | String offsets and slicing (2); Regexes built at runtime (2) |
| 0 | `packages/shared/src/agent-interaction-permissions.ts` | caution | 35 | 94 | napi-rs | Insertion-ordered maps and object keys (4) |
| 0 | `packages/shared/src/mcp-remote-headers.ts` | ready | 88 | 94 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/oauth-endpoint-url.ts` | ready | 102 | 94 | napi-rs | Regex features the `regex` crate lacks (2); URL and encoding APIs (3) |
| 0 | `packages/shared/src/onboarding-telemetry.ts` | ready | 358 | 94 | napi-rs | - |
| 0 | `packages/shared/src/github-skill-repository.ts` | ready | 25 | 93 | napi-rs | String offsets and slicing (1); URL and encoding APIs (1) |
| 0 | `packages/shared/src/heartbeat-inbox.ts` | ready | 15 | 93 | napi-rs | Date parsing (2); Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/run-failure-cause.ts` | ready | 28 | 92 | napi-rs | Regex features the `regex` crate lacks (4); String offsets and slicing (2) |
| 0 | `packages/shared/src/tool-call-progress.ts` | ready | 41 | 92 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/agent-observability.ts` | ready | 99 | 91 | napi-rs | Regex features the `regex` crate lacks (1); URL and encoding APIs (5) |
| 0 | `packages/shared/src/node-version.ts` | ready | 44 | 90 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/openrouter-attribution.ts` | ready | 33 | 89 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (6) |
| 0 | `packages/shared/src/telemetry/generated/` | ready | 782 | 89 | napi-rs | - |
| 0 | `packages/shared/src/aggregator-app-catalog.ts` | ready | 80 | 88 | napi-rs | Regex features the `regex` crate lacks (2); Intl and locale-aware strings (2) |
| 0 | `packages/shared/src/money.ts` | ready | 46 | 88 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/routine-suggestions.ts` | ready | 161 | 88 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/announcements.ts` | ready | 62 | 87 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 0 | `packages/shared/src/runtime-exposure/` | ready | 85 | 86 | napi-rs | Regex features the `regex` crate lacks (3); Regexes built at runtime (2) |
| 0 | `packages/shared/src/run-diagnostics.ts` | caution | 52 | 85 | napi-rs | Regex features the `regex` crate lacks (7); Insertion-ordered maps and object keys (3) |
| 0 | `packages/shared/src/humanize-connection.ts` | ready | 54 | 84 | napi-rs | String offsets and slicing (7); Regex features the `regex` crate lacks (5) |
| 0 | `packages/shared/src/environment-custom-images.ts` | ready | 103 | 83 | napi-rs | Regex features the `regex` crate lacks (10); Dynamic typing (8) |
| 0 | `packages/shared/src/responsibility-status-reports.ts` | ready | 122 | 83 | napi-rs | Date parsing (4); Regex features the `regex` crate lacks (2) |
| 0 | `packages/shared/src/slack-tools.ts` | ready | 484 | 82 | napi-rs | Regex features the `regex` crate lacks (2) |
| 0 | `packages/shared/src/env-file.ts` | ready | 143 | 81 | napi-rs | String offsets and slicing (7); Regex features the `regex` crate lacks (2) |
| 0 | `packages/shared/src/mcp-skills.ts` | ready | 124 | 81 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (2) |
| 0 | `packages/shared/src/provider-rate-limits.ts` | ready | 167 | 80 | napi-rs | Date parsing (6); String offsets and slicing (3) |
| 0 | `packages/shared/src/provider-failure.generated.ts` | ready | 101 | 79 | napi-rs | Regex features the `regex` crate lacks (1); Regexes built at runtime (1) |
| 0 | `packages/shared/src/connection-search.ts` | ready | 67 | 78 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/google-workspace-connectors.ts` | ready | 232 | 78 | napi-rs | String offsets and slicing (5); Insertion-ordered maps and object keys (17) |
| 0 | `packages/shared/src/customer-success.ts` | ready | 379 | 77 | napi-rs | Date parsing (1); Insertion-ordered maps and object keys (8) |
| 0 | `packages/shared/src/issue-references.ts` | ready | 155 | 69 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (2) |
| 0 | `packages/shared/src/mcp-apps.ts` | ready | 278 | 68 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (5) |
| 0 | `packages/shared/src/worktree-port-registry.ts` | ready | 382 | 67 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (1) |
| 0 | `packages/shared/src/project-mentions.ts` | ready | 226 | 56 | napi-rs | String offsets and slicing (7); Regex features the `regex` crate lacks (5) |
| 0 | `packages/shared/src/constants.ts` | ready | 1497 | 55 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/shared/src/frontmatter.ts` | caution | 552 | 53 | napi-rs | String offsets and slicing (19); Regex features the `regex` crate lacks (8) |
| 1 | `packages/shared/src/adapter-type.ts` | ready | 13 | 100 | napi-rs | - |
| 1 | `packages/shared/src/external-objects.ts` | caution | 46 | 100 | napi-rs | - |
| 1 | `packages/shared/src/issue-creation-source.ts` | ready | 28 | 100 | napi-rs | Dynamic typing (3) |
| 1 | `packages/shared/src/issue-write-denial.ts` | caution | 270 | 100 | napi-rs | - |
| 1 | `packages/shared/src/mcp-setup.ts` | ready | 59 | 100 | napi-rs | Insertion-ordered maps and object keys (1); URL and encoding APIs (1) |
| 1 | `packages/shared/src/tool-catalog-availability.ts` | caution | 11 | 100 | napi-rs | - |
| 1 | `packages/shared/src/network-bind.ts` | ready | 92 | 99 | napi-rs | - |
| 1 | `packages/shared/src/worktree-seed-source.ts` | ready | 178 | 98 | napi-rs | Regex features the `regex` crate lacks (1); Exceptions (25) |
| 1 | `packages/shared/src/agent-eligibility.ts` | caution | 236 | 95 | napi-rs | Insertion-ordered maps and object keys (6) |
| 1 | `packages/shared/src/aggregator-apps.ts` | ready | 46 | 94 | napi-rs | Regex features the `regex` crate lacks (1); URL and encoding APIs (1) |
| 1 | `packages/shared/src/antigravity-models.ts` | ready | 125 | 86 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 1 | `packages/shared/src/accounting.ts` | ready | 115 | 83 | napi-rs | Date parsing (3); Insertion-ordered maps and object keys (2) |
| 1 | `packages/shared/scripts/` | ready | 35 | 81 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 1 | `packages/shared/src/ai-connections.ts` | ready | 302 | 80 | napi-rs | Dynamic typing (5); Insertion-ordered maps and object keys (2) |
| 1 | `packages/shared/src/crash-points.ts` | caution | 148 | 75 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (2) |
| 1 | `packages/shared/src/telemetry/` | caution | 967 | 36 | napi-rs | String offsets and slicing (6); Async and promises (11) |
| 1 | `packages/shared/src/headless/` | caution | 1706 | 14 | napi-rs | String offsets and slicing (17); Regex features the `regex` crate lacks (3) |
| 1 | `packages/shared/src/cliplab/` | caution | 3901 | 0 | napi-rs | String offsets and slicing (15); Regex features the `regex` crate lacks (2) |
| 2 | `packages/shared/src/ai-connection-usage.ts` | ready | 46 | 100 | napi-rs | - |
| 2 | `packages/shared/src/subscriptions.ts` | ready | 98 | 100 | napi-rs | - |
| 2 | `packages/shared/src/decision-models.ts` | caution | 70 | 99 | napi-rs | Insertion-ordered maps and object keys (4) |
| 2 | `packages/shared/src/cloud-inference.ts` | ready | 227 | 95 | napi-rs | Exceptions (1); JSON round-trips (1) |
| 2 | `packages/shared/src/config-schema.ts` | ready | 302 | 95 | napi-rs | Insertion-ordered maps and object keys (3) |
| 2 | `packages/shared/src/external-objects-server.ts` | ready | 185 | 74 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (1) |
| 2 | `packages/shared/src/sdk/` | caution | 4248 | 0 | napi-rs | String offsets and slicing (27); Date parsing (6) |
| 3 | `packages/shared/src/fast-response.ts` | ready | 69 | 100 | napi-rs | - |
| 3 | `packages/shared/src/prompt-injection-prevention.ts` | ready | 58 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 3 | `packages/shared/src/ai-connection-router.ts` | ready | 88 | 91 | napi-rs | String offsets and slicing (2); Insertion-ordered maps and object keys (3) |
| 4 | `packages/shared/src/app-definitions.generated.ts` | ready | 115 | 100 | napi-rs | - |
| 4 | `packages/shared/src/connection-instructions.ts` | ready | 54 | 100 | napi-rs | - |
| 4 | `packages/shared/src/self-serve-mcp-research.ts` | ready | 9 | 100 | napi-rs | - |
| 4 | `packages/shared/src/question-set.ts` | caution | 70 | 97 | napi-rs | String offsets and slicing (2); Insertion-ordered maps and object keys (1) |
| 4 | `packages/shared/src/plugin-apps.ts` | ready | 57 | 96 | napi-rs | String offsets and slicing (3); Number semantics (2) |
| 4 | `packages/shared/src/feature-catalog.ts` | ready | 454 | 88 | napi-rs | Insertion-ordered maps and object keys (2); Exceptions (1) |
| 4 | `packages/shared/src/app-definitions.ts` | ready | 247 | 80 | napi-rs | Regexes built at runtime (1); Insertion-ordered maps and object keys (5) |
| 4 | `packages/shared/src/responsibility-metrics.ts` | ready | 281 | 79 | napi-rs | Date parsing (4); String offsets and slicing (1) |
| 4 | `packages/shared/src/responsibility-bars.ts` | ready | 597 | 74 | napi-rs | String offsets and slicing (2); Intl and locale-aware strings (1) |
| 4 | `packages/shared/src/routine-variables.ts` | ready | 113 | 74 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (2) |
| 4 | `packages/shared/src/responsibility-dashboard.ts` | ready | 476 | 70 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (16) |
| 4 | `packages/shared/src/responsibility-automation.ts` | ready | 530 | 68 | napi-rs | String offsets and slicing (6); Intl and locale-aware strings (1) |
| 4 | `packages/shared/src/types/` | caution | 13073 | 0 | napi-rs | Insertion-ordered maps and object keys (2) |
| 4 | `packages/shared/src/validators/` | caution | 11202 | 0 | napi-rs | String offsets and slicing (25); Regex features the `regex` crate lacks (25) |
| 5 | `packages/shared/src/adapter-auth-session.ts` | caution | 33 | 100 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (1) |
| 5 | `packages/shared/src/agent-configuration-resources.ts` | ready | 82 | 100 | napi-rs | - |
| 5 | `packages/shared/src/attention-audience.ts` | ready | 49 | 100 | napi-rs | - |
| 5 | `packages/shared/src/board-bootstrap.ts` | caution | 45 | 100 | napi-rs | - |
| 5 | `packages/shared/src/connection-setup-state.ts` | caution | 62 | 100 | napi-rs | - |
| 5 | `packages/shared/src/connector-availability.ts` | caution | 33 | 100 | napi-rs | - |
| 5 | `packages/shared/src/connector-identity.ts` | caution | 7 | 100 | napi-rs | String offsets and slicing (1) |
| 5 | `packages/shared/src/dot-invitations.ts` | ready | 24 | 100 | napi-rs | - |
| 5 | `packages/shared/src/google-sign-in-deployment.ts` | caution | 12 | 100 | napi-rs | - |
| 5 | `packages/shared/src/issue-attribution.ts` | caution | 38 | 100 | napi-rs | - |
| 5 | `packages/shared/src/muse-protocol.ts` | ready | 139 | 100 | napi-rs | URL and encoding APIs (1); JSON round-trips (1) |
| 5 | `packages/shared/src/runner-goal.ts` | ready | 119 | 100 | napi-rs | - |
| 5 | `packages/shared/src/setting-defaults.ts` | caution | 92 | 100 | napi-rs | Insertion-ordered maps and object keys (3); Exceptions (4) |
| 5 | `packages/shared/src/markdown-work-products.ts` | ready | 73 | 99 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (2) |
| 5 | `packages/shared/src/workspace-commands.ts` | ready | 218 | 99 | napi-rs | Dynamic typing (1); Insertion-ordered maps and object keys (1) |
| 5 | `packages/shared/src/execution-workspace-guards.ts` | caution | 15 | 98 | napi-rs | Dynamic typing (1); Insertion-ordered maps and object keys (1) |
| 5 | `packages/shared/src/environment-support.ts` | ready | 226 | 97 | napi-rs | Insertion-ordered maps and object keys (7) |
| 5 | `packages/shared/src/settings-visibility.ts` | caution | 122 | 95 | napi-rs | String offsets and slicing (2); Insertion-ordered maps and object keys (3) |
| 5 | `packages/shared/src/slack-app-manifest.ts` | ready | 139 | 94 | napi-rs | String offsets and slicing (2); Intl and locale-aware strings (1) |
| 5 | `packages/shared/src/case-handoffs.ts` | ready | 136 | 93 | napi-rs | Regex features the `regex` crate lacks (1); Dynamic typing (3) |
| 5 | `packages/shared/src/portability-zip.ts` | ready | 226 | 85 | napi-rs | String offsets and slicing (3); URL and encoding APIs (2) |
| 5 | `packages/shared/src/paperclip-peer.ts` | caution | 79 | 84 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 5 | `packages/shared/src/connection-routing.ts` | ready | 355 | 67 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (3) |
| 5 | `packages/shared/src/document-anchors.ts` | ready | 411 | 63 | napi-rs | String offsets and slicing (18); Regex features the `regex` crate lacks (7) |
| 6 | `packages/shared/src/grok-bot.ts` | ready | 37 | 100 | napi-rs | - |
| 6 | `packages/shared/src/muse-invitations.ts` | ready | 52 | 100 | napi-rs | - |
| 6 | `packages/shared/src/workflows.ts` | ready | 16 | 100 | napi-rs | - |
| 6 | `packages/shared/src/agent-configuration.ts` | ready | 61 | 97 | napi-rs | Insertion-ordered maps and object keys (2); JSON round-trips (1) |
| 7 | `packages/shared/src/index.ts` | caution | 3139 | 29 | napi-rs | - |

### 17. @paperclipai/adapter-utils (`packages/adapter-utils`, node, 264 test files, uses @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapter-utils/src/billing.ts` | ready | 33 | 100 | napi-rs | URL and encoding APIs (1); Exceptions (1) |
| 0 | `packages/adapter-utils/src/chat-file-delivery.ts` | ready | 55 | 100 | napi-rs | - |
| 0 | `packages/adapter-utils/src/connection-failure.ts` | ready | 49 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/adapter-utils/src/duplex-frame-codec.ts` | ready | 119 | 100 | napi-rs | Insertion-ordered maps and object keys (1); JSON round-trips (4) |
| 0 | `packages/adapter-utils/src/login-capability.ts` | caution | 73 | 100 | napi-rs | Callback-shaped APIs (4); Exceptions (8) |
| 0 | `packages/adapter-utils/src/login-runner-lifecycle.ts` | caution | 53 | 100 | napi-rs | Callback-shaped APIs (3); Async and promises (1) |
| 0 | `packages/adapter-utils/src/managed-ai-runtime-env.ts` | ready | 45 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/adapter-utils/src/model-facing-history.ts` | ready | 49 | 100 | napi-rs | Insertion-ordered maps and object keys (2); Reflection and prototypes (1) |
| 0 | `packages/adapter-utils/src/openrouter-attribution.ts` | ready | 1 | 100 | napi-rs | - |
| 0 | `packages/adapter-utils/src/provider-stopped-boundary.ts` | caution | 17 | 100 | napi-rs | Async and promises (2); Callback-shaped APIs (2) |
| 0 | `packages/adapter-utils/src/remote-pid-lock.ts` | ready | 34 | 100 | napi-rs | - |
| 0 | `packages/adapter-utils/src/sandbox-callback-bridge-body.ts` | ready | 32 | 100 | napi-rs | Exceptions (8) |
| 0 | `packages/adapter-utils/src/sandbox-install-command.ts` | ready | 38 | 100 | napi-rs | - |
| 0 | `packages/adapter-utils/src/test-fixtures/` | ready | 135 | 100 | napi-rs | String offsets and slicing (1) |
| 0 | `packages/adapter-utils/src/remote-execution-env.ts` | ready | 57 | 99 | napi-rs | Insertion-ordered maps and object keys (3); State outside the arguments (globals, environment) (1) |
| 0 | `packages/adapter-utils/src/sync-operation-schedule.ts` | caution | 40 | 99 | napi-rs | Async and promises (5); Callback-shaped APIs (1) |
| 0 | `packages/adapter-utils/src/execution-phase.ts` | caution | 23 | 97 | napi-rs | Callback-shaped APIs (4); Async and promises (2) |
| 0 | `packages/adapter-utils/src/paperclip-runner-permissions.ts` | ready | 249 | 97 | napi-rs | Reflection and prototypes (1); Exceptions (4) |
| 0 | `packages/adapter-utils/src/sandbox-shell.ts` | ready | 6 | 96 | napi-rs | - |
| 0 | `packages/adapter-utils/src/env-bindings.ts` | ready | 68 | 95 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (2) |
| 0 | `packages/adapter-utils/src/login-pty-transport.ts` | caution | 57 | 95 | napi-rs | Callback-shaped APIs (12); Async and promises (4) |
| 0 | `packages/adapter-utils/src/session-compaction.ts` | ready | 179 | 95 | napi-rs | Insertion-ordered maps and object keys (2) |
| 0 | `packages/adapter-utils/src/test-support/` | ready | 83 | 93 | napi-rs | Async and promises (12); State outside the arguments (globals, environment) (2) |
| 0 | `packages/adapter-utils/src/github-launcher.ts` | ready | 280 | 91 | napi-rs | Regex features the `regex` crate lacks (2); Insertion-ordered maps and object keys (2) |
| 0 | `packages/adapter-utils/src/exclude-patterns.ts` | ready | 28 | 90 | napi-rs | String offsets and slicing (3) |
| 0 | `packages/adapter-utils/src/duplex-observability.ts` | caution | 214 | 87 | napi-rs | Callback-shaped APIs (10); Insertion-ordered maps and object keys (3) |
| 0 | `packages/adapter-utils/src/agent-observability.ts` | ready | 91 | 81 | napi-rs | String offsets and slicing (3); Intl and locale-aware strings (1) |
| 0 | `packages/adapter-utils/src/runtime-progress.ts` | caution | 122 | 74 | napi-rs | Async and promises (9); Dynamic typing (6) |
| 0 | `packages/adapter-utils/src/sigv4-presigned-url.ts` | ready | 116 | 62 | napi-rs | Regex features the `regex` crate lacks (11); String offsets and slicing (8) |
| 0 | `packages/adapter-utils/src/workspace-manifest.ts` | ready | 195 | 51 | napi-rs | String offsets and slicing (11); Async and promises (11) |
| 0 | `packages/adapter-utils/src/local-process-sandbox.ts` | caution | 474 | 49 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 1 | `packages/adapter-utils/src/bridge-transport-contract.ts` | ready | 20 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 1 | `packages/adapter-utils/src/codex-shell-environment.ts` | ready | 28 | 98 | napi-rs | Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (6) |
| 1 | `packages/adapter-utils/src/codex-observability-home.ts` | ready | 49 | 96 | napi-rs | Async and promises (20); Exceptions (8) |
| 1 | `packages/adapter-utils/src/codex-observability-profile.ts` | ready | 43 | 95 | napi-rs | String offsets and slicing (2); Async and promises (5) |
| 1 | `packages/adapter-utils/src/workspace-git-stream.ts` | caution | 87 | 90 | napi-rs | String offsets and slicing (1); Async and promises (6) |
| 1 | `packages/adapter-utils/src/workspace-restore-diagnostics.ts` | caution | 251 | 59 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (2) |
| 1 | `packages/adapter-utils/src/command-redaction.ts` | ready | 259 | 58 | napi-rs | Regex features the `regex` crate lacks (10); Regexes built at runtime (9) |
| 2 | `packages/adapter-utils/src/git-workspace-sync.ts` | caution | 890 | 8 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (4) |
| 3 | `packages/adapter-utils/src/workspace-restore-teardown.ts` | caution | 30 | 97 | napi-rs | Async and promises (6); Callback-shaped APIs (3) |
| 3 | `packages/adapter-utils/src/startup-reuse.ts` | caution | 94 | 96 | napi-rs | Insertion-ordered maps and object keys (3); Async and promises (2) |
| 3 | `packages/adapter-utils/src/runner-connectivity.ts` | ready | 170 | 89 | napi-rs | Callback-shaped APIs (3); Async and promises (2) |
| 3 | `packages/adapter-utils/src/remote-text-file-sync.ts` | caution | 130 | 88 | napi-rs | Async and promises (4); Callback-shaped APIs (2) |
| 3 | `packages/adapter-utils/src/workspace-snapshot-thread.ts` | ready | 74 | 83 | napi-rs | Async and promises (11); State outside the arguments (globals, environment) (3) |
| 3 | `packages/adapter-utils/src/remote-managed-runtime.ts` | ready | 281 | 82 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (17) |
| 3 | `packages/adapter-utils/src/types.ts` | ready | 561 | 74 | napi-rs | Callback-shaped APIs (28) |
| 3 | `packages/adapter-utils/src/sandbox-run-log-stream.ts` | caution | 226 | 71 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (1) |
| 3 | `packages/adapter-utils/src/workspace-seed-cache.ts` | caution | 281 | 68 | napi-rs | String offsets and slicing (1); Async and promises (75) |
| 3 | `packages/adapter-utils/src/workspace-checkpoint.ts` | ready | 191 | 63 | napi-rs | String offsets and slicing (15); Async and promises (39) |
| 3 | `packages/adapter-utils/src/http2-bridge-server.ts` | caution | 729 | 43 | napi-rs | String offsets and slicing (4); Callback-shaped APIs (15) |
| 3 | `packages/adapter-utils/src/command-managed-runtime.ts` | caution | 521 | 39 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 3 | `packages/adapter-utils/src/workspace-restore-merge.ts` | caution | 656 | 12 | napi-rs | String offsets and slicing (3); Intl and locale-aware strings (1) |
| 3 | `packages/adapter-utils/src/acpx-engine/` | caution | 6673 | 0 | napi-rs | Regex features the `regex` crate lacks (13); String offsets and slicing (12) |
| 3 | `packages/adapter-utils/src/execution-target.ts` | caution | 3446 | 0 | napi-rs | String offsets and slicing (14); Async and promises (184) |
| 3 | `packages/adapter-utils/src/sandbox-callback-bridge.ts` | caution | 2006 | 0 | napi-rs | Regex features the `regex` crate lacks (6); Intl and locale-aware strings (2) |
| 3 | `packages/adapter-utils/src/sandbox-managed-runtime.ts` | caution | 1708 | 0 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (2) |
| 3 | `packages/adapter-utils/src/server-utils.ts` | caution | 4680 | 0 | napi-rs | String offsets and slicing (15); Intl and locale-aware strings (4) |
| 3 | `packages/adapter-utils/src/ssh.ts` | caution | 1995 | 0 | napi-rs | String offsets and slicing (4); Regexes built at runtime (1) |
| 4 | `packages/adapter-utils/src/api-billing-type.ts` | ready | 16 | 100 | napi-rs | - |
| 4 | `packages/adapter-utils/src/directory-merge-lock-diagnostics.ts` | caution | 49 | 100 | napi-rs | Exceptions (1) |
| 4 | `packages/adapter-utils/src/workspace-snapshot-thread-worker.ts` | ready | 26 | 99 | napi-rs | Async and promises (2); Exceptions (2) |
| 4 | `packages/adapter-utils/src/skill-library-manifest.ts` | ready | 32 | 97 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 4 | `packages/adapter-utils/src/ssh-conversation-state.ts` | caution | 46 | 95 | napi-rs | Async and promises (3); Callback-shaped APIs (1) |
| 4 | `packages/adapter-utils/src/workspace-restore-result.ts` | caution | 67 | 95 | napi-rs | String offsets and slicing (1); Async and promises (4) |
| 4 | `packages/adapter-utils/src/log-redaction.ts` | ready | 88 | 88 | napi-rs | Regex features the `regex` crate lacks (3); Insertion-ordered maps and object keys (1) |
| 4 | `packages/adapter-utils/src/usage-checkpoint.ts` | caution | 110 | 76 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (7) |
| 5 | `packages/adapter-utils/src/index.ts` | ready | 163 | 100 | napi-rs | - |

### 18. @paperclipai/adapter-claude-local (`packages/adapters/claude-local`, node, 33 test files, uses @paperclipai/adapter-utils, @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/claude-local/src/index.ts` | ready | 89 | 100 | napi-rs | - |
| 0 | `packages/adapters/claude-local/src/ui/` | caution | 204 | 100 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (3) |
| 1 | `packages/adapters/claude-local/src/server/` | caution | 5813 | 0 | napi-rs | Regex features the `regex` crate lacks (41); String offsets and slicing (25) |
| 2 | `packages/adapters/claude-local/src/cli/` | ready | 244 | 78 | napi-rs | String offsets and slicing (1); Async and promises (8) |

### 19. @paperclipai/adapter-codex-local (`packages/adapters/codex-local`, node, 56 test files, uses @paperclipai/adapter-utils, @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/codex-local/src/index.ts` | ready | 237 | 83 | napi-rs | Regex features the `regex` crate lacks (4); String offsets and slicing (3) |
| 1 | `packages/adapters/codex-local/src/server/` | caution | 6562 | 0 | napi-rs | String offsets and slicing (37); Regex features the `regex` crate lacks (35) |
| 2 | `packages/adapters/codex-local/src/ui/` | caution | 592 | 79 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 2 | `packages/adapters/codex-local/src/cli/` | ready | 313 | 70 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (1) |

### 20. @paperclipai/adapter-cursor-cloud (`packages/adapters/cursor-cloud`, node, 5 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/cursor-cloud/src/index.ts` | ready | 29 | 100 | napi-rs | - |
| 0 | `packages/adapters/cursor-cloud/src/ui/` | caution | 183 | 100 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (2) |
| 0 | `packages/adapters/cursor-cloud/src/server/` | caution | 828 | 59 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (34) |
| 1 | `packages/adapters/cursor-cloud/src/cli/` | caution | 42 | 99 | napi-rs | Dynamic typing (1); JSON round-trips (1) |

### 21. @paperclipai/adapter-cursor-local (`packages/adapters/cursor-local`, node, 14 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/cursor-local/src/index.ts` | ready | 88 | 100 | napi-rs | - |
| 0 | `packages/adapters/cursor-local/src/shared/` | ready | 23 | 95 | napi-rs | Regex features the `regex` crate lacks (1) |
| 1 | `packages/adapters/cursor-local/src/cli/` | ready | 277 | 87 | napi-rs | Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (1) |
| 1 | `packages/adapters/cursor-local/src/ui/` | caution | 383 | 82 | napi-rs | String offsets and slicing (2); Insertion-ordered maps and object keys (2) |
| 1 | `packages/adapters/cursor-local/src/server/` | caution | 1676 | 5 | napi-rs | String offsets and slicing (6); Regex features the `regex` crate lacks (5) |

### 22. @paperclipai/adapter-gemini-local (`packages/adapters/gemini-local`, node, 14 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/gemini-local/src/index.ts` | ready | 62 | 99 | napi-rs | - |
| 0 | `packages/adapters/gemini-local/src/cli/` | ready | 207 | 91 | napi-rs | Insertion-ordered maps and object keys (1); Callback-shaped APIs (1) |
| 1 | `packages/adapters/gemini-local/src/ui/` | caution | 286 | 97 | napi-rs | Insertion-ordered maps and object keys (2); Exceptions (3) |
| 1 | `packages/adapters/gemini-local/src/server/` | caution | 2004 | 0 | napi-rs | Regex features the `regex` crate lacks (9); String offsets and slicing (3) |

### 23. @paperclipai/adapter-grok-local (`packages/adapters/grok-local`, node, 14 test files, uses @paperclipai/adapter-utils, @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/grok-local/src/cli/` | ready | 51 | 100 | napi-rs | JSON round-trips (2); Exceptions (1) |
| 0 | `packages/adapters/grok-local/src/index.ts` | ready | 47 | 100 | napi-rs | - |
| 0 | `packages/adapters/grok-local/src/shared/` | ready | 38 | 99 | napi-rs | Regex features the `regex` crate lacks (2) |
| 1 | `packages/adapters/grok-local/src/ui/` | ready | 95 | 100 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (1) |
| 1 | `packages/adapters/grok-local/src/server/` | caution | 1975 | 0 | napi-rs | String offsets and slicing (10); Regex features the `regex` crate lacks (10) |

### 24. @paperclipai/hermes-paperclip-adapter (`packages/adapters/hermes`, node, 13 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/hermes/src/gateway/cli/` | ready | 14 | 100 | napi-rs | - |
| 0 | `packages/adapters/hermes/src/gateway/shared/` | ready | 6 | 100 | napi-rs | - |
| 0 | `packages/adapters/hermes/src/gateway/ui/` | caution | 66 | 100 | napi-rs | Regex features the `regex` crate lacks (2); Exceptions (1) |
| 0 | `packages/adapters/hermes/src/cli/` | ready | 35 | 97 | napi-rs | Regex features the `regex` crate lacks (2) |
| 0 | `packages/adapters/hermes/src/shared/` | ready | 46 | 96 | napi-rs | Regex features the `regex` crate lacks (3) |
| 0 | `packages/adapters/hermes/gateway-ui-parser.cjs` | ready | 66 | 94 | napi-rs | Regex features the `regex` crate lacks (2); Exceptions (1) |
| 0 | `packages/adapters/hermes/scripts/` | ready | 99 | 94 | napi-rs | Insertion-ordered maps and object keys (4); Exceptions (3) |
| 0 | `packages/adapters/hermes/ui-parser.cjs` | ready | 170 | 69 | napi-rs | Regex features the `regex` crate lacks (13); String offsets and slicing (3) |
| 0 | `packages/adapters/hermes/skills/paperclip-task-bridge/` | ready | 321 | 55 | napi-rs | String offsets and slicing (7); Async and promises (22) |
| 1 | `packages/adapters/hermes/src/ui/` | caution | 212 | 74 | napi-rs | Regex features the `regex` crate lacks (14); String offsets and slicing (3) |
| 1 | `packages/adapters/hermes/src/server/` | caution | 1277 | 2 | napi-rs | Regex features the `regex` crate lacks (20); String offsets and slicing (14) |
| 1 | `packages/adapters/hermes/src/gateway/server/` | caution | 1447 | 0 | napi-rs | String offsets and slicing (12); Regex features the `regex` crate lacks (11) |
| 2 | `packages/adapters/hermes/src/gateway/` | caution | 62 | 100 | napi-rs | - |
| 3 | `packages/adapters/hermes/src/index.ts` | caution | 132 | 100 | napi-rs | - |

### 25. @paperclipai/adapter-hermes-gateway (`packages/adapters/hermes-gateway`, portable, 0 test files, uses @paperclipai/hermes-paperclip-adapter)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/hermes-gateway/src/cli/` | ready | 1 | 100 | wasm-bindgen | - |
| 0 | `packages/adapters/hermes-gateway/src/index.ts` | ready | 7 | 100 | wasm-bindgen | - |
| 0 | `packages/adapters/hermes-gateway/src/server/` | ready | 9 | 100 | wasm-bindgen | - |
| 0 | `packages/adapters/hermes-gateway/src/ui/` | ready | 1 | 100 | wasm-bindgen | - |
| 0 | `packages/adapters/hermes-gateway/ui-parser.cjs` | ready | 1 | 100 | wasm-bindgen | - |

### 26. @paperclipai/adapter-kimi-local (`packages/adapters/kimi-local`, node, 10 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/kimi-local/src/index.ts` | ready | 59 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/adapters/kimi-local/src/cli/` | ready | 83 | 99 | napi-rs | Exceptions (3); JSON round-trips (3) |
| 1 | `packages/adapters/kimi-local/src/ui/` | caution | 163 | 91 | napi-rs | String offsets and slicing (3); Insertion-ordered maps and object keys (3) |
| 1 | `packages/adapters/kimi-local/src/server/` | caution | 1697 | 1 | napi-rs | Regex features the `regex` crate lacks (12); String offsets and slicing (8) |

### 27. @paperclipai/adapter-openclaw-gateway (`packages/adapters/openclaw-gateway`, node, 5 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/openclaw-gateway/src/cli/` | ready | 19 | 100 | napi-rs | - |
| 0 | `packages/adapters/openclaw-gateway/src/index.ts` | ready | 42 | 100 | napi-rs | - |
| 0 | `packages/adapters/openclaw-gateway/src/shared/` | ready | 14 | 98 | napi-rs | Regex features the `regex` crate lacks (1) |
| 0 | `packages/adapters/openclaw-gateway/src/server/` | caution | 1645 | 8 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (5) |
| 1 | `packages/adapters/openclaw-gateway/src/ui/` | caution | 145 | 94 | napi-rs | Regex features the `regex` crate lacks (2); Dynamic typing (2) |

### 28. @paperclipai/adapter-opencode-local (`packages/adapters/opencode-local`, node, 17 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/opencode-local/src/cli/` | ready | 104 | 96 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (2) |
| 0 | `packages/adapters/opencode-local/src/index.ts` | ready | 88 | 96 | napi-rs | String offsets and slicing (1) |
| 0 | `packages/adapters/opencode-local/src/ui/` | caution | 163 | 94 | napi-rs | Insertion-ordered maps and object keys (2); Exceptions (2) |
| 1 | `packages/adapters/opencode-local/src/server/` | caution | 2089 | 0 | napi-rs | String offsets and slicing (17); Regex features the `regex` crate lacks (6) |

### 29. @paperclipai/adapter-pi-local (`packages/adapters/pi-local`, node, 11 test files, uses @paperclipai/adapter-utils)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/adapters/pi-local/src/index.ts` | ready | 47 | 100 | napi-rs | - |
| 0 | `packages/adapters/pi-local/src/cli/` | ready | 93 | 99 | napi-rs | JSON round-trips (3); Exceptions (2) |
| 0 | `packages/adapters/pi-local/src/ui/` | caution | 272 | 96 | napi-rs | Insertion-ordered maps and object keys (2); JSON round-trips (6) |
| 1 | `packages/adapters/pi-local/src/server/` | caution | 1961 | 0 | napi-rs | String offsets and slicing (13); Regex features the `regex` crate lacks (7) |

### 30. @paperclipai/db (`packages/db`, node, 1070 test files, uses @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/db/src/run-event-payload.ts` | ready | 49 | 100 | napi-rs | Insertion-ordered maps and object keys (2); JSON round-trips (5) |
| 0 | `packages/db/src/statement-count.ts` | ready | 10 | 100 | napi-rs | State outside the arguments (globals, environment) (1) |
| 0 | `packages/db/src/table-size-estimates.ts` | ready | 164 | 100 | napi-rs | Insertion-ordered maps and object keys (1) |
| 0 | `packages/db/src/migration-safety-baseline.ts` | ready | 156 | 99 | napi-rs | - |
| 0 | `packages/db/src/embedded-postgres-error.ts` | ready | 83 | 95 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (2) |
| 0 | `packages/db/src/embedded-postgres-native.ts` | ready | 72 | 88 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (8) |
| 0 | `packages/db/src/embedded-postgres-lifecycle.ts` | caution | 41 | 87 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (5) |
| 0 | `packages/db/src/runtime-config.ts` | caution | 202 | 86 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 0 | `packages/db/src/test-process-tree.ts` | caution | 71 | 86 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (14) |
| 0 | `packages/db/src/check-migration-numbering.ts` | ready | 75 | 83 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (4) |
| 0 | `packages/db/src/work-signal-debug.ts` | ready | 122 | 74 | napi-rs | String offsets and slicing (6); Regex features the `regex` crate lacks (2) |
| 0 | `packages/db/src/test-postgres-owner.ts` | caution | 178 | 72 | napi-rs | Async and promises (28); Callback-shaped APIs (12) |
| 0 | `packages/db/src/prepared-queries.ts` | ready | 173 | 71 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `packages/db/src/response-capture.ts` | caution | 354 | 38 | napi-rs | Date parsing (7); Regex features the `regex` crate lacks (5) |
| 0 | `packages/db/src/migration-compatibility.ts` | caution | 565 | 23 | napi-rs | Regex features the `regex` crate lacks (48); String offsets and slicing (29) |
| 0 | `packages/db/src/backup-lib.ts` | caution | 995 | 8 | napi-rs | Date parsing (13); String offsets and slicing (5) |
| 1 | `packages/db/src/backup.ts` | ready | 84 | 94 | napi-rs | Async and promises (3); State outside the arguments (globals, environment) (1) |
| 1 | `packages/db/src/lazy-transaction-queries.ts` | caution | 54 | 89 | napi-rs | Reflection and prototypes (4); Callback-shaped APIs (2) |
| 1 | `packages/db/src/work-signals.ts` | ready | 230 | 68 | napi-rs | Async and promises (16); Insertion-ordered maps and object keys (14) |
| 1 | `packages/db/src/check-migration-safety.ts` | caution | 904 | 26 | napi-rs | Regex features the `regex` crate lacks (35); String offsets and slicing (32) |
| 1 | `packages/db/src/schema/` | caution | 12946 | 0 | napi-rs | - |
| 2 | `packages/db/src/client.ts` | caution | 1399 | 0 | napi-rs | Regex features the `regex` crate lacks (13); String offsets and slicing (5) |
| 3 | `packages/db/src/test-postgres-admin.ts` | ready | 62 | 80 | napi-rs | Async and promises (15); URL and encoding APIs (2) |
| 3 | `packages/db/src/migration-runtime.ts` | caution | 178 | 75 | napi-rs | Async and promises (23); Callback-shaped APIs (6) |
| 4 | `packages/db/src/migrate.ts` | ready | 23 | 96 | napi-rs | Async and promises (7); Exceptions (2) |
| 4 | `packages/db/src/migration-status.ts` | ready | 52 | 96 | napi-rs | Async and promises (4); Exceptions (2) |
| 4 | `packages/db/src/test-embedded-postgres.ts` | caution | 535 | 35 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 5 | `packages/db/src/index.ts` | ready | 71 | 100 | napi-rs | - |
| 5 | `packages/db/src/test-postgres-command.ts` | ready | 51 | 84 | napi-rs | String offsets and slicing (1); Async and promises (13) |
| 5 | `packages/db/scripts/` | blocked | 959 | 1 | napi-rs | String offsets and slicing (12); Dynamic code (eval, code built at runtime, computed import) (1) |

### 31. @paperclipai/mcp-server (`packages/mcp-server`, node, 1 test file, uses @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/mcp-server/src/config.ts` | ready | 34 | 97 | napi-rs | State outside the arguments (globals, environment) (1); Exceptions (2) |
| 1 | `packages/mcp-server/src/client.ts` | caution | 99 | 84 | napi-rs | String offsets and slicing (1); Async and promises (5) |
| 2 | `packages/mcp-server/src/format.ts` | ready | 28 | 100 | napi-rs | JSON round-trips (1) |
| 3 | `packages/mcp-server/src/tools.ts` | caution | 660 | 62 | napi-rs | Async and promises (55); Callback-shaped APIs (2) |
| 4 | `packages/mcp-server/src/index.ts` | ready | 26 | 95 | napi-rs | Async and promises (2) |
| 5 | `packages/mcp-server/src/stdio.ts` | ready | 6 | 100 | napi-rs | - |

### 32. @paperclipai/plugin-sdk (`packages/plugins/sdk`, node, 72 test files, uses @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/sdk/src/environment-runner-ingress-error.ts` | caution | 35 | 100 | napi-rs | Class inheritance (1); Exceptions (1) |
| 0 | `packages/plugins/sdk/src/environment-stop-error.ts` | caution | 41 | 100 | napi-rs | Insertion-ordered maps and object keys (1); Class inheritance (1) |
| 0 | `packages/plugins/sdk/src/environment-task-error.ts` | ready | 64 | 100 | napi-rs | Class inheritance (1); Exceptions (3) |
| 0 | `packages/plugins/sdk/src/workspace-operation-error.ts` | caution | 48 | 100 | napi-rs | Class inheritance (1); Exceptions (2) |
| 0 | `packages/plugins/sdk/src/bundlers.ts` | ready | 136 | 99 | napi-rs | - |
| 0 | `packages/plugins/sdk/src/environment-resume-error.ts` | ready | 54 | 99 | napi-rs | Insertion-ordered maps and object keys (4); Exceptions (1) |
| 0 | `packages/plugins/sdk/src/idle-drain.ts` | caution | 59 | 98 | napi-rs | Async and promises (2); Callback-shaped APIs (2) |
| 0 | `packages/plugins/sdk/src/workspace-provider.ts` | ready | 192 | 96 | napi-rs | Exceptions (5) |
| 0 | `packages/plugins/sdk/src/environment-creation-cleanup.ts` | caution | 102 | 92 | napi-rs | Dynamic typing (3); Insertion-ordered maps and object keys (2) |
| 0 | `packages/plugins/sdk/src/environment-sync-error.ts` | ready | 114 | 89 | napi-rs | Async and promises (6); Insertion-ordered maps and object keys (3) |
| 0 | `packages/plugins/sdk/src/dev-server.ts` | ready | 179 | 73 | napi-rs | Intl and locale-aware strings (1); Async and promises (24) |
| 1 | `packages/plugins/sdk/src/environment-acquire-error.ts` | ready | 43 | 100 | napi-rs | Exceptions (1) |
| 1 | `packages/plugins/sdk/src/dev-cli.ts` | ready | 39 | 93 | napi-rs | String offsets and slicing (1); Async and promises (4) |
| 1 | `packages/plugins/sdk/src/define-plugin.ts` | caution | 206 | 87 | napi-rs | Callback-shaped APIs (44); Reflection and prototypes (1) |
| 1 | `packages/plugins/sdk/src/environment-tasks.ts` | ready | 298 | 84 | napi-rs | Insertion-ordered maps and object keys (10); URL and encoding APIs (3) |
| 1 | `packages/plugins/sdk/src/types.ts` | ready | 1145 | 57 | napi-rs | Callback-shaped APIs (150) |
| 1 | `packages/plugins/sdk/src/protocol.ts` | caution | 1773 | 23 | napi-rs | String offsets and slicing (1); Dynamic typing (8) |
| 2 | `packages/plugins/sdk/src/invocation-tracer.ts` | caution | 48 | 96 | napi-rs | Callback-shaped APIs (3); Async and promises (2) |
| 2 | `packages/plugins/sdk/src/ui/` | keep | 641 | 81 | keep | Callback-shaped APIs (49); Exceptions (3) |
| 2 | `packages/plugins/sdk/src/host-client-factory.ts` | caution | 818 | 51 | napi-rs | Async and promises (117); Callback-shaped APIs (109) |
| 2 | `packages/plugins/sdk/src/testing.ts` | caution | 2796 | 0 | napi-rs | String offsets and slicing (21); Regex features the `regex` crate lacks (1) |
| 3 | `packages/plugins/sdk/src/worker-rpc-host.ts` | caution | 2051 | 3 | napi-rs | String offsets and slicing (2); Async and promises (180) |
| 4 | `packages/plugins/sdk/src/index.ts` | ready | 403 | 94 | napi-rs | - |

### 33. @paperclipai/create-paperclip-plugin (`packages/plugins/create-paperclip-plugin`, node, 1 test file, uses @paperclipai/plugin-sdk)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/create-paperclip-plugin/src/index.ts` | ready | 640 | 73 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 1 | `packages/plugins/create-paperclip-plugin/src/bin.ts` | caution | 50 | 100 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (3) |

### 34. @paperclipai/plugin-fake-sandbox (`packages/plugins/paperclip-plugin-fake-sandbox`, node, 1 test file, uses @paperclipai/plugin-sdk)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/paperclip-plugin-fake-sandbox/src/manifest.ts` | ready | 56 | 100 | napi-rs | - |
| 0 | `packages/plugins/paperclip-plugin-fake-sandbox/src/plugin.ts` | ready | 460 | 76 | napi-rs | Async and promises (32); Insertion-ordered maps and object keys (3) |
| 1 | `packages/plugins/paperclip-plugin-fake-sandbox/src/index.ts` | ready | 2 | 100 | napi-rs | - |
| 1 | `packages/plugins/paperclip-plugin-fake-sandbox/src/worker.ts` | ready | 4 | 100 | napi-rs | - |

### 35. @paperclipai/plugin-llm-wiki (`packages/plugins/plugin-llm-wiki`, node, 3 test files, uses @paperclipai/plugin-sdk)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/plugin-llm-wiki/src/templates.ts` | ready | 61 | 93 | napi-rs | Intl and locale-aware strings (1); URL and encoding APIs (4) |
| 0 | `packages/plugins/plugin-llm-wiki/src/ui/` | keep | 6617 | 0 | keep | String offsets and slicing (28); Regex features the `regex` crate lacks (10) |
| 1 | `packages/plugins/plugin-llm-wiki/src/manifest.ts` | ready | 582 | 90 | napi-rs | URL and encoding APIs (1) |
| 2 | `packages/plugins/plugin-llm-wiki/src/wiki/` | caution | 4660 | 0 | napi-rs | String offsets and slicing (41); Regex features the `regex` crate lacks (20) |
| 3 | `packages/plugins/plugin-llm-wiki/src/wiki.ts` | ready | 1 | 100 | napi-rs | - |
| 4 | `packages/plugins/plugin-llm-wiki/src/worker.ts` | ready | 998 | 57 | napi-rs | Async and promises (86); Dynamic typing (10) |

### 36. @paperclipai/plugin-workspace-diff (`packages/plugins/plugin-workspace-diff`, node, 6 test files, uses @paperclipai/plugin-sdk)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/plugins/plugin-workspace-diff/src/manifest.ts` | ready | 34 | 100 | napi-rs | - |
| 0 | `packages/plugins/plugin-workspace-diff/src/contracts.ts` | ready | 130 | 99 | napi-rs | Dynamic typing (1) |
| 0 | `packages/plugins/plugin-workspace-diff/scripts/` | ready | 22 | 97 | napi-rs | Async and promises (1) |
| 1 | `packages/plugins/plugin-workspace-diff/src/diff-model.ts` | ready | 127 | 100 | napi-rs | Insertion-ordered maps and object keys (2) |
| 1 | `packages/plugins/plugin-workspace-diff/src/workspace-diff.ts` | ready | 779 | 58 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 2 | `packages/plugins/plugin-workspace-diff/src/worker.ts` | ready | 96 | 98 | napi-rs | Async and promises (8); Exceptions (4) |
| 2 | `packages/plugins/plugin-workspace-diff/src/ui/` | keep | 760 | 60 | keep | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 3 | `packages/plugins/plugin-workspace-diff/src/index.ts` | ready | 2 | 100 | napi-rs | - |

### 37. @paperclipai/skills-catalog (`packages/skills-catalog`, node, 4 test files, uses @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/skills-catalog/src/frontmatter.ts` | ready | 8 | 100 | napi-rs | - |
| 0 | `packages/skills-catalog/src/types.ts` | ready | 53 | 100 | napi-rs | - |
| 1 | `packages/skills-catalog/src/index.ts` | ready | 30 | 100 | napi-rs | Insertion-ordered maps and object keys (2) |
| 1 | `packages/skills-catalog/src/catalog-builder.ts` | caution | 767 | 42 | napi-rs | String offsets and slicing (6); Intl and locale-aware strings (4) |
| 2 | `packages/skills-catalog/scripts/` | ready | 26 | 100 | napi-rs | Async and promises (2) |

### 38. @paperclipai/tailscale-https-broker (`packages/tailscale-https-broker`, node, 12 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/tailscale-https-broker/src/integers.ts` | ready | 33 | 100 | napi-rs | Exceptions (8) |
| 0 | `packages/tailscale-https-broker/scripts/` | ready | 46 | 99 | napi-rs | State outside the arguments (globals, environment) (1); Exceptions (3) |
| 0 | `packages/tailscale-https-broker/src/port-policy.ts` | ready | 30 | 95 | napi-rs | Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (1) |
| 0 | `packages/tailscale-https-broker/src/types.ts` | ready | 123 | 92 | napi-rs | - |
| 0 | `packages/tailscale-https-broker/src/strict-json.ts` | ready | 170 | 81 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 1 | `packages/tailscale-https-broker/src/authorization.ts` | ready | 55 | 100 | napi-rs | Class inheritance (1); Exceptions (6) |
| 1 | `packages/tailscale-https-broker/src/peercred.ts` | caution | 18 | 100 | napi-rs | Class inheritance (1); Callback-shaped APIs (1) |
| 1 | `packages/tailscale-https-broker/src/argv.ts` | ready | 49 | 98 | napi-rs | Regex features the `regex` crate lacks (1); Exceptions (5) |
| 1 | `packages/tailscale-https-broker/src/native-peercred.ts` | caution | 23 | 98 | napi-rs | Callback-shaped APIs (2); Exceptions (2) |
| 1 | `packages/tailscale-https-broker/src/audit.ts` | ready | 66 | 93 | napi-rs | String offsets and slicing (2); Callback-shaped APIs (1) |
| 1 | `packages/tailscale-https-broker/src/protocol.ts` | caution | 146 | 93 | napi-rs | Insertion-ordered maps and object keys (5); Class inheritance (1) |
| 1 | `packages/tailscale-https-broker/src/registry.ts` | ready | 125 | 89 | napi-rs | Date parsing (2); Insertion-ordered maps and object keys (1) |
| 1 | `packages/tailscale-https-broker/src/serve-config.ts` | ready | 132 | 83 | napi-rs | String offsets and slicing (2); Insertion-ordered maps and object keys (8) |
| 2 | `packages/tailscale-https-broker/src/config.ts` | caution | 46 | 100 | napi-rs | Exceptions (4) |
| 2 | `packages/tailscale-https-broker/src/broker-core.ts` | caution | 591 | 60 | napi-rs | Date parsing (4); Insertion-ordered maps and object keys (5) |
| 3 | `packages/tailscale-https-broker/src/index.ts` | ready | 11 | 100 | napi-rs | - |
| 3 | `packages/tailscale-https-broker/src/tailscale-cli.ts` | ready | 40 | 95 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 3 | `packages/tailscale-https-broker/src/socket-server.ts` | ready | 176 | 93 | napi-rs | Async and promises (2); Insertion-ordered maps and object keys (1) |
| 3 | `packages/tailscale-https-broker/src/proc-listener.ts` | ready | 93 | 89 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 4 | `packages/tailscale-https-broker/src/main.ts` | ready | 74 | 93 | napi-rs | Insertion-ordered maps and object keys (2); State outside the arguments (globals, environment) (2) |

### 39. @paperclipai/teams-catalog (`packages/teams-catalog`, node, 2 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `packages/teams-catalog/src/types.ts` | ready | 103 | 100 | napi-rs | - |
| 0 | `packages/teams-catalog/src/frontmatter.ts` | ready | 135 | 87 | napi-rs | String offsets and slicing (7); Regex features the `regex` crate lacks (1) |
| 1 | `packages/teams-catalog/src/index.ts` | ready | 32 | 100 | napi-rs | Insertion-ordered maps and object keys (2) |
| 1 | `packages/teams-catalog/src/catalog-builder.ts` | blocked | 834 | 41 | napi-rs | Intl and locale-aware strings (6); Regex features the `regex` crate lacks (1) |
| 2 | `packages/teams-catalog/scripts/` | ready | 20 | 100 | napi-rs | Async and promises (2) |

### 40. @paperclipai/server (`server`, node, 2121 test files, uses @paperclipai/adapter-utils, @paperclipai/adapter-claude-local, @paperclipai/adapter-codex-local, @paperclipai/adapter-cursor-cloud, @paperclipai/adapter-cursor-local, @paperclipai/adapter-gemini-local, @paperclipai/adapter-grok-local, @paperclipai/hermes-paperclip-adapter, @paperclipai/adapter-kimi-local, @paperclipai/adapter-openclaw-gateway, @paperclipai/adapter-opencode-local, @paperclipai/adapter-pi-local, @paperclipai/db, @paperclipai/paperclip-runner, @paperclipai/plugin-sdk, @paperclipai/shared, @paperclipai/skills-catalog)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `server/src/chat-webhook-public-url.ts` | ready | 22 | 100 | napi-rs | URL and encoding APIs (1); Exceptions (2) |
| 0 | `server/src/dev-watch-ignore.ts` | caution | 37 | 100 | napi-rs | Insertion-ordered maps and object keys (1); State outside the arguments (globals, environment) (1) |
| 0 | `server/src/embedded-postgres-owner.ts` | ready | 9 | 100 | napi-rs | Exceptions (1) |
| 0 | `server/src/env-file-policy.ts` | caution | 10 | 100 | napi-rs | State outside the arguments (globals, environment) (1) |
| 0 | `server/src/modules/active-run-watchdog/domain/` | ready | 62 | 100 | napi-rs | - |
| 0 | `server/src/modules/agent-lifecycle/domain/` | ready | 59 | 100 | napi-rs | Class inheritance (1); Exceptions (2) |
| 0 | `server/src/sentry-dsn.ts` | caution | 17 | 100 | napi-rs | State outside the arguments (globals, environment) (1) |
| 0 | `server/src/services/connectors/browser-use-cloud/` | ready | 27 | 100 | napi-rs | - |
| 0 | `server/src/services/connectors/enterpret/` | caution | 6 | 100 | napi-rs | - |
| 0 | `server/src/services/tool-access/applications/` | caution | 22 | 100 | napi-rs | - |
| 0 | `server/src/startup-refusals.ts` | ready | 31 | 100 | napi-rs | Class inheritance (1); State outside the arguments (globals, environment) (1) |
| 0 | `server/src/static-ui-cache.ts` | ready | 5 | 100 | napi-rs | - |
| 0 | `server/src/tracing-instance-host.ts` | caution | 5 | 100 | napi-rs | - |
| 0 | `server/src/url-utils.ts` | ready | 30 | 100 | napi-rs | URL and encoding APIs (2); Exceptions (2) |
| 0 | `server/src/vite-html-renderer.ts` | caution | 54 | 100 | napi-rs | Callback-shaped APIs (8) |
| 0 | `server/src/db-errors.ts` | ready | 32 | 99 | napi-rs | - |
| 0 | `server/src/first-admin-claim.ts` | caution | 48 | 99 | napi-rs | Async and promises (6); Callback-shaped APIs (1) |
| 0 | `server/src/sentry-run-failure-policy.ts` | caution | 5 | 99 | napi-rs | State outside the arguments (globals, environment) (1) |
| 0 | `server/src/services/connectors/braintrust/` | caution | 35 | 98 | napi-rs | Insertion-ordered maps and object keys (2) |
| 0 | `server/src/vendor/paperclip-runner/live/` | blocked | 19 | 98 | napi-rs | Dynamic code (eval, code built at runtime, computed import) (1); Async and promises (1) |
| 0 | `server/src/build-version.ts` | ready | 32 | 97 | napi-rs | Regex features the `regex` crate lacks (1); Callback-shaped APIs (1) |
| 0 | `server/src/telemetry-company-scope.ts` | ready | 47 | 97 | napi-rs | Callback-shaped APIs (2); Insertion-ordered maps and object keys (1) |
| 0 | `server/src/modules/execution-admission/domain/` | ready | 77 | 96 | napi-rs | Insertion-ordered maps and object keys (5); Dynamic typing (1) |
| 0 | `server/src/types/` | ready | 6 | 96 | napi-rs | - |
| 0 | `server/src/peer-version-check.ts` | ready | 70 | 95 | napi-rs | URL and encoding APIs (1); Exceptions (2) |
| 0 | `server/src/startup-recovery-state.ts` | ready | 25 | 95 | napi-rs | State outside the arguments (globals, environment) (6); Clock and random numbers (3) |
| 0 | `server/src/worktree-seed-manifest.ts` | ready | 45 | 95 | napi-rs | Insertion-ordered maps and object keys (1); Exceptions (1) |
| 0 | `server/src/errors.ts` | ready | 36 | 92 | napi-rs | Class inheritance (1) |
| 0 | `server/src/home-paths.ts` | ready | 74 | 92 | napi-rs | Exceptions (2) |
| 0 | `server/src/build-commit.ts` | ready | 38 | 91 | napi-rs | URL and encoding APIs (2); Callback-shaped APIs (1) |
| 0 | `server/src/embedded-postgres-supervisor.ts` | caution | 84 | 90 | napi-rs | Callback-shaped APIs (13); Async and promises (11) |
| 0 | `server/src/startup-recovery-timing.ts` | caution | 21 | 89 | napi-rs | Async and promises (2); Callback-shaped APIs (1) |
| 0 | `server/src/sentry-dynamic-import-provenance.ts` | ready | 54 | 88 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (4) |
| 0 | `server/src/database-retry.ts` | ready | 29 | 87 | napi-rs | Async and promises (4); Callback-shaped APIs (2) |
| 0 | `server/src/services/connectors/slack/evals/` | ready | 39 | 87 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (2) |
| 0 | `server/src/attachment-types.ts` | ready | 128 | 83 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (2) |
| 0 | `server/src/dev-server-status.ts` | ready | 307 | 82 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (5) |
| 0 | `server/src/ui-branding.ts` | caution | 196 | 81 | napi-rs | String offsets and slicing (11); State outside the arguments (globals, environment) (3) |
| 0 | `server/src/runtime-api.ts` | ready | 202 | 79 | napi-rs | Insertion-ordered maps and object keys (4); URL and encoding APIs (4) |
| 0 | `server/src/google-workspace-rest-tools/slides/` | ready | 519 | 78 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `server/src/services/scripts/` | ready | 180 | 78 | napi-rs | Async and promises (35); State outside the arguments (globals, environment) (4) |
| 0 | `server/src/log-redaction.ts` | ready | 120 | 76 | napi-rs | String offsets and slicing (3); Regexes built at runtime (1) |
| 0 | `server/src/event-loop-stall-monitor.ts` | ready | 246 | 73 | napi-rs | Date parsing (2); String offsets and slicing (1) |
| 0 | `server/src/vendor/paperclip-runner/` | blocked | 307 | 72 | napi-rs | Dynamic code (eval, code built at runtime, computed import) (2); Async and promises (2) |
| 0 | `server/src/shutdown.ts` | caution | 301 | 65 | napi-rs | String offsets and slicing (1); Async and promises (33) |
| 0 | `server/src/google-workspace-rest-tools/docs/` | ready | 789 | 61 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (2) |
| 0 | `server/src/google-workspace-rest-tools/drive/` | caution | 1219 | 33 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (5) |
| 0 | `server/src/google-workspace-rest-tools/sheets/` | caution | 800 | 32 | napi-rs | String offsets and slicing (9); Regex features the `regex` crate lacks (3) |
| 0 | `server/scripts/profile-tool-projection/` | blocked | 258 | 29 | napi-rs | Dynamic code (eval, code built at runtime, computed import) (4); String offsets and slicing (3) |
| 0 | `server/src/services/runtime-exposure/` | caution | 995 | 23 | napi-rs | String offsets and slicing (7); Regex features the `regex` crate lacks (1) |
| 0 | `server/src/google-workspace-rest-tools/gmail/` | caution | 1371 | 21 | napi-rs | Regex features the `regex` crate lacks (9); String offsets and slicing (5) |
| 0 | `server/src/redaction.ts` | caution | 993 | 13 | napi-rs | String offsets and slicing (17); Regex features the `regex` crate lacks (11) |
| 0 | `server/src/google-workspace-rest-tools/` | caution | 1015 | 7 | napi-rs | Regex features the `regex` crate lacks (6); String offsets and slicing (2) |
| 0 | `server/src/google-workspace-rest-tools/calendar/` | caution | 1833 | 0 | napi-rs | Date parsing (14); String offsets and slicing (8) |
| 1 | `server/src/run-task-ownership.ts` | caution | 23 | 100 | napi-rs | Exceptions (1) |
| 1 | `server/src/static-index-html.ts` | ready | 6 | 100 | napi-rs | - |
| 1 | `server/src/agent-run-cancellation.ts` | ready | 42 | 95 | napi-rs | Async and promises (3); Dynamic typing (1) |
| 1 | `server/src/runtime-tools-token.ts` | ready | 88 | 93 | napi-rs | Date parsing (1); State outside the arguments (globals, environment) (2) |
| 1 | `server/src/modules/execution-admission/application/` | caution | 35 | 91 | napi-rs | Async and promises (4); Callback-shaped APIs (3) |
| 1 | `server/src/agent-auth-jwt.ts` | ready | 176 | 86 | napi-rs | State outside the arguments (globals, environment) (6); JSON round-trips (3) |
| 1 | `server/src/dev-runner-worktree.ts` | ready | 130 | 83 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (2) |
| 1 | `server/src/server-info.ts` | ready | 194 | 78 | napi-rs | Date parsing (2); String offsets and slicing (1) |
| 1 | `server/src/version.ts` | ready | 186 | 77 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 1 | `server/src/modules/active-run-watchdog/application/` | caution | 546 | 58 | napi-rs | Date parsing (2); Async and promises (27) |
| 1 | `server/src/instrumentation.ts` | caution | 345 | 27 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (16) |
| 1 | `server/src/secrets/` | caution | 1875 | 0 | napi-rs | Regex features the `regex` crate lacks (9); String offsets and slicing (5) |
| 2 | `server/src/modules/execution-admission/` | caution | 10 | 100 | napi-rs | - |
| 2 | `server/src/services/native-runtime/providers/` | ready | 40 | 100 | napi-rs | JSON round-trips (2) |
| 2 | `server/src/config-file.ts` | caution | 66 | 98 | napi-rs | State outside the arguments (globals, environment) (1); Exceptions (5) |
| 2 | `server/src/http/` | caution | 28 | 98 | napi-rs | State outside the arguments (globals, environment) (1) |
| 2 | `server/src/paths.ts` | ready | 29 | 98 | napi-rs | State outside the arguments (globals, environment) (2) |
| 2 | `server/src/modules/active-run-watchdog/` | caution | 56 | 97 | napi-rs | Async and promises (1); Callback-shaped APIs (1) |
| 2 | `server/src/modules/run-dispatch/` | caution | 85 | 96 | napi-rs | - |
| 2 | `server/src/services/connectors/unikraft/` | ready | 88 | 96 | napi-rs | Async and promises (4); URL and encoding APIs (1) |
| 2 | `server/src/browser-tracing-config.ts` | caution | 81 | 94 | napi-rs | Callback-shaped APIs (2); URL and encoding APIs (2) |
| 2 | `server/src/managed-cloud-prerequisites.ts` | caution | 67 | 94 | napi-rs | URL and encoding APIs (2); Exceptions (4) |
| 2 | `server/src/modules/wake-queue/` | caution | 147 | 92 | napi-rs | Async and promises (5); Callback-shaped APIs (2) |
| 2 | `server/src/modules/wake-queue/domain/` | ready | 458 | 91 | napi-rs | Insertion-ordered maps and object keys (2) |
| 2 | `server/src/modules/execution-admission/adapters/` | caution | 151 | 85 | napi-rs | Async and promises (31); Insertion-ordered maps and object keys (3) |
| 2 | `server/src/board-claim.ts` | ready | 146 | 84 | napi-rs | Date parsing (1); Async and promises (17) |
| 2 | `server/src/services/chat-channels/speko/` | ready | 85 | 84 | napi-rs | Async and promises (11); Callback-shaped APIs (2) |
| 2 | `server/src/adapters/process/` | caution | 222 | 83 | napi-rs | Async and promises (14); Insertion-ordered maps and object keys (2) |
| 2 | `server/src/modules/run-dispatch/application/` | caution | 178 | 83 | napi-rs | String offsets and slicing (1); Callback-shaped APIs (10) |
| 2 | `server/src/telemetry.ts` | ready | 204 | 82 | napi-rs | State outside the arguments (globals, environment) (7); Async and promises (3) |
| 2 | `server/src/adapters/http/` | caution | 250 | 81 | napi-rs | Async and promises (5); Insertion-ordered maps and object keys (3) |
| 2 | `server/src/modules/agent-lifecycle/application/` | ready | 219 | 73 | napi-rs | Async and promises (32); Callback-shaped APIs (16) |
| 2 | `server/src/modules/run-dispatch/domain/` | ready | 759 | 73 | napi-rs | Date parsing (1); Dynamic typing (4) |
| 2 | `server/src/modules/agent-lifecycle/` | caution | 221 | 68 | napi-rs | Async and promises (43); Dynamic typing (4) |
| 2 | `server/src/sentry-links.ts` | caution | 90 | 68 | napi-rs | String offsets and slicing (2); Regexes built at runtime (1) |
| 2 | `server/src/services/connectors/supabase/` | ready | 218 | 68 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 2 | `server/src/services/tool-access/runtime/` | caution | 595 | 67 | napi-rs | Date parsing (1); Async and promises (16) |
| 2 | `server/src/config.ts` | caution | 431 | 66 | napi-rs | State outside the arguments (globals, environment) (64); URL and encoding APIs (2) |
| 2 | `server/src/services/connectors/slack/` | ready | 191 | 66 | napi-rs | Date parsing (2); Async and promises (42) |
| 2 | `server/src/modules/active-run-watchdog/adapters/` | caution | 658 | 64 | napi-rs | Async and promises (65); Insertion-ordered maps and object keys (12) |
| 2 | `server/src/services/connectors/vercel/` | ready | 276 | 63 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 2 | `server/src/sentry.ts` | caution | 387 | 58 | napi-rs | Async and promises (8); Insertion-ordered maps and object keys (5) |
| 2 | `server/src/services/connectors/onepassword/` | ready | 167 | 57 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (3) |
| 2 | `server/src/worktree-config.ts` | ready | 534 | 57 | napi-rs | String offsets and slicing (4); Regex features the `regex` crate lacks (2) |
| 2 | `server/src/services/grok-bot/` | ready | 483 | 55 | napi-rs | Date parsing (4); Async and promises (140) |
| 2 | `server/src/services/connectors/aws/` | ready | 525 | 51 | napi-rs | String offsets and slicing (2); Async and promises (23) |
| 2 | `server/src/services/tool-access/activity/` | caution | 659 | 50 | napi-rs | String offsets and slicing (3); Date parsing (1) |
| 2 | `server/src/services/chat-channels/runtime/` | caution | 619 | 31 | napi-rs | Date parsing (4); String offsets and slicing (1) |
| 2 | `server/src/modules/agent-lifecycle/adapters/` | caution | 762 | 29 | napi-rs | Date parsing (5); String offsets and slicing (1) |
| 2 | `server/src/services/posthog-direct/` | caution | 993 | 26 | napi-rs | String offsets and slicing (9); Date parsing (2) |
| 2 | `server/src/services/tool-access/profiles/` | caution | 1557 | 19 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 2 | `server/src/services/connectors/tailscale/` | caution | 635 | 18 | napi-rs | String offsets and slicing (4); Date parsing (3) |
| 2 | `server/src/auth/` | caution | 873 | 17 | napi-rs | Date parsing (2); String offsets and slicing (1) |
| 2 | `server/src/modules/run-dispatch/adapters/` | caution | 1619 | 17 | napi-rs | Date parsing (13); String offsets and slicing (1) |
| 2 | `server/src/modules/wake-queue/application/` | caution | 2267 | 8 | napi-rs | Async and promises (122); Callback-shaped APIs (94) |
| 2 | `server/src/services/connectors/slack/setup/` | caution | 1030 | 3 | napi-rs | Date parsing (9); Regex features the `regex` crate lacks (2) |
| 2 | `server/src/services/chat-channels/imessage-photon/` | caution | 1497 | 2 | napi-rs | Date parsing (5); String offsets and slicing (4) |
| 2 | `server/src/adapters/` | blocked | 1952 | 0 | napi-rs | Regex features the `regex` crate lacks (6); String offsets and slicing (3) |
| 2 | `server/src/lib/` | caution | 1209 | 0 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (3) |
| 2 | `server/src/middleware/` | caution | 3619 | 0 | napi-rs | Regex features the `regex` crate lacks (61); String offsets and slicing (25) |
| 2 | `server/src/modules/external-agents/` | caution | 2143 | 0 | napi-rs | Date parsing (26); String offsets and slicing (15) |
| 2 | `server/src/modules/wake-queue/adapters/` | caution | 2475 | 0 | napi-rs | Date parsing (2); Async and promises (279) |
| 2 | `server/src/realtime/` | caution | 2363 | 0 | napi-rs | String offsets and slicing (5); Regex features the `regex` crate lacks (2) |
| 2 | `server/src/routes/` | caution | 83894 | 0 | napi-rs | String offsets and slicing (73); Date parsing (50) |
| 2 | `server/src/services/` | blocked | 346813 | 0 | napi-rs | String offsets and slicing (941); Date parsing (742) |
| 2 | `server/src/services/chat-channels/` | caution | 11223 | 0 | napi-rs | Date parsing (25); String offsets and slicing (18) |
| 2 | `server/src/services/chat-channels/discord/` | caution | 2119 | 0 | napi-rs | String offsets and slicing (7); Date parsing (2) |
| 2 | `server/src/services/chat-channels/github/` | caution | 6007 | 0 | napi-rs | Date parsing (33); String offsets and slicing (11) |
| 2 | `server/src/services/chat-channels/inbound/` | caution | 4659 | 0 | napi-rs | Date parsing (16); String offsets and slicing (9) |
| 2 | `server/src/services/chat-channels/interactions/` | caution | 3180 | 0 | napi-rs | Date parsing (4); String offsets and slicing (1) |
| 2 | `server/src/services/chat-channels/microsoft-teams/` | caution | 2110 | 0 | napi-rs | Date parsing (7); String offsets and slicing (3) |
| 2 | `server/src/services/chat-channels/publications/` | caution | 3950 | 0 | napi-rs | String offsets and slicing (6); Date parsing (6) |
| 2 | `server/src/services/chat-channels/slack/` | caution | 8575 | 0 | napi-rs | Date parsing (51); String offsets and slicing (23) |
| 2 | `server/src/services/chat-channels/telegram/` | caution | 2410 | 0 | napi-rs | String offsets and slicing (6); Date parsing (5) |
| 2 | `server/src/services/connectors/` | caution | 3658 | 0 | napi-rs | Date parsing (7); Intl and locale-aware strings (4) |
| 2 | `server/src/services/heartbeat/` | caution | 38527 | 0 | napi-rs | Date parsing (68); String offsets and slicing (53) |
| 2 | `server/src/services/native-runtime/` | blocked | 85587 | 0 | napi-rs | String offsets and slicing (310); Regex features the `regex` crate lacks (146) |
| 2 | `server/src/services/photon/` | caution | 2010 | 0 | napi-rs | String offsets and slicing (8); Regex features the `regex` crate lacks (4) |
| 2 | `server/src/services/public-mcp/` | caution | 3794 | 0 | napi-rs | Date parsing (61); String offsets and slicing (20) |
| 2 | `server/src/services/recovery/` | caution | 14639 | 0 | napi-rs | Date parsing (75); String offsets and slicing (23) |
| 2 | `server/src/services/tool-access/` | caution | 2656 | 0 | napi-rs | String offsets and slicing (9); Regex features the `regex` crate lacks (9) |
| 2 | `server/src/services/tool-access/catalog/` | caution | 3273 | 0 | napi-rs | String offsets and slicing (7); Date parsing (6) |
| 2 | `server/src/services/tool-access/connections/` | caution | 4685 | 0 | napi-rs | Date parsing (14); String offsets and slicing (4) |
| 2 | `server/src/services/tool-access/oauth/` | caution | 7553 | 0 | napi-rs | Date parsing (22); Regex features the `regex` crate lacks (7) |
| 2 | `server/src/services/tool-access/token-broker/` | caution | 1671 | 0 | napi-rs | Date parsing (7); Regex features the `regex` crate lacks (4) |
| 2 | `server/src/services/voice/` | caution | 3075 | 0 | napi-rs | Date parsing (17); String offsets and slicing (14) |
| 2 | `server/src/storage/` | caution | 1666 | 0 | napi-rs | String offsets and slicing (9); Regex features the `regex` crate lacks (1) |
| 3 | `server/src/qualify-sandbox-runtime.ts` | ready | 70 | 96 | napi-rs | String offsets and slicing (1); Insertion-ordered maps and object keys (5) |
| 3 | `server/src/dev-native-runner-status.ts` | ready | 69 | 95 | napi-rs | Async and promises (7); Exceptions (1) |
| 3 | `server/src/startup-timeline.ts` | caution | 74 | 91 | napi-rs | Insertion-ordered maps and object keys (6); Async and promises (3) |
| 3 | `server/src/startup-banner.ts` | caution | 157 | 90 | napi-rs | String offsets and slicing (1); URL and encoding APIs (1) |
| 3 | `server/scripts/lib/` | ready | 110 | 85 | napi-rs | Async and promises (33); URL and encoding APIs (2) |
| 3 | `server/src/retained-ui-assets.ts` | ready | 127 | 83 | napi-rs | Async and promises (22); Callback-shaped APIs (4) |
| 3 | `server/src/qualify-cloud-configuration.ts` | caution | 45 | 82 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 3 | `server/src/maintenance/` | caution | 637 | 34 | napi-rs | String offsets and slicing (7); Async and promises (91) |
| 4 | `server/src/app.ts` | blocked | 1359 | 25 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (52) |
| 5 | `server/src/index.ts` | blocked | 2187 | 0 | napi-rs | String offsets and slicing (1); Dynamic code (eval, code built at runtime, computed import) (1) |
| 6 | `server/scripts/query-cost/` | caution | 464 | 4 | napi-rs | String offsets and slicing (17); Regex features the `regex` crate lacks (2) |
| 8 | `server/scripts/` | blocked | 8069 | 0 | napi-rs | String offsets and slicing (79); Dynamic code (eval, code built at runtime, computed import) (21) |

### 41. paperclipai (`cli`, node, 70 test files, uses @paperclipai/adapter-utils, @paperclipai/adapter-claude-local, @paperclipai/adapter-codex-local, @paperclipai/adapter-cursor-cloud, @paperclipai/adapter-cursor-local, @paperclipai/adapter-gemini-local, @paperclipai/adapter-grok-local, @paperclipai/hermes-paperclip-adapter, @paperclipai/adapter-kimi-local, @paperclipai/adapter-openclaw-gateway, @paperclipai/adapter-opencode-local, @paperclipai/adapter-pi-local, @paperclipai/db, @paperclipai/shared, @paperclipai/server)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `cli/src/adapters/http/` | ready | 10 | 100 | napi-rs | - |
| 0 | `cli/src/adapters/process/` | ready | 10 | 100 | napi-rs | - |
| 0 | `cli/src/sdk.ts` | ready | 1 | 100 | napi-rs | - |
| 1 | `cli/src/adapters/` | caution | 86 | 98 | napi-rs | Insertion-ordered maps and object keys (1) |
| 3 | `cli/src/utils/` | ready | 70 | 98 | napi-rs | Insertion-ordered maps and object keys (1); Async and promises (1) |
| 3 | `cli/src/config/` | ready | 696 | 53 | napi-rs | State outside the arguments (globals, environment) (13); Insertion-ordered maps and object keys (4) |
| 4 | `cli/src/runtime-info.ts` | ready | 75 | 100 | napi-rs | Exceptions (2); JSON round-trips (2) |
| 4 | `cli/src/prompts/` | ready | 635 | 74 | napi-rs | Async and promises (37); URL and encoding APIs (1) |
| 4 | `cli/src/install-store.ts` | ready | 455 | 57 | napi-rs | String offsets and slicing (4); Regexes built at runtime (1) |
| 4 | `cli/src/services/` | ready | 319 | 53 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 4 | `cli/src/client/` | caution | 897 | 5 | napi-rs | String offsets and slicing (4); Date parsing (2) |
| 5 | `cli/src/version.ts` | ready | 27 | 100 | napi-rs | Exceptions (1) |
| 5 | `cli/src/checks/` | caution | 943 | 53 | napi-rs | State outside the arguments (globals, environment) (24); Async and promises (18) |
| 6 | `cli/src/telemetry.ts` | caution | 41 | 98 | napi-rs | Async and promises (2); State outside the arguments (globals, environment) (1) |
| 7 | `cli/src/update-notice.ts` | ready | 20 | 97 | napi-rs | Async and promises (5); State outside the arguments (globals, environment) (1) |
| 7 | `cli/src/onboard-service.ts` | ready | 250 | 71 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (27) |
| 7 | `cli/src/commands/` | blocked | 10467 | 0 | napi-rs | String offsets and slicing (27); Regex features the `regex` crate lacks (14) |
| 7 | `cli/src/commands/board/` | caution | 4131 | 0 | napi-rs | String offsets and slicing (23); Regex features the `regex` crate lacks (4) |
| 7 | `cli/src/commands/client/` | caution | 12221 | 0 | napi-rs | String offsets and slicing (36); Intl and locale-aware strings (10) |
| 8 | `cli/src/index.ts` | ready | 285 | 93 | napi-rs | Async and promises (10); Insertion-ordered maps and object keys (1) |

### 42. @paperclipai/ui (`ui`, node, 637 test files, uses @paperclipai/adapter-utils, @paperclipai/adapter-claude-local, @paperclipai/adapter-codex-local, @paperclipai/adapter-cursor-cloud, @paperclipai/adapter-cursor-local, @paperclipai/adapter-gemini-local, @paperclipai/adapter-grok-local, @paperclipai/hermes-paperclip-adapter, @paperclipai/adapter-kimi-local, @paperclipai/adapter-openclaw-gateway, @paperclipai/adapter-opencode-local, @paperclipai/adapter-pi-local, @paperclipai/plugin-sdk, @paperclipai/shared)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `ui/src/bootstrapSetup.ts` | ready | 1 | 100 | napi-rs | - |
| 0 | `ui/src/test-support/` | ready | 1 | 100 | napi-rs | - |
| 0 | `ui/storybook/support/artifact-cards/` | keep | 49 | 100 | keep | - |
| 0 | `ui/storybook/support/decision-models/` | ready | 20 | 100 | napi-rs | Clock and random numbers (2) |
| 0 | `ui/storybook/support/html-artifacts/` | ready | 26 | 100 | napi-rs | - |
| 0 | `ui/storybook/support/observability/` | ready | 19 | 100 | napi-rs | - |
| 0 | `ui/storybook/support/workspace-finalization-recovery/` | keep | 33 | 100 | keep | - |
| 0 | `ui/storybook/support/mcp-app/` | ready | 153 | 99 | napi-rs | - |
| 0 | `ui/vitest.setup.ts` | ready | 75 | 95 | napi-rs | Reflection and prototypes (5); Insertion-ordered maps and object keys (1) |
| 0 | `ui/src/components/icons/` | keep | 11 | 85 | keep | - |
| 0 | `ui/public/` | ready | 132 | 83 | napi-rs | Regex features the `regex` crate lacks (1); Async and promises (17) |
| 0 | `ui/src/lib/timeline/` | ready | 302 | 65 | napi-rs | Date parsing (6); String offsets and slicing (2) |
| 0 | `ui/src/i18n/` | ready | 152 | 62 | napi-rs | Regex features the `regex` crate lacks (10); String offsets and slicing (2) |
| 1 | `ui/src/adapters/claude-local/` | keep | 291 | 100 | keep | - |
| 1 | `ui/src/adapters/cursor-cloud/` | ready | 13 | 100 | napi-rs | - |
| 1 | `ui/src/adapters/cursor/` | keep | 60 | 100 | keep | - |
| 1 | `ui/src/adapters/gemini-local/` | keep | 206 | 100 | keep | - |
| 1 | `ui/src/adapters/grok-local/` | keep | 63 | 100 | keep | - |
| 1 | `ui/src/adapters/hermes-local/` | ready | 10 | 100 | napi-rs | - |
| 1 | `ui/src/adapters/http/` | keep | 61 | 100 | keep | - |
| 1 | `ui/src/adapters/kimi-local/` | keep | 66 | 100 | keep | - |
| 1 | `ui/src/adapters/opencode-local/` | keep | 83 | 100 | keep | - |
| 1 | `ui/src/adapters/pi-local/` | keep | 60 | 100 | keep | - |
| 1 | `ui/src/adapters/process/` | keep | 106 | 100 | keep | - |
| 1 | `ui/src/components/agent-detail/` | keep | 98 | 96 | keep | Callback-shaped APIs (1) |
| 1 | `ui/src/adapters/hermes-gateway/` | keep | 242 | 94 | keep | Callback-shaped APIs (2); JSON round-trips (1) |
| 1 | `ui/src/components/routine-triggers/` | keep | 198 | 92 | keep | Async and promises (2); Exceptions (1) |
| 1 | `ui/src/pages/org-chart/` | ready | 173 | 90 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 1 | `ui/src/components/issue-output/` | keep | 359 | 89 | keep | Callback-shaped APIs (4) |
| 1 | `ui/src/components/skills/` | keep | 188 | 88 | keep | Callback-shaped APIs (3) |
| 1 | `ui/src/components/prompt-injection-prevention/` | keep | 123 | 87 | keep | Callback-shaped APIs (5); Async and promises (2) |
| 1 | `ui/src/components/primary-agent/` | keep | 155 | 85 | keep | Callback-shaped APIs (2); Clock and random numbers (4) |
| 1 | `ui/src/adapters/codex-local/` | keep | 893 | 83 | keep | Insertion-ordered maps and object keys (1) |
| 1 | `ui/src/adapters/openclaw-gateway/` | keep | 443 | 81 | keep | Callback-shaped APIs (3); Dynamic typing (2) |
| 1 | `ui/src/components/interrupt-handoff/` | keep | 314 | 78 | keep | String offsets and slicing (1); Callback-shaped APIs (5) |
| 1 | `ui/src/components/decision-models/` | keep | 162 | 75 | keep | Callback-shaped APIs (3); Insertion-ordered maps and object keys (2) |
| 1 | `ui/src/components/observability/` | keep | 189 | 74 | keep | Intl and locale-aware strings (1); Date parsing (1) |
| 1 | `ui/src/components/fast-responses/` | keep | 474 | 73 | keep | Callback-shaped APIs (4); Async and promises (2) |
| 1 | `ui/src/components/cases/` | keep | 301 | 72 | keep | Date parsing (1); Callback-shaped APIs (3) |
| 1 | `ui/src/components/actions/` | keep | 261 | 71 | keep | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 1 | `ui/src/pages/apps/chat/slack/` | keep | 368 | 68 | keep | Async and promises (31); Callback-shaped APIs (9) |
| 1 | `ui/src/components/task-detail/` | keep | 386 | 63 | keep | String offsets and slicing (2); Intl and locale-aware strings (1) |
| 1 | `ui/src/lib/agent-configuration/` | ready | 566 | 58 | napi-rs | Async and promises (32); Insertion-ordered maps and object keys (24) |
| 1 | `ui/src/components/agents/` | keep | 335 | 57 | keep | Async and promises (15); Insertion-ordered maps and object keys (7) |
| 1 | `ui/src/components/access/` | keep | 543 | 56 | keep | String offsets and slicing (2); Intl and locale-aware strings (1) |
| 1 | `ui/src/pages/agent-detail/` | keep | 698 | 45 | keep | String offsets and slicing (4); Date parsing (3) |
| 1 | `ui/src/adapters/paperclip-runner/` | caution | 816 | 43 | napi-rs | String offsets and slicing (31); Regex features the `regex` crate lacks (1) |
| 1 | `ui/src/components/design-sandbox/` | keep | 499 | 42 | keep | String offsets and slicing (7); Regex features the `regex` crate lacks (2) |
| 1 | `ui/src/components/search/` | keep | 1163 | 39 | keep | String offsets and slicing (4); Regex features the `regex` crate lacks (1) |
| 1 | `ui/src/components/mcp-app/` | keep | 844 | 37 | keep | String offsets and slicing (2); Regex features the `regex` crate lacks (1) |
| 1 | `ui/src/components/timeline/` | keep | 917 | 37 | keep | Date parsing (7); Intl and locale-aware strings (2) |
| 1 | `ui/src/features/connections/remote-mcp/` | keep | 729 | 35 | keep | String offsets and slicing (1); Callback-shaped APIs (18) |
| 1 | `ui/src/pages/agent-skills/` | keep | 895 | 34 | keep | Date parsing (4); String offsets and slicing (2) |
| 1 | `ui/src/components/voice/` | keep | 521 | 33 | keep | Intl and locale-aware strings (2); Date parsing (2) |
| 1 | `ui/src/components/skill-studio/` | keep | 1128 | 31 | keep | Intl and locale-aware strings (1); Callback-shaped APIs (34) |
| 1 | `ui/src/components/artifacts/v1/` | keep | 1023 | 28 | keep | Date parsing (7); Intl and locale-aware strings (4) |
| 1 | `ui/src/components/onboarding/` | keep | 1427 | 24 | keep | String offsets and slicing (1); Callback-shaped APIs (17) |
| 1 | `ui/src/components/side-panel/` | keep | 1237 | 24 | keep | String offsets and slicing (4); Callback-shaped APIs (19) |
| 1 | `ui/src/components/folders/` | keep | 1878 | 20 | keep | Regex features the `regex` crate lacks (1); Intl and locale-aware strings (1) |
| 1 | `ui/src/components/run-log/` | keep | 1038 | 20 | keep | Intl and locale-aware strings (4); Regex features the `regex` crate lacks (2) |
| 1 | `ui/src/components/artifacts/` | keep | 1645 | 6 | keep | String offsets and slicing (3); Regex features the `regex` crate lacks (2) |
| 1 | `ui/src/components/chat/` | keep | 1660 | 4 | keep | Date parsing (6); String offsets and slicing (3) |
| 1 | `ui/src/lib/browser-tracing/` | keep | 931 | 3 | keep | String offsets and slicing (2); Regexes built at runtime (1) |
| 1 | `ui/src/pages/skills/` | keep | 1579 | 3 | keep | String offsets and slicing (7); Intl and locale-aware strings (4) |
| 1 | `ui/src/adapters/` | keep | 1640 | 0 | keep | String offsets and slicing (3); Regex features the `regex` crate lacks (3) |
| 1 | `ui/src/api/` | keep | 7768 | 0 | keep | Date parsing (10); String offsets and slicing (8) |
| 1 | `ui/src/components/` | keep | 100712 | 0 | keep | String offsets and slicing (284); Date parsing (129) |
| 1 | `ui/src/components/ai-connections/` | keep | 2742 | 0 | keep | Regex features the `regex` crate lacks (5); Intl and locale-aware strings (2) |
| 1 | `ui/src/components/coordinator/` | keep | 1734 | 0 | keep | Intl and locale-aware strings (21); Date parsing (20) |
| 1 | `ui/src/components/environment-variables-editor/` | keep | 2029 | 0 | keep | String offsets and slicing (11); Regex features the `regex` crate lacks (4) |
| 1 | `ui/src/components/issue-properties/` | keep | 5761 | 0 | keep | String offsets and slicing (29); Date parsing (12) |
| 1 | `ui/src/components/new-agent/` | keep | 3211 | 0 | keep | Date parsing (5); Regex features the `regex` crate lacks (1) |
| 1 | `ui/src/components/responsibilities/` | keep | 10668 | 0 | keep | String offsets and slicing (23); Intl and locale-aware strings (11) |
| 1 | `ui/src/components/routine-page/` | keep | 2139 | 0 | keep | Intl and locale-aware strings (6); Date parsing (5) |
| 1 | `ui/src/components/task-chat/` | keep | 20910 | 0 | keep | String offsets and slicing (96); Regex features the `regex` crate lacks (42) |
| 1 | `ui/src/components/task-side-panel/` | keep | 1979 | 0 | keep | Date parsing (5); String offsets and slicing (4) |
| 1 | `ui/src/components/transcript/` | keep | 4214 | 0 | keep | String offsets and slicing (32); Regex features the `regex` crate lacks (11) |
| 1 | `ui/src/components/ui/` | keep | 2394 | 0 | keep | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 1 | `ui/src/context/` | keep | 4132 | 0 | keep | String offsets and slicing (6); Date parsing (2) |
| 1 | `ui/src/features/connections/` | keep | 7160 | 0 | keep | Regex features the `regex` crate lacks (2); Regexes built at runtime (2) |
| 1 | `ui/src/hooks/` | keep | 7837 | 0 | keep | Date parsing (41); String offsets and slicing (15) |
| 1 | `ui/src/lib/` | keep | 34349 | 0 | keep | String offsets and slicing (317); Date parsing (139) |
| 1 | `ui/src/lib/analytics/` | keep | 1400 | 0 | keep | String offsets and slicing (33); Regex features the `regex` crate lacks (17) |
| 1 | `ui/src/pages/` | keep | 81275 | 0 | keep | String offsets and slicing (183); Date parsing (119) |
| 1 | `ui/src/pages/apps/` | keep | 6913 | 0 | keep | Regex features the `regex` crate lacks (13); Intl and locale-aware strings (13) |
| 1 | `ui/src/pages/apps/app-detail/` | keep | 4600 | 0 | keep | String offsets and slicing (11); Date parsing (9) |
| 1 | `ui/src/pages/apps/chat/` | keep | 8709 | 0 | keep | String offsets and slicing (21); Date parsing (5) |
| 1 | `ui/src/pages/audit/` | keep | 2101 | 0 | keep | Date parsing (12); String offsets and slicing (4) |
| 1 | `ui/src/pages/secrets/` | keep | 3622 | 0 | keep | String offsets and slicing (11); Intl and locale-aware strings (5) |
| 1 | `ui/src/pages/tools/` | keep | 4534 | 0 | keep | String offsets and slicing (7); Date parsing (5) |
| 1 | `ui/src/pages/tools/profiles/` | keep | 2944 | 0 | keep | String offsets and slicing (4); Intl and locale-aware strings (2) |
| 1 | `ui/src/plugins/` | keep | 2592 | 0 | keep | Intl and locale-aware strings (4); String offsets and slicing (2) |
| 2 | `ui/storybook/stories/developer-labs/` | keep | 97 | 100 | keep | - |
| 2 | `ui/storybook/stories/companies/prompt-injection-prevention/` | keep | 40 | 99 | keep | - |
| 2 | `ui/storybook/prototypes/google-workspace/` | keep | 69 | 97 | keep | - |
| 2 | `ui/storybook/support/workspace-branch-recovery/` | caution | 13 | 97 | napi-rs | Async and promises (3); Exceptions (1) |
| 2 | `ui/storybook/prototypes/agent-chat-sidebar/` | keep | 36 | 96 | keep | String offsets and slicing (1) |
| 2 | `ui/storybook/stories/companies/fast-responses/` | keep | 180 | 96 | keep | - |
| 2 | `ui/src/connect-model-preview-main.tsx` | keep | 46 | 95 | keep | Dynamic typing (1); URL and encoding APIs (1) |
| 2 | `ui/storybook/prototypes/tool-rows/` | keep | 129 | 95 | keep | String offsets and slicing (1) |
| 2 | `ui/storybook/support/workspace-file-recovery/` | keep | 51 | 95 | keep | Async and promises (1); URL and encoding APIs (1) |
| 2 | `ui/storybook/prototypes/slack-avatar/` | keep | 75 | 94 | keep | Async and promises (1); Exceptions (1) |
| 2 | `ui/storybook/stories/documents-artifacts/artifact-cards/` | keep | 413 | 94 | keep | - |
| 2 | `ui/storybook/support/external-agent-invite/` | keep | 150 | 93 | keep | Callback-shaped APIs (2); Async and promises (1) |
| 2 | `ui/storybook/support/speko/` | keep | 48 | 93 | keep | JSON round-trips (1) |
| 2 | `ui/storybook/stories/recovery/workspace-finalization-recovery/` | keep | 91 | 91 | keep | Async and promises (7) |
| 2 | `ui/storybook/prototypes/completed-activity/` | keep | 354 | 90 | keep | - |
| 2 | `ui/storybook/support/feature-map/` | keep | 167 | 88 | keep | URL and encoding APIs (2); Insertion-ordered maps and object keys (1) |
| 2 | `ui/storybook/prototypes/recovery-notice/` | keep | 92 | 87 | keep | Async and promises (5); Insertion-ordered maps and object keys (1) |
| 2 | `ui/storybook/support/thread-human-identity/` | ready | 42 | 86 | napi-rs | Date parsing (6); Insertion-ordered maps and object keys (2) |
| 2 | `ui/storybook/support/private-tasks/` | keep | 85 | 85 | keep | Async and promises (9); Exceptions (1) |
| 2 | `ui/src/connect-flow-preview-main.tsx` | keep | 365 | 83 | keep | Callback-shaped APIs (1); URL and encoding APIs (1) |
| 2 | `ui/storybook/stories/teams/` | keep | 357 | 82 | keep | Date parsing (2); Regex features the `regex` crate lacks (1) |
| 2 | `ui/storybook/prototypes/runner-activity/` | keep | 340 | 80 | keep | String offsets and slicing (1); Insertion-ordered maps and object keys (1) |
| 2 | `ui/storybook/stories/companies/decision-models/` | keep | 154 | 77 | keep | String offsets and slicing (1); Async and promises (13) |
| 2 | `ui/storybook/stories/companies/observability/` | keep | 137 | 76 | keep | String offsets and slicing (1); Async and promises (25) |
| 2 | `ui/storybook/support/primary-agent/` | keep | 254 | 74 | keep | Date parsing (2); Insertion-ordered maps and object keys (1) |
| 2 | `ui/src/artifact-directions/frames/` | keep | 882 | 72 | keep | Callback-shaped APIs (2) |
| 2 | `ui/storybook/support/credential-access/` | keep | 108 | 72 | keep | Date parsing (7); String offsets and slicing (2) |
| 2 | `ui/storybook/stories/agents/codex-runner/` | keep | 286 | 70 | keep | Regex features the `regex` crate lacks (1); Async and promises (97) |
| 2 | `ui/storybook/stories/documents-artifacts/html-artifacts/` | keep | 205 | 70 | keep | Date parsing (3); Async and promises (11) |
| 2 | `ui/storybook/support/github-bot-management/` | keep | 421 | 69 | keep | String offsets and slicing (4); Async and promises (3) |
| 2 | `ui/storybook/stories/budgets-costs/costs/` | keep | 195 | 67 | keep | String offsets and slicing (1); Async and promises (38) |
| 2 | `ui/src/wizard-preview-main.tsx` | keep | 185 | 65 | keep | Date parsing (2); State outside the arguments (globals, environment) (6) |
| 2 | `ui/storybook/support/artifact-upload/` | keep | 204 | 65 | keep | Date parsing (4); Regex features the `regex` crate lacks (1) |
| 2 | `ui/storybook/stories/chat-channels/chat-management/` | keep | 214 | 64 | keep | String offsets and slicing (1); Date parsing (1) |
| 2 | `ui/storybook/prototypes/composer-model-picker/` | keep | 507 | 63 | keep | Regex features the `regex` crate lacks (3); String offsets and slicing (2) |
| 2 | `ui/storybook/prototypes/project-repos/` | keep | 271 | 62 | keep | String offsets and slicing (2); Date parsing (2) |
| 2 | `ui/storybook/prototypes/originating-tasks/` | keep | 235 | 57 | keep | Date parsing (11); String offsets and slicing (2) |
| 2 | `ui/storybook/stories/agents/grok-bot/` | keep | 263 | 53 | keep | Date parsing (9); String offsets and slicing (1) |
| 2 | `ui/src/pages/apps/gateways/panels/` | keep | 1066 | 39 | keep | Date parsing (5); String offsets and slicing (2) |
| 2 | `ui/storybook/support/design-proposals/swarm-activity/` | keep | 843 | 30 | keep | Regex features the `regex` crate lacks (9); Intl and locale-aware strings (5) |
| 2 | `ui/storybook/prototypes/github-chat/` | keep | 2542 | 21 | keep | Callback-shaped APIs (10); Insertion-ordered maps and object keys (2) |
| 2 | `ui/storybook/stories/foundations/` | keep | 2110 | 18 | keep | Date parsing (12); String offsets and slicing (1) |
| 2 | `ui/src/pages/apps/gateways/` | keep | 1476 | 12 | keep | String offsets and slicing (4); Date parsing (2) |
| 2 | `ui/src/pages/StatusCards/` | keep | 1667 | 3 | keep | String offsets and slicing (6); Date parsing (3) |
| 2 | `ui/src/artifact-directions/` | keep | 922 | 0 | keep | Intl and locale-aware strings (3); Date parsing (3) |
| 2 | `ui/storybook/prototypes/` | keep | 1854 | 0 | keep | Intl and locale-aware strings (8); String offsets and slicing (5) |
| 3 | `ui/storybook/stories/overview/` | keep | 19 | 100 | keep | - |
| 3 | `ui/storybook/stories/secrets/credential-access/` | keep | 67 | 100 | keep | JSON round-trips (1) |
| 3 | `ui/storybook/stories/documents-artifacts/artifact-upload/` | keep | 95 | 98 | keep | - |
| 3 | `ui/storybook/prototypes/chat-entry/` | keep | 75 | 93 | keep | Callback-shaped APIs (2); Exceptions (1) |
| 3 | `ui/storybook/stories/recovery/workspace-branch-recovery/` | keep | 80 | 89 | keep | Async and promises (15); Exceptions (1) |
| 3 | `ui/src/App.tsx` | keep | 849 | 81 | keep | URL and encoding APIs (3); State outside the arguments (globals, environment) (1) |
| 3 | `ui/storybook/stories/agents/external-agent-invite/` | keep | 196 | 79 | keep | Async and promises (41); Insertion-ordered maps and object keys (1) |
| 3 | `ui/storybook/stories/agents/primary-agent/` | keep | 347 | 78 | keep | Async and promises (96) |
| 3 | `ui/src/artifact-directions/directions/d3-tactile/objects/` | keep | 589 | 77 | keep | String offsets and slicing (2) |
| 3 | `ui/storybook/stories/tasks/thread-human-identity/` | keep | 146 | 72 | keep | String offsets and slicing (2); Async and promises (19) |
| 3 | `ui/storybook/stories/chat-channels/github-bot-management/` | keep | 425 | 71 | keep | Async and promises (41); Callback-shaped APIs (1) |
| 3 | `ui/storybook/stories/projects/` | keep | 674 | 65 | keep | Async and promises (12); Insertion-ordered maps and object keys (1) |
| 3 | `ui/src/artifact-directions/directions/d5-v1-mvp/` | keep | 645 | 54 | keep | Date parsing (7); Intl and locale-aware strings (6) |
| 3 | `ui/src/artifact-directions/directions/today/` | keep | 399 | 52 | keep | String offsets and slicing (12); Date parsing (6) |
| 3 | `ui/storybook/stories/chat-channels/speko/` | keep | 845 | 47 | keep | Async and promises (346); Insertion-ordered maps and object keys (1) |
| 3 | `ui/storybook/prototypes/agent-chat/` | keep | 679 | 44 | keep | Date parsing (15); String offsets and slicing (3) |
| 3 | `ui/storybook/stories/app-permissions/` | keep | 839 | 40 | keep | Date parsing (14); Insertion-ordered maps and object keys (21) |
| 3 | `ui/storybook/support/capability-gaps/` | caution | 693 | 36 | napi-rs | Date parsing (4); String offsets and slicing (1) |
| 3 | `ui/src/artifact-directions/directions/d3-tactile/` | keep | 1175 | 34 | keep | String offsets and slicing (16); Insertion-ordered maps and object keys (6) |
| 3 | `ui/storybook/stories/access/private-tasks/` | keep | 1924 | 30 | keep | Async and promises (459) |
| 3 | `ui/storybook/prototypes/agent-settings/` | keep | 1025 | 26 | keep | String offsets and slicing (2); Regexes built at runtime (1) |
| 3 | `ui/storybook/stories/steering/` | keep | 1332 | 20 | keep | Date parsing (4); Regex features the `regex` crate lacks (1) |
| 3 | `ui/src/artifact-directions/directions/d1-solid/` | keep | 1344 | 13 | keep | String offsets and slicing (16); Regex features the `regex` crate lacks (5) |
| 3 | `ui/storybook/stories/recovery/` | keep | 1979 | 10 | keep | Date parsing (6); Async and promises (94) |
| 3 | `ui/src/artifact-directions/directions/d2-tint/` | keep | 1795 | 0 | keep | String offsets and slicing (17); Regex features the `regex` crate lacks (6) |
| 3 | `ui/src/artifact-directions/directions/d4-hybrid/` | keep | 1912 | 0 | keep | String offsets and slicing (22); Regex features the `regex` crate lacks (8) |
| 3 | `ui/storybook/stories/chat-channels/` | keep | 2247 | 0 | keep | Date parsing (2); Async and promises (418) |
| 3 | `ui/storybook/stories/connection-setup/` | keep | 3752 | 0 | keep | Date parsing (22); Regex features the `regex` crate lacks (4) |
| 3 | `ui/storybook/stories/questions-and-approvals/` | keep | 3179 | 0 | keep | Date parsing (2); String offsets and slicing (1) |
| 4 | `ui/storybook/support/agent-chat/` | keep | 116 | 93 | keep | Date parsing (1); Insertion-ordered maps and object keys (1) |
| 4 | `ui/storybook/stories/goals/` | keep | 124 | 91 | keep | Async and promises (7) |
| 4 | `ui/storybook/support/agent-commentary/` | ready | 43 | 89 | napi-rs | String offsets and slicing (3); Date parsing (1) |
| 4 | `ui/src/main.tsx` | keep | 146 | 86 | keep | State outside the arguments (globals, environment) (2); Callback-shaped APIs (1) |
| 4 | `ui/storybook/stories/execution-environments/` | keep | 228 | 85 | keep | Async and promises (21) |
| 4 | `ui/storybook/stories/companies/` | keep | 235 | 84 | keep | Async and promises (30) |
| 4 | `ui/storybook/stories/status-cards/` | keep | 257 | 82 | keep | Async and promises (48) |
| 4 | `ui/storybook/stories/plugins/` | keep | 298 | 81 | keep | Async and promises (48) |
| 4 | `ui/storybook/stories/instance-operations/` | keep | 177 | 76 | keep | Date parsing (2); Async and promises (18) |
| 4 | `ui/storybook/stories/access/` | keep | 416 | 74 | keep | Async and promises (59); State outside the arguments (globals, environment) (2) |
| 4 | `ui/storybook/stories/task-coordination/` | keep | 1087 | 33 | keep | Date parsing (15); String offsets and slicing (1) |
| 4 | `ui/storybook/stories/budgets-costs/` | keep | 1076 | 26 | keep | Date parsing (12); Regex features the `regex` crate lacks (3) |
| 4 | `ui/storybook/stories/navigation-preferences/` | keep | 1215 | 26 | keep | String offsets and slicing (3); Regexes built at runtime (2) |
| 4 | `ui/storybook/stories/workspaces/` | keep | 1374 | 25 | keep | Date parsing (19); String offsets and slicing (1) |
| 4 | `ui/storybook/support/` | keep | 1111 | 25 | keep | String offsets and slicing (5); Async and promises (93) |
| 4 | `ui/storybook/stories/secrets/` | keep | 943 | 18 | keep | Date parsing (10); Regex features the `regex` crate lacks (2) |
| 4 | `ui/storybook/prototypes/provider-routing/` | keep | 2695 | 0 | keep | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 4 | `ui/storybook/stories/inbox-search/` | keep | 2924 | 0 | keep | Date parsing (35); String offsets and slicing (8) |
| 4 | `ui/storybook/stories/onboarding/` | keep | 1619 | 0 | keep | Regex features the `regex` crate lacks (14); String offsets and slicing (8) |
| 4 | `ui/storybook/stories/skills/` | keep | 2038 | 0 | keep | Date parsing (13); String offsets and slicing (2) |
| 4 | `ui/storybook/support/design-proposals/` | keep | 2899 | 0 | keep | Date parsing (19); String offsets and slicing (11) |
| 5 | `ui/storybook/stories/skills/project-repository-skills/` | keep | 171 | 96 | keep | - |
| 5 | `ui/storybook/stories/skills/repository-skill-packages/` | keep | 36 | 88 | keep | Regex features the `regex` crate lacks (1); Async and promises (9) |
| 5 | `ui/storybook/stories/cases/` | keep | 388 | 71 | keep | Regex features the `regex` crate lacks (1); Async and promises (105) |
| 5 | `ui/storybook/stories/agent-chat/` | keep | 636 | 51 | keep | Date parsing (5); String offsets and slicing (1) |
| 5 | `ui/storybook/support/routines/` | keep | 957 | 36 | keep | String offsets and slicing (10); Date parsing (5) |
| 5 | `ui/storybook/stories/design-proposals/` | keep | 1680 | 20 | keep | String offsets and slicing (1); Async and promises (278) |
| 5 | `ui/storybook/stories/gateways-profiles/` | keep | 1465 | 7 | keep | Date parsing (50); String offsets and slicing (3) |
| 5 | `ui/storybook/stories/activity/` | keep | 3236 | 0 | keep | Date parsing (21); Regex features the `regex` crate lacks (5) |
| 5 | `ui/storybook/stories/agents/` | keep | 2637 | 0 | keep | String offsets and slicing (7); Date parsing (6) |
| 5 | `ui/storybook/stories/documents-artifacts/` | keep | 2893 | 0 | keep | Date parsing (47); String offsets and slicing (7) |
| 5 | `ui/storybook/stories/runs-adapters/` | keep | 2478 | 0 | keep | Date parsing (3); Async and promises (499) |
| 5 | `ui/storybook/stories/tasks/` | keep | 10493 | 0 | keep | Date parsing (87); String offsets and slicing (11) |
| 6 | `ui/storybook/stories/routines/` | keep | 1044 | 27 | keep | Date parsing (4); String offsets and slicing (1) |

## npm dependencies

| Package | Units | Rust | Fit | Note |
| --- | ---: | --- | --- | --- |
| `vite` | 1 | - | none | Dev server or UI framework: keep in JS. |
| `vitest` | 8 | ? | unknown |  |
| `@modelcontextprotocol/sdk` | 7 | ? | unknown |  |
| `@opentelemetry/api` | 6 | ? | unknown |  |
| `chat` | 6 | ? | unknown |  |
| `@clack/prompts` | 4 | ? | unknown |  |
| `esbuild` | 4 | ? | unknown |  |
| `@aws-sdk/client-s3` | 3 | ? | unknown |  |
| `@opentelemetry/resources` | 3 | ? | unknown |  |
| `@playwright/test` | 3 | ? | unknown |  |
| `@chat-adapter/slack` | 2 | ? | unknown |  |
| `@cloudflare/sandbox` | 2 | ? | unknown |  |
| `@kubernetes/client-node` | 2 | ? | unknown |  |
| `@sentry/node` | 2 | ? | unknown |  |
| `acpx` | 2 | ? | unknown |  |
| `dompurify` | 2 | ? | unknown |  |
| `embedded-postgres` | 2 | ? | unknown |  |
| `jsdom` | 2 | ? | unknown |  |
| `tar-stream` | 2 | ? | unknown |  |
| `@1password/sdk` | 1 | ? | unknown |  |
| `@agentclientprotocol/sdk` | 1 | ? | unknown |  |
| `@ai-sdk/amazon-bedrock` | 1 | ? | unknown |  |
| `@ai-sdk/anthropic` | 1 | ? | unknown |  |
| `@ai-sdk/google` | 1 | ? | unknown |  |
| `@ai-sdk/openai` | 1 | ? | unknown |  |
| `@ai-sdk/xai` | 1 | ? | unknown |  |
| `@asteasolutions/zod-to-openapi` | 1 | ? | unknown |  |
| `@aws-sdk/client-signin` | 1 | ? | unknown |  |
| `@aws-sdk/client-sts` | 1 | ? | unknown |  |
| `@boxd-sh/sdk` | 1 | ? | unknown |  |
| `@chat-adapter/discord` | 1 | ? | unknown |  |
| `@chat-adapter/github` | 1 | ? | unknown |  |
| `@chat-adapter/teams` | 1 | ? | unknown |  |
| `@chat-adapter/telegram` | 1 | ? | unknown |  |
| `@cursor/sdk` | 1 | ? | unknown |  |
| `@daytonaio/sdk` | 1 | ? | unknown |  |
| `@grpc/grpc-js` | 1 | ? | unknown |  |
| `@openrouter/ai-sdk-provider` | 1 | ? | unknown |  |
| `@opentelemetry/auto-instrumentations-node` | 1 | ? | unknown |  |
| `@opentelemetry/context-async-hooks` | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-grpc` | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-http` | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-proto` | 1 | ? | unknown |  |
| `@opentelemetry/otlp-transformer` | 1 | ? | unknown |  |
| `@opentelemetry/sdk-node` | 1 | ? | unknown |  |
| `@opentelemetry/sdk-trace` | 1 | ? | unknown |  |
| `@opentelemetry/semantic-conventions` | 1 | ? | unknown |  |
| `@photon-ai/advanced-imessage` | 1 | ? | unknown |  |
| `@vercel/connect` | 1 | ? | unknown |  |
| `agentmail` | 1 | ? | unknown |  |
| `ai` | 1 | ? | unknown |  |
| `ajv-formats` | 1 | ? | unknown |  |
| `better-auth` | 1 | ? | unknown |  |
| `detect-port` | 1 | ? | unknown |  |
| `e2b` | 1 | ? | unknown |  |
| `googleapis` | 1 | ? | unknown |  |
| `i18next` | 1 | ? | unknown |  |
| `light-my-request` | 1 | ? | unknown |  |
| `modal` | 1 | ? | unknown |  |
| `novita-sandbox` | 1 | ? | unknown |  |
| `open` | 1 | ? | unknown |  |
| `pino-http` | 1 | ? | unknown |  |
| `posthog-node` | 1 | ? | unknown |  |
| `react-i18next` | 1 | ? | unknown |  |
| `ssh2` | 1 | ? | unknown |  |
| `storybook` | 1 | ? | unknown |  |
| `svix` | 1 | ? | unknown |  |
| `tar` | 1 | ? | unknown |  |
| `three` | 1 | ? | unknown |  |
| `tldts` | 1 | ? | unknown |  |
| `zod` | 90 | serde, garde | partial | Schemas become types plus validation; error messages will differ. |
| `drizzle-orm` | 59 | sqlx, diesel, sea-orm | partial | an ORM's dynamic queries need redesign |
| `express` | 8 | axum | partial | Middleware ports by hand. |
| `commander` | 3 | clap | partial | clap is strict; minimist and yargs accept what clap rejects: record the argument shapes your CLI really gets. |
| `typescript` | 2 | oxc | partial | Parsing is covered. Type checking has no Rust equivalent. |
| `multer` | 1 | multer | partial | parses multipart bodies (axum's Multipart wraps it); storing the files is up to the handler |
| `pino` | 1 | tracing | partial | Output format and the DEBUG namespace variable differ from tracing's. |
| `playwright` | 1 | chromiumoxide | partial | drives Chrome over CDP; the page API differs |
| `picocolors` | 18 | owo-colors, anstream | good |  |
| `ajv` | 6 | jsonschema | good |  |
| `dotenv` | 5 | dotenvy | good |  |
| `postgres` | 5 | tokio-postgres, sqlx | good |  |
| `smol-toml` | 4 | toml | good |  |
| `sharp` | 3 | image | good |  |
| `ws` | 3 | tokio-tungstenite | good |  |
| `acorn` | 1 | oxc | good | oxc-parser is already a binding of the Rust crate. |
| `chokidar` | 1 | notify | good |  |
| `compression` | 1 | tower-http | good | middleware moves into the axum layer stack |
| `oxc-parser` | 1 | oxc | good | oxc-parser is already a binding of the Rust crate. |

## Blocked

- `cli/src/commands/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `packages/db/scripts/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `packages/paperclip-runner/scripts/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `packages/paperclip-runner/scripts/controlled-evals/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `packages/teams-catalog/src/catalog-builder.ts`: Uses dynamic code (eval, code built at runtime or computed imports).
- `scripts/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/scripts/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/scripts/profile-tool-projection/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/adapters/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/app.ts`: `vite` has no Rust equivalent.
- `server/src/index.ts`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/services/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/services/native-runtime/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/vendor/paperclip-runner/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `server/src/vendor/paperclip-runner/live/`: Uses dynamic code (eval, code built at runtime or computed imports).
- `tools/experimental/channels-viewer/src/`: Uses dynamic code (eval, code built at runtime or computed imports).

## Risk guide

- **String offsets and slicing** (High): Rust slices strings at UTF-8 byte offsets that fall on character boundaries. Convert offsets from the source's indexing units as needed and test with non-ASCII text.
- **Regex features the `regex` crate lacks** (High): Lookaround, backreferences and the `y` flag are not in the `regex` crate. Use `fancy-regex` for those patterns, or rewrite them, and test them on non-ASCII text: `\w`, `\b` and case-insensitive matching differ between engines even where a pattern compiles. JS `/i` without `u` never matches a non-ASCII letter to an ASCII one, Rust `(?i)` does (`ſ` matches `s`, the Kelvin sign `K` matches `k`): write `(?i-u)` or compare with `eq_ignore_ascii_case`.
- **Regexes built at runtime** (High): Patterns come from data or config, in the original language's regex syntax. Rust regex syntax differs, so user-visible behavior can change. Pin it with tests on real patterns.
- **Dynamic code (eval, code built at runtime, computed import)** (High): eval, code built and run at runtime, and computed imports have no Rust equivalent. Keep this part in the original language or replace it with an explicit registry.
- **Dynamic typing** (Medium): Values whose shape is checked at runtime need an explicit Rust enum or `serde_json::Value`.
- **Insertion-ordered maps and object keys** (Medium): JS Map, Set and object keys keep insertion order. `HashMap` does not: use `indexmap` wherever order reaches output. With serde_json's `preserve_order`, `Map::remove` swaps the last key into the hole: use `shift_remove` for JS `delete`. Sort with `js::sort` when a comparator can return NaN: the order then depends on V8's algorithm.
- **Exceptions** (Low): Represent source exceptions with `Result`. Preserve the original exception type and message when errors cross the bridge.
- **Async and promises** (Medium): Promises become futures. Bridge with napi-rs `async fn` or `wasm-bindgen-futures`, or keep the async shell in JS and port the sync core.
- **Generators** (Medium): Lazy generators become iterators, or return a collected Vec across the bridge.
- **Class inheritance** (Medium): Class hierarchies become traits plus composition; `instanceof` checks become enums.
- **Reflection and prototypes** (Medium): Proxy, Reflect, Symbol and prototype tricks need a redesign, not a translation.
- **Callback-shaped APIs** (Medium): Function-typed parameters and methods cross the bridge on every call. Keep boundaries coarse: pass data in, get data out.
- **Number semantics** (Low): JS numbers are f64; bitwise ops truncate to i32; parseInt is lenient. Pick Rust integer types deliberately. Printing differs: `${n}` gives `1e+21`, `1e-7` and `0` for -0 where Rust's `{}` does not, so use `js::number_to_string`. `Math.round` rounds halves up (-2.5 gives -2), Rust's `round` away from zero: use `js::math_round`. `toFixed` rounds exact halves up ((2.5).toFixed(0) is "3"), Rust's `{:.0}` to even.
- **JSON round-trips** (Low): JSON.stringify key order and number formatting must match `serde_json` output if the result is user-visible.
- **Clock and random numbers** (Low): Results that depend on the time or on random numbers differ on every run, so a plain recording cannot pin them down. Record with `record --pin-clock` (TS/JS with the napi bridge, Python): `Date.now()`, `new Date()` and `Math.random` (`time.time`, `datetime.now` and `random`) then return fixed values during record, diff and gate, and the port reads the same ones from `src/port/pinned.rs` (`now_ms()`, `random()`, a documented mulberry32). Or pass the time and the seed in as parameters.
- **Intl and locale-aware strings** (High): `Intl.Segmenter`, `Intl.Collator`, `normalize` and the `toLocale*` methods run on the engine's ICU data. ICU4X (`icu_segmenter`, `icu_collator`, `icu_normalizer`) covers them, but engines still differ at the edges: V8 splits a katakana compound such as "ドラゴンクエスト" with its CJK dictionary where ICU4X keeps it whole. Record CJK, Thai and accented inputs, and list a difference you accept in `known-diffs.jsonl`.
- **Date parsing** (High): `Date.parse` and `new Date(string)` accept implementation-defined formats: V8 takes `Wed, 25 Nov 2026 10:00:00 GMT`, `May 1, 21` and `Wed Sep 1 2021 08:43:51 (Coordinated Universal Time)`, rolls `2026-02-30` over to 2 March, and reads a date-time without a zone in local time. No crate parses the same set. Port the formats the data really holds, and test them with a generator of date strings, not only the recorded cases: dates inside other encodings rarely come out of `record` or `fuzz`.
- **URL and encoding APIs** (Medium): `new URL` and `URLSearchParams` follow the WHATWG URL standard: the `url` crate does too (`host` with a default port dropped, IDNA to Punycode, `query_pairs` for `searchParams`). `atob` validates its input before decoding, `TextDecoder` replaces bad UTF-8 and drops a leading BOM, `btoa` takes Latin-1: port each exactly, and record malformed inputs.
- **State outside the arguments (globals, environment)** (Medium): A function that reads or changes a module, package or global variable, or reads the environment, does not depend on its arguments alone: a port owns a second copy of the variable (other code of the source module no longer sees its changes) and a recording holds this machine's value. `bridge` keeps such an export in the source language; port it together with the state, or pass the state in as a parameter.

## Whole app

Shape: **server**.

| Entry point | Kind | Found from |
| --- | --- | --- |
| `cli/src/commands/routines.ts` | server | `createServer(` at cli/src/commands/routines.ts:69 |
| `cli/src/commands/test-drive.ts` | server | `createServer(` at cli/src/commands/test-drive.ts:144 |
| `cli/src/commands/up.ts` | server | `createServer(` at cli/src/commands/up.ts:110 |
| `cli/src/commands/worktree.ts` | server | `createServer(` at cli/src/commands/worktree.ts:574 |
| `cli/src/utils/net.ts` | server | `createServer(` at cli/src/utils/net.ts:5 |
| `docker/openclaw-smoke/server.mjs` | server | `createServer(` at docker/openclaw-smoke/server.mjs:43 |
| `packages/adapter-utils/src/execution-target.ts` | server | `.listen(` at packages/adapter-utils/src/execution-target.ts:2076 |
| `packages/adapter-utils/src/github-launcher.ts` | server | `createServer(` at packages/adapter-utils/src/github-launcher.ts:181 |
| `packages/adapter-utils/src/http2-bridge-server.ts` | server | `createServer(` at packages/adapter-utils/src/http2-bridge-server.ts:1152 |
| `packages/adapter-utils/src/local-process-sandbox.ts` | server | `createServer(` at packages/adapter-utils/src/local-process-sandbox.ts:245 |
| `packages/adapter-utils/src/sandbox-callback-bridge.ts` | server | `createServer(` at packages/adapter-utils/src/sandbox-callback-bridge.ts:2378 |
| `packages/adapter-utils/src/ssh.ts` | server | `createServer(` at packages/adapter-utils/src/ssh.ts:1248 |
| `packages/adapters/claude-local/src/cli/quota-probe.ts` | cli | `#!/usr/bin/env node` at packages/adapters/claude-local/src/cli/quota-probe.ts:1 |
| `packages/adapters/codex-local/src/cli/quota-probe.ts` | cli | `#!/usr/bin/env node` at packages/adapters/codex-local/src/cli/quota-probe.ts:1 |
| `packages/adapters/hermes/scripts/prepare-publish-package.mjs` | cli | `#!/usr/bin/env node` at packages/adapters/hermes/scripts/prepare-publish-package.mjs:1 |
| `packages/adapters/hermes/scripts/restore-dev-package.mjs` | cli | `#!/usr/bin/env node` at packages/adapters/hermes/scripts/restore-dev-package.mjs:1 |
| `packages/adapters/hermes/skills/paperclip-task-bridge/paperclip-task.mjs` | cli | `#!/usr/bin/env node` at packages/adapters/hermes/skills/paperclip-task-bridge/paperclip-task.mjs:1 |
| `packages/db/src/migration-runtime.ts` | server | `createServer(` at packages/db/src/migration-runtime.ts:57 |
| `packages/db/src/test-embedded-postgres.ts` | server | `createServer(` at packages/db/src/test-embedded-postgres.ts:99 |
| `packages/google-sheets-mcp-server/src/http-server.ts` | cli | `#!/usr/bin/env node` at packages/google-sheets-mcp-server/src/http-server.ts:1 |
| `packages/google-sheets-mcp-server/src/http.ts` | server | `createServer(` at packages/google-sheets-mcp-server/src/http.ts:87 |
| `packages/google-sheets-mcp-server/src/stdio.ts` | cli | `#!/usr/bin/env node` at packages/google-sheets-mcp-server/src/stdio.ts:1 |
| `packages/kv-demo-mcp-server/src/http.ts` | server | `createServer(` at packages/kv-demo-mcp-server/src/http.ts:94 |
| `packages/kv-demo-mcp-server/src/main.ts` | cli | `#!/usr/bin/env node` at packages/kv-demo-mcp-server/src/main.ts:1 |
| `packages/kv-demo-mcp-server/src/tasks/http.ts` | server | `createServer(` at packages/kv-demo-mcp-server/src/tasks/http.ts:195 |
| `packages/kv-demo-mcp-server/src/tasks/main.ts` | cli | `#!/usr/bin/env node` at packages/kv-demo-mcp-server/src/tasks/main.ts:1 |
| `packages/mcp-server/src/stdio.ts` | cli | `#!/usr/bin/env node` at packages/mcp-server/src/stdio.ts:1 |
| `packages/paperclip-runner/scripts/capability-aws-agentcore-smoke.mjs` | server | `createServer(` at packages/paperclip-runner/scripts/capability-aws-agentcore-smoke.mjs:58 |
| `packages/paperclip-runner/scripts/capability-clean-room-smoke.mjs` | server | `createServer(` at packages/paperclip-runner/scripts/capability-clean-room-smoke.mjs:69 |
| `packages/paperclip-runner/scripts/capability-issue-thread-smoke.mjs` | server | `createServer(` at packages/paperclip-runner/scripts/capability-issue-thread-smoke.mjs:72 |
| `packages/paperclip-runner/scripts/copilot-smoke-resources.mjs` | server | `createServer(` at packages/paperclip-runner/scripts/copilot-smoke-resources.mjs:15 |
| `packages/paperclip-runner/scripts/generate-antigravity-models.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/generate-antigravity-models.mjs:1 |
| `packages/paperclip-runner/scripts/generate-protocol-coverage.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/generate-protocol-coverage.mjs:1 |
| `packages/paperclip-runner/scripts/probe-antigravity-metadata.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/probe-antigravity-metadata.mjs:1 |
| `packages/paperclip-runner/scripts/provision-antigravity-cli.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/provision-antigravity-cli.mjs:1 |
| `packages/paperclip-runner/scripts/provision-antigravity.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/provision-antigravity.mjs:1 |
| `packages/paperclip-runner/scripts/provision-cursor.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/provision-cursor.mjs:1 |
| `packages/paperclip-runner/scripts/provision-kimi.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/provision-kimi.mjs:1 |
| `packages/paperclip-runner/scripts/provision-pi.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/provision-pi.mjs:1 |
| `packages/paperclip-runner/scripts/publish-runner-protocol-eval-history.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/publish-runner-protocol-eval-history.mjs:1 |
| `packages/paperclip-runner/scripts/refresh-runner-protocol-eval-report.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/refresh-runner-protocol-eval-report.mjs:1 |
| `packages/paperclip-runner/scripts/run-local-provider-smoke.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/run-local-provider-smoke.mjs:1 |
| `packages/paperclip-runner/scripts/runner-protocol-eval-campaign.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/runner-protocol-eval-campaign.mjs:1 |
| `packages/paperclip-runner/scripts/runner-protocol-testops.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/scripts/runner-protocol-testops.mjs:1 |
| `packages/paperclip-runner/scripts/verify-runner-evalbook-viewer.mjs` | server | `createServer(` at packages/paperclip-runner/scripts/verify-runner-evalbook-viewer.mjs:41 |
| `packages/paperclip-runner/src/cli/acpx-runtime-sidecar.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/acpx-runtime-sidecar.ts:1 |
| `packages/paperclip-runner/src/cli/codex-app-server-unix-proxy.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/codex-app-server-unix-proxy.ts:1 |
| `packages/paperclip-runner/src/cli/codex.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/codex.ts:1 |
| `packages/paperclip-runner/src/cli/copilot-metadata-probe.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/copilot-metadata-probe.ts:1 |
| `packages/paperclip-runner/src/cli/cursor-cloud-app-server-proxy.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/cursor-cloud-app-server-proxy.ts:1 |
| `packages/paperclip-runner/src/cli/eval-session.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/eval-session.ts:1 |
| `packages/paperclip-runner/src/cli/kimi-metadata-probe.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/kimi-metadata-probe.ts:1 |
| `packages/paperclip-runner/src/cli/live-runner.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/live-runner.ts:1 |
| `packages/paperclip-runner/src/cli/opencode-app-server-proxy.ts` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/src/cli/opencode-app-server-proxy.ts:1 |
| `packages/paperclip-runner/src/control-plane/acpx-controller-recovery.harness.ts` | server | `createServer(` at packages/paperclip-runner/src/control-plane/acpx-controller-recovery.harness.ts:58 |
| `packages/paperclip-runner/src/control-plane/durable-prp-control-plane.ts` | server | `createServer(` at packages/paperclip-runner/src/control-plane/durable-prp-control-plane.ts:2571 |
| `packages/paperclip-runner/src/drivers/acpx/codex-credentials.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/acpx/codex-credentials.ts:387 |
| `packages/paperclip-runner/src/drivers/acpx/native-distribution-integrity.test-support.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/acpx/native-distribution-integrity.test-support.ts:136 |
| `packages/paperclip-runner/src/drivers/opencode/mcp-bridge.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/opencode/mcp-bridge.ts:156 |
| `packages/paperclip-runner/src/drivers/opencode/opencode-server-driver.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/opencode/opencode-server-driver.ts:3300 |
| `packages/paperclip-runner/src/drivers/opencode/performance-diagnostics.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/opencode/performance-diagnostics.ts:35 |
| `packages/paperclip-runner/src/drivers/opencode/provider-proxy.ts` | server | `.listen(` at packages/paperclip-runner/src/drivers/opencode/provider-proxy.ts:558 |
| `packages/paperclip-runner/src/drivers/runner-tool-bridge.ts` | server | `createServer(` at packages/paperclip-runner/src/drivers/runner-tool-bridge.ts:243 |
| `packages/paperclip-runner/src/live/scenario-chat-demo-server.ts` | server | `createServer(` at packages/paperclip-runner/src/live/scenario-chat-demo-server.ts:289 |
| `packages/paperclip-runner/src/live/scenario-chat-loopback-proxy.ts` | server | `createServer(` at packages/paperclip-runner/src/live/scenario-chat-loopback-proxy.ts:13 |
| `packages/paperclip-runner/src/live/tailnet-gateway.ts` | server | `createServer(` at packages/paperclip-runner/src/live/tailnet-gateway.ts:227 |
| `packages/paperclip-runner/src/mock-core/live-console-demo-server.ts` | server | `createServer(` at packages/paperclip-runner/src/mock-core/live-console-demo-server.ts:522 |
| `packages/paperclip-runner/test-fixtures/antigravity-cli/fake-agy-acp.mjs` | cli | `#!/usr/bin/env node` at packages/paperclip-runner/test-fixtures/antigravity-cli/fake-agy-acp.mjs:1 |
| `packages/plugins/create-paperclip-plugin/src/bin.ts` | cli | `#!/usr/bin/env node` at packages/plugins/create-paperclip-plugin/src/bin.ts:1 |
| `packages/plugins/sandbox-providers/daytona/src/runner-ingress.sdk-integration.ts` | server | `createServer(` at packages/plugins/sandbox-providers/daytona/src/runner-ingress.sdk-integration.ts:30 |
| `packages/plugins/sdk/src/dev-cli.ts` | cli | `#!/usr/bin/env node` at packages/plugins/sdk/src/dev-cli.ts:1 |
| `packages/plugins/sdk/src/dev-server.ts` | server | `createServer(` at packages/plugins/sdk/src/dev-server.ts:174 |
| `packages/shared/src/worktree-port-registry.ts` | server | `createServer(` at packages/shared/src/worktree-port-registry.ts:78 |
| `packages/tailscale-https-broker/src/main.ts` | cli | `#!/usr/bin/env node` at packages/tailscale-https-broker/src/main.ts:1 |
| `packages/tailscale-https-broker/src/socket-server.ts` | server | `createServer(` at packages/tailscale-https-broker/src/socket-server.ts:103 |
| `scripts/agent-preflight.mjs` | cli | `#!/usr/bin/env node` at scripts/agent-preflight.mjs:1 |
| `scripts/assert-cloud-image-sentry.mjs` | cli | `#!/usr/bin/env node` at scripts/assert-cloud-image-sentry.mjs:1 |
| `scripts/benchmark-active-recovery-projection.mjs` | cli | `#!/usr/bin/env node` at scripts/benchmark-active-recovery-projection.mjs:1 |
| `scripts/benchmark-agent-scaling-load.ts` | server | `express()` at scripts/benchmark-agent-scaling-load.ts:166 |
| `scripts/benchmark-workspace-archive-io.mjs` | cli | `#!/usr/bin/env node` at scripts/benchmark-workspace-archive-io.mjs:1 |
| `scripts/bootstrap-npm-package.mjs` | cli | `#!/usr/bin/env node` at scripts/bootstrap-npm-package.mjs:1 |
| `scripts/build-standalone-public-packages.mjs` | cli | `#!/usr/bin/env node` at scripts/build-standalone-public-packages.mjs:1 |
| `scripts/capture-pap-2351-binding-picker.mjs` | server | `createServer(` at scripts/capture-pap-2351-binding-picker.mjs:39 |
| `scripts/check-docker-deps-stage.mjs` | cli | `#!/usr/bin/env node` at scripts/check-docker-deps-stage.mjs:1 |
| `scripts/check-forbidden-tokens.mjs` | cli | `#!/usr/bin/env node` at scripts/check-forbidden-tokens.mjs:1 |
| `scripts/check-maps.mjs` | cli | `#!/usr/bin/env node` at scripts/check-maps.mjs:1 |
| `scripts/check-module-boundaries.mjs` | cli | `#!/usr/bin/env node` at scripts/check-module-boundaries.mjs:1 |
| `scripts/check-no-git-push.mjs` | cli | `#!/usr/bin/env node` at scripts/check-no-git-push.mjs:1 |
| `scripts/check-query-error-rendering.mjs` | cli | `#!/usr/bin/env node` at scripts/check-query-error-rendering.mjs:1 |
| `scripts/check-release-package-bootstrap.mjs` | cli | `#!/usr/bin/env node` at scripts/check-release-package-bootstrap.mjs:1 |
| `scripts/check-release-runner-lockfile.mjs` | cli | `#!/usr/bin/env node` at scripts/check-release-runner-lockfile.mjs:1 |
| `scripts/check-runner-image-expectation.mjs` | cli | `#!/usr/bin/env node` at scripts/check-runner-image-expectation.mjs:1 |
| `scripts/check-task-chat-motion.mjs` | cli | `#!/usr/bin/env node` at scripts/check-task-chat-motion.mjs:1 |
| `scripts/check-test-budget.mjs` | cli | `#!/usr/bin/env node` at scripts/check-test-budget.mjs:1 |
| `scripts/check-token-gates.mjs` | cli | `#!/usr/bin/env node` at scripts/check-token-gates.mjs:1 |
| `scripts/ci-typecheck-lane.mjs` | cli | `#!/usr/bin/env node` at scripts/ci-typecheck-lane.mjs:1 |
| `scripts/ci/vitest-impact-report.mjs` | cli | `#!/usr/bin/env node` at scripts/ci/vitest-impact-report.mjs:1 |
| `scripts/cloud-migrator-artifacts.mjs` | cli | `#!/usr/bin/env node` at scripts/cloud-migrator-artifacts.mjs:1 |
| `scripts/codemod-extract-colors.mjs` | cli | `#!/usr/bin/env node` at scripts/codemod-extract-colors.mjs:1 |
| `scripts/codemod-extract-misc.mjs` | cli | `#!/usr/bin/env node` at scripts/codemod-extract-misc.mjs:1 |
| `scripts/codemod-extract-sizes.mjs` | cli | `#!/usr/bin/env node` at scripts/codemod-extract-sizes.mjs:1 |
| `scripts/codemod-extract-type.mjs` | cli | `#!/usr/bin/env node` at scripts/codemod-extract-type.mjs:1 |
| `scripts/codemod-type-ladder.mjs` | cli | `#!/usr/bin/env node` at scripts/codemod-type-ladder.mjs:1 |
| `scripts/crash-points.mjs` | cli | `#!/usr/bin/env node` at scripts/crash-points.mjs:1 |
| `scripts/create-runner-remote-companion.mjs` | cli | `#!/usr/bin/env node` at scripts/create-runner-remote-companion.mjs:1 |
| `scripts/dev-runner.mjs` | cli | `#!/usr/bin/env node` at scripts/dev-runner.mjs:1 |
| `scripts/dev-runner.ts` | cli | `#!/usr/bin/env -S node` at scripts/dev-runner.ts:1 |
| `scripts/dev-service.ts` | cli | `#!/usr/bin/env -S node` at scripts/dev-service.ts:1 |
| `scripts/docker-cache-export-policy.mjs` | cli | `#!/usr/bin/env node` at scripts/docker-cache-export-policy.mjs:1 |
| `scripts/e2e-mcp-user-stories.mjs` | cli | `#!/usr/bin/env node` at scripts/e2e-mcp-user-stories.mjs:1 |
| `scripts/ensure-plugin-build-deps.mjs` | cli | `#!/usr/bin/env node` at scripts/ensure-plugin-build-deps.mjs:1 |
| `scripts/ensure-workspace-package-links.mjs` | cli | `#!/usr/bin/env node` at scripts/ensure-workspace-package-links.mjs:1 |
| `scripts/ensure-workspace-package-links.ts` | cli | `#!/usr/bin/env -S node` at scripts/ensure-workspace-package-links.ts:1 |
| `scripts/extract-proposed-events.mjs` | cli | `#!/usr/bin/env node` at scripts/extract-proposed-events.mjs:1 |
| `scripts/generate-npm-package-json.mjs` | cli | `#!/usr/bin/env node` at scripts/generate-npm-package-json.mjs:1 |
| `scripts/generate-plugin-package-json.mjs` | cli | `#!/usr/bin/env node` at scripts/generate-plugin-package-json.mjs:1 |
| `scripts/generate-posthog-direct-fixtures.mjs` | cli | `#!/usr/bin/env node` at scripts/generate-posthog-direct-fixtures.mjs:1 |
| `scripts/generate-ui-package-json.mjs` | cli | `#!/usr/bin/env node` at scripts/generate-ui-package-json.mjs:1 |
| `scripts/link-plugin-dev-sdk.mjs` | cli | `#!/usr/bin/env node` at scripts/link-plugin-dev-sdk.mjs:1 |
| `scripts/local-verify.mjs` | cli | `#!/usr/bin/env node` at scripts/local-verify.mjs:1 |
| `scripts/mcp-fixtures/servers/acp-cwd-report-agent.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/acp-cwd-report-agent.mjs:1 |
| `scripts/mcp-fixtures/servers/acp-echo-agent.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/acp-echo-agent.mjs:1 |
| `scripts/mcp-fixtures/servers/acp-filesystem-agent.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/acp-filesystem-agent.mjs:1 |
| `scripts/mcp-fixtures/servers/acp-isolation-agent.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/acp-isolation-agent.mjs:1 |
| `scripts/mcp-fixtures/servers/acp-stop-agent.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/acp-stop-agent.mjs:1 |
| `scripts/mcp-fixtures/servers/http-fixture.mjs` | server | `createServer(` at scripts/mcp-fixtures/servers/http-fixture.mjs:41 |
| `scripts/mcp-fixtures/servers/oauth-refresh-fixture.mjs` | server | `createServer(` at scripts/mcp-fixtures/servers/oauth-refresh-fixture.mjs:48 |
| `scripts/mcp-fixtures/servers/stdio-fixture.mjs` | cli | `#!/usr/bin/env node` at scripts/mcp-fixtures/servers/stdio-fixture.mjs:1 |
| `scripts/measure-issue-chat-long-thread.mjs` | cli | `#!/usr/bin/env node` at scripts/measure-issue-chat-long-thread.mjs:1 |
| `scripts/pi-public-install-probe.mjs` | cli | `#!/usr/bin/env node` at scripts/pi-public-install-probe.mjs:1 |
| `scripts/prepare-bundled-package.mjs` | cli | `#!/usr/bin/env node` at scripts/prepare-bundled-package.mjs:1 |
| `scripts/preview-artifacts.mjs` | cli | `#!/usr/bin/env node` at scripts/preview-artifacts.mjs:1 |
| `scripts/public-install-registry.mjs` | server | `createServer(` at scripts/public-install-registry.mjs:41 |
| `scripts/publish-announcements.ts` | cli | `#!/usr/bin/env -S node` at scripts/publish-announcements.ts:1 |
| `scripts/recovery-cutover.mjs` | cli | `#!/usr/bin/env node` at scripts/recovery-cutover.mjs:1 |
| `scripts/release-package-map.mjs` | cli | `#!/usr/bin/env node` at scripts/release-package-map.mjs:1 |
| `scripts/release-registry-versions.mjs` | cli | `#!/usr/bin/env node` at scripts/release-registry-versions.mjs:1 |
| `scripts/repair-pr-prep-workspace-attachment.mjs` | cli | `#!/usr/bin/env node` at scripts/repair-pr-prep-workspace-attachment.mjs:1 |
| `scripts/replay-workspace-postinstall.mjs` | cli | `#!/usr/bin/env node` at scripts/replay-workspace-postinstall.mjs:1 |
| `scripts/request-hot-restart.ts` | cli | `#!/usr/bin/env -S node` at scripts/request-hot-restart.ts:1 |
| `scripts/run-tsc.mjs` | cli | `#!/usr/bin/env node` at scripts/run-tsc.mjs:1 |
| `scripts/run-typecheck-build-gaps.mjs` | cli | `#!/usr/bin/env node` at scripts/run-typecheck-build-gaps.mjs:1 |
| `scripts/run-vitest-stable.mjs` | cli | `#!/usr/bin/env node` at scripts/run-vitest-stable.mjs:1 |
| `scripts/runner-image-identity.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-image-identity.mjs:1 |
| `scripts/runner-image-layout.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-image-layout.mjs:1 |
| `scripts/runner-image-oci.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-image-oci.mjs:1 |
| `scripts/runner-image-publish.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-image-publish.mjs:1 |
| `scripts/runner-image-resolve.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-image-resolve.mjs:1 |
| `scripts/runner-release-crate-cache.mjs` | cli | `#!/usr/bin/env node` at scripts/runner-release-crate-cache.mjs:1 |
| `scripts/screenshot-blocked-inbox.mjs` | server | `createServer(` at scripts/screenshot-blocked-inbox.mjs:19 |
| `scripts/screenshot-file-viewer.mjs` | cli | `#!/usr/bin/env node` at scripts/screenshot-file-viewer.mjs:1 |
| `scripts/screenshot-fork-flow.mjs` | cli | `#!/usr/bin/env node` at scripts/screenshot-fork-flow.mjs:1 |
| `scripts/screenshot-notion-connect-flow.mjs` | server | `createServer(` at scripts/screenshot-notion-connect-flow.mjs:21 |
| `scripts/screenshot-one.mjs` | cli | `#!/usr/bin/env node` at scripts/screenshot-one.mjs:1 |
| `scripts/screenshot-recovery-card.cjs` | cli | `#!/usr/bin/env node` at scripts/screenshot-recovery-card.cjs:1 |
| `scripts/screenshot-verdicts.mjs` | cli | `#!/usr/bin/env node` at scripts/screenshot-verdicts.mjs:1 |
| `scripts/screenshot.cjs` | cli | `#!/usr/bin/env node` at scripts/screenshot.cjs:1 |
| `scripts/serve-storybook-static.mjs` | server | `express()` at scripts/serve-storybook-static.mjs:68 |
| `scripts/smoke/chat-webhook-ingress.mjs` | cli | `#!/usr/bin/env node` at scripts/smoke/chat-webhook-ingress.mjs:1 |
| `scripts/smoke/mcp-fixture-harness.mjs` | cli | `#!/usr/bin/env node` at scripts/smoke/mcp-fixture-harness.mjs:1 |
| `scripts/smoke/notion-generic-live.mjs` | cli | `#!/usr/bin/env node` at scripts/smoke/notion-generic-live.mjs:1 |
| `scripts/smoke/posthog-live.mjs` | cli | `#!/usr/bin/env node` at scripts/smoke/posthog-live.mjs:1 |
| `scripts/smoke/terminal-bench-loop-skill-smoke.mjs` | cli | `#!/usr/bin/env node` at scripts/smoke/terminal-bench-loop-skill-smoke.mjs:1 |
| `scripts/storybook-catalog.mjs` | cli | `#!/usr/bin/env node` at scripts/storybook-catalog.mjs:1 |
| `scripts/storybook-visual-baseline.mjs` | cli | `#!/usr/bin/env node` at scripts/storybook-visual-baseline.mjs:1 |
| `scripts/sync-cliplab-character.mjs` | cli | `#!/usr/bin/env node` at scripts/sync-cliplab-character.mjs:1 |
| `scripts/test-sandbox-providers.mjs` | cli | `#!/usr/bin/env node` at scripts/test-sandbox-providers.mjs:1 |
| `scripts/typecheck-low-memory.mjs` | cli | `#!/usr/bin/env node` at scripts/typecheck-low-memory.mjs:1 |
| `scripts/typecheck-test-programs.mjs` | cli | `#!/usr/bin/env node` at scripts/typecheck-test-programs.mjs:1 |
| `scripts/typecheck-test-projects.mjs` | cli | `#!/usr/bin/env node` at scripts/typecheck-test-projects.mjs:1 |
| `scripts/update-arcade-app-catalog.mjs` | cli | `#!/usr/bin/env node` at scripts/update-arcade-app-catalog.mjs:1 |
| `scripts/verify-canary-provenance.mjs` | cli | `#!/usr/bin/env node` at scripts/verify-canary-provenance.mjs:1 |
| `scripts/verify-cursor-npm-install.mjs` | cli | `#!/usr/bin/env node` at scripts/verify-cursor-npm-install.mjs:1 |
| `scripts/verify-grok-npm-install.mjs` | server | `createServer(` at scripts/verify-grok-npm-install.mjs:65 |
| `scripts/verify-release-registry-state.mjs` | cli | `#!/usr/bin/env node` at scripts/verify-release-registry-state.mjs:1 |
| `scripts/warm-public-install-npm-cache.mjs` | cli | `#!/usr/bin/env node` at scripts/warm-public-install-npm-cache.mjs:1 |
| `server/scripts/benchmark-health-server-info.ts` | server | `express()` at server/scripts/benchmark-health-server-info.ts:138 |
| `server/scripts/benchmark-issue-summaries-read-filter.ts` | server | `express()` at server/scripts/benchmark-issue-summaries-read-filter.ts:105 |
| `server/scripts/benchmark-native-backup-publication.mjs` | server | `createServer(` at server/scripts/benchmark-native-backup-publication.mjs:25 |
| `server/scripts/benchmark-native-skill-preparation.ts` | server | `createServer(` at server/scripts/benchmark-native-skill-preparation.ts:143 |
| `server/scripts/benchmark-review-attention.ts` | server | `express()` at server/scripts/benchmark-review-attention.ts:127 |
| `server/scripts/benchmark-sidebar-subtasks.ts` | server | `express()` at server/scripts/benchmark-sidebar-subtasks.ts:44 |
| `server/scripts/benchmark-skill-list.ts` | server | `createServer(` at server/scripts/benchmark-skill-list.ts:82 |
| `server/scripts/benchmark-workspace-snapshot-crypto.ts` | server | `.listen(` at server/scripts/benchmark-workspace-snapshot-crypto.ts:46 |
| `server/scripts/dot-runner-demo.ts` | server | `.listen(` at server/scripts/dot-runner-demo.ts:23 |
| `server/scripts/dot-runner-live.ts` | server | `express()` at server/scripts/dot-runner-live.ts:33 |
| `server/scripts/profile-tool-projection/responsiveness.mjs` | server | `createServer(` at server/scripts/profile-tool-projection/responsiveness.mjs:16 |
| `server/scripts/query-cost/drive.ts` | server | `express()` at server/scripts/query-cost/drive.ts:74 |
| `server/scripts/smoke-native-task-monitor.ts` | server | `createServer(` at server/scripts/smoke-native-task-monitor.ts:28 |
| `server/src/app.ts` | server | `.listen(` at server/src/app.ts:369 |
| `server/src/http/server.ts` | server | `createServer(` at server/src/http/server.ts:11 |
| `server/src/index.ts` | server | `.listen(` at server/src/index.ts:1132 |
| `server/src/maintenance/ephemeral-migration-service.ts` | server | `createServer(` at server/src/maintenance/ephemeral-migration-service.ts:48 |
| `server/src/services/deployment-notifications.ts` | server | `.listen(` at server/src/services/deployment-notifications.ts:40 |
| `server/src/services/native-runtime/native-github-access.ts` | server | `createServer(` at server/src/services/native-runtime/native-github-access.ts:52 |
| `server/src/services/native-runtime/native-session-executor.ts` | server | `createServer(` at server/src/services/native-runtime/native-session-executor.ts:16295 |
| `server/src/services/plugin-lifecycle-delivery.ts` | server | `.listen(` at server/src/services/plugin-lifecycle-delivery.ts:224 |
| `server/src/services/public-mcp/canonical-host.fixture.ts` | server | `express()` at server/src/services/public-mcp/canonical-host.fixture.ts:106 |
| `server/src/services/public-mcp/capabilities.ts` | server | `express()` at server/src/services/public-mcp/capabilities.ts:31 |
| `server/src/services/smoke-lab.ts` | server | `.listen(` at server/src/services/smoke-lab.ts:79 |
| `server/src/services/workspace-runtime.ts` | server | `createServer(` at server/src/services/workspace-runtime.ts:359 |
| `skills/paperclip/scripts/submit-agent-commentary.mjs` | cli | `#!/usr/bin/env node` at skills/paperclip/scripts/submit-agent-commentary.mjs:1 |
| `tools/experimental/channels-viewer/bin/paperclip-channels-viewer.mjs` | server | `.listen(` at tools/experimental/channels-viewer/bin/paperclip-channels-viewer.mjs:124 |
| `tools/experimental/channels-viewer/src/server.mjs` | server | `createServer(` at tools/experimental/channels-viewer/src/server.mjs:474 |
| `ui/src/artifact-directions/shot.cjs` | cli | `#!/usr/bin/env node` at ui/src/artifact-directions/shot.cjs:1 |

### Every dependency

| Dependency | Declared | Used by | Rust | Fit | Note |
| --- | --- | --- | --- | --- | --- |
| `vite` | no | 1 | - | none | Dev server or UI framework: keep in JS. |
| `@tanstack/react-query` | yes | 101 | ? | unknown |  |
| `lucide-react` | yes | 97 | ? | unknown |  |
| `storybook` | no | 55 | ? | unknown |  |
| `react-router-dom` | yes | 17 | ? | unknown |  |
| `motion` | yes | 9 | ? | unknown |  |
| `react-dom` | yes | 8 | ? | unknown |  |
| `vitest` | no | 8 | ? | unknown |  |
| `@modelcontextprotocol/sdk` | yes | 7 | ? | unknown |  |
| `@opentelemetry/api` | yes | 7 | ? | unknown |  |
| `chat` | yes | 6 | ? | unknown |  |
| `react-markdown` | yes | 5 | ? | unknown |  |
| `@clack/prompts` | yes | 4 | ? | unknown |  |
| `@opentelemetry/resources` | yes | 4 | ? | unknown |  |
| `esbuild` | no | 4 | ? | unknown |  |
| `@aws-sdk/client-s3` | yes | 3 | ? | unknown |  |
| `@dnd-kit/core` | yes | 3 | ? | unknown |  |
| `@dnd-kit/sortable` | yes | 3 | ? | unknown |  |
| `@dnd-kit/utilities` | yes | 3 | ? | unknown |  |
| `@mdxeditor/editor` | yes | 3 | ? | unknown |  |
| `@playwright/test` | no | 3 | ? | unknown |  |
| `radix-ui` | yes | 3 | ? | unknown |  |
| `remark-gfm` | yes | 3 | ? | unknown |  |
| `@assistant-ui/react` | yes | 2 | ? | unknown |  |
| `@base-ui/react` | yes | 2 | ? | unknown |  |
| `@chat-adapter/slack` | yes | 2 | ? | unknown |  |
| `@cloudflare/sandbox` | yes | 2 | ? | unknown |  |
| `@kubernetes/client-node` | yes | 2 | ? | unknown |  |
| `@opentelemetry/otlp-transformer` | yes | 2 | ? | unknown |  |
| `@sentry/node` | yes | 2 | ? | unknown |  |
| `acpx` | yes | 2 | ? | unknown |  |
| `class-variance-authority` | yes | 2 | ? | unknown |  |
| `dompurify` | yes | 2 | ? | unknown |  |
| `embedded-postgres` | yes | 2 | ? | unknown |  |
| `jsdom` | yes | 2 | ? | unknown |  |
| `mdast-util-from-markdown` | yes | 2 | ? | unknown |  |
| `tar-stream` | yes | 2 | ? | unknown |  |
| `@1password/sdk` | yes | 1 | ? | unknown |  |
| `@agentclientprotocol/sdk` | yes | 1 | ? | unknown |  |
| `@ai-sdk/amazon-bedrock` | yes | 1 | ? | unknown |  |
| `@ai-sdk/anthropic` | yes | 1 | ? | unknown |  |
| `@ai-sdk/google` | yes | 1 | ? | unknown |  |
| `@ai-sdk/openai` | yes | 1 | ? | unknown |  |
| `@ai-sdk/react` | no | 1 | ? | unknown |  |
| `@ai-sdk/xai` | yes | 1 | ? | unknown |  |
| `@asteasolutions/zod-to-openapi` | no | 1 | ? | unknown |  |
| `@aws-sdk/client-signin` | yes | 1 | ? | unknown |  |
| `@aws-sdk/client-sts` | yes | 1 | ? | unknown |  |
| `@boxd-sh/sdk` | yes | 1 | ? | unknown |  |
| `@chat-adapter/discord` | yes | 1 | ? | unknown |  |
| `@chat-adapter/github` | yes | 1 | ? | unknown |  |
| `@chat-adapter/teams` | yes | 1 | ? | unknown |  |
| `@chat-adapter/telegram` | yes | 1 | ? | unknown |  |
| `@codemirror/lang-yaml` | yes | 1 | ? | unknown |  |
| `@codemirror/language` | yes | 1 | ? | unknown |  |
| `@codemirror/state` | yes | 1 | ? | unknown |  |
| `@codemirror/view` | yes | 1 | ? | unknown |  |
| `@cursor/sdk` | yes | 1 | ? | unknown |  |
| `@daytonaio/sdk` | yes | 1 | ? | unknown |  |
| `@grpc/grpc-js` | yes | 1 | ? | unknown |  |
| `@lexical/clipboard` | yes | 1 | ? | unknown |  |
| `@lexical/link` | yes | 1 | ? | unknown |  |
| `@lezer/highlight` | yes | 1 | ? | unknown |  |
| `@openrouter/ai-sdk-provider` | yes | 1 | ? | unknown |  |
| `@opentelemetry/auto-instrumentations-node` | yes | 1 | ? | unknown |  |
| `@opentelemetry/context-async-hooks` | no | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-grpc` | yes | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-http` | yes | 1 | ? | unknown |  |
| `@opentelemetry/exporter-trace-otlp-proto` | yes | 1 | ? | unknown |  |
| `@opentelemetry/instrumentation-fetch` | no | 1 | ? | unknown |  |
| `@opentelemetry/sdk-node` | yes | 1 | ? | unknown |  |
| `@opentelemetry/sdk-trace` | no | 1 | ? | unknown |  |
| `@opentelemetry/sdk-trace-web` | no | 1 | ? | unknown |  |
| `@opentelemetry/semantic-conventions` | yes | 1 | ? | unknown |  |
| `@photon-ai/advanced-imessage` | yes | 1 | ? | unknown |  |
| `@pierre/diffs` | yes | 1 | ? | unknown |  |
| `@sentry/browser` | no | 1 | ? | unknown |  |
| `@spekoai/client` | yes | 1 | ? | unknown |  |
| `@vercel/connect` | yes | 1 | ? | unknown |  |
| `@xterm/addon-fit` | yes | 1 | ? | unknown |  |
| `@xterm/xterm` | yes | 1 | ? | unknown |  |
| `agentmail` | no | 1 | ? | unknown |  |
| `ai` | yes | 1 | ? | unknown |  |
| `ajv-formats` | yes | 1 | ? | unknown |  |
| `better-auth` | yes | 1 | ? | unknown |  |
| `clsx` | yes | 1 | ? | unknown |  |
| `cmdk` | yes | 1 | ? | unknown |  |
| `codemirror` | yes | 1 | ? | unknown |  |
| `detect-port` | yes | 1 | ? | unknown |  |
| `e2b` | yes | 1 | ? | unknown |  |
| `googleapis` | yes | 1 | ? | unknown |  |
| `i18next` | yes | 1 | ? | unknown |  |
| `lexical` | yes | 1 | ? | unknown |  |
| `light-my-request` | yes | 1 | ? | unknown |  |
| `mermaid` | yes | 1 | ? | unknown |  |
| `modal` | yes | 1 | ? | unknown |  |
| `novita-sandbox` | yes | 1 | ? | unknown |  |
| `open` | yes | 1 | ? | unknown |  |
| `pino-http` | yes | 1 | ? | unknown |  |
| `posthog-node` | yes | 1 | ? | unknown |  |
| `react` | yes | 1 | ? | unknown |  |
| `react-i18next` | yes | 1 | ? | unknown |  |
| `react-resizable-panels` | yes | 1 | ? | unknown |  |
| `ssh2` | yes | 1 | ? | unknown |  |
| `svix` | yes | 1 | ? | unknown |  |
| `tailwind-merge` | yes | 1 | ? | unknown |  |
| `tar` | yes | 1 | ? | unknown |  |
| `three` | yes | 1 | ? | unknown |  |
| `tldts` | yes | 1 | ? | unknown |  |
| `web-vitals` | no | 1 | ? | unknown |  |
| `@agentclientprotocol/claude-agent-acp` | yes | 0 | ? | unknown |  |
| `@agentclientprotocol/codex-acp` | yes | 0 | ? | unknown |  |
| `@anthropic-ai/sdk` | yes | 0 | ? | unknown |  |
| `@discordjs/ws` | yes | 0 | ? | unknown |  |
| `@earendil-works/pi-coding-agent` | yes | 0 | ? | unknown |  |
| `@github/copilot-darwin-arm64` | yes | 0 | ? | unknown |  |
| `@github/copilot-darwin-x64` | yes | 0 | ? | unknown |  |
| `@github/copilot-linux-x64` | yes | 0 | ? | unknown |  |
| `@moonshot-ai/kimi-code` | yes | 0 | ? | unknown |  |
| `@openai/codex` | yes | 0 | ? | unknown |  |
| `@radix-ui/react-slot` | yes | 0 | ? | unknown |  |
| `@tailwindcss/typography` | yes | 0 | ? | unknown |  |
| `heif2jpeg` | yes | 0 | ? | unknown |  |
| `json-schema-to-ts` | yes | 0 | ? | unknown |  |
| `nice-grpc` | yes | 0 | ? | unknown |  |
| `nice-grpc-common` | yes | 0 | ? | unknown |  |
| `opencode-ai` | yes | 0 | ? | unknown |  |
| `pi-acp` | yes | 0 | ? | unknown |  |
| `pino-pretty` | yes | 0 | ? | unknown |  |
| `standardwebhooks` | yes | 0 | ? | unknown |  |
| `yjs` | yes | 0 | ? | unknown |  |
| `zod` | yes | 90 | serde, garde | partial | Schemas become types plus validation; error messages will differ. |
| `drizzle-orm` | yes | 59 | sqlx, diesel, sea-orm | partial | an ORM's dynamic queries need redesign |
| `express` | yes | 8 | axum | partial | Middleware ports by hand. |
| `commander` | yes | 3 | clap | partial | clap is strict; minimist and yargs accept what clap rejects: record the argument shapes your CLI really gets. |
| `typescript` | no | 2 | oxc | partial | Parsing is covered. Type checking has no Rust equivalent. |
| `multer` | yes | 1 | multer | partial | parses multipart bodies (axum's Multipart wraps it); storing the files is up to the handler |
| `pino` | yes | 1 | tracing | partial | Output format and the DEBUG namespace variable differ from tracing's. |
| `playwright` | no | 1 | chromiumoxide | partial | drives Chrome over CDP; the page API differs |
| `yaml` | yes | 1 | saphyr, serde_yaml_ng | partial | Parsing is covered. No crate rewrites YAML while keeping comments and layout. |
| `picocolors` | yes | 18 | owo-colors, anstream | good |  |
| `ajv` | yes | 6 | jsonschema | good |  |
| `dotenv` | yes | 5 | dotenvy | good |  |
| `postgres` | yes | 5 | tokio-postgres, sqlx | good |  |
| `smol-toml` | yes | 4 | toml | good |  |
| `sharp` | yes | 3 | image | good |  |
| `ws` | yes | 3 | tokio-tungstenite | good |  |
| `acorn` (also `oxc-parser`) | yes | 2 | oxc | good | oxc-parser is already a binding of the Rust crate. |
| `chokidar` | yes | 1 | notify | good |  |
| `compression` | yes | 1 | tower-http | good | middleware moves into the axum layer stack |

### Pieces, in port order

- wave 0: `cli/src/adapters/http/` (10 lines)
- wave 0: `cli/src/adapters/process/` (10 lines)
- wave 0: `cli/src/sdk.ts` (1 line)
- wave 0: `doc/plans/` (3144 lines)
- wave 0: `doc/plans/chat-adapters/` (6583 lines)
- wave 0: `docker/openclaw-smoke/` (88 lines)
- wave 0: `integrations/assistant-plugins/` (28 lines)
- wave 0: `packages/adapter-utils/src/agent-observability.ts` (91 lines)
- wave 0: `packages/adapter-utils/src/billing.ts` (33 lines)
- wave 0: `packages/adapter-utils/src/chat-file-delivery.ts` (55 lines)
- wave 0: `packages/adapter-utils/src/connection-failure.ts` (49 lines)
- wave 0: `packages/adapter-utils/src/duplex-frame-codec.ts` (119 lines)
- wave 0: `packages/adapter-utils/src/duplex-observability.ts` (214 lines)
- wave 0: `packages/adapter-utils/src/env-bindings.ts` (68 lines)
- wave 0: `packages/adapter-utils/src/exclude-patterns.ts` (28 lines)
- wave 0: `packages/adapter-utils/src/execution-phase.ts` (23 lines)
- wave 0: `packages/adapter-utils/src/github-launcher.ts` (280 lines)
- wave 0: `packages/adapter-utils/src/local-process-sandbox.ts` (474 lines)
- wave 0: `packages/adapter-utils/src/login-capability.ts` (73 lines)
- wave 0: `packages/adapter-utils/src/login-pty-transport.ts` (57 lines)
- wave 0: `packages/adapter-utils/src/login-runner-lifecycle.ts` (53 lines)
- wave 0: `packages/adapter-utils/src/managed-ai-runtime-env.ts` (45 lines)
- wave 0: `packages/adapter-utils/src/model-facing-history.ts` (49 lines)
- wave 0: `packages/adapter-utils/src/openrouter-attribution.ts` (1 line)
- wave 0: `packages/adapter-utils/src/paperclip-runner-permissions.ts` (249 lines)
- wave 0: `packages/adapter-utils/src/provider-stopped-boundary.ts` (17 lines)
- wave 0: `packages/adapter-utils/src/remote-execution-env.ts` (57 lines)
- wave 0: `packages/adapter-utils/src/remote-pid-lock.ts` (34 lines)
- wave 0: `packages/adapter-utils/src/runtime-progress.ts` (122 lines)
- wave 0: `packages/adapter-utils/src/sandbox-callback-bridge-body.ts` (32 lines)
- wave 0: `packages/adapter-utils/src/sandbox-install-command.ts` (38 lines)
- wave 0: `packages/adapter-utils/src/sandbox-shell.ts` (6 lines)
- wave 0: `packages/adapter-utils/src/session-compaction.ts` (179 lines)
- wave 0: `packages/adapter-utils/src/sigv4-presigned-url.ts` (116 lines)
- wave 0: `packages/adapter-utils/src/sync-operation-schedule.ts` (40 lines)
- wave 0: `packages/adapter-utils/src/test-fixtures/` (135 lines)
- wave 0: `packages/adapter-utils/src/test-support/` (83 lines)
- wave 0: `packages/adapter-utils/src/workspace-manifest.ts` (195 lines)
- wave 0: `packages/adapters/claude-local/src/index.ts` (89 lines)
- wave 0: `packages/adapters/claude-local/src/ui/` (204 lines)
- wave 0: `packages/adapters/codex-local/src/index.ts` (237 lines)
- wave 0: `packages/adapters/cursor-cloud/src/index.ts` (29 lines)
- wave 0: `packages/adapters/cursor-cloud/src/server/` (828 lines)
- wave 0: `packages/adapters/cursor-cloud/src/ui/` (183 lines)
- wave 0: `packages/adapters/cursor-local/src/index.ts` (88 lines)
- wave 0: `packages/adapters/cursor-local/src/shared/` (23 lines)
- wave 0: `packages/adapters/gemini-local/src/cli/` (207 lines)
- wave 0: `packages/adapters/gemini-local/src/index.ts` (62 lines)
- wave 0: `packages/adapters/grok-local/src/cli/` (51 lines)
- wave 0: `packages/adapters/grok-local/src/index.ts` (47 lines)
- wave 0: `packages/adapters/grok-local/src/shared/` (38 lines)
- wave 0: `packages/adapters/hermes-gateway/src/cli/` (1 line)
- wave 0: `packages/adapters/hermes-gateway/src/index.ts` (7 lines)
- wave 0: `packages/adapters/hermes-gateway/src/server/` (9 lines)
- wave 0: `packages/adapters/hermes-gateway/src/ui/` (1 line)
- wave 0: `packages/adapters/hermes-gateway/ui-parser.cjs` (1 line)
- wave 0: `packages/adapters/hermes/gateway-ui-parser.cjs` (66 lines)
- wave 0: `packages/adapters/hermes/scripts/` (99 lines)
- wave 0: `packages/adapters/hermes/skills/paperclip-task-bridge/` (321 lines)
- wave 0: `packages/adapters/hermes/src/cli/` (35 lines)
- wave 0: `packages/adapters/hermes/src/gateway/cli/` (14 lines)
- wave 0: `packages/adapters/hermes/src/gateway/shared/` (6 lines)
- wave 0: `packages/adapters/hermes/src/gateway/ui/` (66 lines)
- wave 0: `packages/adapters/hermes/src/shared/` (46 lines)
- wave 0: `packages/adapters/hermes/ui-parser.cjs` (170 lines)
- wave 0: `packages/adapters/kimi-local/src/cli/` (83 lines)
- wave 0: `packages/adapters/kimi-local/src/index.ts` (59 lines)
- wave 0: `packages/adapters/openclaw-gateway/src/cli/` (19 lines)
- wave 0: `packages/adapters/openclaw-gateway/src/index.ts` (42 lines)
- wave 0: `packages/adapters/openclaw-gateway/src/server/` (1645 lines)
- wave 0: `packages/adapters/openclaw-gateway/src/shared/` (14 lines)
- wave 0: `packages/adapters/opencode-local/src/cli/` (104 lines)
- wave 0: `packages/adapters/opencode-local/src/index.ts` (88 lines)
- wave 0: `packages/adapters/opencode-local/src/ui/` (163 lines)
- wave 0: `packages/adapters/pi-local/src/cli/` (93 lines)
- wave 0: `packages/adapters/pi-local/src/index.ts` (47 lines)
- wave 0: `packages/adapters/pi-local/src/ui/` (272 lines)
- wave 0: `packages/db/src/backup-lib.ts` (995 lines)
- wave 0: `packages/db/src/check-migration-numbering.ts` (75 lines)
- wave 0: `packages/db/src/embedded-postgres-error.ts` (83 lines)
- wave 0: `packages/db/src/embedded-postgres-lifecycle.ts` (41 lines)
- wave 0: `packages/db/src/embedded-postgres-native.ts` (72 lines)
- wave 0: `packages/db/src/migration-compatibility.ts` (565 lines)
- wave 0: `packages/db/src/migration-safety-baseline.ts` (156 lines)
- wave 0: `packages/db/src/prepared-queries.ts` (173 lines)
- wave 0: `packages/db/src/response-capture.ts` (354 lines)
- wave 0: `packages/db/src/run-event-payload.ts` (49 lines)
- wave 0: `packages/db/src/runtime-config.ts` (202 lines)
- wave 0: `packages/db/src/statement-count.ts` (10 lines)
- wave 0: `packages/db/src/table-size-estimates.ts` (164 lines)
- wave 0: `packages/db/src/test-postgres-owner.ts` (178 lines)
- wave 0: `packages/db/src/test-process-tree.ts` (71 lines)
- wave 0: `packages/db/src/work-signal-debug.ts` (122 lines)
- wave 0: `packages/google-sheets-mcp-server/src/config.ts` (154 lines)
- wave 0: `packages/kv-demo-mcp-server/src/config.ts` (33 lines)
- wave 0: `packages/kv-demo-mcp-server/src/slow-progress.ts` (38 lines)
- wave 0: `packages/kv-demo-mcp-server/src/store.ts` (46 lines)
- wave 0: `packages/kv-demo-mcp-server/src/tasks/` (603 lines)
- wave 0: `packages/mcp-server/src/config.ts` (34 lines)
- wave 0: `packages/paperclip-eval-kernel/src/index.ts` (84 lines)
- wave 0: `packages/paperclip-runner/devtools/issue-thread/` (131 lines)
- wave 0: `packages/paperclip-runner/scripts/contracts/` (464 lines)
- wave 0: `packages/paperclip-runner/scripts/lib/` (1014 lines)
- wave 0: `packages/paperclip-runner/src/crash-point.ts` (56 lines)
- wave 0: `packages/paperclip-runner/src/drivers/claude-managed/` (69 lines)
- wave 0: `packages/paperclip-runner/src/executable-digest-cache.ts` (66 lines)
- wave 0: `packages/paperclip-runner/src/generated/` (41 lines)
- wave 0: `packages/paperclip-runner/src/github-credential-environment.ts` (70 lines)
- wave 0: `packages/paperclip-runner/src/governance-events.ts` (307 lines)
- wave 0: `packages/paperclip-runner/src/protocol/generated/` (7172 lines)
- wave 0: `packages/paperclip-runner/src/providers/grok/` (57 lines)
- wave 0: `packages/paperclip-runner/src/steering-delivery.ts` (38 lines)
- wave 0: `packages/paperclip-runner/src/tool-file-changes.ts` (203 lines)
- wave 0: `packages/paperclip-runner/test-fixtures/antigravity-cli/` (224 lines)
- wave 0: `packages/paperclip-runner/test-fixtures/pi-acp/` (161 lines)
- wave 0: `packages/paperclip-runner/test-fixtures/untracked-import/` (3 lines)
- wave 0: `packages/paperclip-runner/test-support/` (92 lines)
- wave 0: `packages/plugins/create-paperclip-plugin/src/index.ts` (640 lines)
- wave 0: `packages/plugins/paperclip-plugin-fake-sandbox/src/manifest.ts` (56 lines)
- wave 0: `packages/plugins/paperclip-plugin-fake-sandbox/src/plugin.ts` (460 lines)
- wave 0: `packages/plugins/plugin-llm-wiki/src/templates.ts` (61 lines)
- wave 0: `packages/plugins/plugin-workspace-diff/scripts/` (22 lines)
- wave 0: `packages/plugins/plugin-workspace-diff/src/contracts.ts` (130 lines)
- wave 0: `packages/plugins/plugin-workspace-diff/src/manifest.ts` (34 lines)
- wave 0: `packages/plugins/sandbox-providers/boxd/src/manifest.ts` (80 lines)
- wave 0: `packages/plugins/sandbox-providers/boxd/src/plugin.ts` (670 lines)
- wave 0: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/auth.ts` (30 lines)
- wave 0: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/helpers.ts` (31 lines)
- wave 0: `packages/plugins/sandbox-providers/cloudflare/src/manifest.ts` (95 lines)
- wave 0: `packages/plugins/sandbox-providers/cloudflare/src/types.ts` (90 lines)
- wave 0: `packages/plugins/sandbox-providers/createos/src/config.ts` (57 lines)
- wave 0: `packages/plugins/sandbox-providers/createos/src/manifest.ts` (43 lines)
- wave 0: `packages/plugins/sandbox-providers/createos/src/request-pacer.ts` (32 lines)
- wave 0: `packages/plugins/sandbox-providers/daytona/src/idle-activity.ts` (130 lines)
- wave 0: `packages/plugins/sandbox-providers/daytona/src/lease-tracing.ts` (46 lines)
- wave 0: `packages/plugins/sandbox-providers/daytona/src/manifest.ts` (162 lines)
- wave 0: `packages/plugins/sandbox-providers/daytona/src/pty-chunked-input.ts` (19 lines)
- wave 0: `packages/plugins/sandbox-providers/daytona/src/session-stream-exit.ts` (47 lines)
- wave 0: `packages/plugins/sandbox-providers/e2b/src/manifest.ts` (54 lines)
- wave 0: `packages/plugins/sandbox-providers/e2b/src/plugin.ts` (397 lines)
- wave 0: `packages/plugins/sandbox-providers/exe-dev/src/manifest.ts` (183 lines)
- wave 0: `packages/plugins/sandbox-providers/exe-dev/src/plugin.ts` (884 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/adapter-registry.ts` (14 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/cilium-network-policy.ts` (63 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/file-sync.ts` (602 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/image-allowlist.ts` (46 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/kube-client.ts` (40 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/manifest.ts` (118 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/network-policy.ts` (97 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/pod-exec.ts` (285 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/pod-spec-builder.ts` (91 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-builder.ts` (108 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/upload-interceptor.ts` (80 lines)
- wave 0: `packages/plugins/sandbox-providers/kubernetes/src/utils.ts` (45 lines)
- wave 0: `packages/plugins/sandbox-providers/modal/src/manifest.ts` (100 lines)
- wave 0: `packages/plugins/sandbox-providers/modal/src/plugin.ts` (585 lines)
- wave 0: `packages/plugins/sandbox-providers/novita/src/manifest.ts` (81 lines)
- wave 0: `packages/plugins/sandbox-providers/novita/src/plugin.ts` (456 lines)
- wave 0: `packages/plugins/sdk/src/bundlers.ts` (136 lines)
- wave 0: `packages/plugins/sdk/src/dev-server.ts` (179 lines)
- wave 0: `packages/plugins/sdk/src/environment-creation-cleanup.ts` (102 lines)
- wave 0: `packages/plugins/sdk/src/environment-resume-error.ts` (54 lines)
- wave 0: `packages/plugins/sdk/src/environment-runner-ingress-error.ts` (35 lines)
- wave 0: `packages/plugins/sdk/src/environment-stop-error.ts` (41 lines)
- wave 0: `packages/plugins/sdk/src/environment-sync-error.ts` (114 lines)
- wave 0: `packages/plugins/sdk/src/environment-task-error.ts` (64 lines)
- wave 0: `packages/plugins/sdk/src/idle-drain.ts` (59 lines)
- wave 0: `packages/plugins/sdk/src/workspace-operation-error.ts` (48 lines)
- wave 0: `packages/plugins/sdk/src/workspace-provider.ts` (192 lines)
- wave 0: `packages/shared/src/account-handle.ts` (11 lines)
- wave 0: `packages/shared/src/adapter-auth-check-code.ts` (1 line)
- wave 0: `packages/shared/src/adapter-login.ts` (22 lines)
- wave 0: `packages/shared/src/agent-appearance.ts` (50 lines)
- wave 0: `packages/shared/src/agent-avatar-upload.ts` (8 lines)
- wave 0: `packages/shared/src/agent-interaction-permissions.ts` (35 lines)
- wave 0: `packages/shared/src/agent-observability.ts` (99 lines)
- wave 0: `packages/shared/src/agent-runner.ts` (61 lines)
- wave 0: `packages/shared/src/agent-setup-progress.ts` (69 lines)
- wave 0: `packages/shared/src/agent-url-key.ts` (19 lines)
- wave 0: `packages/shared/src/aggregator-app-catalog.ts` (80 lines)
- wave 0: `packages/shared/src/ai-provider-routing.ts` (159 lines)
- wave 0: `packages/shared/src/analytics-consent.ts` (76 lines)
- wave 0: `packages/shared/src/announcements.ts` (62 lines)
- wave 0: `packages/shared/src/antigravity-models.generated.ts` (205 lines)
- wave 0: `packages/shared/src/api.ts` (68 lines)
- wave 0: `packages/shared/src/asana-connectors.ts` (8 lines)
- wave 0: `packages/shared/src/browser-use.ts` (169 lines)
- wave 0: `packages/shared/src/company-import-transfer.ts` (71 lines)
- wave 0: `packages/shared/src/composio-app-setup.ts` (53 lines)
- wave 0: `packages/shared/src/connection-intent-guidance.ts` (18 lines)
- wave 0: `packages/shared/src/connection-search.ts` (67 lines)
- wave 0: `packages/shared/src/constants.ts` (1497 lines)
- wave 0: `packages/shared/src/crash-point-registry.ts` (166 lines)
- wave 0: `packages/shared/src/customer-success.ts` (379 lines)
- wave 0: `packages/shared/src/env-file.ts` (143 lines)
- wave 0: `packages/shared/src/environment-custom-images.ts` (103 lines)
- wave 0: `packages/shared/src/external-agent-guidance.ts` (3 lines)
- wave 0: `packages/shared/src/frontmatter.ts` (552 lines)
- wave 0: `packages/shared/src/github-connectors.ts` (18 lines)
- wave 0: `packages/shared/src/github-skill-repository.ts` (25 lines)
- wave 0: `packages/shared/src/google-workspace-connectors.ts` (232 lines)
- wave 0: `packages/shared/src/heartbeat-inbox.ts` (15 lines)
- wave 0: `packages/shared/src/home-paths.ts` (77 lines)
- wave 0: `packages/shared/src/humanize-connection.ts` (54 lines)
- wave 0: `packages/shared/src/issue-activity-identity.ts` (20 lines)
- wave 0: `packages/shared/src/issue-context-usage.ts` (22 lines)
- wave 0: `packages/shared/src/issue-references.ts` (155 lines)
- wave 0: `packages/shared/src/leading-user-command.ts` (31 lines)
- wave 0: `packages/shared/src/link-preview.ts` (36 lines)
- wave 0: `packages/shared/src/mcp-apps.ts` (278 lines)
- wave 0: `packages/shared/src/mcp-config-help-prompt.ts` (29 lines)
- wave 0: `packages/shared/src/mcp-remote-headers.ts` (88 lines)
- wave 0: `packages/shared/src/mcp-skills.ts` (124 lines)
- wave 0: `packages/shared/src/memory-connectors.ts` (5 lines)
- wave 0: `packages/shared/src/money.ts` (46 lines)
- wave 0: `packages/shared/src/node-version.ts` (44 lines)
- wave 0: `packages/shared/src/oauth-endpoint-url.ts` (102 lines)
- wave 0: `packages/shared/src/onboarding-telemetry.ts` (358 lines)
- wave 0: `packages/shared/src/openrouter-attribution.ts` (33 lines)
- wave 0: `packages/shared/src/portability-fidelity.ts` (56 lines)
- wave 0: `packages/shared/src/portability-hash.ts` (20 lines)
- wave 0: `packages/shared/src/primary-agent.ts` (11 lines)
- wave 0: `packages/shared/src/project-mentions.ts` (226 lines)
- wave 0: `packages/shared/src/project-url-key.ts` (29 lines)
- wave 0: `packages/shared/src/provider-failure.generated.ts` (101 lines)
- wave 0: `packages/shared/src/provider-rate-limits.ts` (167 lines)
- wave 0: `packages/shared/src/public-mcp.ts` (52 lines)
- wave 0: `packages/shared/src/railway-connection.ts` (13 lines)
- wave 0: `packages/shared/src/remote-mcp-connectors.ts` (13 lines)
- wave 0: `packages/shared/src/remote-workspace.ts` (50 lines)
- wave 0: `packages/shared/src/responsibility-runs.ts` (17 lines)
- wave 0: `packages/shared/src/responsibility-status-reports.ts` (122 lines)
- wave 0: `packages/shared/src/responsible-user-denial.ts` (58 lines)
- wave 0: `packages/shared/src/retired-composio.ts` (9 lines)
- wave 0: `packages/shared/src/routine-suggestions.ts` (161 lines)
- wave 0: `packages/shared/src/run-diagnostics.ts` (52 lines)
- wave 0: `packages/shared/src/run-failure-cause.ts` (28 lines)
- wave 0: `packages/shared/src/runner-configuration-warnings.ts` (28 lines)
- wave 0: `packages/shared/src/runtime-exposure/` (85 lines)
- wave 0: `packages/shared/src/slack-tools.ts` (484 lines)
- wave 0: `packages/shared/src/standing-checks.ts` (28 lines)
- wave 0: `packages/shared/src/telemetry/generated/` (782 lines)
- wave 0: `packages/shared/src/tool-call-progress.ts` (41 lines)
- wave 0: `packages/shared/src/trust-policy.ts` (67 lines)
- wave 0: `packages/shared/src/upstream-failure-codes.ts` (81 lines)
- wave 0: `packages/shared/src/workspace-preferences.ts` (27 lines)
- wave 0: `packages/shared/src/workspace-provider.ts` (22 lines)
- wave 0: `packages/shared/src/workspace-restore.ts` (21 lines)
- wave 0: `packages/shared/src/worktree-port-registry.ts` (382 lines)
- wave 0: `packages/skills-catalog/src/frontmatter.ts` (8 lines)
- wave 0: `packages/skills-catalog/src/types.ts` (53 lines)
- wave 0: `packages/tailscale-https-broker/scripts/` (46 lines)
- wave 0: `packages/tailscale-https-broker/src/integers.ts` (33 lines)
- wave 0: `packages/tailscale-https-broker/src/port-policy.ts` (30 lines)
- wave 0: `packages/tailscale-https-broker/src/strict-json.ts` (170 lines)
- wave 0: `packages/tailscale-https-broker/src/types.ts` (123 lines)
- wave 0: `packages/teams-catalog/src/frontmatter.ts` (135 lines)
- wave 0: `packages/teams-catalog/src/types.ts` (103 lines)
- wave 0: `scripts/ci-profile/` (636 lines)
- wave 0: `scripts/lib/` (163 lines)
- wave 0: `scripts/mcp-fixtures/` (513 lines)
- wave 0: `scripts/scale-ramp/` (2646 lines)
- wave 0: `scripts/sleep-qualification/` (335 lines)
- wave 0: `server/scripts/profile-tool-projection/` (258 lines)
- wave 0: `server/src/attachment-types.ts` (128 lines)
- wave 0: `server/src/build-commit.ts` (38 lines)
- wave 0: `server/src/build-version.ts` (32 lines)
- wave 0: `server/src/chat-webhook-public-url.ts` (22 lines)
- wave 0: `server/src/database-retry.ts` (29 lines)
- wave 0: `server/src/db-errors.ts` (32 lines)
- wave 0: `server/src/dev-server-status.ts` (307 lines)
- wave 0: `server/src/dev-watch-ignore.ts` (37 lines)
- wave 0: `server/src/embedded-postgres-owner.ts` (9 lines)
- wave 0: `server/src/embedded-postgres-supervisor.ts` (84 lines)
- wave 0: `server/src/env-file-policy.ts` (10 lines)
- wave 0: `server/src/errors.ts` (36 lines)
- wave 0: `server/src/event-loop-stall-monitor.ts` (246 lines)
- wave 0: `server/src/first-admin-claim.ts` (48 lines)
- wave 0: `server/src/google-workspace-rest-tools/`, `server/src/google-workspace-rest-tools/calendar/`, `server/src/google-workspace-rest-tools/docs/`, `server/src/google-workspace-rest-tools/drive/`, `server/src/google-workspace-rest-tools/gmail/`, `server/src/google-workspace-rest-tools/sheets/`, `server/src/google-workspace-rest-tools/slides/`, tangled: one piece (7546 lines)
- wave 0: `server/src/home-paths.ts` (74 lines)
- wave 0: `server/src/log-redaction.ts` (120 lines)
- wave 0: `server/src/modules/active-run-watchdog/domain/` (62 lines)
- wave 0: `server/src/modules/agent-lifecycle/domain/` (59 lines)
- wave 0: `server/src/modules/execution-admission/domain/` (77 lines)
- wave 0: `server/src/peer-version-check.ts` (70 lines)
- wave 0: `server/src/redaction.ts` (993 lines)
- wave 0: `server/src/runtime-api.ts` (202 lines)
- wave 0: `server/src/sentry-dsn.ts` (17 lines)
- wave 0: `server/src/sentry-dynamic-import-provenance.ts` (54 lines)
- wave 0: `server/src/sentry-run-failure-policy.ts` (5 lines)
- wave 0: `server/src/services/connectors/braintrust/` (35 lines)
- wave 0: `server/src/services/connectors/browser-use-cloud/` (27 lines)
- wave 0: `server/src/services/connectors/enterpret/` (6 lines)
- wave 0: `server/src/services/connectors/slack/evals/` (39 lines)
- wave 0: `server/src/services/runtime-exposure/` (995 lines)
- wave 0: `server/src/services/scripts/` (180 lines)
- wave 0: `server/src/services/tool-access/applications/` (22 lines)
- wave 0: `server/src/shutdown.ts` (301 lines)
- wave 0: `server/src/startup-recovery-state.ts` (25 lines)
- wave 0: `server/src/startup-recovery-timing.ts` (21 lines)
- wave 0: `server/src/startup-refusals.ts` (31 lines)
- wave 0: `server/src/static-ui-cache.ts` (5 lines)
- wave 0: `server/src/telemetry-company-scope.ts` (47 lines)
- wave 0: `server/src/tracing-instance-host.ts` (5 lines)
- wave 0: `server/src/types/` (6 lines)
- wave 0: `server/src/ui-branding.ts` (196 lines)
- wave 0: `server/src/url-utils.ts` (30 lines)
- wave 0: `server/src/vendor/paperclip-runner/` (307 lines)
- wave 0: `server/src/vendor/paperclip-runner/live/` (19 lines)
- wave 0: `server/src/vite-html-renderer.ts` (54 lines)
- wave 0: `server/src/worktree-seed-manifest.ts` (45 lines)
- wave 0: `skills/paperclip/scripts/` (45 lines)
- wave 0: `tools/experimental/channels-viewer/src/` (1727 lines)
- wave 0: `tools/experimental/channels-viewer/src/public/` (1368 lines)
- wave 0: `ui/public/` (132 lines)
- wave 0: `ui/src/bootstrapSetup.ts` (1 line)
- wave 0: `ui/src/i18n/` (152 lines)
- wave 0: `ui/src/lib/timeline/` (302 lines)
- wave 0: `ui/src/test-support/` (1 line)
- wave 0: `ui/storybook/support/decision-models/` (20 lines)
- wave 0: `ui/storybook/support/html-artifacts/` (26 lines)
- wave 0: `ui/storybook/support/mcp-app/` (153 lines)
- wave 0: `ui/storybook/support/observability/` (19 lines)
- wave 0: `ui/vitest.setup.ts` (75 lines)
- wave 1: `cli/src/adapters/` (86 lines)
- wave 1: `packages/adapter-utils/src/bridge-transport-contract.ts` (20 lines)
- wave 1: `packages/adapter-utils/src/codex-observability-home.ts` (49 lines)
- wave 1: `packages/adapter-utils/src/codex-observability-profile.ts` (43 lines)
- wave 1: `packages/adapter-utils/src/codex-shell-environment.ts` (28 lines)
- wave 1: `packages/adapter-utils/src/command-redaction.ts` (259 lines)
- wave 1: `packages/adapter-utils/src/workspace-git-stream.ts` (87 lines)
- wave 1: `packages/adapter-utils/src/workspace-restore-diagnostics.ts` (251 lines)
- wave 1: `packages/adapters/claude-local/src/server/` (5813 lines)
- wave 1: `packages/adapters/codex-local/src/server/` (6562 lines)
- wave 1: `packages/adapters/cursor-cloud/src/cli/` (42 lines)
- wave 1: `packages/adapters/cursor-local/src/cli/` (277 lines)
- wave 1: `packages/adapters/cursor-local/src/server/` (1676 lines)
- wave 1: `packages/adapters/cursor-local/src/ui/` (383 lines)
- wave 1: `packages/adapters/gemini-local/src/server/` (2004 lines)
- wave 1: `packages/adapters/gemini-local/src/ui/` (286 lines)
- wave 1: `packages/adapters/grok-local/src/server/` (1975 lines)
- wave 1: `packages/adapters/grok-local/src/ui/` (95 lines)
- wave 1: `packages/adapters/hermes/src/gateway/server/` (1447 lines)
- wave 1: `packages/adapters/hermes/src/server/` (1277 lines)
- wave 1: `packages/adapters/hermes/src/ui/` (212 lines)
- wave 1: `packages/adapters/kimi-local/src/server/` (1697 lines)
- wave 1: `packages/adapters/kimi-local/src/ui/` (163 lines)
- wave 1: `packages/adapters/openclaw-gateway/src/ui/` (145 lines)
- wave 1: `packages/adapters/opencode-local/src/server/` (2089 lines)
- wave 1: `packages/adapters/pi-local/src/server/` (1961 lines)
- wave 1: `packages/db/src/backup.ts` (84 lines)
- wave 1: `packages/db/src/check-migration-safety.ts` (904 lines)
- wave 1: `packages/db/src/lazy-transaction-queries.ts` (54 lines)
- wave 1: `packages/db/src/schema/` (12946 lines)
- wave 1: `packages/db/src/work-signals.ts` (230 lines)
- wave 1: `packages/google-sheets-mcp-server/src/google-client.ts` (244 lines)
- wave 1: `packages/kv-demo-mcp-server/src/render.ts` (102 lines)
- wave 1: `packages/kv-demo-mcp-server/src/tools.ts` (120 lines)
- wave 1: `packages/mcp-server/src/client.ts` (99 lines)
- wave 1: `packages/paperclip-runner/src/protocol-actions/` (10664 lines)
- wave 1: `packages/plugins/create-paperclip-plugin/src/bin.ts` (50 lines)
- wave 1: `packages/plugins/paperclip-plugin-fake-sandbox/src/index.ts` (2 lines)
- wave 1: `packages/plugins/paperclip-plugin-fake-sandbox/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/plugin-llm-wiki/src/manifest.ts` (582 lines)
- wave 1: `packages/plugins/plugin-workspace-diff/src/diff-model.ts` (127 lines)
- wave 1: `packages/plugins/plugin-workspace-diff/src/workspace-diff.ts` (779 lines)
- wave 1: `packages/plugins/sandbox-providers/boxd/src/index.ts` (2 lines)
- wave 1: `packages/plugins/sandbox-providers/boxd/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/sandboxes.ts` (44 lines)
- wave 1: `packages/plugins/sandbox-providers/cloudflare/src/bridge-client.ts` (324 lines)
- wave 1: `packages/plugins/sandbox-providers/cloudflare/src/config.ts` (69 lines)
- wave 1: `packages/plugins/sandbox-providers/createos/src/client.ts` (118 lines)
- wave 1: `packages/plugins/sandbox-providers/daytona/src/login-pty.ts` (170 lines)
- wave 1: `packages/plugins/sandbox-providers/e2b/src/index.ts` (2 lines)
- wave 1: `packages/plugins/sandbox-providers/e2b/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/sandbox-providers/exe-dev/src/index.ts` (2 lines)
- wave 1: `packages/plugins/sandbox-providers/exe-dev/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/sandbox-providers/kubernetes/src/adapter-defaults.ts` (96 lines)
- wave 1: `packages/plugins/sandbox-providers/kubernetes/src/sandbox-orchestrator.ts` (42 lines)
- wave 1: `packages/plugins/sandbox-providers/kubernetes/src/scoped-network-egress.ts` (100 lines)
- wave 1: `packages/plugins/sandbox-providers/kubernetes/src/secret-manager.ts` (50 lines)
- wave 1: `packages/plugins/sandbox-providers/kubernetes/src/tenant-orchestrator.ts` (260 lines)
- wave 1: `packages/plugins/sandbox-providers/modal/src/index.ts` (2 lines)
- wave 1: `packages/plugins/sandbox-providers/modal/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/sandbox-providers/novita/src/index.ts` (2 lines)
- wave 1: `packages/plugins/sandbox-providers/novita/src/worker.ts` (4 lines)
- wave 1: `packages/plugins/sdk/src/define-plugin.ts`, `packages/plugins/sdk/src/environment-tasks.ts`, `packages/plugins/sdk/src/protocol.ts`, `packages/plugins/sdk/src/types.ts`, tangled: one piece (3422 lines)
- wave 1: `packages/plugins/sdk/src/dev-cli.ts` (39 lines)
- wave 1: `packages/plugins/sdk/src/environment-acquire-error.ts` (43 lines)
- wave 1: `packages/shared/scripts/` (35 lines)
- wave 1: `packages/shared/src/accounting.ts` (115 lines)
- wave 1: `packages/shared/src/adapter-type.ts` (13 lines)
- wave 1: `packages/shared/src/agent-eligibility.ts` (236 lines)
- wave 1: `packages/shared/src/aggregator-apps.ts` (46 lines)
- wave 1: `packages/shared/src/ai-connections.ts` (302 lines)
- wave 1: `packages/shared/src/antigravity-models.ts` (125 lines)
- wave 1: `packages/shared/src/cliplab/` (3901 lines)
- wave 1: `packages/shared/src/crash-points.ts` (148 lines)
- wave 1: `packages/shared/src/external-objects.ts` (46 lines)
- wave 1: `packages/shared/src/headless/` (1706 lines)
- wave 1: `packages/shared/src/issue-creation-source.ts` (28 lines)
- wave 1: `packages/shared/src/issue-write-denial.ts` (270 lines)
- wave 1: `packages/shared/src/mcp-setup.ts` (59 lines)
- wave 1: `packages/shared/src/network-bind.ts` (92 lines)
- wave 1: `packages/shared/src/telemetry/` (967 lines)
- wave 1: `packages/shared/src/tool-catalog-availability.ts` (11 lines)
- wave 1: `packages/shared/src/worktree-seed-source.ts` (178 lines)
- wave 1: `packages/skills-catalog/src/catalog-builder.ts` (767 lines)
- wave 1: `packages/skills-catalog/src/index.ts` (30 lines)
- wave 1: `packages/tailscale-https-broker/src/argv.ts` (49 lines)
- wave 1: `packages/tailscale-https-broker/src/audit.ts` (66 lines)
- wave 1: `packages/tailscale-https-broker/src/authorization.ts` (55 lines)
- wave 1: `packages/tailscale-https-broker/src/native-peercred.ts` (23 lines)
- wave 1: `packages/tailscale-https-broker/src/peercred.ts` (18 lines)
- wave 1: `packages/tailscale-https-broker/src/protocol.ts` (146 lines)
- wave 1: `packages/tailscale-https-broker/src/registry.ts` (125 lines)
- wave 1: `packages/tailscale-https-broker/src/serve-config.ts` (132 lines)
- wave 1: `packages/teams-catalog/src/catalog-builder.ts` (834 lines)
- wave 1: `packages/teams-catalog/src/index.ts` (32 lines)
- wave 1: `scripts/mcp-fixtures/servers/` (796 lines)
- wave 1: `server/src/agent-auth-jwt.ts` (176 lines)
- wave 1: `server/src/agent-run-cancellation.ts` (42 lines)
- wave 1: `server/src/dev-runner-worktree.ts` (130 lines)
- wave 1: `server/src/instrumentation.ts` (345 lines)
- wave 1: `server/src/modules/active-run-watchdog/application/` (546 lines)
- wave 1: `server/src/modules/execution-admission/application/` (35 lines)
- wave 1: `server/src/run-task-ownership.ts` (23 lines)
- wave 1: `server/src/runtime-tools-token.ts` (88 lines)
- wave 1: `server/src/secrets/` (1875 lines)
- wave 1: `server/src/server-info.ts` (194 lines)
- wave 1: `server/src/static-index-html.ts` (6 lines)
- wave 1: `server/src/version.ts` (186 lines)
- wave 1: `tools/experimental/channels-viewer/bin/` (158 lines)
- wave 1: `ui/src/adapters/cursor-cloud/` (13 lines)
- wave 1: `ui/src/adapters/hermes-local/` (10 lines)
- wave 1: `ui/src/adapters/paperclip-runner/` (816 lines)
- wave 1: `ui/src/lib/agent-configuration/` (566 lines)
- wave 1: `ui/src/pages/org-chart/` (173 lines)
- wave 2: `packages/adapter-utils/src/git-workspace-sync.ts` (890 lines)
- wave 2: `packages/adapters/claude-local/src/cli/` (244 lines)
- wave 2: `packages/adapters/codex-local/src/cli/` (313 lines)
- wave 2: `packages/adapters/codex-local/src/ui/` (592 lines)
- wave 2: `packages/adapters/hermes/src/gateway/` (62 lines)
- wave 2: `packages/db/src/client.ts` (1399 lines)
- wave 2: `packages/google-sheets-mcp-server/src/tools.ts` (227 lines)
- wave 2: `packages/kv-demo-mcp-server/src/http.ts`, `packages/kv-demo-mcp-server/src/index.ts`, tangled: one piece (169 lines)
- wave 2: `packages/mcp-server/src/format.ts` (28 lines)
- wave 2: `packages/paperclip-runner/src/catalog/`, `packages/paperclip-runner/src/claude-subagent-lineage.ts`, `packages/paperclip-runner/src/configured-environment.ts`, `packages/paperclip-runner/src/contracts/`, `packages/paperclip-runner/src/control-plane/`, `packages/paperclip-runner/src/drivers/`, `packages/paperclip-runner/src/drivers/acpx/`, `packages/paperclip-runner/src/drivers/codex/`, `packages/paperclip-runner/src/drivers/opencode/`, `packages/paperclip-runner/src/live/`, `packages/paperclip-runner/src/mock-core/`, `packages/paperclip-runner/src/protocol/`, `packages/paperclip-runner/src/provider-events.ts`, `packages/paperclip-runner/src/reducer/`, `packages/paperclip-runner/src/scenarios/`, `packages/paperclip-runner/src/semantic-tools/`, `packages/paperclip-runner/src/test-support/`, `packages/paperclip-runner/src/tools/`, tangled: one piece (86821 lines)
- wave 2: `packages/plugins/plugin-llm-wiki/src/wiki/` (4660 lines)
- wave 2: `packages/plugins/plugin-workspace-diff/src/worker.ts` (96 lines)
- wave 2: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/sessions.ts` (70 lines)
- wave 2: `packages/plugins/sandbox-providers/cloudflare/src/plugin.ts` (324 lines)
- wave 2: `packages/plugins/sandbox-providers/createos/src/execute.ts` (205 lines)
- wave 2: `packages/plugins/sandbox-providers/daytona/src/duplex-command-stream.ts` (134 lines)
- wave 2: `packages/plugins/sandbox-providers/kubernetes/src/job-orchestrator.ts` (104 lines)
- wave 2: `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-orchestrator.ts` (220 lines)
- wave 2: `packages/plugins/sandbox-providers/kubernetes/src/types.ts` (60 lines)
- wave 2: `packages/plugins/sdk/src/host-client-factory.ts` (818 lines)
- wave 2: `packages/plugins/sdk/src/invocation-tracer.ts` (48 lines)
- wave 2: `packages/plugins/sdk/src/testing.ts` (2796 lines)
- wave 2: `packages/shared/src/ai-connection-usage.ts` (46 lines)
- wave 2: `packages/shared/src/cloud-inference.ts` (227 lines)
- wave 2: `packages/shared/src/config-schema.ts` (302 lines)
- wave 2: `packages/shared/src/decision-models.ts` (70 lines)
- wave 2: `packages/shared/src/external-objects-server.ts` (185 lines)
- wave 2: `packages/shared/src/sdk/` (4248 lines)
- wave 2: `packages/shared/src/subscriptions.ts` (98 lines)
- wave 2: `packages/skills-catalog/scripts/` (26 lines)
- wave 2: `packages/tailscale-https-broker/src/broker-core.ts` (591 lines)
- wave 2: `packages/tailscale-https-broker/src/config.ts` (46 lines)
- wave 2: `packages/teams-catalog/scripts/` (20 lines)
- wave 2: `server/src/adapters/`, `server/src/adapters/http/`, `server/src/adapters/process/`, `server/src/auth/`, `server/src/board-claim.ts`, `server/src/browser-tracing-config.ts`, `server/src/config-file.ts`, `server/src/config.ts`, `server/src/http/`, `server/src/lib/`, `server/src/managed-cloud-prerequisites.ts`, `server/src/middleware/`, `server/src/modules/active-run-watchdog/`, `server/src/modules/active-run-watchdog/adapters/`, `server/src/modules/agent-lifecycle/`, `server/src/modules/agent-lifecycle/adapters/`, `server/src/modules/agent-lifecycle/application/`, `server/src/modules/execution-admission/`, `server/src/modules/execution-admission/adapters/`, `server/src/modules/external-agents/`, `server/src/modules/run-dispatch/`, `server/src/modules/run-dispatch/adapters/`, `server/src/modules/run-dispatch/application/`, `server/src/modules/run-dispatch/domain/`, `server/src/modules/wake-queue/`, `server/src/modules/wake-queue/adapters/`, `server/src/modules/wake-queue/application/`, `server/src/modules/wake-queue/domain/`, `server/src/paths.ts`, `server/src/realtime/`, `server/src/routes/`, `server/src/sentry-links.ts`, `server/src/sentry.ts`, `server/src/services/`, `server/src/services/chat-channels/`, `server/src/services/chat-channels/discord/`, `server/src/services/chat-channels/github/`, `server/src/services/chat-channels/imessage-photon/`, `server/src/services/chat-channels/inbound/`, `server/src/services/chat-channels/interactions/`, `server/src/services/chat-channels/microsoft-teams/`, `server/src/services/chat-channels/publications/`, `server/src/services/chat-channels/runtime/`, `server/src/services/chat-channels/slack/`, `server/src/services/chat-channels/speko/`, `server/src/services/chat-channels/telegram/`, `server/src/services/connectors/`, `server/src/services/connectors/aws/`, `server/src/services/connectors/onepassword/`, `server/src/services/connectors/slack/`, `server/src/services/connectors/slack/setup/`, `server/src/services/connectors/supabase/`, `server/src/services/connectors/tailscale/`, `server/src/services/connectors/unikraft/`, `server/src/services/connectors/vercel/`, `server/src/services/grok-bot/`, `server/src/services/heartbeat/`, `server/src/services/native-runtime/`, `server/src/services/native-runtime/providers/`, `server/src/services/photon/`, `server/src/services/posthog-direct/`, `server/src/services/public-mcp/`, `server/src/services/recovery/`, `server/src/services/tool-access/`, `server/src/services/tool-access/activity/`, `server/src/services/tool-access/catalog/`, `server/src/services/tool-access/connections/`, `server/src/services/tool-access/oauth/`, `server/src/services/tool-access/profiles/`, `server/src/services/tool-access/runtime/`, `server/src/services/tool-access/token-broker/`, `server/src/services/voice/`, `server/src/storage/`, `server/src/telemetry.ts`, `server/src/worktree-config.ts`, tangled: one piece (682151 lines)
- wave 2: `ui/storybook/support/thread-human-identity/` (42 lines)
- wave 2: `ui/storybook/support/workspace-branch-recovery/` (13 lines)
- wave 3: `cli/src/config/`, `cli/src/utils/`, tangled: one piece (766 lines)
- wave 3: `packages/adapter-utils/src/acpx-engine/`, `packages/adapter-utils/src/command-managed-runtime.ts`, `packages/adapter-utils/src/execution-target.ts`, `packages/adapter-utils/src/http2-bridge-server.ts`, `packages/adapter-utils/src/remote-managed-runtime.ts`, `packages/adapter-utils/src/remote-text-file-sync.ts`, `packages/adapter-utils/src/runner-connectivity.ts`, `packages/adapter-utils/src/sandbox-callback-bridge.ts`, `packages/adapter-utils/src/sandbox-managed-runtime.ts`, `packages/adapter-utils/src/sandbox-run-log-stream.ts`, `packages/adapter-utils/src/server-utils.ts`, `packages/adapter-utils/src/ssh.ts`, `packages/adapter-utils/src/startup-reuse.ts`, `packages/adapter-utils/src/types.ts`, `packages/adapter-utils/src/workspace-checkpoint.ts`, `packages/adapter-utils/src/workspace-restore-merge.ts`, `packages/adapter-utils/src/workspace-restore-teardown.ts`, `packages/adapter-utils/src/workspace-seed-cache.ts`, `packages/adapter-utils/src/workspace-snapshot-thread.ts`, tangled: one piece (24452 lines)
- wave 3: `packages/adapters/hermes/src/index.ts` (132 lines)
- wave 3: `packages/db/src/migration-runtime.ts` (178 lines)
- wave 3: `packages/db/src/test-postgres-admin.ts` (62 lines)
- wave 3: `packages/google-sheets-mcp-server/src/index.ts` (48 lines)
- wave 3: `packages/kv-demo-mcp-server/src/main.ts` (22 lines)
- wave 3: `packages/mcp-server/src/tools.ts` (660 lines)
- wave 3: `packages/paperclip-runner/scripts/controlled-evals/` (1282 lines)
- wave 3: `packages/paperclip-runner/src/browser/` (693 lines)
- wave 3: `packages/paperclip-runner/src/compatibility.ts` (135 lines)
- wave 3: `packages/paperclip-runner/src/conformance/` (1599 lines)
- wave 3: `packages/paperclip-runner/src/devtools/` (206 lines)
- wave 3: `packages/paperclip-runner/src/drivers/cursor-cloud/` (1760 lines)
- wave 3: `packages/paperclip-runner/src/issue-thread/` (3131 lines)
- wave 3: `packages/paperclip-runner/src/native-provider-turn-wait.ts` (120 lines)
- wave 3: `packages/paperclip-runner/src/tracer/` (150 lines)
- wave 3: `packages/paperclip-runner/test-fixtures/forbidden-import/` (2 lines)
- wave 3: `packages/plugins/plugin-llm-wiki/src/wiki.ts` (1 line)
- wave 3: `packages/plugins/plugin-workspace-diff/src/index.ts` (2 lines)
- wave 3: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/exec.ts` (132 lines)
- wave 3: `packages/plugins/sandbox-providers/cloudflare/src/index.ts` (2 lines)
- wave 3: `packages/plugins/sandbox-providers/cloudflare/src/worker.ts` (4 lines)
- wave 3: `packages/plugins/sandbox-providers/createos/src/file-sync.ts` (157 lines)
- wave 3: `packages/plugins/sandbox-providers/daytona/src/archive-stream.ts` (139 lines)
- wave 3: `packages/plugins/sandbox-providers/kubernetes/src/lease-lifecycle.ts` (137 lines)
- wave 3: `packages/plugins/sdk/src/worker-rpc-host.ts` (2051 lines)
- wave 3: `packages/shared/src/ai-connection-router.ts` (88 lines)
- wave 3: `packages/shared/src/fast-response.ts` (69 lines)
- wave 3: `packages/shared/src/prompt-injection-prevention.ts` (58 lines)
- wave 3: `packages/tailscale-https-broker/src/index.ts` (11 lines)
- wave 3: `packages/tailscale-https-broker/src/proc-listener.ts` (93 lines)
- wave 3: `packages/tailscale-https-broker/src/socket-server.ts` (176 lines)
- wave 3: `packages/tailscale-https-broker/src/tailscale-cli.ts` (40 lines)
- wave 3: `server/scripts/lib/` (110 lines)
- wave 3: `server/src/dev-native-runner-status.ts` (69 lines)
- wave 3: `server/src/maintenance/` (637 lines)
- wave 3: `server/src/qualify-cloud-configuration.ts` (45 lines)
- wave 3: `server/src/qualify-sandbox-runtime.ts` (70 lines)
- wave 3: `server/src/retained-ui-assets.ts` (127 lines)
- wave 3: `server/src/startup-banner.ts` (157 lines)
- wave 3: `server/src/startup-timeline.ts` (74 lines)
- wave 3: `ui/storybook/support/capability-gaps/` (693 lines)
- wave 4: `cli/src/client/` (897 lines)
- wave 4: `cli/src/install-store.ts` (455 lines)
- wave 4: `cli/src/prompts/` (635 lines)
- wave 4: `cli/src/runtime-info.ts` (75 lines)
- wave 4: `cli/src/services/` (319 lines)
- wave 4: `packages/adapter-utils/src/api-billing-type.ts` (16 lines)
- wave 4: `packages/adapter-utils/src/directory-merge-lock-diagnostics.ts` (49 lines)
- wave 4: `packages/adapter-utils/src/log-redaction.ts` (88 lines)
- wave 4: `packages/adapter-utils/src/skill-library-manifest.ts` (32 lines)
- wave 4: `packages/adapter-utils/src/ssh-conversation-state.ts` (46 lines)
- wave 4: `packages/adapter-utils/src/usage-checkpoint.ts` (110 lines)
- wave 4: `packages/adapter-utils/src/workspace-restore-result.ts` (67 lines)
- wave 4: `packages/adapter-utils/src/workspace-snapshot-thread-worker.ts` (26 lines)
- wave 4: `packages/db/src/migrate.ts` (23 lines)
- wave 4: `packages/db/src/migration-status.ts` (52 lines)
- wave 4: `packages/db/src/test-embedded-postgres.ts` (535 lines)
- wave 4: `packages/google-sheets-mcp-server/src/http.ts` (113 lines)
- wave 4: `packages/google-sheets-mcp-server/src/stdio.ts` (6 lines)
- wave 4: `packages/mcp-server/src/index.ts` (26 lines)
- wave 4: `packages/paperclip-runner/src/backends/`, `packages/paperclip-runner/src/drivers/dot/`, `packages/paperclip-runner/src/drivers/external/`, `packages/paperclip-runner/src/drivers/muse/`, tangled: one piece (2176 lines)
- wave 4: `packages/paperclip-runner/src/eval/` (4378 lines)
- wave 4: `packages/paperclip-runner/src/evals/` (1093 lines)
- wave 4: `packages/paperclip-runner/src/standalone/` (179 lines)
- wave 4: `packages/plugins/plugin-llm-wiki/src/worker.ts` (998 lines)
- wave 4: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/routes.ts` (432 lines)
- wave 4: `packages/plugins/sandbox-providers/createos/src/plugin.ts` (184 lines)
- wave 4: `packages/plugins/sandbox-providers/daytona/src/file-sync.ts`, `packages/plugins/sandbox-providers/daytona/src/plugin.ts`, tangled: one piece (4282 lines)
- wave 4: `packages/plugins/sandbox-providers/kubernetes/src/plugin.ts` (796 lines)
- wave 4: `packages/plugins/sdk/src/index.ts` (403 lines)
- wave 4: `packages/shared/src/app-definitions.generated.ts`, `packages/shared/src/app-definitions.ts`, `packages/shared/src/connection-instructions.ts`, `packages/shared/src/feature-catalog.ts`, `packages/shared/src/plugin-apps.ts`, `packages/shared/src/question-set.ts`, `packages/shared/src/responsibility-automation.ts`, `packages/shared/src/responsibility-bars.ts`, `packages/shared/src/responsibility-dashboard.ts`, `packages/shared/src/responsibility-metrics.ts`, `packages/shared/src/routine-variables.ts`, `packages/shared/src/self-serve-mcp-research.ts`, `packages/shared/src/types/`, `packages/shared/src/validators/`, tangled: one piece (27278 lines)
- wave 4: `packages/tailscale-https-broker/src/main.ts` (74 lines)
- wave 4: `server/src/app.ts` (1359 lines)
- wave 4: `ui/storybook/support/agent-commentary/` (43 lines)
- wave 5: `cli/src/checks/` (943 lines)
- wave 5: `cli/src/version.ts` (27 lines)
- wave 5: `packages/adapter-utils/src/index.ts` (163 lines)
- wave 5: `packages/db/scripts/` (959 lines)
- wave 5: `packages/db/src/index.ts` (71 lines)
- wave 5: `packages/db/src/test-postgres-command.ts` (51 lines)
- wave 5: `packages/google-sheets-mcp-server/src/http-server.ts` (23 lines)
- wave 5: `packages/mcp-server/src/stdio.ts` (6 lines)
- wave 5: `packages/paperclip-runner/src/cli/` (5796 lines)
- wave 5: `packages/paperclip-runner/src/native-session-runtime.ts` (3405 lines)
- wave 5: `packages/plugins/sandbox-providers/cloudflare/bridge-template/src/index.ts` (23 lines)
- wave 5: `packages/plugins/sandbox-providers/createos/src/index.ts` (2 lines)
- wave 5: `packages/plugins/sandbox-providers/createos/src/worker.ts` (4 lines)
- wave 5: `packages/plugins/sandbox-providers/daytona/src/index.ts` (2 lines)
- wave 5: `packages/plugins/sandbox-providers/daytona/src/runner-ingress.sdk-integration.ts` (76 lines)
- wave 5: `packages/plugins/sandbox-providers/daytona/src/worker.ts` (4 lines)
- wave 5: `packages/plugins/sandbox-providers/kubernetes/src/index.ts` (2 lines)
- wave 5: `packages/plugins/sandbox-providers/kubernetes/src/worker.ts` (4 lines)
- wave 5: `packages/shared/src/adapter-auth-session.ts` (33 lines)
- wave 5: `packages/shared/src/agent-configuration-resources.ts` (82 lines)
- wave 5: `packages/shared/src/attention-audience.ts` (49 lines)
- wave 5: `packages/shared/src/board-bootstrap.ts` (45 lines)
- wave 5: `packages/shared/src/case-handoffs.ts` (136 lines)
- wave 5: `packages/shared/src/connection-routing.ts` (355 lines)
- wave 5: `packages/shared/src/connection-setup-state.ts` (62 lines)
- wave 5: `packages/shared/src/connector-availability.ts` (33 lines)
- wave 5: `packages/shared/src/connector-identity.ts` (7 lines)
- wave 5: `packages/shared/src/document-anchors.ts` (411 lines)
- wave 5: `packages/shared/src/dot-invitations.ts` (24 lines)
- wave 5: `packages/shared/src/environment-support.ts` (226 lines)
- wave 5: `packages/shared/src/execution-workspace-guards.ts` (15 lines)
- wave 5: `packages/shared/src/google-sign-in-deployment.ts` (12 lines)
- wave 5: `packages/shared/src/issue-attribution.ts` (38 lines)
- wave 5: `packages/shared/src/markdown-work-products.ts` (73 lines)
- wave 5: `packages/shared/src/muse-protocol.ts` (139 lines)
- wave 5: `packages/shared/src/paperclip-peer.ts` (79 lines)
- wave 5: `packages/shared/src/portability-zip.ts` (226 lines)
- wave 5: `packages/shared/src/runner-goal.ts` (119 lines)
- wave 5: `packages/shared/src/setting-defaults.ts` (92 lines)
- wave 5: `packages/shared/src/settings-visibility.ts` (122 lines)
- wave 5: `packages/shared/src/slack-app-manifest.ts` (139 lines)
- wave 5: `packages/shared/src/workspace-commands.ts` (218 lines)
- wave 5: `scripts/smoke/` (4232 lines)
- wave 5: `server/src/index.ts` (2187 lines)
- wave 6: `cli/src/telemetry.ts` (41 lines)
- wave 6: `packages/paperclip-runner/src/index.ts` (155 lines)
- wave 6: `packages/shared/src/agent-configuration.ts` (61 lines)
- wave 6: `packages/shared/src/grok-bot.ts` (37 lines)
- wave 6: `packages/shared/src/muse-invitations.ts` (52 lines)
- wave 6: `packages/shared/src/workflows.ts` (16 lines)
- wave 6: `server/scripts/query-cost/` (464 lines)
- wave 7: `cli/src/commands/`, `cli/src/commands/board/`, `cli/src/commands/client/`, `cli/src/onboard-service.ts`, `cli/src/update-notice.ts`, tangled: one piece (27089 lines)
- wave 7: `packages/paperclip-runner/src/testing.ts` (16 lines)
- wave 7: `packages/shared/src/index.ts` (3139 lines)
- wave 8: `cli/src/index.ts` (285 lines)
- wave 8: `packages/paperclip-runner/scripts/`, `scripts/`, `scripts/ci/`, `scripts/local-verify/`, `server/scripts/`, tangled: one piece (62424 lines)

### Decisions for the user

**D1** (shape): The app is a server, entered through cli/src/commands/routines.ts, cli/src/commands/test-drive.ts, cli/src/commands/up.ts, cli/src/commands/worktree.ts, cli/src/utils/net.ts, docker/openclaw-smoke/server.mjs, packages/adapter-utils/src/execution-target.ts, packages/adapter-utils/src/github-launcher.ts, packages/adapter-utils/src/http2-bridge-server.ts, packages/adapter-utils/src/local-process-sandbox.ts, packages/adapter-utils/src/sandbox-callback-bridge.ts, packages/adapter-utils/src/ssh.ts, packages/adapters/claude-local/src/cli/quota-probe.ts, packages/adapters/codex-local/src/cli/quota-probe.ts, packages/adapters/hermes/scripts/prepare-publish-package.mjs, packages/adapters/hermes/scripts/restore-dev-package.mjs, packages/adapters/hermes/skills/paperclip-task-bridge/paperclip-task.mjs, packages/db/src/migration-runtime.ts, packages/db/src/test-embedded-postgres.ts, packages/google-sheets-mcp-server/src/http-server.ts, packages/google-sheets-mcp-server/src/http.ts, packages/google-sheets-mcp-server/src/stdio.ts, packages/kv-demo-mcp-server/src/http.ts, packages/kv-demo-mcp-server/src/main.ts, packages/kv-demo-mcp-server/src/tasks/http.ts, packages/kv-demo-mcp-server/src/tasks/main.ts, packages/mcp-server/src/stdio.ts, packages/paperclip-runner/scripts/capability-aws-agentcore-smoke.mjs, packages/paperclip-runner/scripts/capability-clean-room-smoke.mjs, packages/paperclip-runner/scripts/capability-issue-thread-smoke.mjs, packages/paperclip-runner/scripts/copilot-smoke-resources.mjs, packages/paperclip-runner/scripts/generate-antigravity-models.mjs, packages/paperclip-runner/scripts/generate-protocol-coverage.mjs, packages/paperclip-runner/scripts/probe-antigravity-metadata.mjs, packages/paperclip-runner/scripts/provision-antigravity-cli.mjs, packages/paperclip-runner/scripts/provision-antigravity.mjs, packages/paperclip-runner/scripts/provision-cursor.mjs, packages/paperclip-runner/scripts/provision-kimi.mjs, packages/paperclip-runner/scripts/provision-pi.mjs, packages/paperclip-runner/scripts/publish-runner-protocol-eval-history.mjs, packages/paperclip-runner/scripts/refresh-runner-protocol-eval-report.mjs, packages/paperclip-runner/scripts/run-local-provider-smoke.mjs, packages/paperclip-runner/scripts/runner-protocol-eval-campaign.mjs, packages/paperclip-runner/scripts/runner-protocol-testops.mjs, packages/paperclip-runner/scripts/verify-runner-evalbook-viewer.mjs, packages/paperclip-runner/src/cli/acpx-runtime-sidecar.ts, packages/paperclip-runner/src/cli/codex-app-server-unix-proxy.ts, packages/paperclip-runner/src/cli/codex.ts, packages/paperclip-runner/src/cli/copilot-metadata-probe.ts, packages/paperclip-runner/src/cli/cursor-cloud-app-server-proxy.ts, packages/paperclip-runner/src/cli/eval-session.ts, packages/paperclip-runner/src/cli/kimi-metadata-probe.ts, packages/paperclip-runner/src/cli/live-runner.ts, packages/paperclip-runner/src/cli/opencode-app-server-proxy.ts, packages/paperclip-runner/src/control-plane/acpx-controller-recovery.harness.ts, packages/paperclip-runner/src/control-plane/durable-prp-control-plane.ts, packages/paperclip-runner/src/drivers/acpx/codex-credentials.ts, packages/paperclip-runner/src/drivers/acpx/native-distribution-integrity.test-support.ts, packages/paperclip-runner/src/drivers/opencode/mcp-bridge.ts, packages/paperclip-runner/src/drivers/opencode/opencode-server-driver.ts, packages/paperclip-runner/src/drivers/opencode/performance-diagnostics.ts, packages/paperclip-runner/src/drivers/opencode/provider-proxy.ts, packages/paperclip-runner/src/drivers/runner-tool-bridge.ts, packages/paperclip-runner/src/live/scenario-chat-demo-server.ts, packages/paperclip-runner/src/live/scenario-chat-loopback-proxy.ts, packages/paperclip-runner/src/live/tailnet-gateway.ts, packages/paperclip-runner/src/mock-core/live-console-demo-server.ts, packages/paperclip-runner/test-fixtures/antigravity-cli/fake-agy-acp.mjs, packages/plugins/create-paperclip-plugin/src/bin.ts, packages/plugins/sandbox-providers/daytona/src/runner-ingress.sdk-integration.ts, packages/plugins/sdk/src/dev-cli.ts, packages/plugins/sdk/src/dev-server.ts, packages/shared/src/worktree-port-registry.ts, packages/tailscale-https-broker/src/main.ts, packages/tailscale-https-broker/src/socket-server.ts, scripts/agent-preflight.mjs, scripts/assert-cloud-image-sentry.mjs, scripts/benchmark-active-recovery-projection.mjs, scripts/benchmark-agent-scaling-load.ts, scripts/benchmark-workspace-archive-io.mjs, scripts/bootstrap-npm-package.mjs, scripts/build-standalone-public-packages.mjs, scripts/capture-pap-2351-binding-picker.mjs, scripts/check-docker-deps-stage.mjs, scripts/check-forbidden-tokens.mjs, scripts/check-maps.mjs, scripts/check-module-boundaries.mjs, scripts/check-no-git-push.mjs, scripts/check-query-error-rendering.mjs, scripts/check-release-package-bootstrap.mjs, scripts/check-release-runner-lockfile.mjs, scripts/check-runner-image-expectation.mjs, scripts/check-task-chat-motion.mjs, scripts/check-test-budget.mjs, scripts/check-token-gates.mjs, scripts/ci-typecheck-lane.mjs, scripts/ci/vitest-impact-report.mjs, scripts/cloud-migrator-artifacts.mjs, scripts/codemod-extract-colors.mjs, scripts/codemod-extract-misc.mjs, scripts/codemod-extract-sizes.mjs, scripts/codemod-extract-type.mjs, scripts/codemod-type-ladder.mjs, scripts/crash-points.mjs, scripts/create-runner-remote-companion.mjs, scripts/dev-runner.mjs, scripts/dev-runner.ts, scripts/dev-service.ts, scripts/docker-cache-export-policy.mjs, scripts/e2e-mcp-user-stories.mjs, scripts/ensure-plugin-build-deps.mjs, scripts/ensure-workspace-package-links.mjs, scripts/ensure-workspace-package-links.ts, scripts/extract-proposed-events.mjs, scripts/generate-npm-package-json.mjs, scripts/generate-plugin-package-json.mjs, scripts/generate-posthog-direct-fixtures.mjs, scripts/generate-ui-package-json.mjs, scripts/link-plugin-dev-sdk.mjs, scripts/local-verify.mjs, scripts/mcp-fixtures/servers/acp-cwd-report-agent.mjs, scripts/mcp-fixtures/servers/acp-echo-agent.mjs, scripts/mcp-fixtures/servers/acp-filesystem-agent.mjs, scripts/mcp-fixtures/servers/acp-isolation-agent.mjs, scripts/mcp-fixtures/servers/acp-stop-agent.mjs, scripts/mcp-fixtures/servers/http-fixture.mjs, scripts/mcp-fixtures/servers/oauth-refresh-fixture.mjs, scripts/mcp-fixtures/servers/stdio-fixture.mjs, scripts/measure-issue-chat-long-thread.mjs, scripts/pi-public-install-probe.mjs, scripts/prepare-bundled-package.mjs, scripts/preview-artifacts.mjs, scripts/public-install-registry.mjs, scripts/publish-announcements.ts, scripts/recovery-cutover.mjs, scripts/release-package-map.mjs, scripts/release-registry-versions.mjs, scripts/repair-pr-prep-workspace-attachment.mjs, scripts/replay-workspace-postinstall.mjs, scripts/request-hot-restart.ts, scripts/run-tsc.mjs, scripts/run-typecheck-build-gaps.mjs, scripts/run-vitest-stable.mjs, scripts/runner-image-identity.mjs, scripts/runner-image-layout.mjs, scripts/runner-image-oci.mjs, scripts/runner-image-publish.mjs, scripts/runner-image-resolve.mjs, scripts/runner-release-crate-cache.mjs, scripts/screenshot-blocked-inbox.mjs, scripts/screenshot-file-viewer.mjs, scripts/screenshot-fork-flow.mjs, scripts/screenshot-notion-connect-flow.mjs, scripts/screenshot-one.mjs, scripts/screenshot-recovery-card.cjs, scripts/screenshot-verdicts.mjs, scripts/screenshot.cjs, scripts/serve-storybook-static.mjs, scripts/smoke/chat-webhook-ingress.mjs, scripts/smoke/mcp-fixture-harness.mjs, scripts/smoke/notion-generic-live.mjs, scripts/smoke/posthog-live.mjs, scripts/smoke/terminal-bench-loop-skill-smoke.mjs, scripts/storybook-catalog.mjs, scripts/storybook-visual-baseline.mjs, scripts/sync-cliplab-character.mjs, scripts/test-sandbox-providers.mjs, scripts/typecheck-low-memory.mjs, scripts/typecheck-test-programs.mjs, scripts/typecheck-test-projects.mjs, scripts/update-arcade-app-catalog.mjs, scripts/verify-canary-provenance.mjs, scripts/verify-cursor-npm-install.mjs, scripts/verify-grok-npm-install.mjs, scripts/verify-release-registry-state.mjs, scripts/warm-public-install-npm-cache.mjs, server/scripts/benchmark-health-server-info.ts, server/scripts/benchmark-issue-summaries-read-filter.ts, server/scripts/benchmark-native-backup-publication.mjs, server/scripts/benchmark-native-skill-preparation.ts, server/scripts/benchmark-review-attention.ts, server/scripts/benchmark-sidebar-subtasks.ts, server/scripts/benchmark-skill-list.ts, server/scripts/benchmark-workspace-snapshot-crypto.ts, server/scripts/dot-runner-demo.ts, server/scripts/dot-runner-live.ts, server/scripts/profile-tool-projection/responsiveness.mjs, server/scripts/query-cost/drive.ts, server/scripts/smoke-native-task-monitor.ts, server/src/app.ts, server/src/http/server.ts, server/src/index.ts, server/src/maintenance/ephemeral-migration-service.ts, server/src/services/deployment-notifications.ts, server/src/services/native-runtime/native-github-access.ts, server/src/services/native-runtime/native-session-executor.ts, server/src/services/plugin-lifecycle-delivery.ts, server/src/services/public-mcp/canonical-host.fixture.ts, server/src/services/public-mcp/capabilities.ts, server/src/services/smoke-lab.ts, server/src/services/workspace-runtime.ts, skills/paperclip/scripts/submit-agent-commentary.mjs, tools/experimental/channels-viewer/bin/paperclip-channels-viewer.mjs, tools/experimental/channels-viewer/src/server.mjs, ui/src/artifact-directions/shot.cjs. Port every entry point, in that shape?

> Yes: an axum front door (`app front-door`) takes the server over first

**D2** (keep packages/paperclip-runner/devtools/browser/src/): packages/paperclip-runner/devtools/browser/src/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D3** (keep packages/paperclip-runner/devtools/browser/src/components/ui/): packages/paperclip-runner/devtools/browser/src/components/ui/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D4** (keep packages/paperclip-runner/devtools/browser/src/live/): packages/paperclip-runner/devtools/browser/src/live/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D5** (keep packages/paperclip-runner/devtools/issue-thread/src/): packages/paperclip-runner/devtools/issue-thread/src/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D6** (keep packages/paperclip-runner/src/react/): packages/paperclip-runner/src/react/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D7** (keep packages/paperclip-runner/src/react/components/): packages/paperclip-runner/src/react/components/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D8** (keep packages/paperclip-runner/test-fixtures/forbidden-ui-runtime/devtools/browser/): packages/paperclip-runner/test-fixtures/forbidden-ui-runtime/devtools/browser/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D9** (keep packages/plugins/plugin-llm-wiki/src/ui/): packages/plugins/plugin-llm-wiki/src/ui/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D10** (keep packages/plugins/plugin-workspace-diff/src/ui/): packages/plugins/plugin-workspace-diff/src/ui/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D11** (keep packages/plugins/sdk/src/ui/): packages/plugins/sdk/src/ui/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D12** (keep ui/src/App.tsx): ui/src/App.tsx stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D13** (keep ui/src/adapters/): ui/src/adapters/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D14** (keep ui/src/adapters/claude-local/): ui/src/adapters/claude-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D15** (keep ui/src/adapters/codex-local/): ui/src/adapters/codex-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D16** (keep ui/src/adapters/cursor/): ui/src/adapters/cursor/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D17** (keep ui/src/adapters/gemini-local/): ui/src/adapters/gemini-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D18** (keep ui/src/adapters/grok-local/): ui/src/adapters/grok-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D19** (keep ui/src/adapters/hermes-gateway/): ui/src/adapters/hermes-gateway/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D20** (keep ui/src/adapters/http/): ui/src/adapters/http/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D21** (keep ui/src/adapters/kimi-local/): ui/src/adapters/kimi-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D22** (keep ui/src/adapters/openclaw-gateway/): ui/src/adapters/openclaw-gateway/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D23** (keep ui/src/adapters/opencode-local/): ui/src/adapters/opencode-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D24** (keep ui/src/adapters/pi-local/): ui/src/adapters/pi-local/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D25** (keep ui/src/adapters/process/): ui/src/adapters/process/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D26** (keep ui/src/api/): ui/src/api/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D27** (keep ui/src/artifact-directions/): ui/src/artifact-directions/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D28** (keep ui/src/artifact-directions/directions/d1-solid/): ui/src/artifact-directions/directions/d1-solid/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D29** (keep ui/src/artifact-directions/directions/d2-tint/): ui/src/artifact-directions/directions/d2-tint/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D30** (keep ui/src/artifact-directions/directions/d3-tactile/): ui/src/artifact-directions/directions/d3-tactile/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D31** (keep ui/src/artifact-directions/directions/d3-tactile/objects/): ui/src/artifact-directions/directions/d3-tactile/objects/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D32** (keep ui/src/artifact-directions/directions/d4-hybrid/): ui/src/artifact-directions/directions/d4-hybrid/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D33** (keep ui/src/artifact-directions/directions/d5-v1-mvp/): ui/src/artifact-directions/directions/d5-v1-mvp/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D34** (keep ui/src/artifact-directions/directions/today/): ui/src/artifact-directions/directions/today/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D35** (keep ui/src/artifact-directions/frames/): ui/src/artifact-directions/frames/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D36** (keep ui/src/components/): ui/src/components/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D37** (keep ui/src/components/access/): ui/src/components/access/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D38** (keep ui/src/components/actions/): ui/src/components/actions/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D39** (keep ui/src/components/agent-detail/): ui/src/components/agent-detail/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D40** (keep ui/src/components/agents/): ui/src/components/agents/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D41** (keep ui/src/components/ai-connections/): ui/src/components/ai-connections/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D42** (keep ui/src/components/artifacts/): ui/src/components/artifacts/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D43** (keep ui/src/components/artifacts/v1/): ui/src/components/artifacts/v1/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D44** (keep ui/src/components/cases/): ui/src/components/cases/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D45** (keep ui/src/components/chat/): ui/src/components/chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D46** (keep ui/src/components/coordinator/): ui/src/components/coordinator/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D47** (keep ui/src/components/decision-models/): ui/src/components/decision-models/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D48** (keep ui/src/components/design-sandbox/): ui/src/components/design-sandbox/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D49** (keep ui/src/components/environment-variables-editor/): ui/src/components/environment-variables-editor/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D50** (keep ui/src/components/fast-responses/): ui/src/components/fast-responses/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D51** (keep ui/src/components/folders/): ui/src/components/folders/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D52** (keep ui/src/components/icons/): ui/src/components/icons/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D53** (keep ui/src/components/interrupt-handoff/): ui/src/components/interrupt-handoff/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D54** (keep ui/src/components/issue-output/): ui/src/components/issue-output/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D55** (keep ui/src/components/issue-properties/): ui/src/components/issue-properties/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D56** (keep ui/src/components/mcp-app/): ui/src/components/mcp-app/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D57** (keep ui/src/components/new-agent/): ui/src/components/new-agent/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D58** (keep ui/src/components/observability/): ui/src/components/observability/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D59** (keep ui/src/components/onboarding/): ui/src/components/onboarding/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D60** (keep ui/src/components/primary-agent/): ui/src/components/primary-agent/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D61** (keep ui/src/components/prompt-injection-prevention/): ui/src/components/prompt-injection-prevention/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D62** (keep ui/src/components/responsibilities/): ui/src/components/responsibilities/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D63** (keep ui/src/components/routine-page/): ui/src/components/routine-page/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D64** (keep ui/src/components/routine-triggers/): ui/src/components/routine-triggers/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D65** (keep ui/src/components/run-log/): ui/src/components/run-log/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D66** (keep ui/src/components/search/): ui/src/components/search/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D67** (keep ui/src/components/side-panel/): ui/src/components/side-panel/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D68** (keep ui/src/components/skill-studio/): ui/src/components/skill-studio/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D69** (keep ui/src/components/skills/): ui/src/components/skills/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D70** (keep ui/src/components/task-chat/): ui/src/components/task-chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D71** (keep ui/src/components/task-detail/): ui/src/components/task-detail/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D72** (keep ui/src/components/task-side-panel/): ui/src/components/task-side-panel/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D73** (keep ui/src/components/timeline/): ui/src/components/timeline/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D74** (keep ui/src/components/transcript/): ui/src/components/transcript/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D75** (keep ui/src/components/ui/): ui/src/components/ui/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D76** (keep ui/src/components/voice/): ui/src/components/voice/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D77** (keep ui/src/connect-flow-preview-main.tsx): ui/src/connect-flow-preview-main.tsx stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D78** (keep ui/src/connect-model-preview-main.tsx): ui/src/connect-model-preview-main.tsx stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D79** (keep ui/src/context/): ui/src/context/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D80** (keep ui/src/features/connections/): ui/src/features/connections/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D81** (keep ui/src/features/connections/remote-mcp/): ui/src/features/connections/remote-mcp/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D82** (keep ui/src/hooks/): ui/src/hooks/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D83** (keep ui/src/lib/): ui/src/lib/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D84** (keep ui/src/lib/analytics/): ui/src/lib/analytics/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D85** (keep ui/src/lib/browser-tracing/): ui/src/lib/browser-tracing/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D86** (keep ui/src/main.tsx): ui/src/main.tsx stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D87** (keep ui/src/pages/): ui/src/pages/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D88** (keep ui/src/pages/StatusCards/): ui/src/pages/StatusCards/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D89** (keep ui/src/pages/agent-detail/): ui/src/pages/agent-detail/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D90** (keep ui/src/pages/agent-skills/): ui/src/pages/agent-skills/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D91** (keep ui/src/pages/apps/): ui/src/pages/apps/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D92** (keep ui/src/pages/apps/app-detail/): ui/src/pages/apps/app-detail/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D93** (keep ui/src/pages/apps/chat/): ui/src/pages/apps/chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D94** (keep ui/src/pages/apps/chat/slack/): ui/src/pages/apps/chat/slack/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D95** (keep ui/src/pages/apps/gateways/): ui/src/pages/apps/gateways/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D96** (keep ui/src/pages/apps/gateways/panels/): ui/src/pages/apps/gateways/panels/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D97** (keep ui/src/pages/audit/): ui/src/pages/audit/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D98** (keep ui/src/pages/secrets/): ui/src/pages/secrets/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D99** (keep ui/src/pages/skills/): ui/src/pages/skills/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D100** (keep ui/src/pages/tools/): ui/src/pages/tools/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D101** (keep ui/src/pages/tools/profiles/): ui/src/pages/tools/profiles/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D102** (keep ui/src/plugins/): ui/src/plugins/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D103** (keep ui/src/wizard-preview-main.tsx): ui/src/wizard-preview-main.tsx stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D104** (keep ui/storybook/prototypes/): ui/storybook/prototypes/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D105** (keep ui/storybook/prototypes/agent-chat-sidebar/): ui/storybook/prototypes/agent-chat-sidebar/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D106** (keep ui/storybook/prototypes/agent-chat/): ui/storybook/prototypes/agent-chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D107** (keep ui/storybook/prototypes/agent-settings/): ui/storybook/prototypes/agent-settings/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D108** (keep ui/storybook/prototypes/chat-entry/): ui/storybook/prototypes/chat-entry/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D109** (keep ui/storybook/prototypes/completed-activity/): ui/storybook/prototypes/completed-activity/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D110** (keep ui/storybook/prototypes/composer-model-picker/): ui/storybook/prototypes/composer-model-picker/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D111** (keep ui/storybook/prototypes/github-chat/): ui/storybook/prototypes/github-chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D112** (keep ui/storybook/prototypes/google-workspace/): ui/storybook/prototypes/google-workspace/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D113** (keep ui/storybook/prototypes/originating-tasks/): ui/storybook/prototypes/originating-tasks/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D114** (keep ui/storybook/prototypes/project-repos/): ui/storybook/prototypes/project-repos/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D115** (keep ui/storybook/prototypes/provider-routing/): ui/storybook/prototypes/provider-routing/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D116** (keep ui/storybook/prototypes/recovery-notice/): ui/storybook/prototypes/recovery-notice/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D117** (keep ui/storybook/prototypes/runner-activity/): ui/storybook/prototypes/runner-activity/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D118** (keep ui/storybook/prototypes/slack-avatar/): ui/storybook/prototypes/slack-avatar/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D119** (keep ui/storybook/prototypes/tool-rows/): ui/storybook/prototypes/tool-rows/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D120** (keep ui/storybook/stories/access/): ui/storybook/stories/access/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D121** (keep ui/storybook/stories/access/private-tasks/): ui/storybook/stories/access/private-tasks/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D122** (keep ui/storybook/stories/activity/): ui/storybook/stories/activity/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D123** (keep ui/storybook/stories/agent-chat/): ui/storybook/stories/agent-chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D124** (keep ui/storybook/stories/agents/): ui/storybook/stories/agents/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D125** (keep ui/storybook/stories/agents/codex-runner/): ui/storybook/stories/agents/codex-runner/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D126** (keep ui/storybook/stories/agents/external-agent-invite/): ui/storybook/stories/agents/external-agent-invite/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D127** (keep ui/storybook/stories/agents/grok-bot/): ui/storybook/stories/agents/grok-bot/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D128** (keep ui/storybook/stories/agents/primary-agent/): ui/storybook/stories/agents/primary-agent/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D129** (keep ui/storybook/stories/app-permissions/): ui/storybook/stories/app-permissions/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D130** (keep ui/storybook/stories/budgets-costs/): ui/storybook/stories/budgets-costs/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D131** (keep ui/storybook/stories/budgets-costs/costs/): ui/storybook/stories/budgets-costs/costs/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D132** (keep ui/storybook/stories/cases/): ui/storybook/stories/cases/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D133** (keep ui/storybook/stories/chat-channels/): ui/storybook/stories/chat-channels/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D134** (keep ui/storybook/stories/chat-channels/chat-management/): ui/storybook/stories/chat-channels/chat-management/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D135** (keep ui/storybook/stories/chat-channels/github-bot-management/): ui/storybook/stories/chat-channels/github-bot-management/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D136** (keep ui/storybook/stories/chat-channels/speko/): ui/storybook/stories/chat-channels/speko/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D137** (keep ui/storybook/stories/companies/): ui/storybook/stories/companies/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D138** (keep ui/storybook/stories/companies/decision-models/): ui/storybook/stories/companies/decision-models/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D139** (keep ui/storybook/stories/companies/fast-responses/): ui/storybook/stories/companies/fast-responses/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D140** (keep ui/storybook/stories/companies/observability/): ui/storybook/stories/companies/observability/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D141** (keep ui/storybook/stories/companies/prompt-injection-prevention/): ui/storybook/stories/companies/prompt-injection-prevention/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D142** (keep ui/storybook/stories/connection-setup/): ui/storybook/stories/connection-setup/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D143** (keep ui/storybook/stories/design-proposals/): ui/storybook/stories/design-proposals/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D144** (keep ui/storybook/stories/developer-labs/): ui/storybook/stories/developer-labs/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D145** (keep ui/storybook/stories/documents-artifacts/): ui/storybook/stories/documents-artifacts/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D146** (keep ui/storybook/stories/documents-artifacts/artifact-cards/): ui/storybook/stories/documents-artifacts/artifact-cards/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D147** (keep ui/storybook/stories/documents-artifacts/artifact-upload/): ui/storybook/stories/documents-artifacts/artifact-upload/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D148** (keep ui/storybook/stories/documents-artifacts/html-artifacts/): ui/storybook/stories/documents-artifacts/html-artifacts/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D149** (keep ui/storybook/stories/execution-environments/): ui/storybook/stories/execution-environments/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D150** (keep ui/storybook/stories/foundations/): ui/storybook/stories/foundations/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D151** (keep ui/storybook/stories/gateways-profiles/): ui/storybook/stories/gateways-profiles/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D152** (keep ui/storybook/stories/goals/): ui/storybook/stories/goals/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D153** (keep ui/storybook/stories/inbox-search/): ui/storybook/stories/inbox-search/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D154** (keep ui/storybook/stories/instance-operations/): ui/storybook/stories/instance-operations/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D155** (keep ui/storybook/stories/navigation-preferences/): ui/storybook/stories/navigation-preferences/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D156** (keep ui/storybook/stories/onboarding/): ui/storybook/stories/onboarding/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D157** (keep ui/storybook/stories/overview/): ui/storybook/stories/overview/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D158** (keep ui/storybook/stories/plugins/): ui/storybook/stories/plugins/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D159** (keep ui/storybook/stories/projects/): ui/storybook/stories/projects/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D160** (keep ui/storybook/stories/questions-and-approvals/): ui/storybook/stories/questions-and-approvals/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D161** (keep ui/storybook/stories/recovery/): ui/storybook/stories/recovery/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D162** (keep ui/storybook/stories/recovery/workspace-branch-recovery/): ui/storybook/stories/recovery/workspace-branch-recovery/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D163** (keep ui/storybook/stories/recovery/workspace-finalization-recovery/): ui/storybook/stories/recovery/workspace-finalization-recovery/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D164** (keep ui/storybook/stories/routines/): ui/storybook/stories/routines/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D165** (keep ui/storybook/stories/runs-adapters/): ui/storybook/stories/runs-adapters/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D166** (keep ui/storybook/stories/secrets/): ui/storybook/stories/secrets/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D167** (keep ui/storybook/stories/secrets/credential-access/): ui/storybook/stories/secrets/credential-access/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D168** (keep ui/storybook/stories/skills/): ui/storybook/stories/skills/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D169** (keep ui/storybook/stories/skills/project-repository-skills/): ui/storybook/stories/skills/project-repository-skills/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D170** (keep ui/storybook/stories/skills/repository-skill-packages/): ui/storybook/stories/skills/repository-skill-packages/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D171** (keep ui/storybook/stories/status-cards/): ui/storybook/stories/status-cards/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D172** (keep ui/storybook/stories/steering/): ui/storybook/stories/steering/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D173** (keep ui/storybook/stories/task-coordination/): ui/storybook/stories/task-coordination/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D174** (keep ui/storybook/stories/tasks/): ui/storybook/stories/tasks/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D175** (keep ui/storybook/stories/tasks/thread-human-identity/): ui/storybook/stories/tasks/thread-human-identity/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D176** (keep ui/storybook/stories/teams/): ui/storybook/stories/teams/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D177** (keep ui/storybook/stories/workspaces/): ui/storybook/stories/workspaces/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D178** (keep ui/storybook/support/): ui/storybook/support/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D179** (keep ui/storybook/support/agent-chat/): ui/storybook/support/agent-chat/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D180** (keep ui/storybook/support/artifact-cards/): ui/storybook/support/artifact-cards/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D181** (keep ui/storybook/support/artifact-upload/): ui/storybook/support/artifact-upload/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D182** (keep ui/storybook/support/credential-access/): ui/storybook/support/credential-access/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D183** (keep ui/storybook/support/design-proposals/): ui/storybook/support/design-proposals/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D184** (keep ui/storybook/support/design-proposals/swarm-activity/): ui/storybook/support/design-proposals/swarm-activity/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D185** (keep ui/storybook/support/external-agent-invite/): ui/storybook/support/external-agent-invite/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D186** (keep ui/storybook/support/feature-map/): ui/storybook/support/feature-map/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D187** (keep ui/storybook/support/github-bot-management/): ui/storybook/support/github-bot-management/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D188** (keep ui/storybook/support/primary-agent/): ui/storybook/support/primary-agent/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D189** (keep ui/storybook/support/private-tasks/): ui/storybook/support/private-tasks/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D190** (keep ui/storybook/support/routines/): ui/storybook/support/routines/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D191** (keep ui/storybook/support/speko/): ui/storybook/support/speko/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D192** (keep ui/storybook/support/workspace-file-recovery/): ui/storybook/support/workspace-file-recovery/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D193** (keep ui/storybook/support/workspace-finalization-recovery/): ui/storybook/support/workspace-finalization-recovery/ stays in the source language (UI code: keep in the original language). What replaces it in the Rust app, or does it stay outside?

> Keep it outside the Rust app, behind the front door, and decide its replacement once the rest is Rust

**D194** (blocked cli/src/commands/): cli/src/commands/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D195** (blocked packages/db/scripts/): packages/db/scripts/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D196** (blocked packages/paperclip-runner/scripts/): packages/paperclip-runner/scripts/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D197** (blocked packages/paperclip-runner/scripts/controlled-evals/): packages/paperclip-runner/scripts/controlled-evals/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D198** (blocked packages/teams-catalog/src/catalog-builder.ts): packages/teams-catalog/src/catalog-builder.ts is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D199** (blocked scripts/): scripts/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D200** (blocked server/scripts/): server/scripts/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D201** (blocked server/scripts/profile-tool-projection/): server/scripts/profile-tool-projection/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D202** (blocked server/src/adapters/): server/src/adapters/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D203** (blocked server/src/app.ts): server/src/app.ts is blocked: `vite` has no Rust equivalent. Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D204** (blocked server/src/index.ts): server/src/index.ts is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D205** (blocked server/src/services/): server/src/services/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D206** (blocked server/src/services/native-runtime/): server/src/services/native-runtime/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D207** (blocked server/src/vendor/paperclip-runner/): server/src/vendor/paperclip-runner/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D208** (blocked server/src/vendor/paperclip-runner/live/): server/src/vendor/paperclip-runner/live/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D209** (blocked tools/experimental/channels-viewer/src/): tools/experimental/channels-viewer/src/ is blocked: Uses dynamic code (eval, code built at runtime or computed imports). Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D210** (dependency vite): No crate does what vite does (used by 1 unit; Dev server or UI framework: keep in JS). Reimplement what the app uses, or drop the feature?

> Reimplement only the part the app uses, proved by its recorded cases

**D211** (dependency @tanstack/react-query): Which crate replaces @tanstack/react-query (used by 101 units)?

> Research it against primary sources into rust/research/@tanstack-react-query.md before porting what uses it

**D212** (dependency lucide-react): Which crate replaces lucide-react (used by 97 units)?

> Research it against primary sources into rust/research/lucide-react.md before porting what uses it

**D213** (dependency storybook): Which crate replaces storybook (used by 55 units)?

> Research it against primary sources into rust/research/storybook.md before porting what uses it

**D214** (dependency react-router-dom): Which crate replaces react-router-dom (used by 17 units)?

> Research it against primary sources into rust/research/react-router-dom.md before porting what uses it

**D215** (dependency motion): Which crate replaces motion (used by 9 units)?

> Research it against primary sources into rust/research/motion.md before porting what uses it

**D216** (dependency react-dom): Which crate replaces react-dom (used by 8 units)?

> Research it against primary sources into rust/research/react-dom.md before porting what uses it

**D217** (dependency vitest): Which crate replaces vitest (used by 8 units)?

> Research it against primary sources into rust/research/vitest.md before porting what uses it

**D218** (dependency @modelcontextprotocol/sdk): Which crate replaces @modelcontextprotocol/sdk (used by 7 units)?

> Research it against primary sources into rust/research/@modelcontextprotocol-sdk.md before porting what uses it

**D219** (dependency @opentelemetry/api): Which crate replaces @opentelemetry/api (used by 7 units)?

> Research it against primary sources into rust/research/@opentelemetry-api.md before porting what uses it

**D220** (dependency chat): Which crate replaces chat (used by 6 units)?

> Research it against primary sources into rust/research/chat.md before porting what uses it

**D221** (dependency react-markdown): Which crate replaces react-markdown (used by 5 units)?

> Research it against primary sources into rust/research/react-markdown.md before porting what uses it

**D222** (dependency @clack/prompts): Which crate replaces @clack/prompts (used by 4 units)?

> Research it against primary sources into rust/research/@clack-prompts.md before porting what uses it

**D223** (dependency @opentelemetry/resources): Which crate replaces @opentelemetry/resources (used by 4 units)?

> Research it against primary sources into rust/research/@opentelemetry-resources.md before porting what uses it

**D224** (dependency esbuild): Which crate replaces esbuild (used by 4 units)?

> Research it against primary sources into rust/research/esbuild.md before porting what uses it

**D225** (dependency @aws-sdk/client-s3): Which crate replaces @aws-sdk/client-s3 (used by 3 units)?

> Research it against primary sources into rust/research/@aws-sdk-client-s3.md before porting what uses it

**D226** (dependency @dnd-kit/core): Which crate replaces @dnd-kit/core (used by 3 units)?

> Research it against primary sources into rust/research/@dnd-kit-core.md before porting what uses it

**D227** (dependency @dnd-kit/sortable): Which crate replaces @dnd-kit/sortable (used by 3 units)?

> Research it against primary sources into rust/research/@dnd-kit-sortable.md before porting what uses it

**D228** (dependency @dnd-kit/utilities): Which crate replaces @dnd-kit/utilities (used by 3 units)?

> Research it against primary sources into rust/research/@dnd-kit-utilities.md before porting what uses it

**D229** (dependency @mdxeditor/editor): Which crate replaces @mdxeditor/editor (used by 3 units)?

> Research it against primary sources into rust/research/@mdxeditor-editor.md before porting what uses it

**D230** (dependency @playwright/test): Which crate replaces @playwright/test (used by 3 units)?

> Research it against primary sources into rust/research/@playwright-test.md before porting what uses it

**D231** (dependency radix-ui): Which crate replaces radix-ui (used by 3 units)?

> Research it against primary sources into rust/research/radix-ui.md before porting what uses it

**D232** (dependency remark-gfm): Which crate replaces remark-gfm (used by 3 units)?

> Research it against primary sources into rust/research/remark-gfm.md before porting what uses it

**D233** (dependency @assistant-ui/react): Which crate replaces @assistant-ui/react (used by 2 units)?

> Research it against primary sources into rust/research/@assistant-ui-react.md before porting what uses it

**D234** (dependency @base-ui/react): Which crate replaces @base-ui/react (used by 2 units)?

> Research it against primary sources into rust/research/@base-ui-react.md before porting what uses it

**D235** (dependency @chat-adapter/slack): Which crate replaces @chat-adapter/slack (used by 2 units)?

> Research it against primary sources into rust/research/@chat-adapter-slack.md before porting what uses it

**D236** (dependency @cloudflare/sandbox): Which crate replaces @cloudflare/sandbox (used by 2 units)?

> Research it against primary sources into rust/research/@cloudflare-sandbox.md before porting what uses it

**D237** (dependency @kubernetes/client-node): Which crate replaces @kubernetes/client-node (used by 2 units)?

> Research it against primary sources into rust/research/@kubernetes-client-node.md before porting what uses it

**D238** (dependency @opentelemetry/otlp-transformer): Which crate replaces @opentelemetry/otlp-transformer (used by 2 units)?

> Research it against primary sources into rust/research/@opentelemetry-otlp-transformer.md before porting what uses it

**D239** (dependency @sentry/node): Which crate replaces @sentry/node (used by 2 units)?

> Research it against primary sources into rust/research/@sentry-node.md before porting what uses it

**D240** (dependency acpx): Which crate replaces acpx (used by 2 units)?

> Research it against primary sources into rust/research/acpx.md before porting what uses it

**D241** (dependency class-variance-authority): Which crate replaces class-variance-authority (used by 2 units)?

> Research it against primary sources into rust/research/class-variance-authority.md before porting what uses it

**D242** (dependency dompurify): Which crate replaces dompurify (used by 2 units)?

> Research it against primary sources into rust/research/dompurify.md before porting what uses it

**D243** (dependency embedded-postgres): Which crate replaces embedded-postgres (used by 2 units)?

> Research it against primary sources into rust/research/embedded-postgres.md before porting what uses it

**D244** (dependency jsdom): Which crate replaces jsdom (used by 2 units)?

> Research it against primary sources into rust/research/jsdom.md before porting what uses it

**D245** (dependency mdast-util-from-markdown): Which crate replaces mdast-util-from-markdown (used by 2 units)?

> Research it against primary sources into rust/research/mdast-util-from-markdown.md before porting what uses it

**D246** (dependency tar-stream): Which crate replaces tar-stream (used by 2 units)?

> Research it against primary sources into rust/research/tar-stream.md before porting what uses it

**D247** (dependency @1password/sdk): Which crate replaces @1password/sdk (used by 1 unit)?

> Research it against primary sources into rust/research/@1password-sdk.md before porting what uses it

**D248** (dependency @agentclientprotocol/sdk): Which crate replaces @agentclientprotocol/sdk (used by 1 unit)?

> Research it against primary sources into rust/research/@agentclientprotocol-sdk.md before porting what uses it

**D249** (dependency @ai-sdk/amazon-bedrock): Which crate replaces @ai-sdk/amazon-bedrock (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-amazon-bedrock.md before porting what uses it

**D250** (dependency @ai-sdk/anthropic): Which crate replaces @ai-sdk/anthropic (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-anthropic.md before porting what uses it

**D251** (dependency @ai-sdk/google): Which crate replaces @ai-sdk/google (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-google.md before porting what uses it

**D252** (dependency @ai-sdk/openai): Which crate replaces @ai-sdk/openai (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-openai.md before porting what uses it

**D253** (dependency @ai-sdk/react): Which crate replaces @ai-sdk/react (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-react.md before porting what uses it

**D254** (dependency @ai-sdk/xai): Which crate replaces @ai-sdk/xai (used by 1 unit)?

> Research it against primary sources into rust/research/@ai-sdk-xai.md before porting what uses it

**D255** (dependency @asteasolutions/zod-to-openapi): Which crate replaces @asteasolutions/zod-to-openapi (used by 1 unit)?

> Research it against primary sources into rust/research/@asteasolutions-zod-to-openapi.md before porting what uses it

**D256** (dependency @aws-sdk/client-signin): Which crate replaces @aws-sdk/client-signin (used by 1 unit)?

> Research it against primary sources into rust/research/@aws-sdk-client-signin.md before porting what uses it

**D257** (dependency @aws-sdk/client-sts): Which crate replaces @aws-sdk/client-sts (used by 1 unit)?

> Research it against primary sources into rust/research/@aws-sdk-client-sts.md before porting what uses it

**D258** (dependency @boxd-sh/sdk): Which crate replaces @boxd-sh/sdk (used by 1 unit)?

> Research it against primary sources into rust/research/@boxd-sh-sdk.md before porting what uses it

**D259** (dependency @chat-adapter/discord): Which crate replaces @chat-adapter/discord (used by 1 unit)?

> Research it against primary sources into rust/research/@chat-adapter-discord.md before porting what uses it

**D260** (dependency @chat-adapter/github): Which crate replaces @chat-adapter/github (used by 1 unit)?

> Research it against primary sources into rust/research/@chat-adapter-github.md before porting what uses it

**D261** (dependency @chat-adapter/teams): Which crate replaces @chat-adapter/teams (used by 1 unit)?

> Research it against primary sources into rust/research/@chat-adapter-teams.md before porting what uses it

**D262** (dependency @chat-adapter/telegram): Which crate replaces @chat-adapter/telegram (used by 1 unit)?

> Research it against primary sources into rust/research/@chat-adapter-telegram.md before porting what uses it

**D263** (dependency @codemirror/lang-yaml): Which crate replaces @codemirror/lang-yaml (used by 1 unit)?

> Research it against primary sources into rust/research/@codemirror-lang-yaml.md before porting what uses it

**D264** (dependency @codemirror/language): Which crate replaces @codemirror/language (used by 1 unit)?

> Research it against primary sources into rust/research/@codemirror-language.md before porting what uses it

**D265** (dependency @codemirror/state): Which crate replaces @codemirror/state (used by 1 unit)?

> Research it against primary sources into rust/research/@codemirror-state.md before porting what uses it

**D266** (dependency @codemirror/view): Which crate replaces @codemirror/view (used by 1 unit)?

> Research it against primary sources into rust/research/@codemirror-view.md before porting what uses it

**D267** (dependency @cursor/sdk): Which crate replaces @cursor/sdk (used by 1 unit)?

> Research it against primary sources into rust/research/@cursor-sdk.md before porting what uses it

**D268** (dependency @daytonaio/sdk): Which crate replaces @daytonaio/sdk (used by 1 unit)?

> Research it against primary sources into rust/research/@daytonaio-sdk.md before porting what uses it

**D269** (dependency @grpc/grpc-js): Which crate replaces @grpc/grpc-js (used by 1 unit)?

> Research it against primary sources into rust/research/@grpc-grpc-js.md before porting what uses it

**D270** (dependency @lexical/clipboard): Which crate replaces @lexical/clipboard (used by 1 unit)?

> Research it against primary sources into rust/research/@lexical-clipboard.md before porting what uses it

**D271** (dependency @lexical/link): Which crate replaces @lexical/link (used by 1 unit)?

> Research it against primary sources into rust/research/@lexical-link.md before porting what uses it

**D272** (dependency @lezer/highlight): Which crate replaces @lezer/highlight (used by 1 unit)?

> Research it against primary sources into rust/research/@lezer-highlight.md before porting what uses it

**D273** (dependency @openrouter/ai-sdk-provider): Which crate replaces @openrouter/ai-sdk-provider (used by 1 unit)?

> Research it against primary sources into rust/research/@openrouter-ai-sdk-provider.md before porting what uses it

**D274** (dependency @opentelemetry/auto-instrumentations-node): Which crate replaces @opentelemetry/auto-instrumentations-node (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-auto-instrumentations-node.md before porting what uses it

**D275** (dependency @opentelemetry/context-async-hooks): Which crate replaces @opentelemetry/context-async-hooks (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-context-async-hooks.md before porting what uses it

**D276** (dependency @opentelemetry/exporter-trace-otlp-grpc): Which crate replaces @opentelemetry/exporter-trace-otlp-grpc (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-exporter-trace-otlp-grpc.md before porting what uses it

**D277** (dependency @opentelemetry/exporter-trace-otlp-http): Which crate replaces @opentelemetry/exporter-trace-otlp-http (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-exporter-trace-otlp-http.md before porting what uses it

**D278** (dependency @opentelemetry/exporter-trace-otlp-proto): Which crate replaces @opentelemetry/exporter-trace-otlp-proto (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-exporter-trace-otlp-proto.md before porting what uses it

**D279** (dependency @opentelemetry/instrumentation-fetch): Which crate replaces @opentelemetry/instrumentation-fetch (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-instrumentation-fetch.md before porting what uses it

**D280** (dependency @opentelemetry/sdk-node): Which crate replaces @opentelemetry/sdk-node (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-sdk-node.md before porting what uses it

**D281** (dependency @opentelemetry/sdk-trace): Which crate replaces @opentelemetry/sdk-trace (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-sdk-trace.md before porting what uses it

**D282** (dependency @opentelemetry/sdk-trace-web): Which crate replaces @opentelemetry/sdk-trace-web (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-sdk-trace-web.md before porting what uses it

**D283** (dependency @opentelemetry/semantic-conventions): Which crate replaces @opentelemetry/semantic-conventions (used by 1 unit)?

> Research it against primary sources into rust/research/@opentelemetry-semantic-conventions.md before porting what uses it

**D284** (dependency @photon-ai/advanced-imessage): Which crate replaces @photon-ai/advanced-imessage (used by 1 unit)?

> Research it against primary sources into rust/research/@photon-ai-advanced-imessage.md before porting what uses it

**D285** (dependency @pierre/diffs): Which crate replaces @pierre/diffs (used by 1 unit)?

> Research it against primary sources into rust/research/@pierre-diffs.md before porting what uses it

**D286** (dependency @sentry/browser): Which crate replaces @sentry/browser (used by 1 unit)?

> Research it against primary sources into rust/research/@sentry-browser.md before porting what uses it

**D287** (dependency @spekoai/client): Which crate replaces @spekoai/client (used by 1 unit)?

> Research it against primary sources into rust/research/@spekoai-client.md before porting what uses it

**D288** (dependency @vercel/connect): Which crate replaces @vercel/connect (used by 1 unit)?

> Research it against primary sources into rust/research/@vercel-connect.md before porting what uses it

**D289** (dependency @xterm/addon-fit): Which crate replaces @xterm/addon-fit (used by 1 unit)?

> Research it against primary sources into rust/research/@xterm-addon-fit.md before porting what uses it

**D290** (dependency @xterm/xterm): Which crate replaces @xterm/xterm (used by 1 unit)?

> Research it against primary sources into rust/research/@xterm-xterm.md before porting what uses it

**D291** (dependency agentmail): Which crate replaces agentmail (used by 1 unit)?

> Research it against primary sources into rust/research/agentmail.md before porting what uses it

**D292** (dependency ai): Which crate replaces ai (used by 1 unit)?

> Research it against primary sources into rust/research/ai.md before porting what uses it

**D293** (dependency ajv-formats): Which crate replaces ajv-formats (used by 1 unit)?

> Research it against primary sources into rust/research/ajv-formats.md before porting what uses it

**D294** (dependency better-auth): Which crate replaces better-auth (used by 1 unit)?

> Research it against primary sources into rust/research/better-auth.md before porting what uses it

**D295** (dependency clsx): Which crate replaces clsx (used by 1 unit)?

> Research it against primary sources into rust/research/clsx.md before porting what uses it

**D296** (dependency cmdk): Which crate replaces cmdk (used by 1 unit)?

> Research it against primary sources into rust/research/cmdk.md before porting what uses it

**D297** (dependency codemirror): Which crate replaces codemirror (used by 1 unit)?

> Research it against primary sources into rust/research/codemirror.md before porting what uses it

**D298** (dependency detect-port): Which crate replaces detect-port (used by 1 unit)?

> Research it against primary sources into rust/research/detect-port.md before porting what uses it

**D299** (dependency e2b): Which crate replaces e2b (used by 1 unit)?

> Research it against primary sources into rust/research/e2b.md before porting what uses it

**D300** (dependency googleapis): Which crate replaces googleapis (used by 1 unit)?

> Research it against primary sources into rust/research/googleapis.md before porting what uses it

**D301** (dependency i18next): Which crate replaces i18next (used by 1 unit)?

> Research it against primary sources into rust/research/i18next.md before porting what uses it

**D302** (dependency lexical): Which crate replaces lexical (used by 1 unit)?

> Research it against primary sources into rust/research/lexical.md before porting what uses it

**D303** (dependency light-my-request): Which crate replaces light-my-request (used by 1 unit)?

> Research it against primary sources into rust/research/light-my-request.md before porting what uses it

**D304** (dependency mermaid): Which crate replaces mermaid (used by 1 unit)?

> Research it against primary sources into rust/research/mermaid.md before porting what uses it

**D305** (dependency modal): Which crate replaces modal (used by 1 unit)?

> Research it against primary sources into rust/research/modal.md before porting what uses it

**D306** (dependency novita-sandbox): Which crate replaces novita-sandbox (used by 1 unit)?

> Research it against primary sources into rust/research/novita-sandbox.md before porting what uses it

**D307** (dependency open): Which crate replaces open (used by 1 unit)?

> Research it against primary sources into rust/research/open.md before porting what uses it

**D308** (dependency pino-http): Which crate replaces pino-http (used by 1 unit)?

> Research it against primary sources into rust/research/pino-http.md before porting what uses it

**D309** (dependency posthog-node): Which crate replaces posthog-node (used by 1 unit)?

> Research it against primary sources into rust/research/posthog-node.md before porting what uses it

**D310** (dependency react): Which crate replaces react (used by 1 unit)?

> Research it against primary sources into rust/research/react.md before porting what uses it

**D311** (dependency react-i18next): Which crate replaces react-i18next (used by 1 unit)?

> Research it against primary sources into rust/research/react-i18next.md before porting what uses it

**D312** (dependency react-resizable-panels): Which crate replaces react-resizable-panels (used by 1 unit)?

> Research it against primary sources into rust/research/react-resizable-panels.md before porting what uses it

**D313** (dependency ssh2): Which crate replaces ssh2 (used by 1 unit)?

> Research it against primary sources into rust/research/ssh2.md before porting what uses it

**D314** (dependency svix): Which crate replaces svix (used by 1 unit)?

> Research it against primary sources into rust/research/svix.md before porting what uses it

**D315** (dependency tailwind-merge): Which crate replaces tailwind-merge (used by 1 unit)?

> Research it against primary sources into rust/research/tailwind-merge.md before porting what uses it

**D316** (dependency tar): Which crate replaces tar (used by 1 unit)?

> Research it against primary sources into rust/research/tar.md before porting what uses it

**D317** (dependency three): Which crate replaces three (used by 1 unit)?

> Research it against primary sources into rust/research/three.md before porting what uses it

**D318** (dependency tldts): Which crate replaces tldts (used by 1 unit)?

> Research it against primary sources into rust/research/tldts.md before porting what uses it

**D319** (dependency web-vitals): Which crate replaces web-vitals (used by 1 unit)?

> Research it against primary sources into rust/research/web-vitals.md before porting what uses it

**D320** (dependency @agentclientprotocol/claude-agent-acp): Which crate replaces @agentclientprotocol/claude-agent-acp (declared, no unit imports it)?

> Research it against primary sources into rust/research/@agentclientprotocol-claude-agent-acp.md before porting what uses it

**D321** (dependency @agentclientprotocol/codex-acp): Which crate replaces @agentclientprotocol/codex-acp (declared, no unit imports it)?

> Research it against primary sources into rust/research/@agentclientprotocol-codex-acp.md before porting what uses it

**D322** (dependency @anthropic-ai/sdk): Which crate replaces @anthropic-ai/sdk (declared, no unit imports it)?

> Research it against primary sources into rust/research/@anthropic-ai-sdk.md before porting what uses it

**D323** (dependency @discordjs/ws): Which crate replaces @discordjs/ws (declared, no unit imports it)?

> Research it against primary sources into rust/research/@discordjs-ws.md before porting what uses it

**D324** (dependency @earendil-works/pi-coding-agent): Which crate replaces @earendil-works/pi-coding-agent (declared, no unit imports it)?

> Research it against primary sources into rust/research/@earendil-works-pi-coding-agent.md before porting what uses it

**D325** (dependency @github/copilot-darwin-arm64): Which crate replaces @github/copilot-darwin-arm64 (declared, no unit imports it)?

> Research it against primary sources into rust/research/@github-copilot-darwin-arm64.md before porting what uses it

**D326** (dependency @github/copilot-darwin-x64): Which crate replaces @github/copilot-darwin-x64 (declared, no unit imports it)?

> Research it against primary sources into rust/research/@github-copilot-darwin-x64.md before porting what uses it

**D327** (dependency @github/copilot-linux-x64): Which crate replaces @github/copilot-linux-x64 (declared, no unit imports it)?

> Research it against primary sources into rust/research/@github-copilot-linux-x64.md before porting what uses it

**D328** (dependency @moonshot-ai/kimi-code): Which crate replaces @moonshot-ai/kimi-code (declared, no unit imports it)?

> Research it against primary sources into rust/research/@moonshot-ai-kimi-code.md before porting what uses it

**D329** (dependency @openai/codex): Which crate replaces @openai/codex (declared, no unit imports it)?

> Research it against primary sources into rust/research/@openai-codex.md before porting what uses it

**D330** (dependency @radix-ui/react-slot): Which crate replaces @radix-ui/react-slot (declared, no unit imports it)?

> Research it against primary sources into rust/research/@radix-ui-react-slot.md before porting what uses it

**D331** (dependency @tailwindcss/typography): Which crate replaces @tailwindcss/typography (declared, no unit imports it)?

> Research it against primary sources into rust/research/@tailwindcss-typography.md before porting what uses it

**D332** (dependency heif2jpeg): Which crate replaces heif2jpeg (declared, no unit imports it)?

> Research it against primary sources into rust/research/heif2jpeg.md before porting what uses it

**D333** (dependency json-schema-to-ts): Which crate replaces json-schema-to-ts (declared, no unit imports it)?

> Research it against primary sources into rust/research/json-schema-to-ts.md before porting what uses it

**D334** (dependency nice-grpc): Which crate replaces nice-grpc (declared, no unit imports it)?

> Research it against primary sources into rust/research/nice-grpc.md before porting what uses it

**D335** (dependency nice-grpc-common): Which crate replaces nice-grpc-common (declared, no unit imports it)?

> Research it against primary sources into rust/research/nice-grpc-common.md before porting what uses it

**D336** (dependency opencode-ai): Which crate replaces opencode-ai (declared, no unit imports it)?

> Research it against primary sources into rust/research/opencode-ai.md before porting what uses it

**D337** (dependency pi-acp): Which crate replaces pi-acp (declared, no unit imports it)?

> Research it against primary sources into rust/research/pi-acp.md before porting what uses it

**D338** (dependency pino-pretty): Which crate replaces pino-pretty (declared, no unit imports it)?

> Research it against primary sources into rust/research/pino-pretty.md before porting what uses it

**D339** (dependency standardwebhooks): Which crate replaces standardwebhooks (declared, no unit imports it)?

> Research it against primary sources into rust/research/standardwebhooks.md before porting what uses it

**D340** (dependency yjs): Which crate replaces yjs (declared, no unit imports it)?

> Research it against primary sources into rust/research/yjs.md before porting what uses it

**D341** (dependency zod): zod maps to serde, garde only in part (used by 90 units; Schemas become types plus validation; error messages will differ). Use it?

> Use serde, garde, and record cases for the behavior it does not cover

**D342** (dependency drizzle-orm): drizzle-orm maps to sqlx, diesel, sea-orm only in part (used by 59 units; an ORM's dynamic queries need redesign). Use it?

> Use sqlx, diesel, sea-orm, and record cases for the behavior it does not cover

**D343** (dependency express): express maps to axum only in part (used by 8 units; Middleware ports by hand). Use it?

> Use axum, and record cases for the behavior it does not cover

**D344** (dependency commander): commander maps to clap only in part (used by 3 units; clap is strict; minimist and yargs accept what clap rejects: record the argument shapes your CLI really gets). Use it?

> Use clap, and record cases for the behavior it does not cover

**D345** (dependency typescript): typescript maps to oxc only in part (used by 2 units; Parsing is covered. Type checking has no Rust equivalent). Use it?

> Use oxc, and record cases for the behavior it does not cover

**D346** (dependency multer): multer maps to multer only in part (used by 1 unit; parses multipart bodies (axum's Multipart wraps it); storing the files is up to the handler). Use it?

> Use multer, and record cases for the behavior it does not cover

**D347** (dependency pino): pino maps to tracing only in part (used by 1 unit; Output format and the DEBUG namespace variable differ from tracing's). Use it?

> Use tracing, and record cases for the behavior it does not cover

**D348** (dependency playwright): playwright maps to chromiumoxide only in part (used by 1 unit; drives Chrome over CDP; the page API differs). Use it?

> Use chromiumoxide, and record cases for the behavior it does not cover

**D349** (dependency yaml): yaml maps to saphyr, serde_yaml_ng only in part (used by 1 unit; Parsing is covered. No crate rewrites YAML while keeping comments and layout). Use it?

> Use saphyr, serde_yaml_ng, and record cases for the behavior it does not cover

**D350** (tangled units): server/src/google-workspace-rest-tools/, server/src/google-workspace-rest-tools/calendar/, server/src/google-workspace-rest-tools/docs/, server/src/google-workspace-rest-tools/drive/, server/src/google-workspace-rest-tools/gmail/, server/src/google-workspace-rest-tools/sheets/, server/src/google-workspace-rest-tools/slides/ import each other (7546 lines). Port them as one piece?

> Yes: one piece in wave 0, no glue between its parts

**D351** (tangled units): packages/plugins/sdk/src/define-plugin.ts, packages/plugins/sdk/src/environment-tasks.ts, packages/plugins/sdk/src/protocol.ts, packages/plugins/sdk/src/types.ts import each other (3422 lines). Port them as one piece?

> Yes: one piece in wave 1, no glue between its parts

**D352** (tangled units): packages/kv-demo-mcp-server/src/http.ts, packages/kv-demo-mcp-server/src/index.ts import each other (169 lines). Port them as one piece?

> Yes: one piece in wave 2, no glue between its parts

**D353** (tangled units): packages/paperclip-runner/src/catalog/, packages/paperclip-runner/src/claude-subagent-lineage.ts, packages/paperclip-runner/src/configured-environment.ts, packages/paperclip-runner/src/contracts/, packages/paperclip-runner/src/control-plane/, packages/paperclip-runner/src/drivers/, packages/paperclip-runner/src/drivers/acpx/, packages/paperclip-runner/src/drivers/codex/, packages/paperclip-runner/src/drivers/opencode/, packages/paperclip-runner/src/live/, packages/paperclip-runner/src/mock-core/, packages/paperclip-runner/src/protocol/, packages/paperclip-runner/src/provider-events.ts, packages/paperclip-runner/src/reducer/, packages/paperclip-runner/src/scenarios/, packages/paperclip-runner/src/semantic-tools/, packages/paperclip-runner/src/test-support/, packages/paperclip-runner/src/tools/ import each other (86821 lines). Port them as one piece?

> Yes: one piece in wave 2, no glue between its parts

**D354** (tangled units): server/src/adapters/, server/src/adapters/http/, server/src/adapters/process/, server/src/auth/, server/src/board-claim.ts, server/src/browser-tracing-config.ts, server/src/config-file.ts, server/src/config.ts, server/src/http/, server/src/lib/, server/src/managed-cloud-prerequisites.ts, server/src/middleware/, server/src/modules/active-run-watchdog/, server/src/modules/active-run-watchdog/adapters/, server/src/modules/agent-lifecycle/, server/src/modules/agent-lifecycle/adapters/, server/src/modules/agent-lifecycle/application/, server/src/modules/execution-admission/, server/src/modules/execution-admission/adapters/, server/src/modules/external-agents/, server/src/modules/run-dispatch/, server/src/modules/run-dispatch/adapters/, server/src/modules/run-dispatch/application/, server/src/modules/run-dispatch/domain/, server/src/modules/wake-queue/, server/src/modules/wake-queue/adapters/, server/src/modules/wake-queue/application/, server/src/modules/wake-queue/domain/, server/src/paths.ts, server/src/realtime/, server/src/routes/, server/src/sentry-links.ts, server/src/sentry.ts, server/src/services/, server/src/services/chat-channels/, server/src/services/chat-channels/discord/, server/src/services/chat-channels/github/, server/src/services/chat-channels/imessage-photon/, server/src/services/chat-channels/inbound/, server/src/services/chat-channels/interactions/, server/src/services/chat-channels/microsoft-teams/, server/src/services/chat-channels/publications/, server/src/services/chat-channels/runtime/, server/src/services/chat-channels/slack/, server/src/services/chat-channels/speko/, server/src/services/chat-channels/telegram/, server/src/services/connectors/, server/src/services/connectors/aws/, server/src/services/connectors/onepassword/, server/src/services/connectors/slack/, server/src/services/connectors/slack/setup/, server/src/services/connectors/supabase/, server/src/services/connectors/tailscale/, server/src/services/connectors/unikraft/, server/src/services/connectors/vercel/, server/src/services/grok-bot/, server/src/services/heartbeat/, server/src/services/native-runtime/, server/src/services/native-runtime/providers/, server/src/services/photon/, server/src/services/posthog-direct/, server/src/services/public-mcp/, server/src/services/recovery/, server/src/services/tool-access/, server/src/services/tool-access/activity/, server/src/services/tool-access/catalog/, server/src/services/tool-access/connections/, server/src/services/tool-access/oauth/, server/src/services/tool-access/profiles/, server/src/services/tool-access/runtime/, server/src/services/tool-access/token-broker/, server/src/services/voice/, server/src/storage/, server/src/telemetry.ts, server/src/worktree-config.ts import each other (682151 lines). Port them as one piece?

> Yes: one piece in wave 2, no glue between its parts

**D355** (tangled units): cli/src/config/, cli/src/utils/ import each other (766 lines). Port them as one piece?

> Yes: one piece in wave 3, no glue between its parts

**D356** (tangled units): packages/adapter-utils/src/acpx-engine/, packages/adapter-utils/src/command-managed-runtime.ts, packages/adapter-utils/src/execution-target.ts, packages/adapter-utils/src/http2-bridge-server.ts, packages/adapter-utils/src/remote-managed-runtime.ts, packages/adapter-utils/src/remote-text-file-sync.ts, packages/adapter-utils/src/runner-connectivity.ts, packages/adapter-utils/src/sandbox-callback-bridge.ts, packages/adapter-utils/src/sandbox-managed-runtime.ts, packages/adapter-utils/src/sandbox-run-log-stream.ts, packages/adapter-utils/src/server-utils.ts, packages/adapter-utils/src/ssh.ts, packages/adapter-utils/src/startup-reuse.ts, packages/adapter-utils/src/types.ts, packages/adapter-utils/src/workspace-checkpoint.ts, packages/adapter-utils/src/workspace-restore-merge.ts, packages/adapter-utils/src/workspace-restore-teardown.ts, packages/adapter-utils/src/workspace-seed-cache.ts, packages/adapter-utils/src/workspace-snapshot-thread.ts import each other (24452 lines). Port them as one piece?

> Yes: one piece in wave 3, no glue between its parts

**D357** (tangled units): packages/paperclip-runner/src/backends/, packages/paperclip-runner/src/drivers/dot/, packages/paperclip-runner/src/drivers/external/, packages/paperclip-runner/src/drivers/muse/ import each other (2176 lines). Port them as one piece?

> Yes: one piece in wave 4, no glue between its parts

**D358** (tangled units): packages/plugins/sandbox-providers/daytona/src/file-sync.ts, packages/plugins/sandbox-providers/daytona/src/plugin.ts import each other (4282 lines). Port them as one piece?

> Yes: one piece in wave 4, no glue between its parts

**D359** (tangled units): packages/shared/src/app-definitions.generated.ts, packages/shared/src/app-definitions.ts, packages/shared/src/connection-instructions.ts, packages/shared/src/feature-catalog.ts, packages/shared/src/plugin-apps.ts, packages/shared/src/question-set.ts, packages/shared/src/responsibility-automation.ts, packages/shared/src/responsibility-bars.ts, packages/shared/src/responsibility-dashboard.ts, packages/shared/src/responsibility-metrics.ts, packages/shared/src/routine-variables.ts, packages/shared/src/self-serve-mcp-research.ts, packages/shared/src/types/, packages/shared/src/validators/ import each other (27278 lines). Port them as one piece?

> Yes: one piece in wave 4, no glue between its parts

**D360** (tangled units): cli/src/commands/, cli/src/commands/board/, cli/src/commands/client/, cli/src/onboard-service.ts, cli/src/update-notice.ts import each other (27089 lines). Port them as one piece?

> Yes: one piece in wave 7, no glue between its parts

**D361** (tangled units): packages/paperclip-runner/scripts/, scripts/, scripts/ci/, scripts/local-verify/, server/scripts/ import each other (62424 lines). Port them as one piece?

> Yes: one piece in wave 8, no glue between its parts

