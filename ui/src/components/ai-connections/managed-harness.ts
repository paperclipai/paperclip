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
  defaultModel?: string;
  resolvedModel: string;
  managedConnection: AiProviderPluginManagedConnection;
  providerSummary: AiProviderPluginSummary;
}

export function isHiddenManagedPluginProvider(provider: AiProviderPluginSummary): boolean {
  return Boolean(provider.managedHarness && provider.managedHarness.hideFromPlugins !== false);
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
    ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
    resolvedModel: resolveDefaultManagedModel(provider, managedHarness.baseHarness),
    managedConnection,
    providerSummary: provider,
  };
}

export function listManagedAiHarnesses(
  pluginProviders?: readonly AiProviderPluginSummary[],
  allowedBaseHarnesses?: ReadonlySet<string>,
): ManagedAiHarnessOption[] {
  if (!pluginProviders?.length) return [];
  const result: ManagedAiHarnessOption[] = [];
  for (const provider of pluginProviders) {
    if (!provider.available || !provider.managedHarness || !provider.managedConnection) continue;
    if (allowedBaseHarnesses && !allowedBaseHarnesses.has(provider.managedHarness.baseHarness)) continue;
    result.push(toManagedHarnessOption(provider, provider.managedConnection));
  }
  return result;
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
