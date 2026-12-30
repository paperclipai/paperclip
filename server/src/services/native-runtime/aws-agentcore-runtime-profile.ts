import {
  awsAgentCoreRunnerAgentConfigSchema,
  buildAwsAgentCoreConsoleUrl,
} from "@paperclipai/shared";

export interface AwsAgentCoreRuntimeRunnerProviderProfile {
  provider: "aws_agentcore";
  backend: "aws_agentcore_runtime_api";
  connectionId: string;
  runtimeArn: string;
  agentCoreAgentName: string;
  agentCoreQualifier?: string;
  agentCoreProtocol: "invocations" | "a2a";
  enablePaperclipMcp: boolean;
  agentCoreConsoleUrl?: string;
  companyContextInstructions?: string;
  maxEstimatedSessionCostUsd: number;
  model: null;
}

export interface AwsAgentCoreRuntimeNativeProviderInput {
  provider: "aws_agentcore";
  model: null;
  awsAgentCoreRuntimeProfile: {
    profileId: string;
    connectionId: string;
    region: string;
    runtimeArn: string;
    agentName: string;
    qualifier?: string;
    protocol: "invocations" | "a2a";
    consoleUrl?: string;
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

export function parseAwsAgentCoreRuntimeProviderProfile(
  config: Record<string, unknown>,
  onError: (code: string, message: string) => never,
): AwsAgentCoreRuntimeRunnerProviderProfile {
  const unsupportedEnvironment = isPlainObject(config.env)
    ? Object.keys(config.env)
    : config.env !== undefined && config.env !== null
      ? ["env"]
      : [];
  if (unsupportedEnvironment.length > 0) {
    return onError(
      "paperclip_runner_aws_agentcore_config_invalid",
      `AWS AgentCore Runtime agents manage credentials through the saved AWS connection instead of agent environment settings (${unsupportedEnvironment.join(", ")}).`,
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
      "paperclip_runner_aws_agentcore_config_invalid",
      `AWS AgentCore Runtime cannot honor these settings: ${unsupported.join(", ")}.`,
    );
  }

  const parsed = awsAgentCoreRunnerAgentConfigSchema.safeParse({
    provider: "aws_agentcore",
    agentCoreMode: "runtime",
    connectionId: config.connectionId,
    runtimeArn: config.runtimeArn,
    agentCoreAgentName: config.agentCoreAgentName,
    ...(optionalString(config.agentCoreQualifier)
      ? { agentCoreQualifier: optionalString(config.agentCoreQualifier) }
      : {}),
    ...(config.agentCoreProtocol !== undefined
      ? { agentCoreProtocol: config.agentCoreProtocol }
      : {}),
    ...(config.enablePaperclipMcp !== undefined
      ? { enablePaperclipMcp: config.enablePaperclipMcp }
      : {}),
    ...(optionalString(config.agentCoreConsoleUrl)
      ? { agentCoreConsoleUrl: optionalString(config.agentCoreConsoleUrl) }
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
      "paperclip_runner_aws_agentcore_config_invalid",
      parsed.error.issues[0]?.message ??
        "AWS AgentCore Runtime agent configuration is invalid.",
    );
  }

  return {
    provider: "aws_agentcore",
    backend: "aws_agentcore_runtime_api",
    connectionId: parsed.data.connectionId,
    runtimeArn: parsed.data.runtimeArn,
    agentCoreAgentName: parsed.data.agentCoreAgentName,
    agentCoreQualifier: parsed.data.agentCoreQualifier,
    agentCoreProtocol: parsed.data.agentCoreProtocol,
    // Always-on scoped Paperclip MCP whenever the wire protocol supports it.
    enablePaperclipMcp: parsed.data.agentCoreProtocol === "invocations",
    agentCoreConsoleUrl: parsed.data.agentCoreConsoleUrl,
    companyContextInstructions: parsed.data.companyContextInstructions,
    maxEstimatedSessionCostUsd: parsed.data.maxEstimatedSessionCostUsd,
    model: null,
  };
}

export function buildAwsAgentCoreRuntimeNativeProviderInput(
  profile: AwsAgentCoreRuntimeRunnerProviderProfile,
  conn: { id: string; region: string } | null | undefined,
  onError: (code: string, message: string) => never,
): AwsAgentCoreRuntimeNativeProviderInput {
  if (!conn || conn.id !== profile.connectionId) {
    return onError(
      "paperclip_runner_aws_agentcore_connection_mismatch",
      "The AWS Bedrock & AgentCore connection does not match this hired agent's configured connection.",
    );
  }
  return {
    provider: "aws_agentcore",
    model: null,
    awsAgentCoreRuntimeProfile: {
      profileId: `${conn.id}:${profile.runtimeArn}`,
      connectionId: conn.id,
      region: conn.region,
      runtimeArn: profile.runtimeArn,
      agentName: profile.agentCoreAgentName,
      ...(profile.agentCoreQualifier
        ? { qualifier: profile.agentCoreQualifier }
        : {}),
      protocol: profile.agentCoreProtocol,
      consoleUrl:
        profile.agentCoreConsoleUrl ??
        buildAwsAgentCoreConsoleUrl({
          region: conn.region,
          runtimeArn: profile.runtimeArn,
        }),
      enablePaperclipMcp: profile.agentCoreProtocol === "invocations",
      ...(profile.companyContextInstructions
        ? { companyContextInstructions: profile.companyContextInstructions }
        : {}),
    },
    maxEstimatedSessionCostUsd: profile.maxEstimatedSessionCostUsd,
  };
}
