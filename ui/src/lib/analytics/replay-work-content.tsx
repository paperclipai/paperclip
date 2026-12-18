// Decides whether session replay may show work content (task descriptions,
// document bodies, artifact contents, chat messages, comments and agent
// replies) for the active company.
//
// Work content stays masked unless the company holds no Google or Slack data:
// agents copy connected-account content into tasks and artifacts, and our
// privacy policy and the Google API Limited Use rules say no person may read
// that content in a replay. Every unknown state (analytics off, no company,
// a query loading, failing or waiting on a refresh, a connection list the
// server filtered) keeps it masked, and a new connection or chat channel masks
// it again until the check reruns.

import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  APP_DEFINITIONS,
  APP_STORE_HIDDEN_SLUGS,
  CONNECTABLE_APP_SLUGS,
  aiConnectionRouterPluginKey,
  aiConnectionRouterSlug,
  aiProviderPluginSlug,
  connectionSourceSlug,
  isAppAggregator,
} from "@paperclipai/shared";
import { authApi } from "@/api/auth";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { toolsApi } from "@/api/tools";
import { useCompany } from "@/context/CompanyContext";
import { extractCompanyPrefixFromPath } from "@/lib/company-routes";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation } from "@/lib/router";
import { REPLAY_WORK_CONTENT_ATTRIBUTE } from "./privacy";
import {
  PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE,
  PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE,
  classifyConnectionWithPlugin,
  readPluginReplayPolicy,
  readPluginReplayPolicySnapshot,
  readPluginReplayWorkContentEnabled,
  readServerPluginReplayPolicySnapshot,
  subscribePluginReplayPolicy,
  type PluginReplayPolicy,
  type ReplayConnectionInput,
} from "./plugin-replay-bridge";
import { refreshSessionReplay } from "./product-analytics";

export {
  PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE,
  PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE,
  type ReplayConnectionInput,
};

/** Google (Gmail, Drive, Calendar, Docs, ...) and Slack, by slug, name or server URL. */
const CONNECTED_ACCOUNT_PATTERN = /google|gmail|slack/i;

/**
 * Single source of truth for built-in `@paperclipai/shared` catalog aggregators
 * and automation/search router apps (`packages/shared/src/app-definitions/*.json`)
 * that can reach Google or Slack data through another service, keyed with their
 * server hosts and human name tokens so slug, URL and name checks cannot drift.
 */
const BUILTIN_GATEWAY_SOURCES = [
  { slug: "composio", isRouterCatalogSlug: false, hosts: ["composio.dev"], nameTerm: "composio" },
  { slug: "arcade", isRouterCatalogSlug: false, hosts: ["arcade.dev"], nameTerm: "arcade" },
  { slug: "executor", isRouterCatalogSlug: false, hosts: ["executor.sh"], nameTerm: "executor" },
  { slug: "zapier", isRouterCatalogSlug: true, hosts: ["zapier.com"], nameTerm: "zapier" },
  { slug: "make", isRouterCatalogSlug: true, hosts: ["make.com"], nameTerm: "make" },
  { slug: "activepieces", isRouterCatalogSlug: true, hosts: ["activepieces.com"], nameTerm: "activepieces" },
  { slug: "gsc-wizard", isRouterCatalogSlug: true, hosts: ["gscwizard.com"], nameTerm: "gsc wizard" },
  { slug: "windsor-ai", isRouterCatalogSlug: true, hosts: ["windsor.ai"], nameTerm: "windsor(?:\\.ai)?" },
] as const;

const ROUTER_SOURCE_SLUGS = new Set<string>(
  BUILTIN_GATEWAY_SOURCES.filter((entry) => entry.isRouterCatalogSlug).map((entry) => entry.slug),
);

const GATEWAY_SOURCE_HOSTS: readonly string[] = BUILTIN_GATEWAY_SOURCES.flatMap((entry) => entry.hosts);

const GATEWAY_SOURCE_NAME = new RegExp(
  `\\b(?:${BUILTIN_GATEWAY_SOURCES.map((entry) => entry.nameTerm).join("|")})\\b`,
  "i",
);

function isGatewaySourceUrl(value: string): boolean {
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  return GATEWAY_SOURCE_HOSTS.some((gatewayHost) => host === gatewayHost || host.endsWith(`.${gatewayHost}`));
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Non-Slack chat/email channel providers stored in `config.provider` without a catalog `sourceTemplateKey`. */
const NON_CONNECTED_CHANNEL_PROVIDERS = new Set([
  "telegram",
  "discord",
  "github",
  "whatsapp",
  "teams",
  "agentmail",
]);

function isVerifiedAiRouterConnection(
  slug: string | null,
  connection: { config?: Record<string, unknown> | null },
): boolean {
  const pluginKey = aiConnectionRouterPluginKey(connection);
  return Boolean(pluginKey && slug === aiConnectionRouterSlug(pluginKey));
}

function isVerifiedPluginAiProviderConnection(
  slug: string | null,
  connection: { config?: Record<string, unknown> | null },
): boolean {
  if (!slug || !/^ai-provider-[0-9a-f]+$/i.test(slug)) return false;
  const ai = connection.config?.ai;
  if (!ai || typeof ai !== "object") return false;
  const routing = (ai as Record<string, unknown>).routing;
  if (!routing || typeof routing !== "object" || (routing as Record<string, unknown>).kind !== "plugin") {
    return false;
  }
  const pluginKey = (routing as Record<string, unknown>).pluginKey;
  return typeof pluginKey === "string" && pluginKey.length > 0 && slug === aiProviderPluginSlug(pluginKey);
}

function compileWildcardUrlPattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Precompiled `O(1)` lookup from catalog slug to its URL matchers, built once
 * at module load so evaluating a company's connection list never scans
 * `APP_DEFINITIONS` or rebuilds `RegExp` instances per connection.
 */
const CATALOG_URL_MATCHERS_BY_SLUG: ReadonlyMap<string, readonly RegExp[]> = (() => {
  const index = new Map<string, readonly RegExp[]>();
  for (const app of APP_DEFINITIONS) {
    if (!CONNECTABLE_APP_SLUGS.has(app.slug) && !APP_STORE_HIDDEN_SLUGS.has(app.slug)) continue;
    if (app.urlPatterns.length === 0) continue;
    index.set(app.slug, app.urlPatterns.map(compileWildcardUrlPattern));
  }
  return index;
})();

let urlMatcherProbeForTests: (() => void) | null = null;

export function _setReplayUrlMatcherProbeForTests(probe: (() => void) | null): void {
  urlMatcherProbeForTests = probe;
}

function remoteEndpointMatchesCatalogSlug(slug: string, endpointUrl: string): boolean {
  const matchers = CATALOG_URL_MATCHERS_BY_SLUG.get(slug);
  // Fail closed when the catalog entry is missing or defines no URL patterns
  // (e.g. runtime-auth AI entries like `github-copilot` or `bedrock`).
  if (!matchers || matchers.length === 0) return false;
  let normalized: string;
  try {
    normalized = new URL(endpointUrl.trim()).toString();
  } catch {
    return false;
  }
  return matchers.some((matcher) => {
    urlMatcherProbeForTests?.();
    return matcher.test(normalized);
  });
}

function isRecognizedNonGatewayConnection(
  slug: string | null,
  provider: string,
  hasRemoteMcpEndpoint: boolean,
  endpointUrls: readonly string[],
  connection: { config?: Record<string, unknown> | null },
): boolean {
  if (!hasRemoteMcpEndpoint) {
    if (isVerifiedAiRouterConnection(slug, connection)) return true;
    if (isVerifiedPluginAiProviderConnection(slug, connection)) return true;
    if (!slug && NON_CONNECTED_CHANNEL_PROVIDERS.has(provider)) return true;
  }
  if (!slug || slug === "custom") return false;
  if (isAppAggregator(slug) || ROUTER_SOURCE_SLUGS.has(slug)) return false;
  const isCatalogSlug = CONNECTABLE_APP_SLUGS.has(slug) || APP_STORE_HIDDEN_SLUGS.has(slug);
  if (!isCatalogSlug) return false;
  if (!hasRemoteMcpEndpoint) return true;
  if (endpointUrls.length === 0) return false;
  return endpointUrls.every((endpointUrl) => remoteEndpointMatchesCatalogSlug(slug, endpointUrl));
}

/**
 * True when a tool connection can bring Google or Slack data into the company.
 * Any status counts (draft, disabled and archived too), because content an
 * agent copied while it was active stays in tasks and artifacts. Aggregators,
 * router apps, plugin-classified connections, and any custom or unreviewed MCP
 * connection without a recognized non-gateway catalog slug conservatively count
 * too, because an arbitrary MCP endpoint can expose connected-account tools.
 */
export function connectionCarriesConnectedAccountData(
  connection: ReplayConnectionInput,
  pluginPolicy: PluginReplayPolicy = readPluginReplayPolicy(),
): boolean {
  if (classifyConnectionWithPlugin(connection, pluginPolicy)) return true;
  const slug = connectionSourceSlug(connection);
  if (slug && (isAppAggregator(slug) || ROUTER_SOURCE_SLUGS.has(slug))) return true;
  const transport = connection.transportConfig ?? {};
  const transportUrl = stringValue(transport.url);
  const transportServerUrl = stringValue(transport.serverUrl);
  if (isGatewaySourceUrl(transportUrl) || isGatewaySourceUrl(transportServerUrl)) return true;
  if (GATEWAY_SOURCE_NAME.test(connection.name)) return true;
  const provider = stringValue(connection.config?.provider);
  const haystack = [
    slug ?? "",
    connection.name,
    transportUrl,
    transportServerUrl,
    stringValue(transport.sourceTemplateKey),
    stringValue(connection.config?.sourceTemplateKey),
    // Chat channel connections (Slack and others) store their provider here,
    // with no template key or URL, and keep a custom name.
    provider,
  ].join(" ");
  if (CONNECTED_ACCOUNT_PATTERN.test(haystack)) return true;
  const endpointUrls = [transportUrl, transportServerUrl].filter(Boolean);
  const hasRemoteMcpEndpoint = endpointUrls.length > 0 || connection.transport === "mcp_remote";
  return !isRecognizedNonGatewayConnection(
    slug,
    provider,
    hasRemoteMcpEndpoint,
    endpointUrls,
    connection,
  );
}

/**
 * True when work content may show in replays: both lists loaded, the
 * connection list is complete, and no tool connection or chat endpoint (any
 * status) is Google, Slack, an aggregator or a router app.
 *
 * The server leaves some connections out of a reader's list: another person's
 * draft (a Google or Slack connection returns to draft when its sign-in
 * expires) and a connector whose plugin is unavailable. It reports how many
 * as `hiddenCount`. A hidden row can be Google or Slack, so only a list with
 * `hiddenCount: 0` counts. An older server sends no count, which also masks.
 */
export function companyAllowsReplayWorkContent(
  connectionList: {
    connections: ReadonlyArray<ReplayConnectionInput>;
    hiddenCount?: number;
  } | undefined,
  chatEndpoints: ReadonlyArray<Pick<ChatEndpoint, "provider">> | undefined,
): boolean {
  if (!connectionList || !chatEndpoints) return false;
  if (connectionList.hiddenCount !== 0) return false;
  const pluginPolicy = readPluginReplayPolicy();
  if (connectionList.connections.some((conn) => connectionCarriesConnectedAccountData(conn, pluginPolicy))) {
    return false;
  }
  if (chatEndpoints.some((endpoint) => endpoint.provider === "slack")) return false;
  return true;
}

/**
 * True when the page at `pathname` belongs to the company with this issue
 * prefix, or to no company. The visible flag is the selected company's
 * answer, but the selection follows the URL in an effect after the page
 * renders, and a manual switch delays it. In between, the page can show
 * another company's task under the selected company's flag, so a company
 * page counts only when its prefix is the selected company's.
 */
export function routeShowsCompany(pathname: string, issuePrefix: string | null | undefined): boolean {
  const routePrefix = extractCompanyPrefixFromPath(pathname);
  if (!routePrefix) return true;
  return !!issuePrefix && routePrefix.toUpperCase() === issuePrefix.toUpperCase();
}

function setReplayWorkContent(visible: boolean) {
  const root = document.documentElement;
  if (visible) root.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
  else root.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
}

/**
 * Query keys for this check, kept apart from the Apps page's keys so a reset
 * masks replays without touching other screens.
 */
export const replayWorkContentQueryKeys = {
  all: ["replay-work-content"] as const,
  connections: (companyId: string) => ["replay-work-content", companyId, "connections"] as const,
  chatEndpoints: (companyId: string) => ["replay-work-content", companyId, "chat-endpoints"] as const,
};

/**
 * Activity that can add a Google or Slack source, by the family of the action
 * the server logs: a tool connection or app (`tool_connection.*`,
 * `tool_app.*`, `tool_example.*`, `tool_application.*`,
 * `connection_installs.*`), a model connection (`ai_connection.*`), a chat or
 * email channel (`chat_endpoint.*`, `chat_github.*`, `email_endpoint.*`), or
 * an imported company. Several routes add a connection row and some build the
 * action name at run time, so the check matches the whole family: a new
 * action re-checks without a change here. `LiveUpdatesProvider` resets the
 * check on these, so work content stays masked until the source lists load.
 */
const SOURCE_CHANGE_FAMILIES = [
  "tool_connection.",
  "tool_app.",
  "tool_example.",
  "tool_application.",
  "connection_installs.",
  "ai_connection.",
  "chat_endpoint.",
  "chat_github.",
  "email_endpoint.",
];

const SOURCE_CHANGE_ACTIONS = new Set(["company.imported"]);

/**
 * Frequent actions in those families that cannot add a source: health and
 * catalog checks, credential reads and refreshes, and incoming webhooks. A
 * re-check on each of them would mask work content over and over.
 */
const NOT_A_SOURCE_CHANGE = new Set([
  "tool_connection.health_check",
  "tool_connection.catalog_refresh",
  "tool_connection.credential_resolution",
  "tool_connection.webhook_processed",
  "ai_connection.credential_refreshed",
  "chat_endpoint.webhook_verified",
]);

export function isReplayWorkContentSourceChange(action: string | null | undefined): boolean {
  if (!action || NOT_A_SOURCE_CHANGE.has(action)) return false;
  return SOURCE_CHANGE_ACTIONS.has(action) || SOURCE_CHANGE_FAMILIES.some((family) => action.startsWith(family));
}

/** Backstop refresh, in case a live update is missed (a dropped socket). */
const RECHECK_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Shared options of the two source lists. `staleTime: Infinity` makes a list
 * stale only when something invalidates it, so `isCurrentAnswer` can tell a
 * confirmed answer from one that is waiting on a refresh. `gcTime: 0` drops
 * the answer as soon as the company changes, so a return to that company
 * starts from unknown instead of an old answer.
 */
const SOURCE_LIST_OPTIONS = {
  refetchInterval: RECHECK_INTERVAL_MS,
  staleTime: Infinity,
  gcTime: 0,
} as const;

/**
 * True when a source list holds a confirmed answer: its latest fetch
 * succeeded and nothing has invalidated it since. The live socket closes
 * while the tab is hidden and does not replay events, so
 * `LiveUpdatesProvider` invalidates every active query when the tab returns
 * or the socket reopens. Until that refresh lands, an earlier "no Google or
 * Slack" answer may have missed a new source, so it does not count.
 */
function isCurrentAnswer(query: { status: string; isStale: boolean }): boolean {
  return query.status === "success" && !query.isStale;
}

/**
 * Sets `REPLAY_WORK_CONTENT_ATTRIBUTE` on `<html>` for the active company.
 * Renders nothing. Mount it under `CompanyProvider`. It runs its queries only
 * when session replay is on, so installs without replay make no extra requests.
 */
export function ReplayWorkContentVisibility() {
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { pathname } = useLocation();
  const pluginPolicySnapshot = useSyncExternalStore(
    subscribePluginReplayPolicy,
    readPluginReplayPolicySnapshot,
    readServerPluginReplayPolicySnapshot,
  );
  void pluginPolicySnapshot;
  const pluginWorkContentEnabled = readPluginReplayWorkContentEnabled();
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const coreWorkContentEnabled = session?.browserAnalytics?.replayEnabled === true
    && session.browserAnalytics.replayWorkContentEnabled === true;
  const workContentEnabled = coreWorkContentEnabled || pluginWorkContentEnabled;
  const companyId = workContentEnabled ? selectedCompanyId : null;
  const connections = useQuery({
    ...SOURCE_LIST_OPTIONS,
    queryKey: replayWorkContentQueryKeys.connections(companyId ?? ""),
    queryFn: () => toolsApi.listConnections(companyId!),
    enabled: !!companyId,
  });
  const chatEndpoints = useQuery({
    ...SOURCE_LIST_OPTIONS,
    queryKey: replayWorkContentQueryKeys.chatEndpoints(companyId ?? ""),
    queryFn: () => chatEndpointsApi.list(companyId!),
    enabled: !!companyId,
  });
  // Only a confirmed answer counts: while loading, after a reset, while a
  // refresh is pending, when the latest fetch failed (even with older data
  // cached) and while the page shows another company, work content stays
  // masked.
  const connectionsReady = isCurrentAnswer(connections);
  const chatEndpointsReady = isCurrentAnswer(chatEndpoints);
  const companyAllowsWorkContent = useMemo(
    () => (connectionsReady && chatEndpointsReady
      ? companyAllowsReplayWorkContent(connections.data, chatEndpoints.data)
      : false),
    [connectionsReady, chatEndpointsReady, connections.data, chatEndpoints.data, pluginPolicySnapshot],
  );
  const visible = !!companyId
    && routeShowsCompany(pathname, selectedCompany?.issuePrefix)
    && companyAllowsWorkContent;

  // The company whose work content this recording already shows.
  const snapshotCompanyId = useRef<string | null>(null);
  // Layout effect: it runs before rrweb's mutation observer reads a company
  // switch, so the next company's content is never recorded with the last
  // company's setting.
  useLayoutEffect(() => {
    setReplayWorkContent(visible);
    if (!visible) {
      if (snapshotCompanyId.current !== companyId) snapshotCompanyId.current = null;
      return;
    }
    // Text recorded before the first answer for this company is masked, so
    // record the page again once. A later re-check masks only what renders
    // while it runs, which is not worth another full snapshot.
    if (snapshotCompanyId.current !== companyId) {
      snapshotCompanyId.current = companyId;
      refreshSessionReplay();
    }
  }, [visible, companyId]);
  useLayoutEffect(() => () => setReplayWorkContent(false), []);
  return null;
}
