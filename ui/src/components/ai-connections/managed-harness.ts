import {
  aiRoutingModel,
  managedAiHarnessChoiceId,
  managedAiHarnessLabel,
  type AiConnectionBinding,
  type AiProviderPluginHarness,
  type AiProviderPluginManagedConnection,
  type AiProviderPluginSummary,
  type AiRuntimeConnectionBinding,
} from "@paperclipai/shared";
import type { AiConnectionSummary } from "./model";

export interface ManagedAiHarnessOption {
  choiceId: string;
  pluginKey: string;
  slug: string;
  label: string;
  baseHarness: AiProviderPluginHarness;
  logoUrl?: string;
  darkLogoUrl?: string;
  hideFromPlugins: boolean;
  hideModelSelector: boolean;
  hideFromProviderPicker: boolean;
  onboardingAutoAssign: boolean;
  defaultModel?: string;
  resolvedModel: string;
  managedConnection: AiProviderPluginManagedConnection;
  providerSummary: AiProviderPluginSummary;
}

export function isHiddenManagedPluginProvider(provider: AiProviderPluginSummary): boolean {
  return Boolean(provider.managedHarness && provider.managedHarness.hideFromPlugins !== false);
}

export function isHiddenFromProviderPicker(provider: AiProviderPluginSummary): boolean {
  return Boolean(
    isHiddenManagedPluginProvider(provider) ||
      provider.managedHarness?.hideFromProviderPicker === true ||
      provider.budgetExhausted === true,
  );
}

export function isManagedPluginConnection(
  connection: Pick<AiConnectionSummary, "id" | "routing">,
  pluginProviders?: readonly AiProviderPluginSummary[],
): boolean {
  if (!pluginProviders?.length) return false;
  if (connection.routing?.kind === "plugin" && connection.routing.pluginKey) {
    const byKey = pluginProviders.find((item) => item.pluginKey === connection.routing?.pluginKey);
    if (byKey?.managedHarness) return true;
  }
  return pluginProviders.some(
    (item) => Boolean(item.managedHarness) && item.managedConnection?.connectionId === connection.id,
  );
}

export function isHiddenManagedPluginConnection(
  connection: Pick<AiConnectionSummary, "routing">,
  pluginProviders?: readonly AiProviderPluginSummary[],
): boolean {
  if (connection.routing?.kind !== "plugin" || !connection.routing.pluginKey || !pluginProviders?.length) {
    return false;
  }
  const provider = pluginProviders.find((item) => item.pluginKey === connection.routing?.pluginKey);
  return Boolean(provider && isHiddenManagedPluginProvider(provider));
}

function resolveDefaultManagedModel(
  provider: AiProviderPluginSummary,
  baseHarness: AiProviderPluginHarness,
): string {
  const rawModel = provider.defaultModel ?? provider.models[0]?.id ?? "";
  if (!rawModel) return "";
  return aiRoutingModel(
    {
      kind: "plugin",
      pluginKey: provider.pluginKey,
      protocol: provider.protocol,
      auth: "bearer",
      ...(provider.harnesses?.length ? { harnesses: provider.harnesses } : {}),
      models: provider.models,
    },
    baseHarness,
    rawModel,
  );
}

function toManagedHarnessOption(
  provider: AiProviderPluginSummary,
  managedConnection: AiProviderPluginManagedConnection,
): ManagedAiHarnessOption {
  const managedHarness = provider.managedHarness!;
  return {
    choiceId: managedAiHarnessChoiceId(provider.pluginKey),
    pluginKey: provider.pluginKey,
    slug: provider.slug,
    label: managedAiHarnessLabel(provider),
    baseHarness: managedHarness.baseHarness,
    ...(provider.logoUrl ? { logoUrl: provider.logoUrl } : {}),
    ...(provider.darkLogoUrl ? { darkLogoUrl: provider.darkLogoUrl } : {}),
    hideFromPlugins: managedHarness.hideFromPlugins !== false,
    hideModelSelector: managedHarness.hideModelSelector !== false,
    hideFromProviderPicker: managedHarness.hideFromProviderPicker === true,
    onboardingAutoAssign: managedHarness.onboardingAutoAssign === true,
    ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
    resolvedModel: resolveDefaultManagedModel(provider, managedHarness.baseHarness),
    managedConnection,
    providerSummary: provider,
  };
}

export function listManagedAiHarnesses(
  pluginProviders?: readonly AiProviderPluginSummary[],
  allowedBaseHarnesses?: ReadonlySet<string>,
  options?: { includeHiddenFromPicker?: boolean },
): ManagedAiHarnessOption[] {
  if (!pluginProviders?.length) return [];
  const includeHiddenFromPicker = options?.includeHiddenFromPicker === true;
  const result: ManagedAiHarnessOption[] = [];
  for (const provider of pluginProviders) {
    if (!provider.available || provider.budgetExhausted || !provider.managedHarness || !provider.managedConnection) continue;
    if (!includeHiddenFromPicker && provider.managedHarness.hideFromProviderPicker === true) continue;
    if (allowedBaseHarnesses && !allowedBaseHarnesses.has(provider.managedHarness.baseHarness)) continue;
    result.push(toManagedHarnessOption(provider, provider.managedConnection));
  }
  return result;
}

/**
 * Returns the first available, non-exhausted managed AI harness configured with
 * `onboardingAutoAssign: true`. Onboarding uses this to skip the Connect Model
 * step and automatically assign the starter harness to the customer's first agent.
 */
export function findOnboardingAutoAssignManagedHarness(
  pluginProviders?: readonly AiProviderPluginSummary[],
  allowedBaseHarnesses?: ReadonlySet<string>,
): ManagedAiHarnessOption | null {
  const candidates = listManagedAiHarnesses(pluginProviders, allowedBaseHarnesses, {
    includeHiddenFromPicker: true,
  });
  return candidates.find((option) => option.onboardingAutoAssign) ?? null;
}

export function findManagedAiHarnessForAgent({
  harnessType,
  aiConnection,
  connections,
  connectionsById,
  pluginProviders,
}: {
  harnessType: string;
  aiConnection?: AiRuntimeConnectionBinding;
  connections?: readonly AiConnectionSummary[];
  connectionsById?: ReadonlyMap<string, AiConnectionSummary>;
  pluginProviders?: readonly AiProviderPluginSummary[];
}): ManagedAiHarnessOption | null {
  if (!aiConnection || !pluginProviders?.length) return null;
  if (aiConnection.mode !== "shared" && aiConnection.mode !== "delegated") return null;

  const matchedConnection =
    connectionsById?.get(aiConnection.connectionId)
    ?? connections?.find((connection) => connection.id === aiConnection.connectionId);
  const connectionPluginKey =
    matchedConnection?.routing?.kind === "plugin" ? matchedConnection.routing.pluginKey : undefined;

  for (const provider of pluginProviders) {
    if (!provider.managedHarness) continue;
    if (provider.managedHarness.baseHarness !== harnessType) continue;
    const matchesManagedId = provider.managedConnection?.connectionId === aiConnection.connectionId;
    const matchesPluginRouting = Boolean(connectionPluginKey && connectionPluginKey === provider.pluginKey);
    if (!matchesManagedId && !matchesPluginRouting) continue;

    const managedConnection: AiProviderPluginManagedConnection = provider.managedConnection ?? {
      connectionId: aiConnection.connectionId,
      grantId: aiConnection.grantId,
      provider: provider.protocol === "messages" ? "anthropic" : "openai",
      method: "api_key",
    };
    return toManagedHarnessOption(provider, managedConnection);
  }
  return null;
}

export function managedAiHarnessBinding(option: ManagedAiHarnessOption): AiConnectionBinding {
  return {
    mode: "shared",
    provider: option.managedConnection.provider,
    method: option.managedConnection.method,
    connectionId: option.managedConnection.connectionId,
    grantId: option.managedConnection.grantId,
  };
}

export function buildManagedAiHarnessAdapterConfig(option: ManagedAiHarnessOption): Record<string, unknown> {
  return option.resolvedModel ? { model: option.resolvedModel } : {};
}
