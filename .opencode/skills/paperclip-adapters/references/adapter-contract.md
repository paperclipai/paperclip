# Adapter contract reference

Source of truth: `packages/adapter-utils/src/types.ts`. Line numbers are from this checkout.

## 1. `ServerAdapterModule` (line 508)

```ts
interface ServerAdapterModule {
  type: string;
  execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult>;
  testEnvironment(ctx: AdapterEnvironmentTestContext): Promise<AdapterEnvironmentTestResult>;
  acp?: AcpTargetDescriptor;
  listSkills?: (ctx: AdapterSkillContext) => Promise<AdapterSkillSnapshot>;
  syncSkills?: (ctx: AdapterSkillContext, desiredSkills: string[]) => Promise<AdapterSkillSnapshot>;
  sessionCodec?: AdapterSessionCodec;
  sessionManagement?: AdapterSessionManagement;
  supportsToolRefreshOnResume?: boolean | ((config: Record<string, unknown>) => boolean);
  supportsLocalAgentJwt?: boolean;
  runtimeToolDelivery?: AdapterRuntimeToolDelivery;
  models?: AdapterModel[];
  listModels?: () => Promise<AdapterModel[]>;
  refreshModels?: () => Promise<AdapterModel[]>;
  agentConfigurationDoc?: string;
  onHireApproved?: (payload, adapterConfig) => Promise<HireApprovedHookResult>;
  getQuotaWindows?: () => Promise<ProviderQuotaResult>;
  detectModel?: () => Promise<{ model: string; provider: string; source: string; candidates?: string[] } | null>;
  getConfigSchema?: () => Promise<AdapterConfigSchema> | AdapterConfigSchema;
  supportsInstructionsBundle?: boolean;
  instructionsPathKey?: string;                 // default "instructionsFilePath"
  requiresMaterializedRuntimeSkills?: boolean;
  getRuntimeCommandSpec?: (config) => AdapterRuntimeCommandSpec | null;
  loginCapability?: AdapterLoginCapability;
}
```

Not every field is required. Implement what the harness genuinely supports; omit the rest (external
adapters default capability flags to `false`).

## 2. `AdapterExecutionContext` (line 237)

Key fields:

```ts
interface AdapterExecutionContext {
  runId: string;
  agent: AdapterAgent;                 // id, companyId, name, adapterConfig, …
  runtime: AdapterRuntime;             // sessionId, sessionParams, …
  config: Record<string, unknown>;     // resolved adapterConfig
  context: Record<string, unknown>;    // task, wake reason, prompt data
  signal?: AbortSignal;                // run-scoped Stop; settle before returning
  executionTarget?: AdapterExecutionTarget | null;
  runtimeMcp?: AdapterRuntimeMcpAccess;
  runtimeTools?: AdapterRuntimeToolAccess;
  onLog(stream, chunk): Promise<void>;
  onMeta?(meta: AdapterInvocationMeta): Promise<void>;
  onEvent?(event: AdapterRuntimeEvent): Promise<void>;
  onUsage?(receipt: AdapterUsageCheckpoint): Promise<void>;
  onRuntimeProgress?(sink: RuntimeStatusSink): Promise<void>;
  onExecutionPhase?(phase: AdapterExecutionPhaseSink): void;  // content-free diagnostics
  onSpawn?(meta): Promise<void>;
  onCancellationReady?(): Promise<void>;
  stopRemoteStartup?(): Promise<void>;
  onProviderStopped?(): Promise<void>;
  executionContinuation?: ExecutionContinuationEnvelope | null;
  getFreshSessionHandoff?(): Promise<string | null>;
}
```

Server-owned credentials (`observability`, `agentIdentity`) are transient; never persist them or merge
them into config.

## 3. `AdapterExecutionResult` (line 102)

```ts
interface AdapterExecutionResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorMessage?: string | null;
  errorCode?: string | null;
  errorFamily?: AdapterExecutionErrorFamily | null;
  retryNotBefore?: string | null;
  usage?: UsageSummary;
  usageByModel?: Array<{ model: string; usage: UsageSummary; costUsd: number }>;
  usageBasis?: "per_run" | "session_cumulative" | null;
  sessionId?: string | null;           // legacy
  sessionParams?: Record<string, unknown> | null;
  sessionDisplayId?: string | null;
  provider?: string | null;
  biller?: string | null;
  model?: string | null;
  billingType?: AdapterBillingType | null;
  costUsd?: number | null;
  costUsdExact?: string | null;
  costStatus?: "reported" | "estimated" | "unpriced";
  clearSession?: boolean;
  executionRecovery?: { kind: "bootstrap"; providerWorkStarted: false }
    | { kind: "interrupted"; providerStopped: true; sessionPreserved: true; actionOutcomes: "settled" };
}
```

Rules:

- Report usage for this execution. If the harness only exposes session-cumulative totals, set
  `usageBasis: "session_cumulative"`; the server deltas consecutive runs.
- `clearSession: true` forces a fresh session next wake. Use it only for a genuine unknown/invalid
  session, not for ordinary errors.
- `executionRecovery` is positive evidence for replay. Absent evidence never authorizes replay.
- `errorCode` should be stable and specific; `rules/upgrade-safe-run-state.mdc` forbids generic
  retryable codes for state that cannot resume.

## 4. Environment diagnostics

```ts
interface AdapterEnvironmentTestResult {
  adapterType: string;
  status: "pass" | "warn" | "fail";
  checks: AdapterEnvironmentCheck[];
  testedAt: string;
}
```

`AdapterEnvironmentCheck` levels are `info`, `warn`, `error`. Provide an actionable `hint` and a stable
`code` (for example `cli_missing`, `not_authenticated`, `no_api_key`). Return `fail` only for unusable
setup; use `warn` for non-blocking issues.

`AdapterEnvironmentTestContext` includes `companyId`, `adapterType`, `config`,
`managedAiCredentialHome?`, and `executionTarget?`. Probe the actual target (SSH/sandbox) when provided,
not the Paperclip host.

## 5. Sessions

```ts
interface AdapterSessionCodec {
  deserialize(raw: unknown): Record<string, unknown> | null;
  serialize(params: Record<string, unknown> | null): Record<string, unknown> | null;
  getDisplayId?(params: Record<string, unknown> | null): string | null;
}
```

- Persist only what is needed to resume; never persist credentials or prompt content.
- `sessionManagement` describes compaction/reset behavior for the harness.
- `supportsToolRefreshOnResume` tells the runtime whether a resumed session can receive this run's tool
  bindings.

## 6. Skills delivery

```ts
type AdapterSkillSyncMode = "unsupported" | "persistent" | "ephemeral";

interface AdapterSkillSnapshot {
  adapterType: string;
  supported: boolean;
  mode: AdapterSkillSyncMode;
  desiredSkills: string[];
  desiredSkillEntries?: Array<{ key: string; versionId: string | null }>;
  entries: AdapterSkillEntry[];
  warnings: string[];
}
```

`listSkills(ctx)` reports current state (`available`, `configured`, `installed`, `missing`, `stale`,
`external`). `syncSkills(ctx, desired)` applies the desired set. `requiresMaterializedRuntimeSkills`
means skills must be written to disk before execution.

Delivery options, best first (`docs/adapters/creating-an-adapter.md`): temporary directory + CLI flag;
global runtime config directory; a skills-path environment variable; prompt injection last.

## 7. Capability flags

| Flag | Effect |
| --- | --- |
| `supportsLocalAgentJwt` | Heartbeat issues a local JWT for the agent |
| `supportsInstructionsBundle` | Managed instructions bundle + UI editor |
| `instructionsPathKey` | Config key holding the instructions file path |
| `requiresMaterializedRuntimeSkills` | Runtime skills written to disk before execution |

`GET /api/adapters` exposes these plus a derived `supportsSkills` (true when `listSkills` or `syncSkills`
exists). UI features read the flags instead of hardcoded type lists.

## 8. Registries

Server (`server/src/adapters/registry.ts`):

```ts
registerServerAdapter(adapter)
unregisterServerAdapter(type)
requireServerAdapter(type)
getServerAdapter(type)
findServerAdapter(type)
findActiveServerAdapter(type)
listServerAdapters()
```

`BUILTIN_ADAPTER_TYPES` (`server/src/adapters/builtin-adapter-types.ts`) contains the built-ins:
`acpx_local`, `claude_local`, `codex_local`, `paperclip_runner`, `cursor_cloud`, `cursor`, `gemini_local`,
`grok_local`, `hermes_gateway`, `hermes_local`, `kimi_local`, `openclaw_gateway`, `opencode_local`,
`pi_local`, `process`, `http`. An external adapter with a built-in type becomes an override; built-in
fallbacks stay available.

UI (`ui/src/adapters/registry.ts`): `registerUIAdapter`, `findUIAdapter`, `listUIAdapters`,
`unregisterUIAdapter`, `syncExternalAdapters`, `onAdapterChange`.

CLI (`cli/src/adapters/registry.ts`): `CLIAdapterModule` with `formatStdoutEvent` for terminal output.

## 9. UI parser contract

Built-ins ship `src/ui/` with `ConfigFields` and a transcript parser. External adapters ship a
self-contained `ui-parser.ts` exporting `parseStdoutLine(line, ts)` and, if stateful,
`createStdoutParser()`. It runs in a browser sandbox: no Node imports, no side effects, no secrets.
Contract version is declared as `paperclip.adapterUiParser` in the package manifest.
