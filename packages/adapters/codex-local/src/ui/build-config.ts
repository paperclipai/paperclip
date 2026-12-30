import {
  buildAdapterEnvConfig,
  isPaperclipRunnerProvider,
  normalizeLegacyRunnerProvider,
  resolvePaperclipRunnerModel,
  resolvePaperclipRunnerIdleTimeoutMs,
  resolvePaperclipRunnerPermissionMode,
  resolvePaperclipRunnerCursorMode,
  resolvePaperclipRunnerPiThinkingLevel,
  PAPERCLIP_RUNNER_ACPX_PROFILES,
  PAPERCLIP_RUNNER_DEFAULT_ACPX_GROK_MODEL,
  type CreateConfigValues,
} from "@paperclipai/adapter-utils";
import { DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX } from "../index.js";

function parseCommaArgs(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function buildCodexLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  if (v.instructionsFilePath) ac.instructionsFilePath = v.instructionsFilePath;
  if (v.model) ac.model = v.model;
  if (v.thinkingEffort) ac.modelReasoningEffort = v.thinkingEffort;
  if (v.codexEngine === "cli" || v.codexEngine === "acp") ac.engine = v.codexEngine;
  if (v.codexEngine === "acp") {
    if (v.codexAcpAgentCommand) ac.agentCommand = v.codexAcpAgentCommand;
    ac.mode = v.codexAcpMode ?? "persistent";
    ac.nonInteractivePermissions = v.codexAcpNonInteractivePermissions ?? "deny";
    if (v.codexAcpStateDir) ac.stateDir = v.codexAcpStateDir;
    ac.warmHandleIdleMs = v.codexAcpWarmHandleIdleMs ?? 0;
  }
  ac.timeoutSec = 0;
  ac.graceSec = 15;
  const env = buildAdapterEnvConfig(v.envBindings, v.envVars);
  if (Object.keys(env).length > 0) ac.env = env;
  ac.search = v.search;
  ac.fastMode = v.fastMode;
  ac.dangerouslyBypassApprovalsAndSandbox =
    typeof v.dangerouslyBypassSandbox === "boolean"
      ? v.dangerouslyBypassSandbox
      : DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX;
  if (v.workspaceStrategyType === "git_worktree") {
    ac.workspaceStrategy = {
      type: "git_worktree",
      ...(v.workspaceBaseRef ? { baseRef: v.workspaceBaseRef } : {}),
      ...(v.workspaceBranchTemplate ? { branchTemplate: v.workspaceBranchTemplate } : {}),
      ...(v.worktreeParentDir ? { worktreeParentDir: v.worktreeParentDir } : {}),
    };
  }
  const runtimeServices = parseJsonObject(v.runtimeServicesJson ?? "");
  if (runtimeServices && Array.isArray(runtimeServices.services)) {
    ac.workspaceRuntime = runtimeServices;
  }
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);
  return ac;
}

/** Build a provider profile accepted by the experimental Rust runner. */
export function buildPaperclipRunnerConfig(v: CreateConfigValues, context?: {
  candidateHarnesses?: readonly { agent: "antigravity"; model: string }[];
  allowIncompleteModel?: boolean;
}): Record<string, unknown> {
  const config = buildCodexLocalConfig(v);
  const schemaValues = normalizeLegacyRunnerProvider({ ...(v.adapterSchemaValues ?? {}) });
  const configuredEffort = typeof v.thinkingEffort === "string"
    ? v.thinkingEffort.trim()
    : schemaValues.modelReasoningEffort || schemaValues.reasoningEffort || schemaValues.effort;
  for (const unsupportedKey of [
    "engine",
    "agentCommand",
    "mode",
    "nonInteractivePermissions",
    "stateDir",
    "warmHandleIdleMs",
    "dangerouslyBypassApprovalsAndSandbox",
    "dangerouslyBypassSandbox",
    "modelReasoningEffort",
    "search",
    "fastMode",
    "command",
    "extraArgs",
  ]) {
    delete config[unsupportedKey];
    delete schemaValues[unsupportedKey];
  }
  const providerCandidate = schemaValues.provider;
  const provider = isPaperclipRunnerProvider(providerCandidate)
    ? providerCandidate
    : "codex";
  if (provider === "muse") {
    return { provider, lifecycleMode: "per_turn", allowUnmeteredProvider: schemaValues.allowUnmeteredProvider === true,
      ...(typeof schemaValues.museBindingId === "string" ? { museBindingId: schemaValues.museBindingId } : {}) };
  }
  if (provider === "claude_duet") {
    return { provider, lifecycleMode: "per_turn", allowUnmeteredProvider: schemaValues.allowUnmeteredProvider === true,
      ...(typeof schemaValues.externalBindingId === "string" ? { externalBindingId: schemaValues.externalBindingId } : {}) };
  }
  if (provider === "openai_dot") {
    return { provider, lifecycleMode: "per_turn", allowUnmeteredProvider: schemaValues.allowUnmeteredProvider === true, dotWorkspaceAccess: schemaValues.dotWorkspaceAccess === true, dotAttachmentAccess: schemaValues.dotAttachmentAccess === true,
      ...(typeof schemaValues.dotBindingId === "string" ? { dotBindingId: schemaValues.dotBindingId } : {}) };
  }
  if (provider === "cursor_cloud") {
    const model = typeof config.model === "string" && config.model.trim()
      ? config.model.trim() : typeof schemaValues.model === "string" ? schemaValues.model.trim() : "";
    if (!model && !context?.allowIncompleteModel) throw new Error("Cursor Cloud requires an explicit model before saving.");
    if (v.promptTemplate?.trim() || v.bootstrapPrompt?.trim()) throw new Error("Cursor Cloud with Paperclip Runner uses assigned instructions. Remove custom prompt templates before saving.");
    const cloudKeys = ["repoUrl", "repoRef", "prUrl", "cloudEnvType", "cloudEnvName", "runtimeEnvType", "runtimeEnvName", "repoStartingRef", "repoPullRequestUrl", "workOnCurrentBranch", "autoCreatePR", "skipReviewerRequest", "cursorCloudTimeoutMs"];
    return { provider, ...(model ? { model } : {}), lifecycleMode: "per_turn",
      ...(config.instructionsFilePath ? { instructionsFilePath: config.instructionsFilePath } : {}),
      ...(config.env ? { env: config.env } : {}),
      ...Object.fromEntries(cloudKeys.filter(key => schemaValues[key] !== undefined).map(key => [key, schemaValues[key]])),
    };
  }
  const selectedAcpxProfile = PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === schemaValues.acpxAgent);
  const candidate = context?.candidateHarnesses?.find(candidate => candidate.agent === schemaValues.acpxAgent);
  const selectedModel = typeof v.model === "string" && v.model ? v.model : schemaValues.model;
  if (provider === "acpx" && selectedAcpxProfile && !selectedAcpxProfile.qualified
    && !(candidate && candidate.model === selectedModel)) {
    throw new Error(`${selectedAcpxProfile.label} is not enabled for production`);
  }
  const acpxAgent = selectedAcpxProfile?.value ?? "claude";
  const cursorMode = resolvePaperclipRunnerCursorMode(provider, acpxAgent, schemaValues.acpxSessionMode);
  const piThinkingLevel = resolvePaperclipRunnerPiThinkingLevel(provider, acpxAgent, schemaValues.piThinkingLevel);

  const schemaModel = typeof schemaValues.model === "string"
    ? schemaValues.model.trim()
    : "";
  const configuredModel = typeof config.model === "string"
    ? config.model.trim()
    : "";
  if (provider === "acpx" && acpxAgent === "copilot" && !context?.allowIncompleteModel && (!configuredModel && !schemaModel || ["auto", "default"].includes((configuredModel || schemaModel).toLowerCase()))) {
    throw new Error("Select an available Copilot model before saving.");
  }
  if (provider === "acpx" && ["cursor", "pi", "kimi", "antigravity"].includes(acpxAgent) && !context?.allowIncompleteModel && !configuredModel && !schemaModel) {
    throw new Error(`${acpxAgent} requires an explicit provider model`);
  }
  const managedProfileId = typeof schemaValues.managedProfileId === "string"
    ? schemaValues.managedProfileId.trim()
    : "";
  const agentCoreProfileId = typeof schemaValues.agentCoreProfileId === "string"
    ? schemaValues.agentCoreProfileId.trim()
    : "";
  const maxSessionListCostUsd = Number(schemaValues.maxSessionListCostUsd ?? 1);
  const maxEstimatedSessionCostUsd = Number(
    schemaValues.maxEstimatedSessionCostUsd ?? 1,
  );
  const managedAgentsRetentionAcknowledged =
    schemaValues.managedAgentsRetentionAcknowledged === true;
  const agentCoreRetentionAcknowledged =
    schemaValues.agentCoreRetentionAcknowledged === true;
  const boundedLimit = (
    value: unknown,
    fallback: number,
    maximum: number,
    label: string,
  ) => {
    if (value === undefined || value === null || value === "") return fallback;
    if (
      typeof value !== "number"
      || !Number.isSafeInteger(value)
      || value <= 0
      || value > maximum
    ) {
      throw new Error(`${label} must be an integer between 1 and ${maximum}.`);
    }
    return value;
  };
  const maxIterations = boundedLimit(
    schemaValues.maxIterations,
    8,
    8,
    "AWS AgentCore maxIterations",
  );
  const maxOutputTokens = boundedLimit(
    schemaValues.maxOutputTokens,
    4_096,
    4_096,
    "AWS AgentCore maxOutputTokens",
  );
  const timeoutSeconds = boundedLimit(
    schemaValues.timeoutSeconds,
    300,
    300,
    "AWS AgentCore timeoutSeconds",
  );
  const lifecycleCandidate = v.paperclipRunnerLifecycleMode ?? schemaValues.lifecycleMode;
  // No choice stores no lifecycleMode; the server applies the product default.
  const lifecycleMode = lifecycleCandidate === "warm" || lifecycleCandidate === "per_turn" ? lifecycleCandidate : undefined;
  const configuredIdleTimeoutMs =
    v.paperclipRunnerIdleTimeoutMs ?? schemaValues.idleTimeoutMs;
  const idleTimeoutMs = resolvePaperclipRunnerIdleTimeoutMs(
    configuredIdleTimeoutMs,
  );
  const configuredCodexPermissionMode =
    v.adapterSchemaValues?.codexPermissionMode ?? v.codexPermissionMode;
  if (
    provider === "codex"
    && configuredCodexPermissionMode !== undefined
    && configuredCodexPermissionMode !== "never"
  ) {
    throw new Error(
      "Paperclip Runner currently supports Codex only with codexPermissionMode set to never. Select Full auto (never ask) before saving.",
    );
  }
  for (const normalizedKey of [
    "provider",
    "model",
    "acpxAgent",
    "codexPermissionMode",
    "opencodePermissionMode",
    "acpxPermissionMode",
    "acpxSessionMode",
    "piThinkingLevel",
    "managedProfileId",
    "managedAgentsRetentionAcknowledged",
    "maxSessionListCostUsd",
    "anthropicAgentId",
    "agentVersion",
    "anthropicEnvironmentId",
    "agentCoreProfileId",
    "agentCoreRetentionAcknowledged",
    "maxEstimatedSessionCostUsd",
    "maxIterations",
    "maxOutputTokens",
    "timeoutSeconds",
    "awsRegion",
    "awsAccountId",
    "harnessArn",
    "harnessId",
    "harnessVersion",
    "endpointArn",
    "endpointQualifier",
    "agentRuntimeArn",
    "memoryArn",
    "memoryId",
    "invocationRoleArn",
    "contextBucket",
    "contextPrefix",
    "contextKmsKeyArn",
    "qualificationRevision",
    "lifecycleMode",
    "idleTimeoutMs",
  ]) {
    delete schemaValues[normalizedKey];
  }
  if (provider === "codex" || (provider === "acpx" && acpxAgent === "claude")) {
    delete config.reasoningEffort;
    delete config.effort;
    delete schemaValues.reasoningEffort;
    delete schemaValues.effort;
  }
  return {
    ...config,
    ...schemaValues,
    provider,
    ...(provider === "codex"
      ? { model: resolvePaperclipRunnerModel("codex", config.model),
          ...(v.search === false ? { search: false } : {}),
          ...(configuredEffort ? { modelReasoningEffort: configuredEffort } : {}) }
      : {}),
    codexPermissionMode: "never",
    opencodePermissionMode: resolvePaperclipRunnerPermissionMode(
      "opencode",
      v.adapterSchemaValues?.opencodePermissionMode,
    ),
    acpxPermissionMode: resolvePaperclipRunnerPermissionMode(
      "acpx",
      v.adapterSchemaValues?.acpxPermissionMode,
    ),
    ...(provider === "opencode"
      ? {
          model: schemaModel
            || configuredModel
            || "openrouter/deepseek/deepseek-v4-flash-0731",
        }
      : {}),
    ...(provider === "acpx"
      ? {
          acpxAgent,
          ...(acpxAgent === "claude" && configuredEffort ? { modelReasoningEffort: configuredEffort } : {}),
          ...(cursorMode === undefined ? {} : { acpxSessionMode: cursorMode }),
          ...(piThinkingLevel === undefined ? {} : { piThinkingLevel }),
          ...(configuredModel || schemaModel
            ? { model: configuredModel || schemaModel }
            : acpxAgent === "grok"
              ? { model: PAPERCLIP_RUNNER_DEFAULT_ACPX_GROK_MODEL }
              : acpxAgent === "claude"
                ? { model: resolvePaperclipRunnerModel("acpx", undefined) }
                : {}),
        }
      : {}),
    ...(provider === "claude_managed"
      ? {
          ...(managedProfileId ? { managedProfileId } : {}),
          model: configuredModel || "claude-sonnet-5",
          maxSessionListCostUsd:
            Number.isFinite(maxSessionListCostUsd) && maxSessionListCostUsd > 0
              ? maxSessionListCostUsd
              : 1,
          managedAgentsRetentionAcknowledged:
            managedAgentsRetentionAcknowledged,
        }
      : {}),
    ...(provider === "aws_agentcore"
      ? {
          ...(agentCoreProfileId ? { agentCoreProfileId } : {}),
          model: configuredModel || "global.anthropic.claude-sonnet-4-6",
          maxEstimatedSessionCostUsd:
            Number.isFinite(maxEstimatedSessionCostUsd)
              && maxEstimatedSessionCostUsd > 0
              ? maxEstimatedSessionCostUsd
              : 1,
          agentCoreRetentionAcknowledged:
            agentCoreRetentionAcknowledged,
          maxIterations,
          maxOutputTokens,
          timeoutSeconds,
        }
      : {}),
    ...(lifecycleMode ? { lifecycleMode } : {}),
    ...(lifecycleMode === "warm" ? { idleTimeoutMs } : {}),
  };
}
