import {
  azureFoundryRunnerAgentConfigSchema,
  buildMicrosoftFoundryPortalUrl,
} from "@paperclipai/shared";

export interface AzureFoundryRunnerProviderProfile {
  provider: "azure_foundry";
  backend: "azure_foundry_agent_api";
  connectionId: string;
  foundryAgentName: string;
  foundryAgentVersion?: string;
  foundryProtocol: "responses" | "a2a";
  enablePaperclipMcp: boolean;
  foundryPortalUrl?: string;
  companyContextInstructions?: string;
  maxEstimatedSessionCostUsd: number;
  model: null;
}

export interface AzureFoundryRunnerNativeProviderInput {
  provider: "azure_foundry";
  model: null;
  azureFoundryProfile: {
    profileId: string;
    connectionId: string;
    projectEndpoint: string;
    agentName: string;
    agentVersion?: string;
    protocol: "responses" | "a2a";
    foundryPortalUrl?: string;
    enablePaperclipMcp: boolean;
    companyContextInstructions?: string;
  };
  maxEstimatedSessionCostUsd: number;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAzureFoundryProviderProfile(
  config: Record<string, unknown>,
  onError: (code: string, message: string) => never,
): AzureFoundryRunnerProviderProfile {
  const unsupportedEnvironment = isPlainObject(config.env)
    ? Object.keys(config.env)
    : config.env !== undefined && config.env !== null
      ? ["env"]
      : [];
  if (unsupportedEnvironment.length > 0) {
    return onError(
      "paperclip_runner_azure_foundry_config_invalid",
      `Microsoft Foundry agents manage credentials through the saved Foundry connection instead of agent environment settings (${unsupportedEnvironment.join(", ")}).`,
    );
  }
  const unsupported = [
    "codexPermissionMode",
    "opencodePermissionMode",
    "acpxPermissionMode",
    "acpxSessionMode",
    "command",
    "extraArgs",
    "promptTemplate",
    "bootstrapPromptTemplate",
    "modelReasoningEffort",
    "reasoningEffort",
    "effort",
    "modelParams",
    "executionPlacement",
    "providerApiPlacement",
    "controllerPlacement",
    "apiOnly",
    "cwd",
    "workspaceRuntime",
    "workspaceStrategy",
  ].filter(
    (key) =>
      !(key === "codexPermissionMode" && config[key] === "never") &&
      config[key] !== undefined &&
      config[key] !== "" &&
      !(Array.isArray(config[key]) && config[key].length === 0),
  );
  if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") {
    unsupported.push("lifecycleMode");
  }
  if (config.homeMode === "preconfigured") {
    unsupported.push("homeMode");
  }
  if (unsupported.length > 0) {
    return onError(
      "paperclip_runner_azure_foundry_config_invalid",
      `Microsoft Foundry cannot honor these settings: ${unsupported.join(", ")}.`,
    );
  }
  const parsed = azureFoundryRunnerAgentConfigSchema.safeParse({
    provider: "azure_foundry",
    connectionId: config.connectionId,
    foundryAgentName: config.foundryAgentName,
    ...(optionalString(config.foundryAgentVersion)
      ? { foundryAgentVersion: optionalString(config.foundryAgentVersion) }
      : {}),
    ...(config.foundryProtocol !== undefined
      ? { foundryProtocol: config.foundryProtocol }
      : {}),
    ...(config.enablePaperclipMcp !== undefined
      ? { enablePaperclipMcp: config.enablePaperclipMcp }
      : {}),
    ...(optionalString(config.foundryPortalUrl)
      ? { foundryPortalUrl: optionalString(config.foundryPortalUrl) }
      : {}),
    ...(typeof config.companyContextInstructions === "string" &&
    config.companyContextInstructions.length > 0
      ? { companyContextInstructions: config.companyContextInstructions }
      : {}),
    ...(config.maxEstimatedSessionCostUsd !== undefined &&
    config.maxEstimatedSessionCostUsd !== null &&
    config.maxEstimatedSessionCostUsd !== ""
      ? { maxEstimatedSessionCostUsd: Number(config.maxEstimatedSessionCostUsd) }
      : {}),
  });
  if (!parsed.success) {
    return onError(
      "paperclip_runner_azure_foundry_config_invalid",
      parsed.error.issues[0]?.message ??
        "Microsoft Foundry agent configuration is invalid.",
    );
  }
  return {
    provider: "azure_foundry",
    backend: "azure_foundry_agent_api",
    connectionId: parsed.data.connectionId,
    foundryAgentName: parsed.data.foundryAgentName,
    foundryAgentVersion: parsed.data.foundryAgentVersion,
    foundryProtocol: parsed.data.foundryProtocol,
    enablePaperclipMcp:
      parsed.data.foundryProtocol === "responses"
        ? parsed.data.enablePaperclipMcp
        : false,
    foundryPortalUrl: parsed.data.foundryPortalUrl,
    companyContextInstructions: parsed.data.companyContextInstructions,
    maxEstimatedSessionCostUsd: parsed.data.maxEstimatedSessionCostUsd,
    model: null,
  };
}

export function buildAzureFoundryNativeProviderInput(
  profile: AzureFoundryRunnerProviderProfile,
  conn: { id: string; projectEndpoint: string } | null | undefined,
  onError: (code: string, message: string) => never,
): AzureFoundryRunnerNativeProviderInput {
  if (!conn || conn.id !== profile.connectionId) {
    return onError(
      "paperclip_runner_azure_foundry_connection_mismatch",
      "The Microsoft Foundry connection does not match this hired agent's configured connection.",
    );
  }
  return {
    provider: "azure_foundry",
    model: null,
    azureFoundryProfile: {
      profileId: `${conn.id}:${profile.foundryAgentName}`,
      connectionId: conn.id,
      projectEndpoint: conn.projectEndpoint,
      agentName: profile.foundryAgentName,
      ...(profile.foundryAgentVersion
        ? { agentVersion: profile.foundryAgentVersion }
        : {}),
      protocol: profile.foundryProtocol,
      foundryPortalUrl:
        profile.foundryPortalUrl ??
        buildMicrosoftFoundryPortalUrl({
          projectEndpoint: conn.projectEndpoint,
          agentName: profile.foundryAgentName,
        }),
      enablePaperclipMcp:
        profile.foundryProtocol === "responses"
          ? profile.enablePaperclipMcp
          : false,
      ...(profile.companyContextInstructions
        ? { companyContextInstructions: profile.companyContextInstructions }
        : {}),
    },
    maxEstimatedSessionCostUsd: profile.maxEstimatedSessionCostUsd,
  };
}
