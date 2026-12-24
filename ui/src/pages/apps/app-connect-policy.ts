import {
  APP_STORE_DEFINITIONS,
  appSupportsCatalogSetup,
  connectionMethodSupportsAutomaticOAuth,
  getAvailableConnectionMethods,
  getAppStoreDefinition,
  getConnectableAppDefinition,
  isPluginAppSlug,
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
  return resolved === "microsoft-teams" ? "microsoft-teams-bot" : resolved;
}

export function canEnterAppsConnect(
  searchParams: URLSearchParams,
  {
    chatConnectorsEnabled = false,
    microsoftTeamsBotEnabled = false,
  }: {
    chatConnectorsEnabled?: boolean;
    microsoftTeamsBotEnabled?: boolean;
  } = {},
): boolean {
  if (searchParams.get("aiLogin")?.trim()) return true;
  if (searchParams.get("byo") === "1") {
    // The old BYO discovery page has moved to the Connectors list. Keep only
    // exact custom-connection reconnects using this legacy query contract.
    return Boolean(
      searchParams.get("reconnect")?.trim()
      && searchParams.get("applicationId")?.trim()
      && searchParams.get("link")?.trim(),
    );
  }
  const rawSource = searchParams.get("source") ?? "";
  const source = rawSource === "microsoft-teams" ? "microsoft-teams-bot" : rawSource;
  if (["google", "google-ai", "gateway"].includes(source)) return true;
  // Router connectors are registered by installed plugins, not the static
  // catalog. AppsConnect resolves this reserved slug against the host gallery
  // before rendering the pool wizard; unknown/uninstalled routers show its
  // actionable unavailable state rather than bouncing back to the catalog.
  if (/^ai-router-(?:[a-f0-9]{2})+$/.test(source)) return true;
  // Plugin-provided AI providers follow the same reserved slug pattern:
  // AppsConnect resolves them against the host gallery and shows an actionable
  // unavailable state when the plugin is missing or disabled.
  if (/^ai-provider-(?:[a-f0-9]{2})+$/.test(source)) return true;
  // Plugin-provided connectors are resolved the same way: AppsConnect loads
  // the host gallery first and shows an unavailable state for a disabled
  // plugin instead of bouncing back to the catalog.
  if (isPluginAppSlug(source)) return true;
  const entry = getAppStoreDefinition(source);
  if (entry?.experimentalFeatureKey === "enableMicrosoftTeamsBot" && !microsoftTeamsBotEnabled) {
    return false;
  }
  const alwaysAvailableChannel = source === "agentmail" || source === "github-code-review-bot" || source === "speko";
  const channelEnabled =
    alwaysAvailableChannel ||
    (source === "microsoft-teams-bot" ? microsoftTeamsBotEnabled : chatConnectorsEnabled);
  if (
    !channelEnabled &&
    entry?.methods.some((method) => method.purpose === "channel") &&
    !entry.methods.some((method) => (method.purpose ?? "tool") !== "channel" && method.transport !== "chat_sdk")
  ) return false;
  // A retained connection may belong to a provider hidden from fresh catalog
  // setup. Admit only known providers here; the setup flow then proves the
  // exact reconnect or incomplete-draft target belongs to the selected company
  // and matches this provider before resolving the hidden definition.
  const connectable = getConnectableAppDefinition(source);
  if (
    connectable
    && (connectable.experimentalFeatureKey !== "enableMicrosoftTeamsBot" || microsoftTeamsBotEnabled)
    && (searchParams.get("reconnect")?.trim() || searchParams.get("resume")?.trim())
  ) return true;
  return channelEnabled ? appSupportsCatalogSetup(entry) : appSupportsToolCatalogSetup(entry);
}
