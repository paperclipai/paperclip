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
  const personal = connection.ownership === "personal";
  return [
    connection.name,
    aiMethodLabel(connection.provider, connection.method),
    personal ? "Personal" : "Company shared",
    connection.accountLabel || connection.ownerName,
  ].filter(Boolean).join(" · ");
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

const SIGN_IN_NOTICE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A provider can end a subscription sign-in on a fixed date that renewals do
 * not move. Tell the owner a week ahead; Reconnect starts a new sign-in.
 */
export function aiSignInNotice(connection: Pick<AiConnectionSummary, "signInEndsAt">, now = Date.now(), canReconnect = true): string | null {
  const endsAt = connection.signInEndsAt ? Date.parse(connection.signInEndsAt) : NaN;
  if (!Number.isFinite(endsAt) || endsAt - now > SIGN_IN_NOTICE_MS) return null;
  if (endsAt <= now) return `This sign-in has ended. ${canReconnect ? "Reconnect" : "Its owner must reconnect"} to restore runs.`;
  // Count calendar days in the viewer's time zone: an end shortly after
  // midnight is tomorrow, not today.
  const day = (time: number) => { const date = new Date(time); return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000; };
  const days = day(endsAt) - day(now);
  return `This sign-in ends ${days < 1 ? "today" : `${days === 1 ? "tomorrow" : `in ${days} days`} or sooner`}. ${canReconnect ? "Reconnect" : "Its owner must reconnect"} to keep runs working.`;
}

export function aiSignInNoticeChangesAt(connection: Pick<AiConnectionSummary, "signInEndsAt">, now = Date.now()): number | null {
  const endsAt = connection.signInEndsAt ? Date.parse(connection.signInEndsAt) : NaN;
  if (!Number.isFinite(endsAt) || endsAt <= now) return null;
  if (endsAt - now > SIGN_IN_NOTICE_MS) return endsAt - SIGN_IN_NOTICE_MS;
  const today = new Date(now);
  const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
  return Math.min(midnight, endsAt);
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
