import agentCoreToolCatalog from "../drivers/aws-agentcore/tool-catalog.json" with { type: "json" };
import claudeManagedToolCatalog from "../drivers/claude-managed/tool-catalog.json" with { type: "json" };
import { OPENCODE_TOOL_CATALOG } from "../drivers/opencode/tool-catalog.js";
import type { NativeToolCatalog } from "../contracts/types.js";
import { describeRunnerdMuseDriver } from "../drivers/muse/runnerd-muse-driver.js";
import { createCodexTaskEnvelope } from "../contracts/codex.js";
import { ACPX_CAPABILITY_PROFILES } from "../drivers/acpx/capability-profiles.js";
import { QUALIFIED_ACPX_VERSION } from "../drivers/acpx/generated-profiles.js";
import { NATIVE_EXECUTION_INPUT_SCHEMA, NATIVE_EXECUTION_INPUT_SCHEMA_V7, NATIVE_EXECUTION_INPUT_SCHEMA_V9, NATIVE_EXECUTION_INPUT_SCHEMA_V10 } from "../contracts/native-execution.js";
import type { NativeExecutionInput } from "../contracts/native-execution.js";
import type { PersistedHarnessSession } from "../contracts/harness-driver.js";
import type {
  NativeSessionBackend,
  NativeSessionBackendDescriptor,
  PersistedNativeSession,
} from "../contracts/native-session-backend.js";
import type { CodexAppServerTransport } from "../drivers/codex/app-server-transport.js";
import { CodexAppServerDriver } from "../drivers/codex/codex-app-server-driver.js";
import { CURSOR_CLOUD_TERMINAL_DRAIN_TIMEOUT_MS } from "../contracts/cursor-cloud.js";
import { cursorCloudDriverDescriptor } from "../drivers/cursor-cloud/cursor-cloud-driver.js";
import type { CodexWorkingDirectoryAuthority } from "../drivers/codex/codex-boundaries.js";
import { describeRunnerdExternalBotDriver } from "../drivers/dot/runnerd-dot-driver.js";
import { HarnessDriverBackend } from "./harness-driver-backend.js";
import {
  nativeSystemInstructions,
  nativeTaskSkillInputs,
  nativeTaskConstraints,
} from "./runtime-context.js";

export interface CodexNativeSessionBackendOptions {
  /** Admitted instructions from a validated same-run checkpoint, supplied by the recovery owner. */
  retainedSystemInstructions?: string;
  /** Effective provider environment, including the assigned workspace boundary. */
  environment?: NodeJS.ProcessEnv;
  observability?: import("../drivers/agent-observability.js").ProviderObservabilityLaunch;
  /** Filesystem that authoritatively admits the workspace path. */
  workingDirectoryAuthority?: CodexWorkingDirectoryAuthority;
  runnerInstanceId?: string;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  transportFactory?: (context?: {
    baseInstructions?: string;
    providerRecoveryPolicy?: PersistedNativeSession["providerRecoveryPolicy"];
    persistedSession?: Pick<
      PersistedHarnessSession,
      | "driverSessionId"
      | "providerSessionId"
      | "providerIdentity"
      | "activeTurnId"
    >;
  }) => CodexAppServerTransport;
  /** Current server constraints; does not commit task status before the turn ends. */
  completionFeedback?: (result: import("../protocol/replay-contract.js").PrpStructuredRunResult) => Promise<string>;
  dynamicTools?: readonly Readonly<Record<string, unknown>>[];
  dynamicToolHandler?: (call: {
    tool: string;
    callId: string;
    threadId: string;
    turnId: string;
    arguments: unknown;
  }) => Promise<unknown>;
}

function transportDriverIdentity(input: NativeExecutionInput): {
  kind:
    | "cursor_cloud_api"
    | "codex_app_server"
    | "opencode_server"
    | "claude_managed_agents_api"
    | "aws_agentcore_harness_api"
    | "aws_agentcore_runtime_api"
    | "azure_foundry_agent_api"
    | "acpx_runtime";
  displayName: string;
  version: string;
  toolCatalog?: NativeToolCatalog;
} {
  switch (input.provider.kind) {
    case "cursor_cloud":
      return { kind: "cursor_cloud_api", displayName: "Cursor Cloud (experimental)", version: "cursor-cloud-v1" };
    case "codex":
      return {
        kind: "codex_app_server",
        displayName: "Codex app-server",
        version: "codex-v2",
      };
    case "opencode":
      return {
        kind: "opencode_server",
        toolCatalog: OPENCODE_TOOL_CATALOG,
        displayName: "OpenCode server",
        version: "1.18.34",
      };
    case "claude_managed":
      return {
        kind: "claude_managed_agents_api",
        toolCatalog: claudeManagedToolCatalog,
        displayName: "Claude Managed Agent",
        version: input.provider.managedProfile.betaVersion,
      };
    case "aws_agentcore":
      if ("awsAgentCoreRuntimeProfile" in input.provider) {
        return {
          kind: "aws_agentcore_runtime_api",
          displayName: "AWS AgentCore Runtime",
          version: input.provider.awsAgentCoreRuntimeProfile.qualifier ?? "v1",
        };
      }
      return {
        kind: "aws_agentcore_harness_api",
        toolCatalog: agentCoreToolCatalog,
        displayName: "AWS AgentCore Harness",
        version: input.provider.agentCoreProfile.qualificationRevision,
      };
    case "azure_foundry":
      return {
        kind: "azure_foundry_agent_api",
        displayName: "Microsoft Foundry Agent",
        version: input.provider.azureFoundryProfile.agentVersion ?? "v1",
      };
    case "acpx":
      return {
        kind: "acpx_runtime",
        toolCatalog: ACPX_CAPABILITY_PROFILES[input.provider.agent].toolCatalog,
        displayName: `${ACPX_CAPABILITY_PROFILES[input.provider.agent].displayName} via ACPX`,
        version: QUALIFIED_ACPX_VERSION,
      };
    default:
      throw new Error(
        "Native provider is not available through the local runnerd transport",
      );
  }
}

function supportsCollaborativePlanning(input: NativeExecutionInput): boolean {
  return ["codex", "opencode", "acpx"].includes(input.provider.kind);
}

function runnerTaskConstraints(input: NativeExecutionInput): string[] {
  const planMode = supportsCollaborativePlanning(input) &&
    "executionMode" in input &&
    input.executionMode === "plan";
  const claudeAcpx = input.provider.kind === "acpx" && input.provider.agent === "claude";
  return [
    ...(planMode
      ? [
          "Use native plan collaboration mode and do not modify workspace files.",
          "Treat the supplied Paperclip planning context as the canonical pinned base revision.",
          ...planProposalConstraints(input.provider.kind, claudeAcpx),
        ]
      : claudeAcpx && input.task.workMode === "standard"
        ? [
            // Agents may opt into a plan approval gate on Standard tasks too.
            "If the task asks for a plan first, or the change is risky enough that the user should agree on the approach, you may use EnterPlanMode and then ExitPlanMode with the complete plan. Paperclip saves it as the task's Plan document, asks the user to approve it and ends this turn; continue after approval.",
          ]
        : []),
    ...nativeTaskConstraints(input),
  ];
}

/** Task rules that a prepared envelope must carry in every turn, also when a run attaches to a warm session without building a backend. */
export function nativePreparedTaskConstraints(input: NativeExecutionInput): string[] | undefined {
  return input.schema === NATIVE_EXECUTION_INPUT_SCHEMA
    || input.schema === NATIVE_EXECUTION_INPUT_SCHEMA_V7
    || input.schema === NATIVE_EXECUTION_INPUT_SCHEMA_V9 || input.schema === NATIVE_EXECUTION_INPUT_SCHEMA_V10
    ? runnerTaskConstraints(input) : undefined;
}

function createTransportBackedNativeSessionBackend(
  input: NativeExecutionInput,
  options: CodexNativeSessionBackendOptions,
): NativeSessionBackend {
  if (
    (options.workingDirectoryAuthority === "remote_runner" ||
      options.workingDirectoryAuthority === "runner_prepared_launch") &&
    !options.transportFactory
  ) {
    throw new Error(
      "Remote runner workspace authority requires a runnerd transport",
    );
  }
  const driverIdentity = transportDriverIdentity(input);
  const isCodex = input.provider.kind === "codex";
  if (
    input.provider.kind === "codex" &&
    input.provider.approvalPolicy !== undefined &&
    input.provider.approvalPolicy !== "never"
  ) {
    throw new Error(
      "paperclip_runner_codex_permission_mode_unqualified: set codexPermissionMode to never before starting or recovering this native run",
    );
  }

  const constraints = runnerTaskConstraints(input);
  const preparedTaskConstraints = nativePreparedTaskConstraints(input);

  const baseInstructions = options.retainedSystemInstructions ?? nativeSystemInstructions(input);
  const transportFactory = options.transportFactory;
  const backend = new HarnessDriverBackend(
    new CodexAppServerDriver({
      ...(input.provider.model ? { model: input.provider.model } : {}),
      ...(input.provider.kind === "codex" && "webSearch" in input.provider && input.provider.webSearch === "disabled"
        ? { disableWebSearch: true } : {}),
      ...(input.provider.kind === "codex" && "reasoningEffort" in input.provider && input.provider.reasoningEffort
        ? { reasoningEffort: input.provider.reasoningEffort }
        : {}),
      // Runnerd owns provider permissions for non-Codex facades. Their
      // Codex-compatible surface must never open a second approval channel.
      approvalPolicy:
        input.provider.kind === "codex"
          ? (input.provider.approvalPolicy ?? "never")
          : "never",
      baseInstructions,
      instructionWorkingCopyRoot: "runtimeContext" in input ? input.runtimeContext.instructions.workingCopy?.rootPath : undefined,
      includeSkillInstructions: isCodex && "runtimeContext" in input,
      skillInputs: isCodex
        ? nativeTaskSkillInputs(
            input.task.description,
            "runtimeContext" in input ? input.runtimeContext : null,
          )
        : [],
      requestedCollaborationMode:
        supportsCollaborativePlanning(input) && "executionMode" in input
          ? input.executionMode
          : "default",
      taskEnvelope: createCodexTaskEnvelope({
        objective: input.completionContract.contract.objective,
        contractRevision: input.completionContract.contract.revision,
        criteria: input.completionContract.contract.criteria,
        constraints,
      }),
      conversationMode: preparedTaskConstraints ? "prepared" : "task",
      runnerInstanceId:
        options.runnerInstanceId ?? `paperclip-native-${input.binding.runId}`,
      onSpawn: options.onSpawn,
      transportFactory: transportFactory
        ? (context) => transportFactory({ ...context, baseInstructions })
        : undefined,
      dynamicTools: options.dynamicTools,
      dynamicToolHandler: options.dynamicToolHandler,
      completionFeedback: options.completionFeedback,
      environment: options.environment,
      observability: options.observability,
      workingDirectoryAuthority: options.workingDirectoryAuthority,
      driverIdentity,
      capabilities: isCodex
        ? {}
        : { steering: input.provider.kind === "opencode", goals: false, threadLineage: false,
            ...(input.provider.kind === "cursor_cloud" ? { runtimeRequestResolution: false } : {}),
            toolRefreshOnResume: input.provider.kind !== "acpx"
              || ACPX_CAPABILITY_PROFILES[input.provider.agent].toolRefreshOnResume === true },
      collaborationModes: supportsCollaborativePlanning(input)
        ? ["default", "plan"]
        : ["default"],
      requireProviderSessionIdentity: options.transportFactory !== undefined,
    }),
    preparedTaskConstraints,
    // Codex interruption uses a bounded 30-second transport command. Keep
    // listening for its terminal through that window before quarantining a wait.
    input.provider.kind === "cursor_cloud" ? CURSOR_CLOUD_TERMINAL_DRAIN_TIMEOUT_MS
      : isCodex ? 30_000 : undefined,
  );
  if (input.provider.kind === "cursor_cloud") {
    backend.descriptor = async () => {
      const descriptor = cursorCloudDriverDescriptor();
      return { kind: "runner", name: descriptor.kind, version: descriptor.version,
        capabilities: structuredClone(descriptor.capabilities),
        runtimeContextCapabilities: structuredClone(descriptor.runtimeContextCapabilities) };
    };
  }
  return backend;
}

/** Inspect the selected runnerd harness without starting a provider process. */
export function describeRunnerdNativeSessionBackend(
  input: NativeExecutionInput,
): Promise<NativeSessionBackendDescriptor> {
  if (input.schema === "paperclip.native-execution-input.v6" || input.schema === "paperclip.native-execution-input.v8") {
    // External bots use the shared Rust bridge and retain their provider identity.
    const descriptor = input.schema === "paperclip.native-execution-input.v8"
      ? describeRunnerdMuseDriver() : describeRunnerdExternalBotDriver(input.provider.kind);
    return Promise.resolve({
      kind: "runner",
      name: descriptor.kind,
      version: descriptor.version,
      capabilities: descriptor.capabilities,
      runtimeContextCapabilities: descriptor.runtimeContextCapabilities,
    });
  }
  return createTransportBackedNativeSessionBackend(input, {}).descriptor();
}

/**
 * Uses the Codex JSON-RPC facade strictly as the TypeScript transport shape.
 * Runnerd still selects and owns the real provider process from run.prepare.
 */
export function createRunnerdNativeSessionBackend(
  input: NativeExecutionInput,
  options: CodexNativeSessionBackendOptions,
): NativeSessionBackend {
  if (!options.transportFactory) {
    throw new Error("Runnerd native backend requires a transport factory");
  }
  return createTransportBackedNativeSessionBackend(input, options);
}

/**
 * Constructs the first production-native provider boundary. Other provider
 * contracts may already be persisted, but their runtime implementations are
 * deliberately shipped in separate provider slices.
 */
export function createCodexNativeSessionBackend(
  input: NativeExecutionInput,
  options: CodexNativeSessionBackendOptions = {},
): NativeSessionBackend {
  if (input.provider.kind !== "codex") {
    throw new Error("Codex native backend requires provider kind codex");
  }
  return createTransportBackedNativeSessionBackend(input, options);
}

/**
 * How a planning run hands its proposal to Paperclip. The harness's own
 * proposed-plan surface becomes the task's Plan document and approval gate, so
 * the proposal must land before the completion report.
 */
function planProposalConstraints(providerKind: string, claudeAcpx: boolean): string[] {
  if (claudeAcpx) {
    return [
      "Claude Code is in plan mode. When the plan is ready, call ExitPlanMode with the complete plan as your last action. Paperclip saves it as the task's Plan document, asks the user to approve it and ends this turn.",
      "Do not write the plan with document tools and do not call the semantic completion tool before ExitPlanMode.",
    ];
  }
  if (providerKind === "codex") {
    return [
      "Present the complete plan once, in a message, as a single <proposed_plan>...</proposed_plan> block. Paperclip saves that block as the task's Plan document and asks the user to approve it, so do not write the plan with document tools.",
      "Present the plan before calling the semantic completion tool, then keep the final response to a short note that the plan is waiting for approval.",
    ];
  }
  return [
    "Complete one structured provider plan item; Paperclip will synchronize it after completion.",
    "Keep the final response to a short synchronization summary instead of repeating the full plan.",
  ];
}
