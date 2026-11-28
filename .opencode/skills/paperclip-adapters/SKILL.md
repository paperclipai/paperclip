---
name: paperclip-adapters
description: >-
  Build or change an agent harness adapter: the ServerAdapterModule contract,
  built-in packages under packages/adapters/, external adapter plugins, execute
  and result parsing, environment diagnostics, session codecs, skill sync,
  capability flags, models/config schema, UI transcript parser, CLI formatter,
  and registry registration. Use when adding a new agent CLI/harness or fixing
  adapter-specific execution.
  Trigger paths: `packages/adapters/`, `packages/adapter-utils/src/types.ts`, `server/src/adapters/`.
---

# Paperclip Adapters

An adapter connects Paperclip to an agent runtime (Claude, Codex, Cursor, Gemini, Grok, Kimi, OpenCode,
Pi, Hermes, OpenClaw, process, HTTP). The contract is `ServerAdapterModule` in
`packages/adapter-utils/src/types.ts:508`.

## Purpose and scope

This skill governs adapter packages and their registration. It delegates heartbeat orchestration to
`paperclip-heartbeat`, native runtime/session/workspace behavior to `paperclip-agent-runtime`, and
external packaging concerns that need platform hooks to `paperclip-plugins`.

## Activation and collaboration

Load this skill when adding a harness, changing how a harness is launched/parsed, fixing environment
diagnostics, or adapting skill delivery. Load `paperclip-agent-runtime` when the adapter is fine but
session/workspace/finalization behavior is wrong. Load `paperclip-plugins` if the adapter must ship as a
standalone npm package with UI or platform hooks. Read
[references/adapter-contract.md](references/adapter-contract.md) for every contract field, and
[references/authoring-workflow.md](references/authoring-workflow.md) for package layout, registration, and
verification.

## Verified source map

```text
packages/adapter-utils/src/types.ts        ServerAdapterModule (508), AdapterExecutionContext (237),
                                           AdapterExecutionResult (102), capability flags
packages/adapter-utils/src/server-utils.ts runChildProcess, buildPaperclipEnv, renderTemplate
packages/adapter-utils/src/ssh.ts         prepare/restore workspace transport
packages/adapters/<name>/src/index.ts      shared metadata: type, label, models, doc
packages/adapters/<name>/src/server/       execute.ts, parse.ts, test.ts, index.ts
packages/adapters/<name>/src/ui/           UI config fields + transcript parser (built-in)
packages/adapters/<name>/src/cli/          terminal formatter
server/src/adapters/registry.ts            server adapter registry (register/get/list)
server/src/adapters/builtin-adapter-types.ts  BUILTIN_ADAPTER_TYPES
server/src/adapters/plugin-loader.ts       external adapter loading
ui/src/adapters/registry.ts                UI adapter registry
cli/src/adapters/registry.ts               CLI adapter registry
docs/adapters/creating-an-adapter.md       shared internals guide
docs/adapters/external-adapters.md         standalone package guide
docs/adapters/adapter-ui-parser.md         self-contained UI parser contract
packages/adapters/AUTHORING.md             no-remote-git contract and invariants
```

## Verified commands

```bash
pnpm --filter @paperclipai/adapter-claude-local build
pnpm --filter @paperclipai/adapter-claude-local typecheck
pnpm exec vitest run packages/adapters/claude-local/src/index.test.ts
pnpm -r typecheck
pnpm check:no-git-push
npx paperclipai adapter list
npx paperclipai adapter get <type>
npx paperclipai adapter models <type> --company-id <companyId>
npx paperclipai adapter config-schema <type>
npx paperclipai adapter ui-parser <type>
pnpm verify
```

Replace the package name with the adapter you touched. Adapter packages are separate Vitest projects in
`vitest.config.ts`, so `pnpm --filter @paperclipai/<pkg> exec vitest run` is the focused lane.

## Execution workflow

1. Decide the path: **built-in** (ships with Paperclip, static imports, three registries) or **external**
   (standalone package, loaded at startup, dynamic UI parser). Prefer external for third-party or
   internal-only harnesses (`docs/adapters/creating-an-adapter.md`).
2. Copy the closest existing package (for example `packages/adapters/claude-local`) as the structural
   template; keep `src/index.ts` dependency-free.
3. Implement `execute(ctx)` with the shared helpers, bounded output, timeout/grace, and cancellation
   signal handling. Return a complete `AdapterExecutionResult` (exit, session, usage, cost, error codes).
4. Implement `testEnvironment(ctx)` with structured `pass`/`warn`/`fail` checks and actionable hints.
5. Add `listSkills`/`syncSkills` and capability flags when the runtime supports them; otherwise leave them
   off rather than faking support.
6. Register: `server/src/adapters/registry.ts` (and `BUILTIN_ADAPTER_TYPES` for a built-in), the UI
   registry (`ui/src/adapters/`), and the CLI registry (`cli/src/adapters/`). External adapters register
   through the plugin loader.
7. Add the UI config fields/transcript parser for built-ins, or a self-contained `ui-parser.ts` for
   external adapters.
8. Update docs (`docs/adapters/<name>.md`, the adapter list in `docs/adapters/overview.md`) and tests.
9. Run focused packages tests, `pnpm check:no-git-push`, and `pnpm verify`.

## Guardrails and verification

- **No remote git.** Never `git push` from adapter code; never assume a remote exists. Use
  `prepareWorkspaceForSshExecution` / `restoreWorkspaceFromSshExecution` and surface restore failures
  (`packages/adapters/AUTHORING.md`).
- **No hardcoded adapter lists.** Server and UI features must read the registry/capability flags, not a
  new `if (type === …)` list. The registry is mutable and external adapters depend on that.
- **Treat output as untrusted.** Parse defensively, never execute agent output, and never log secrets.
  Inject credentials through the environment/config channels already provided.
- **Enforce limits.** Honor `timeoutSec`/`graceSec` and the run's `AbortSignal`; settle before returning.
- **Sessions.** Return `sessionParams` + `sessionDisplayId`; implement `sessionCodec` when the harness has
  resumable state. Set `clearSession` only for a genuine unknown-session reset.
- **Cost and usage.** Report per-run usage; if the harness reports session-cumulative usage, set
  `usageBasis: "session_cumulative"` so the server deltas it.
- **Provider protocols stay local.** Do not leak harness-specific payloads into shared or heartbeat code
  (`rules/module-boundaries.mdc`).
- **Dependencies.** Adapters run on shared runtime paths; justify new dependencies
  (`rules/runtime-dependency-boundaries.mdc`).
- **Verification honesty.** A passing build is not a live harness proof. Say which checks ran and whether
  a real CLI/provider was exercised.
