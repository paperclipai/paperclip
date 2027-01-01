import {
  APP_STORE_DEFINITIONS,
  appSupportsCatalogSetup,
  connectionMethodSupportsAutomaticOAuth,
  getAvailableConnectionMethods,
  getAppStoreDefinition,
  getConnectableAppDefinition,
  isChatProviderEnabled,
  isPluginAppSlug,
  normalizeCatalogAppSlug,
  type AppDefinition,
} from "@paperclipai/shared";

export function appSupportsToolCatalogSetup(entry: AppDefinition | null | undefined): boolean {
  return Boolean(
    entry && appSupportsCatalogSetup({
      ...entry,
      methods: entry.methods.filter(
        (method) => (method.purpose ?? "tool") !== "channel" && method.transport !== "chat_sdk",
      ),
    }),
  );
}

export const MCP_DIRECT_OAUTH_CONNECT_SLUGS = APP_STORE_DEFINITIONS
  .filter((app) => getAvailableConnectionMethods(app).some((method) =>
    connectionMethodSupportsAutomaticOAuth(method)
  ))
  .map((app) => app.slug);

export function isMcpDirectOAuthConnectSlug(slug: string | null | undefined): boolean {
  return MCP_DIRECT_OAUTH_CONNECT_SLUGS.some((allowedSlug) => allowedSlug === slug);
}

export function appSourceConnectHref(slug: string, interactionId?: string | null): string {
  const params = new URLSearchParams({ source: slug });
  if (interactionId) params.set("intent", interactionId);
  return `/apps/connect?${params.toString()}`;
}

/** Resume one exact draft through the same setup wizard used for a new app. */
export function appSourceResumeHref(slug: string, connectionId: string): string {
  return `/apps/connect?${new URLSearchParams({ source: slug, resume: connectionId }).toString()}`;
}

export function vercelConnectSourceHref(slug?: string): string {
  if (!slug) return "/apps/vercel-connect";
  return `/apps/vercel-connect?${new URLSearchParams({ source: slug }).toString()}`;
}

export function resolveAppsConnectRouteKey(input: {
  serviceSlug?: string | null;
  appKey?: string | null;
  sourceSlug?: string | null;
}): string | undefined {
  const resolved = input.serviceSlug ?? input.appKey ?? input.sourceSlug ?? undefined;
  return normalizeCatalogAppSlug(resolved);
}

export function canEnterAppsConnect(
  searchParams: URLSearchParams,
  {
    chatConnectorsEnabled = false,
    microsoftTeamsBotEnabled = false,
    telegramBotEnabled,
  }: {
    chatConnectorsEnabled?: boolean;
    microsoftTeamsBotEnabled?: boolean;
    telegramBotEnabled?: boolean;
  } = {},
): boolean {
  if (searchParams.get("aiLogin")?.trim()) return true;
  if (searchParams.get("byo") === "1") {
    return Boolean(
      searchParams.get("reconnect")?.trim()
      && searchParams.get("applicationId")?.trim()
      && searchParams.get("link")?.trim(),
    );
  }
  const source = normalizeCatalogAppSlug(searchParams.get("source") ?? "");
  if (["google", "google-ai", "gateway"].includes(source)) return true;
  if (/^ai-router-(?:[a-f0-9]{2})+$/.test(source)) return true;
  if (/^ai-provider-(?:[a-f0-9]{2})+$/.test(source)) return true;
  if (isPluginAppSlug(source)) return true;
  const experimentalSettings = {
    enableChatConnectors: chatConnectorsEnabled,
    enableMicrosoftTeamsBot: microsoftTeamsBotEnabled,
    ...(telegramBotEnabled !== undefined ? { enableTelegramBot: telegramBotEnabled } : {}),
  };
  const entry = getAppStoreDefinition(source);
  const channelEnabled = isChatProviderEnabled(source, experimentalSettings);
  const chatOnly = Boolean(
    entry?.methods.some((method) => method.purpose === "channel") &&
    !entry.methods.some((method) => (method.purpose ?? "tool") !== "channel" && method.transport !== "chat_sdk"),
  );
  if (chatOnly && !channelEnabled) return false;
  const connectable = getConnectableAppDefinition(source);
  if (
    connectable
    && (searchParams.get("reconnect")?.trim() || searchParams.get("resume")?.trim())
  ) return true;
  return channelEnabled ? appSupportsCatalogSetup(entry) : appSupportsToolCatalogSetup(entry);
}
