import { createHash } from "node:crypto";
import { parseNativeRuntimeContext, retargetNativeSystemInstructions } from "../contracts/runtime-context.js";
import { resolve, sep } from "node:path";
import { codexExecutableReadOnlyRoots } from "../drivers/codex/codex-security-config.js";
import { createIsolatedCodexAppServerArgs } from "../drivers/codex/codex-app-server-driver.js";
import { validatePreparedLaunchWorkingDirectory } from "../drivers/codex/codex-boundaries.js";
import { usesPreconfiguredHome } from "../drivers/preconfigured-home.js";
import { resolveQualifiedAcpxProfile } from "../drivers/acpx/qualified-profiles.js";
import { resolveAcpxProviderMode } from "../drivers/acpx/provider-mode.js";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import type { NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";
import type { CapabilityRunnerdCodexTransportOptions } from "./runnerd-codex-transport.js";
import { isExternalBotProvider, type ExternalBotProviderKind } from "../contracts/external-provider.js";
import type { PreparedLaunchPolicy } from "../control-plane/durable-prp-control-plane.js";

// Environment plugins may advertise managed GitHub commands only with the
// matching Runner source that preserves helper selectors through Claude ACPX.
export const RUNNER_GITHUB_LAUNCHER_VERSION = 1;

/** Core's provider inputs. Executable paths and filesystem layout are supplied separately. */
export interface RunnerProviderLaunchRequirements {
  schema: "paperclip.runner.launch-requirements.v1";
  identity: DurableRecoveryIdentity;
  provider: NonNullable<CapabilityRunnerdCodexTransportOptions["provider"]> | ExternalBotProviderKind | "muse";
  model: string | null;
  approvalPolicy: "never" | "on-request" | "untrusted";
  readOnly: boolean;
  preparedConversation: boolean;
  includeCollaborationModeInstructions: boolean;
  settings: Pick<CapabilityRunnerdCodexTransportOptions,
    "acpxAgent" | "acpxMode" | "acpxPermissionMode" | "acpxPermissionModePinned" |
    "piThinkingLevel" | "claudeEffort" | "grokEffort" | "grokDisableWebSearch" | "managedProfile" | "agentCoreProfile" | "awsAgentCoreRuntimeProfile" | "azureFoundryProfile" | "opencodePermissionMode" | "disableCodexWebSearch" | "disableCodexProjectInstructions">;
  instructions: string;
  runtimeContext: NativeRuntimeContextSnapshot | null;
}

/** A prepared descriptor belongs to one exact request and contains no launch secrets. */
export interface PreparedRunnerProviderLaunch {
  configurationId: string;
  requirementsDigest: string;
  provider: Record<string, unknown>;
}

export type RunnerLaunchPreparer = (
  requirements: RunnerProviderLaunchRequirements,
  recovery?: PreparedRunnerProviderLaunch,
) => Promise<PreparedRunnerProviderLaunch>;

export function runnerProviderLaunchRequirements(
  options: CapabilityRunnerdCodexTransportOptions,
  identity: DurableRecoveryIdentity,
  params: Record<string, unknown>,
  runtimeContext: NativeRuntimeContextSnapshot | null,
  instructions: string,
): RunnerProviderLaunchRequirements {
  const requirements: RunnerProviderLaunchRequirements = {
    schema: "paperclip.runner.launch-requirements.v1",
    identity, provider: options.provider ?? "codex",
    model: typeof params.model === "string" ? params.model : null,
    instructions, runtimeContext,
    settings: {
      acpxAgent: options.acpxAgent, acpxMode: options.acpxMode,
      acpxPermissionMode: options.acpxPermissionMode,
      acpxPermissionModePinned: options.acpxPermissionModePinned,
      piThinkingLevel: options.piThinkingLevel, claudeEffort: options.claudeEffort, grokEffort: options.grokEffort, grokDisableWebSearch: options.grokDisableWebSearch,
      managedProfile: options.managedProfile, agentCoreProfile: options.agentCoreProfile, awsAgentCoreRuntimeProfile: options.awsAgentCoreRuntimeProfile, azureFoundryProfile: options.azureFoundryProfile,
      opencodePermissionMode: options.opencodePermissionMode,
      ...(options.disableCodexWebSearch === true ? { disableCodexWebSearch: true } : {}),
      ...(options.disableCodexProjectInstructions === true ? { disableCodexProjectInstructions: true } : {}),
    },
    approvalPolicy: params.approvalPolicy === "on-request" || params.approvalPolicy === "untrusted"
      ? params.approvalPolicy : "never",
    readOnly: params.permissions === "paperclip-runner-workspace-read-only",
    preparedConversation: params.conversationMode === "prepared",
    includeCollaborationModeInstructions: (params.config as Record<string, unknown> | undefined)?.include_collaboration_mode_instructions !== false,
  };
  // PRP hashes strict JSON; absent settings must not remain undefined properties.
  return JSON.parse(JSON.stringify(requirements)) as RunnerProviderLaunchRequirements;
}

/** The requirements a launch's provider descriptor may omit, kept with its durable configuration binding. */
export function preparedLaunchPolicy(requirements: RunnerProviderLaunchRequirements): PreparedLaunchPolicy {
  return {
    approvalPolicy: requirements.approvalPolicy,
    readOnly: requirements.readOnly,
    preparedConversation: requirements.preparedConversation,
    includeCollaborationModeInstructions: requirements.includeCollaborationModeInstructions,
  };
}

/**
 * The thread parameters a controller rebuilds a launch's requirements from when it no longer has them: the policy kept
 * with the launch's configuration binding, or, for a binding saved before that, what the recorded provider descriptor
 * shows. Only Codex and OpenCode descriptors record the whole policy; ACPX records none of it.
 */
export function recoveredRunnerLaunchParams(
  provider: Record<string, unknown>,
  policy?: PreparedLaunchPolicy,
): Record<string, unknown> {
  const providerPolicy = provider.providerPolicy;
  const readOnly = policy ? policy.readOnly : provider.readOnly === true || provider.collaborationMode === "plan"
    || (typeof providerPolicy === "object" && providerPolicy !== null && (providerPolicy as Record<string, unknown>).readOnly === true);
  return {
    model: provider.model,
    approvalPolicy: policy ? policy.approvalPolicy : provider.approvalPolicy,
    permissions: readOnly ? "paperclip-runner-workspace-read-only" : "paperclip-runner-workspace-only",
    conversationMode: policy ? (policy.preparedConversation ? "prepared" : "task") : provider.conversationMode,
    config: { include_collaboration_mode_instructions: policy
      ? policy.includeCollaborationModeInstructions : provider.includeCollaborationModeInstructions !== false },
  };
}

/** Resolve assigned resource locations without changing their policy or content identities. */
export function bindRunnerLaunchResources(
  requirements: RunnerProviderLaunchRequirements,
  context: NativeRuntimeContextSnapshot,
): RunnerProviderLaunchRequirements {
  const source = requirements.runtimeContext;
  const target = parseNativeRuntimeContext(context);
  if (!source || target.aggregateDigest !== source.aggregateDigest
    || target.mcp.bindingId !== source.mcp.bindingId) {
    throw new Error("runner_launch_resource_assignment_changed");
  }
  return { ...requirements,
    instructions: retargetNativeSystemInstructions(requirements.instructions, source, target),
    runtimeContext: target,
  };
}

function canonicalDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : entry);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function runnerLaunchRequirementsDigest(requirements: RunnerProviderLaunchRequirements): string {
  return canonicalDigest(requirements);
}

/**
 * The launch requirements an environment reconciles when it prepares a Runner: the runner, lease and session identity,
 * provider, model and settings, the prompt and instruction text, and the runtime context's instruction and skill
 * bundles, working copy and connection instructions. It leaves out what names one run (the run, turn and item ids) and
 * the runtime context's MCP assignment and binding: MCP reaches the Runner through Core's tool authority on every run
 * attachment, never through files the environment publishes, and Core already continues a warm session across an
 * MCP-only change (`nativeRuntimeContextsMatch` with tool refresh). The context's `aggregateDigest` is left out with it,
 * since it hashes the MCP assignment and every other field it covers is in this digest directly.
 */
export function runnerLaunchPreparationDigest(requirements: RunnerProviderLaunchRequirements): string {
  const { runId: _runId, turnId: _turnId, itemId: _itemId, ...identity } = requirements.identity;
  let runtimeContext: Omit<NativeRuntimeContextSnapshot, "mcp" | "aggregateDigest"> | null = null;
  if (requirements.runtimeContext) {
    const { mcp: _mcp, aggregateDigest: _aggregateDigest, ...prepared } = requirements.runtimeContext;
    runtimeContext = prepared;
  }
  return canonicalDigest({ schema: "paperclip.runner.launch-preparation-digest.v1", requirements: { ...requirements, identity, runtimeContext } });
}

/**
 * The preparation digest plus everything it leaves out: the run, turn and item ids, and the MCP assignment and binding.
 * It is unique to one run's launch.
 */
export function runnerLaunchRunDigest(preparationDigest: string, requirements: {
  identity: Pick<DurableRecoveryIdentity, "runId" | "turnId" | "itemId">;
  runtimeContext: Pick<NativeRuntimeContextSnapshot, "mcp"> | null;
}): string {
  const { identity } = requirements;
  const mcp = requirements.runtimeContext?.mcp;
  return canonicalDigest({ schema: "paperclip.runner.launch-run-digest.v1", preparationDigest,
    runId: identity.runId, turnId: identity.turnId, itemId: identity.itemId,
    mcp: mcp ? { assignmentSetId: mcp.assignmentSetId, digest: mcp.digest, bindingId: mcp.bindingId } : null });
}

function runnerLaunchPolicy(requirements: RunnerProviderLaunchRequirements): Record<string, unknown> {
  return createRunnerProviderLaunch(requirements, {
    options: { codexArgs: [] }, root: "/", cwd: "/", codexHome: "/",
    providerNodeCommand: "", opencodeProxyPath: "", acpxSidecarPath: "", codexCommand: "",
  });
}

/** Compare effective provider policy, including the factory's defaults. */
export function runnerLaunchSettingsMatch(requirements: RunnerProviderLaunchRequirements, settings: RunnerProviderLaunchRequirements["settings"]): boolean {
  return JSON.stringify(runnerLaunchPolicy(requirements)) === JSON.stringify(runnerLaunchPolicy({ ...requirements, settings }));
}

/** The environment may resolve paths, but it cannot change Core's selected policy. */
export function validatePreparedRunnerLaunch(
  requirements: RunnerProviderLaunchRequirements,
  prepared: PreparedRunnerProviderLaunch,
): void {
  const reject = () => { throw new Error("runner_prepared_launch_requirements_mismatch"); };
  if (!prepared || typeof prepared.configurationId !== "string" || !prepared.configurationId.trim()
    || prepared.configurationId.length > 1024
    || prepared.requirementsDigest !== runnerLaunchRequirementsDigest(requirements)
    || !prepared.provider || typeof prepared.provider !== "object") reject();
  const descriptor = prepared.provider;
  if (isExternalBotProvider(requirements.provider) || requirements.provider === "muse") {
    if (descriptor.kind !== requirements.provider || descriptor.model !== null || Object.keys(descriptor).length !== 2
      || requirements.model !== null || requirements.runtimeContext !== null || requirements.instructions !== ""
      || requirements.approvalPolicy !== "never" || !requirements.readOnly || Object.keys(requirements.settings).length) reject();
    return;
  }
  if (!requirements.runtimeContext && descriptor.runtimeContext != null) reject();
  if (descriptor.kind !== requirements.provider) reject();
  if (
    requirements.provider !== "azure_foundry" &&
    !(requirements.provider === "aws_agentcore" && Boolean(requirements.settings.awsAgentCoreRuntimeProfile)) &&
    descriptor.model !== requirements.model
  ) reject();
  if (requirements.provider === "codex" && (descriptor.approvalPolicy !== requirements.approvalPolicy
    || Boolean(descriptor.readOnly) !== requirements.readOnly)) reject();
  if (requirements.provider === "codex" && (requirements.settings.disableCodexWebSearch === true
    || requirements.settings.disableCodexProjectInstructions === true)) {
    if (!Array.isArray(descriptor.args) || descriptor.args.some(arg => typeof arg !== "string")) reject();
    const args = descriptor.args as string[];
    const commandIndex = args.indexOf("app-server");
    const boundary = commandIndex < 0 ? args.length : commandIndex;
    const policy = [
      ...(requirements.settings.disableCodexProjectInstructions ? ["-c", "project_doc_max_bytes=0"] : []),
      ...(requirements.settings.disableCodexWebSearch ? ["-c", 'web_search="disabled"'] : []),
    ];
    if (args.some(arg => arg === "--" || (requirements.settings.disableCodexWebSearch
      && (arg === "--search" || arg.startsWith("--search=")))) || (commandIndex >= 0 && commandIndex !== args.length - 1)
      || JSON.stringify(args.slice(boundary - policy.length, boundary)) !== JSON.stringify(policy)) reject();
  }
  if (requirements.provider === "acpx") {
    const policy = descriptor.providerPolicy as Record<string, unknown> | undefined;
    if (descriptor.agent !== (requirements.settings.acpxAgent ?? "codex")
      || descriptor.grokDisableWebSearch !== requirements.settings.grokDisableWebSearch
      || descriptor.permissionMode !== resolveRunnerdAcpxPermissionMode(requirements.settings.acpxPermissionMode)
      || policy?.readOnly !== requirements.readOnly
      || descriptor.runId !== requirements.identity.runId
      || descriptor.normalizedSessionId !== requirements.identity.normalizedSessionId) reject();
  }
  const expected = runnerLaunchPolicy(requirements);
  const hostFields = new Set(["command", "args", "sidecarCommand", "sidecarArgs", "runtimeDirectory", "cwd",
    "preconfiguredHome", "externallySandboxed", "runtimeContext", "instructions"]);
  for (const [key, value] of Object.entries(expected)) {
    if (!hostFields.has(key) && JSON.stringify(value) !== JSON.stringify(descriptor[key])) reject();
  }
  if ("cwd" in expected) {
    try { validatePreparedLaunchWorkingDirectory(descriptor.cwd); }
    catch { throw new Error("runner_prepared_launch_working_directory_invalid"); }
  }
  let requiredInstructions = requirements.instructions;
  if (requirements.runtimeContext) {
    const context = parseNativeRuntimeContext(descriptor.runtimeContext);
    if (context.aggregateDigest !== requirements.runtimeContext.aggregateDigest
      || context.mcp.bindingId !== requirements.runtimeContext.mcp.bindingId) reject();
    requiredInstructions = retargetNativeSystemInstructions(requiredInstructions, requirements.runtimeContext, context);
  }
  if (requiredInstructions.trim()
    && (typeof descriptor.instructions !== "string" || !descriptor.instructions.includes(requiredInstructions.trim()))) reject();
}

/**
 * Retargets an already-validated prepared provider descriptor onto a follow-up
 * run in the same session lineage when the underlying launch policy/config is
 * unchanged, then re-validates fail-closed against the target requirements.
 */
export function retargetPreparedRunnerProviderLaunch(
  prepared: PreparedRunnerProviderLaunch,
  requirements: RunnerProviderLaunchRequirements,
): PreparedRunnerProviderLaunch {
  const provider = structuredClone(prepared.provider);
  if (requirements.provider === "acpx") {
    provider.runId = requirements.identity.runId;
  }
  if (
    requirements.runtimeContext !== null &&
    typeof provider.runtimeContext === "object" &&
    provider.runtimeContext !== null
  ) {
    provider.runtimeContext = {
      ...(provider.runtimeContext as Record<string, unknown>),
      mcp: structuredClone(requirements.runtimeContext.mcp),
      aggregateDigest: requirements.runtimeContext.aggregateDigest,
    };
  }
  const retargeted: PreparedRunnerProviderLaunch = {
    configurationId: prepared.configurationId,
    requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider,
  };
  validatePreparedRunnerLaunch(requirements, retargeted);
  return retargeted;
}

/**
 * The directory that the environment resolved for the provider. Core records
 * it for session metadata and recovery; runnerd checks it on its filesystem.
 * Providers without a filesystem working directory return null.
 */
export function preparedRunnerLaunchWorkingDirectory(
  prepared: Pick<PreparedRunnerProviderLaunch, "provider">,
): string | null {
  return prepared.provider.cwd === undefined
    ? null : validatePreparedLaunchWorkingDirectory(prepared.provider.cwd);
}

/** Locations and provider settings resolved by the built-in execution environment. */
export interface RunnerProviderLaunchEnvironment {
  options: Pick<CapabilityRunnerdCodexTransportOptions,
    "acpxRuntimeDirectory" | "harnessStateDirectory" | "homeMode" | "environment" | "codexArgs" |
    "runnerFilesystemRoot" | "disableCodexProjectInstructions" | "externallySandboxed">;
  root: string;
  cwd: string;
  codexHome: string;
  providerNodeCommand: string;
  codexCommand?: string;
  opencodeProxyPath: string;
  acpxSidecarPath: string;
  cursorCloudProxyPath?: string;
}

export function createRunnerProviderLaunch(
  requirements: RunnerProviderLaunchRequirements,
  input: RunnerProviderLaunchEnvironment,
): Record<string, unknown> {
  const { identity, instructions: baseInstructions, runtimeContext, settings, provider } = requirements;
  if (isExternalBotProvider(provider) || provider === "muse") return { kind: provider, model: null };
  if (provider === "cursor_cloud") {
    if (input.options.runnerFilesystemRoot || !requirements.model || requirements.readOnly) {
      throw new Error("cursor_cloud_local_controller_required: experimental Cursor Cloud supports standard tasks with a local controller");
    }
    if (!input.cursorCloudProxyPath) throw new Error("cursor_cloud_proxy_missing");
    return { kind: "cursor_cloud", provider: "cursor_cloud", driver: "cursor_cloud_api", providerVersion: "cursor-cloud-v1",
      command: input.providerNodeCommand, args: [input.cursorCloudProxyPath], cwd: input.cwd,
      model: requirements.model, instructions: baseInstructions, approvalPolicy: "never",
      conversationMode: requirements.preparedConversation ? "prepared" : "task" };
  }
  const acpxAgent = provider === "acpx" ? settings.acpxAgent ?? "codex" : null;
  const requestedModel = requirements.model ?? "";
  const includeCodexCollaborationInstructions = provider === "codex" &&
    requirements.includeCollaborationModeInstructions;
  const { codexHome, providerNodeCommand, codexCommand: effectiveCodexCommand,
    opencodeProxyPath, acpxSidecarPath } = input;
  const acpxProfile =
    provider === "acpx"
      ? resolveQualifiedAcpxProfile(acpxAgent!, requestedModel)
      : null;
  const managedProfile = settings.managedProfile;
  const agentCoreProfile = settings.agentCoreProfile;
  const awsAgentCoreRuntimeProfile = settings.awsAgentCoreRuntimeProfile;
  const azureFoundryProfile = settings.azureFoundryProfile;
  if (provider === "claude_managed") {
    if (!managedProfile) {
      throw new Error(
        "Claude Managed runner transport requires a qualified managed profile",
      );
    }
    if (requestedModel !== managedProfile.model) {
      throw new Error(
        "Claude Managed requested model does not match its qualified profile",
      );
    }
  }
  if (provider === "aws_agentcore") {
    if (!awsAgentCoreRuntimeProfile) {
      if (!agentCoreProfile) {
        throw new Error(
          "AWS AgentCore runner transport requires a qualified AgentCore profile",
        );
      }
      if (requestedModel !== agentCoreProfile.model) {
        throw new Error(
          "AWS AgentCore requested model does not match its qualified profile",
        );
      }
    }
  }
  if (provider === "azure_foundry") {
    if (!azureFoundryProfile) {
      throw new Error(
        "Azure Foundry runner transport requires an Azure Foundry agent profile",
      );
    }
  }
  const selectedAcpxMode = provider === "acpx"
    ? resolveAcpxProviderMode(acpxProfile!.agent, settings.acpxMode) : undefined;
  return provider === "acpx"
          ? {
              kind: "acpx",
              provider: "acpx",
              driver: "acpx_runtime",
              providerVersion: acpxProfile!.acpxVersion,
              agent: acpxProfile!.agent,
              model: requestedModel,
              acpxVersion: acpxProfile!.acpxVersion,
              agentServerPackage: acpxProfile!.agentServerPackage,
              agentServerVersion: acpxProfile!.agentServerVersion,
              agentRuntimePackage: acpxProfile!.agentRuntimePackage,
              agentRuntimeVersion: acpxProfile!.agentRuntimeVersion,
              commandDigest: acpxProfile!.commandDigest,
              sidecarCommand: providerNodeCommand,
              sidecarArgs: [acpxSidecarPath],
              runtimeDirectory:
                input.options.acpxRuntimeDirectory ??
                resolve(input.root, "acpx"),
              ...(input.options.harnessStateDirectory === undefined
                ? {}
                : { harnessStateDirectory: input.options.harnessStateDirectory }),
              normalizedSessionId: identity.normalizedSessionId,
              runId: identity.runId,
              cwd: input.cwd,
              instructions: baseInstructions,
              providerPolicy: { readOnly: requirements.readOnly },
              ...(selectedAcpxMode === undefined ? {} : { mode: selectedAcpxMode }),
              ...(acpxProfile!.agent === "pi" ? { piThinkingLevel: settings.piThinkingLevel } : {}),
              ...(acpxProfile!.agent === "claude" && settings.claudeEffort ? { claudeEffort: settings.claudeEffort } : {}),
              ...(acpxProfile!.agent === "grok" && settings.grokEffort ? { grokEffort: settings.grokEffort } : {}),
              ...(acpxProfile!.agent === "grok" && settings.grokDisableWebSearch !== undefined ? { grokDisableWebSearch: settings.grokDisableWebSearch } : {}),
              permissionMode: resolveRunnerdAcpxPermissionMode(
                settings.acpxPermissionMode,
              ),
              permissionModePinned:
                settings.acpxPermissionModePinned ?? true,
              runtimeContext,
            }
          : provider === "claude_managed"
            ? {
                kind: "claude_managed",
                model: managedProfile!.model,
                profileId: managedProfile!.profileId,
                anthropicAgentId: managedProfile!.anthropicAgentId,
                agentVersion: managedProfile!.agentVersion,
                environmentId: managedProfile!.environmentId,
                betaVersion: managedProfile!.betaVersion,
                maxSessionListCostUsd: managedProfile!.maxSessionListCostUsd,
                instructions: baseInstructions,
                runtimeContext,
              }
            : provider === "aws_agentcore" && awsAgentCoreRuntimeProfile
              ? {
                  kind: "aws_agentcore",
                  profileId: awsAgentCoreRuntimeProfile.profileId,
                  connectionId: awsAgentCoreRuntimeProfile.connectionId,
                  region: awsAgentCoreRuntimeProfile.region,
                  runtimeArn: awsAgentCoreRuntimeProfile.runtimeArn,
                  agentName: awsAgentCoreRuntimeProfile.agentName,
                  ...(awsAgentCoreRuntimeProfile.qualifier ? { qualifier: awsAgentCoreRuntimeProfile.qualifier } : {}),
                  protocol: awsAgentCoreRuntimeProfile.protocol,
                  ...(awsAgentCoreRuntimeProfile.consoleUrl ? { consoleUrl: awsAgentCoreRuntimeProfile.consoleUrl } : {}),
                  enablePaperclipMcp: awsAgentCoreRuntimeProfile.enablePaperclipMcp,
                  maxEstimatedSessionCostUsd: awsAgentCoreRuntimeProfile.maxEstimatedSessionCostUsd,
                  companyContextInstructions: awsAgentCoreRuntimeProfile.companyContextInstructions ?? "",
                  instructions: baseInstructions,
                  runtimeContext,
                }
            : provider === "aws_agentcore"
              ? {
                  kind: "aws_agentcore",
                  model: agentCoreProfile!.model,
                  profileId: agentCoreProfile!.profileId,
                  region: agentCoreProfile!.region,
                  accountId: agentCoreProfile!.accountId,
                  harnessArn: agentCoreProfile!.harnessArn,
                  harnessVersion: agentCoreProfile!.harnessVersion,
                  endpointArn: agentCoreProfile!.endpointArn,
                  endpointQualifier: agentCoreProfile!.endpointQualifier,
                  agentRuntimeArn: agentCoreProfile!.agentRuntimeArn,
                  memoryArn: agentCoreProfile!.memoryArn,
                  memoryId: agentCoreProfile!.memoryId,
                  invocationRoleArn: agentCoreProfile!.invocationRoleArn,
                  contextBucket: agentCoreProfile!.contextBucket,
                  contextPrefix: agentCoreProfile!.contextPrefix,
                  contextKmsKeyArn: agentCoreProfile!.contextKmsKeyArn,
                  qualificationRevision:
                    agentCoreProfile!.qualificationRevision,
                  eventExpiryDays: agentCoreProfile!.eventExpiryDays,
                  maxEstimatedSessionCostUsd:
                    agentCoreProfile!.maxEstimatedSessionCostUsd,
                  maxIterations: agentCoreProfile!.maxIterations,
                  maxOutputTokens: agentCoreProfile!.maxOutputTokens,
                  timeoutSeconds: agentCoreProfile!.timeoutSeconds,
                  instructions: baseInstructions,
                  runtimeContext,
                }
              : provider === "azure_foundry"
                ? {
                    kind: "azure_foundry",
                    profileId: azureFoundryProfile!.profileId,
                    connectionId: azureFoundryProfile!.connectionId,
                    projectEndpoint: azureFoundryProfile!.projectEndpoint,
                    agentName: azureFoundryProfile!.agentName,
                    ...(azureFoundryProfile!.agentVersion ? { agentVersion: azureFoundryProfile!.agentVersion } : {}),
                    protocol: azureFoundryProfile!.protocol,
                    ...(azureFoundryProfile!.foundryPortalUrl ? { foundryPortalUrl: azureFoundryProfile!.foundryPortalUrl } : {}),
                    enablePaperclipMcp: azureFoundryProfile!.enablePaperclipMcp,
                    maxEstimatedSessionCostUsd: azureFoundryProfile!.maxEstimatedSessionCostUsd,
                    companyContextInstructions: azureFoundryProfile!.companyContextInstructions ?? "",
                    instructions: baseInstructions,
                    runtimeContext,
                  }
              : {
                  kind: provider,
                  provider,
                  ...(input.options.homeMode === "preconfigured" ? { preconfiguredHome: { HOME: input.options.environment!.HOME, CODEX_HOME: codexHome } } : {}),
                  driver:
                    provider === "opencode"
                      ? "opencode_server"
                      : "codex_app_server",
                  providerVersion:
                    provider === "opencode" ? "1.18.34" : "codex-app-server-v1",
                  command:
                    provider === "opencode"
                      ? providerNodeCommand
                      : effectiveCodexCommand!,
                  args:
                    provider === "opencode"
                      ? [opencodeProxyPath]
                      : createRunnerdCodexAppServerArgs({
                          args: input.options.codexArgs,
                          disableWebSearch: settings.disableCodexWebSearch,
                          environment: input.options.environment,
                          codexHome,
                          workingDirectory: input.cwd,
                          runtimeStateRoot: input.options.runnerFilesystemRoot ?? input.root,
                          codexCommand: effectiveCodexCommand,
                          instructionWorkingCopyRoot: runtimeContext?.instructions.workingCopy?.rootPath,
                          disableProjectInstructions: settings.disableCodexProjectInstructions ?? input.options.disableCodexProjectInstructions,
                          readOnlyRoots: [
                            ...trustedRuntimeReadOnlyRoots(
                              input.options.environment,
                            ),
                            ...codexRuntimeContextReadOnlyRoots(
                              codexHome,
                              runtimeContext,
                              input.options.runnerFilesystemRoot,
                            ),
                          ],
                        }),
                  cwd: input.cwd,
                  model: requirements.model,
                  approvalPolicy:
                    requirements.approvalPolicy,
                  externallySandboxed:
                    provider === "codex" &&
                    input.options.externallySandboxed === true,
                  ...(provider === "codex" && requirements.readOnly ? { readOnly: true } : {}),
                  instructions:
                    provider === "codex"
                      ? withCodexCollaborationRuntimeInstructions(
                          baseInstructions,
                          includeCodexCollaborationInstructions,
                        )
                      : baseInstructions,
                  collaborationMode:
                    requirements.readOnly
                      ? "plan"
                      : "default",
                  ...(requirements.preparedConversation
                    ? { conversationMode: "prepared" }
                    : {}),
                  includeCollaborationModeInstructions:
                    includeCodexCollaborationInstructions,
                  ...(provider === "codex"
                    ? { includeSkillInstructions: runtimeContext !== null }
                    : {}),
                  runtimeContext,
                };
}

const CODEX_COLLABORATION_RUNTIME_INSTRUCTIONS = `## Codex-style collaboration

- Before the first tool call in a turn, send a brief commentary update describing the immediate work you are starting.
- During tool-driven work, send concise commentary updates at meaningful transitions so the user can follow progress without opening raw logs.
- Reserve \`report_progress\` for meaningful durable milestones on longer work. Do not call it merely to create a completion comment on a short run; Paperclip materializes the final assistant response as the durable completion comment.
- Invoke the semantic completion tool exactly once before the final assistant response. After it succeeds, send one self-contained final response with the outcome and verification, then do not call another tool. The completion tool records task disposition; Paperclip keeps receiving your answer until the provider turn ends.`;

export function withCodexCollaborationRuntimeInstructions(
  instructions: string,
  enabled = true,
): string {
  if (!enabled) return instructions;
  const base = instructions.trimEnd();
  return `${base}\n\n${CODEX_COLLABORATION_RUNTIME_INSTRUCTIONS}`;
}

export function resolveRunnerdAcpxPermissionMode(
  configured: CapabilityRunnerdCodexTransportOptions["acpxPermissionMode"],
): NonNullable<CapabilityRunnerdCodexTransportOptions["acpxPermissionMode"]> {
  return configured ?? "approve-all";
}

export function codexRuntimeContextReadOnlyRoots(
  codexHome: string,
  runtimeContext: NativeRuntimeContextSnapshot | null,
  runnerFilesystemRoot?: string,
): string[] {
  if (!runtimeContext) return [];
  const sessionSkillsRoot = runnerFilesystemRoot
    ? resolve(runnerFilesystemRoot, "context", "skills")
    : null;
  const sessionSkillsPrefix = sessionSkillsRoot ? `${sessionSkillsRoot}${sep}` : null;
  const roots = new Set<string>([
    resolve(codexHome, "skills"),
    runtimeContext.instructions.bundle.rootPath,
  ]);
  for (const skill of runtimeContext.skills) {
    const skillRoot = resolve(skill.bundle.rootPath);
    if (
      sessionSkillsRoot &&
      sessionSkillsPrefix &&
      (skillRoot === sessionSkillsRoot || skillRoot.startsWith(sessionSkillsPrefix))
    ) {
      roots.add(sessionSkillsRoot);
    } else {
      roots.add(skill.bundle.rootPath);
    }
  }
  return [...roots];
}

export function trustedRuntimeReadOnlyRoots(
  environment: NodeJS.ProcessEnv | undefined,
): string[] {
  const path = environment?.PATH ?? "";
  const roots = new Set<string>();
  for (const entry of path.split(process.platform === "win32" ? ";" : ":")) {
    if (entry === "/opt/homebrew" || entry.startsWith("/opt/homebrew/")) {
      roots.add("/opt/homebrew");
    } else if (entry === "/usr/local" || entry.startsWith("/usr/local/")) {
      roots.add("/usr/local");
    } else if (entry === "/opt/local" || entry.startsWith("/opt/local/")) {
      roots.add("/opt/local");
    } else if (entry === "/nix/store" || entry.startsWith("/nix/store/")) {
      roots.add("/nix/store");
    }
  }
  return [...roots];
}

export function createRunnerdCodexAppServerArgs(input: {
  environment: NodeJS.ProcessEnv | undefined;
  codexHome: string;
  codexCommand?: string;
  workingDirectory?: string;
  runtimeStateRoot?: string;
  readOnlyRoots?: string[];
  instructionWorkingCopyRoot?: string;
  disableProjectInstructions?: boolean;
  disableWebSearch?: boolean;
  args?: string[];
}): string[] {
  // The filesystem policy denies HOME and CODEX_HOME to keep credentials and
  // runner state outside provider reach. Always bind those names to the actual
  // isolated runner home; a stale controller environment must never cause the
  // execution workspace itself to become an explicit deny root.
  const args = input.args ? [...input.args] : [
    ...createIsolatedCodexAppServerArgs(
      {
        ...input.environment,
        HOME: usesPreconfiguredHome(input.environment) ? input.environment?.HOME : input.codexHome,
        CODEX_HOME: input.codexHome,
      },
      [...(input.readOnlyRoots ?? []), ...codexExecutableReadOnlyRoots(input.environment ?? {}, input.codexCommand)],
      input.instructionWorkingCopyRoot,
      usesPreconfiguredHome(input.environment) && input.runtimeStateRoot ? [input.runtimeStateRoot] : [],
    ),
  ];
  if (!input.args && usesPreconfiguredHome(input.environment) && input.workingDirectory) {
    args.unshift("-c", `projects={${JSON.stringify(input.workingDirectory)}={trust_level="trusted"}}`);
  }
  if (input.disableWebSearch || input.disableProjectInstructions) {
    // Apply Core's restriction after host overrides. Keep the override before
    // the Codex subcommand and after any earlier provider-home configuration.
    const commandIndex = args.indexOf("app-server");
    // Restricted launches use the owned app-server argument shape. Refuse
    // trailing subcommand flags and option terminators rather than guessing
    // whether another CLI spelling could override or neutralize this policy.
    if (args.some(arg => arg === "--" || (input.disableWebSearch && (arg === "--search" || arg.startsWith("--search=")))) || (commandIndex >= 0 && commandIndex !== args.length - 1)) {
      throw new Error(input.disableWebSearch ? "runner_codex_web_search_policy_override" : "runner_codex_project_instructions_policy_override");
    }
    args.splice(commandIndex < 0 ? args.length : commandIndex, 0,
      ...(input.disableProjectInstructions ? ["-c", "project_doc_max_bytes=0"] : []),
      ...(input.disableWebSearch ? ["-c", 'web_search="disabled"'] : []));
  }
  return args;
}
