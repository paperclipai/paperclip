/** Redacted presentation contracts shared with the production API. */
import { isAiConnectionCompatible, type AiConnectionMetadata, type AiProvider, type AiAuthMethod, type AiManagedConnectionSummary, type AiConnectionBinding } from "@paperclipai/shared";
export type { AiProvider, AiAuthMethod, AiConnectionBinding } from "@paperclipai/shared";
export type AiConnectionStatus = AiManagedConnectionSummary["status"];

export const AI_PROVIDERS: Record<
  AiProvider,
  { name: string; subscriptionName?: string; logo?: string }
> = {
  github: { name: "GitHub Copilot", logo: "/brands/apps/github-copilot.svg" },
  google: { name: "Antigravity", subscriptionName: "Antigravity account", logo: "/brands/apps/antigravity.svg" },
  anthropic: {
    name: "Claude",
    subscriptionName: "Claude subscription",
    logo: "/brands/claude-color.svg",
  },
  openai: {
    name: "OpenAI",
    subscriptionName: "ChatGPT subscription",
    logo: "/brands/codex-color.svg",
  },
  openrouter: { name: "OpenRouter", logo: "/brands/apps/openrouter.svg" },
  xai: {
    name: "Grok",
    subscriptionName: "Grok subscription",
    logo: "/brands/adapters/grok.svg",
  },
};

export function aiConnectionProviderName(
  connection: Pick<AiConnectionMetadata, "provider" | "routing">,
): string {
  if (connection.routing?.kind === "youcom-inference") return "You.com Inference Router";
  if (connection.routing?.kind === "boundless") return "Boundless";
  if (connection.routing?.kind === "bedrock") return "Amazon Bedrock";
  if (connection.routing?.kind === "microsoft-foundry") return "Microsoft Foundry";
  if (connection.routing?.kind === "aws-agentcore") return "AWS Bedrock & AgentCore";
  return AI_PROVIDERS[connection.provider].name;
}

export type AiConnectionSummary = Omit<AiManagedConnectionSummary, "isDefault"> & { isDefault?: boolean };

/** Before model selection, test harness support without excluding multi-provider accounts. */
export function isAiConnectionCompatibleForSelection(
  connection: AiConnectionMetadata | AiConnectionBinding,
  adapterType: string,
  model?: string,
) {
  return isAiConnectionCompatible(connection, adapterType, model || `${connection.provider}/`);
}

export interface AiConnectionRequirement {
  companyId: string;
  provider: AiProvider;
  method?: AiAuthMethod;
}

export const AI_CONNECTION_STATUS: Record<AiConnectionStatus, string> = {
  connected: "Connected",
  needs_attention: "Needs attention",
  expired: "Expired",
  revoked: "Revoked",
};

export function defaultAiConnectionName(ownerName: string | undefined, provider: AiProvider, method: AiAuthMethod) {
  const owner = ownerName?.trim();
  const prefix = owner && owner !== "You" ? `${owner}'s` : "My";
  const providerName = method === "subscription"
    ? AI_PROVIDERS[provider].subscriptionName ?? AI_PROVIDERS[provider].name
    : `${AI_PROVIDERS[provider].name} API`;
  return `${prefix} ${providerName} account`;
}

export function aiMethodLabel(provider: AiProvider, method: AiAuthMethod) {
  return method === "subscription"
    ? (AI_PROVIDERS[provider].subscriptionName ?? "Subscription unavailable")
    : provider === "github" ? "Personal access token" : "API key";
}

export function aiConnectionDisplayLabel(connection: AiConnectionSummary) {
  const title = connection.method === "subscription"
    ? `${aiConnectionProviderName(connection)} subscription`
    : connection.name;
  const whose = connection.accountLabel
    || (connection.method === "subscription" ? connection.name.trim() : "")
    || (connection.ownership === "shared" ? "Company shared" : connection.ownerName);
  return [title, whose].filter(Boolean).join(" · ");
}

export function matchesAiRequirement(
  connection: AiConnectionSummary,
  requirement: AiConnectionRequirement,
) {
  return (
    connection.companyId === requirement.companyId &&
    connection.provider === requirement.provider &&
    (requirement.method === undefined || connection.method === requirement.method)
  );
}

export function personalAiDefault(
  connections: AiConnectionSummary[],
  requirement: AiConnectionRequirement,
  userId: string,
) {
  // Never choose another account because the declared default is unhealthy.
  return connections.find(
    (connection) =>
      matchesAiRequirement(connection, { ...requirement, method: undefined }) &&
      connection.ownership === "personal" &&
      connection.ownerUserId === userId &&
      connection.isDefault,
  );
}

export function aiConnectionProblem(connection?: AiConnectionSummary) {
  if (!connection)
    return "No connection selected. Connect an account to continue.";
  return (
    connection.unavailableReason ??
    (connection.status === "connected"
      ? null
      : `${AI_CONNECTION_STATUS[connection.status]}. Reconnect this account to continue.`)
  );
}

export function bindingProblem(
  binding: AiConnectionBinding,
  requirement: AiConnectionRequirement,
  connections: AiConnectionSummary[],
  userId: string,
  _agentId: string,
) {
  if (
    binding.provider !== requirement.provider ||
    (binding.mode !== "responsible_user" && requirement.method !== undefined && binding.method !== requirement.method)
  )
    return "Choose a connection compatible with this provider and sign-in method.";
  if (binding.mode === "responsible_user")
    return aiConnectionProblem(
      personalAiDefault(connections, requirement, userId),
    );
  const connection = connections.find(
    (item) =>
      item.id === binding.connectionId &&
      item.grantId === binding.grantId &&
      item.method === binding.method &&
      matchesAiRequirement(item, requirement),
  );
  if (!connection)
    return "This connection is no longer available for this agent. Choose another connection.";
  if (binding.mode === "shared" && connection.ownership !== "shared")
    return "Choose a company-shared connection.";
  if (
    binding.mode === "delegated" &&
    (connection.ownership !== "personal" ||
      connection.ownerUserId !== userId)
  )
    return "This credential is not shared with you. Choose a connection you can use.";
  return aiConnectionProblem(connection);
}

export function aiConnectionRestrictedAudienceWarning(
  binding: AiConnectionBinding | undefined,
  connection: AiConnectionSummary | undefined,
): string | null {
  if (!binding || binding.mode === "responsible_user") return null;
  if (binding.mode === "delegated") {
    const owner = connection?.ownerName && connection.ownerName !== "You"
      ? connection.ownerName
      : "you";
    return `Only ${owner} can use this connection — other teammates running this agent will need their own default or access. Use Responsible user’s default for shared agents.`;
  }
  const restricted = connection?.restrictedAudience;
  if (!restricted) return null;
  const parts: string[] = [];
  if (restricted.userCount > 0) {
    parts.push(`${restricted.userCount} ${restricted.userCount === 1 ? "person" : "people"}`);
  }
  if (restricted.teamCount > 0) {
    parts.push(`${restricted.teamCount} ${restricted.teamCount === 1 ? "team" : "teams"}`);
  }
  if (parts.length === 0) return null;
  return `Only ${parts.join(" and ")} can use this connection — other teammates running this agent will need their own default or access. Use Responsible user’s default for shared agents.`;
}
