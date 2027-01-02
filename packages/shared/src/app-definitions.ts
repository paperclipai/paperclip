import { APP_DEFINITIONS } from "./app-definitions.generated.js";
import { SELF_SERVE_MCP_CANDIDATES } from "./self-serve-mcp-research.js";
import type { AppDefinition, ConnectionMethodDef, FieldDef } from "./types/app-definition.js";
import type { ToolConnectionOwnership } from "./types/tool-access.js";

export const CONNECTABLE_APP_SLUGS = new Set([
  "anthropic", "openai", "openrouter", "boundless", "youcom-inference", "microsoft-foundry", "aws-agentcore", "xai", "antigravity", "bedrock",
  "responses-api", "messages-api", "chat-completions-api", "local",
  "agentmail",
  "browser-use-cloud",
  "daytona",
  "unikraft",
  "vercel",
  "1password",
  "cognee",
  ...SELF_SERVE_MCP_CANDIDATES.map((entry) => entry.slug),
  "monday",
  "enterpret",
  "zapier",
  "arcade",
  "executor",
  "slack",
  "slackbot",
  "notion",
  "paperclip-notebook",
  "railway",
  "aws",
  "posthog",
  "linear",
  "linkedin",
  "buffer",
  "dreamdata",
  "okara",
  "spreadjam",
  "google-sheets",
  "context7",
  "shopify",
  "composio",
  "gmail",
  "google-drive",
  "google-docs",
  "google-slides",
  "google-calendar",
  "google-chat",
  "google-people",
  "google-workspace-search",
  "google-workspace",
  "google-workspace-closed-beta",
  "github",
  "github-code-review-bot",
  "github-copilot",
  "discord",
  "speko",
  "microsoft-teams-bot",
  "telegram",
  "imessage-photon",
  "trello",
  "customer-io",
  "figma",
  "hubspot",
  "dropbox",
  "attio",
  "canva",
  "otter-ai",
  "apollo",
  "clay",
  "lusha",
  "brevo",
  "copper",
  "hunter",
  "pandadoc",
  "twenty",
  "instantly",
  "smartlead",
  "folk",
  "amplitude",
  "mailchimp",
  "typeform",
  "framer",
  "survey-monkey",
  "mailerlite",
  "jotform",
  "tally",
  "kit",
  "plausible",
  "granola",
  "dovetail",
  "canny",
  "shortcut",
  "basecamp",
  "slite",
  "cal-com",
  "retool",
  "plain",
  "chartmogul",
  "datadog",
  "grafana",
  "new-relic",
  "launch-darkly",
  "statsig",
  "better-stack",
  "rootly",
  "honeycomb",
  "buildkite",
  "render",
  "convex",
  "workos",
  "prisma",
  "clerk",
  "auth0",
  "pinecone",
  "algolia",
  "upstash",
  "replicate",
  "deepgram",
  "axiom",
  "mintlify",
  "mapbox",
  "loops",
  "onesignal",
  "apify",
  "browserbase",
  "docuseal",
  "eventbrite",
  "mux",
  "wistia",
  "toggl",
  "harvest",
  "gumroad",
  "ngrok",
  "turso",
  "trigger-dev",
  "dataforseo",
  "sec-edgar",
  "mixpanel",
  "netlify",
  "mem0",
  "appwrite",
  "dub",
  "growthbook",
  "featurebase",
  "fillout",
  "jam-dev",
  "fibery",
  "e2b",
  "clockify",
  "checkly",
  "uptimerobot",
  "inngest",
  "flagsmith",
  "rollbar",
  "bugsnag",
  "capsule-crm",
  "buttondown",
  "emailoctopus",
  "instatus",
  "weaviate",
  "descope",
  "knock",
  "svix",
  "courier",
  "meilisearch",
  "liveblocks",
  "stytch",
  "novu",
  "pusher",
  "bunny-net",
  "nhost",
  "salesflare",
  "savvycal",
  "deepnote",
  "crowdin",
  "pubmed",
  "clinicaltrials-gov",
  "semantic-scholar",
  "coingecko",
  "prismic",
  "mermaid-chart",
  "zenodo",
  "figshare",
  "dev-to",
  "softr",
  "hashnode",
  "zeplin",
  "storyblok",
  "printify",
  "shippo",
  "alpha-vantage",
  "coinmarketcap",
  "twelve-data",
  "cloudconvert",
  "convertapi",
  "zerobounce",
  "htmlcss-to-image",
  "visualping",
  "hygraph",
  "templated",
  "olostep",
  "orshot",
  "refiner",
  "pdf4me",
  "finnhub",
  "short-io",
  "typefully",
  "survicate",
  "vimeo",
  "jina",
  "serper",
  "peopledatalabs",
  "prospeo",
  "rocket-reach",
  "typebot",
  "tinyurl",
  "rebrandly",
  "unsplash",
  "ipinfo",
  "giphy",
  "scrapingbee",
  "weatherapi",
  "polygon-io",
  "healthchecks",
  "cron-job-org",
  "tmdb",
  "abstractapi",
  "microlink",
  "open-library",
  "activepieces",
  "baserow",
  "nocodb",
  "brandfetch",
  "newsdata-io",
  "gnews",
  "ipgeolocation",
  "exchangerate-api",
  "aftership",
  "screenshotone",
  "browserless",
  "kickbox",
  "currencyfreaks",
  "open-pagerank",
  "pixabay",
  "urlscan",
  "cronitor",
  "ntfy",
  "fixer",
  "mediastack",
  "ipstack",
  "apilayer-numverify",
  "oh-dear",
  "mailboxlayer",
  "whoisxml",
  "urlbox",
  "shodan",
  "imgbb",
  "diffbot",
  "wikipedia",
  "hacker-news",
  "world-bank",
  "frankfurter",
  "openalex",
  "npm-registry",
  "open-meteo",
  "scrapingant",
  "geoapify",
  "positionstack",
  "crossref",
  "opencage",
  "marketstack",
  "lovable",
  "greptile",
  "gamma",
  "tinyfish",
  "vidiq",
  "replit",
  "descript",
  "creative-claw",
  "magicpath",
  "suno",
  "adspirer",
  "adobe-creative-cloud",
  "hightouch",
  "activecampaign",
  "supermetrics",
  "higgsfield",
  "x",
]);

export const CONNECTABLE_APP_DEFINITIONS = APP_DEFINITIONS.filter((app) =>
  CONNECTABLE_APP_SLUGS.has(app.slug)
);

/**
 * Definitions retained for existing connections and later verification, but
 * intentionally withheld from the customer-facing store. Keeping visibility
 * separate from recognition avoids breaking saved connections when a provider
 * is pulled from Browse or reserved for a future first-party experience.
 */
export const APP_STORE_HIDDEN_SLUGS = new Set([
  "beehiiv",
  "brex",
  "candid",
  "clickup",
  "egnyte",
  "embat",
  "klaviyo",
  "manufact",
  "oreilly",
  "planetscale",
  "razorpay",
  "similarweb",
  "xero",
]);

export const APP_STORE_DEFINITIONS = CONNECTABLE_APP_DEFINITIONS.filter((app) =>
  !APP_STORE_HIDDEN_SLUGS.has(app.slug)
);

export const DEFAULT_OWNERSHIP_AVAILABILITY: Record<ToolConnectionOwnership, boolean> = {
  platform_shared: false,
  platform_provisioned: false,
  customer: true,
  dcr: true,
};

/**
 * Connector types contributed by enabled plugins (see `plugin-apps.ts`). The
 * host replaces the whole set whenever it reads plugin state, and the board UI
 * replaces it from each gallery response, so a disabled plugin's apps drop out
 * of every lookup below. Slugs are namespaced, so this set can never shadow a
 * built-in app.
 */
let pluginAppDefinitions = new Map<string, AppDefinition>();

export function setPluginAppDefinitions(definitions: readonly AppDefinition[]): void {
  pluginAppDefinitions = new Map(definitions.filter((app) => app.plugin).map((app) => [app.slug, app]));
}

export function listPluginAppDefinitions(): AppDefinition[] {
  return [...pluginAppDefinitions.values()];
}

export function getConnectableAppDefinition(slug: string): AppDefinition | null {
  return CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === slug) ?? pluginAppDefinitions.get(slug) ?? null;
}

export function getAppStoreDefinition(slug: string): AppDefinition | null {
  return APP_STORE_DEFINITIONS.find((app) => app.slug === slug) ?? pluginAppDefinitions.get(slug) ?? null;
}

export function isAppStoreVisibleSlug(slug: string | null | undefined): boolean {
  return Boolean(slug && ((!APP_STORE_HIDDEN_SLUGS.has(slug) && CONNECTABLE_APP_SLUGS.has(slug)) || pluginAppDefinitions.has(slug)));
}

function wildcardPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function getAppDefinitionForUrl(
  link: string,
  definitions: readonly AppDefinition[] = CONNECTABLE_APP_DEFINITIONS,
): AppDefinition | null {
  let normalized: string;
  try {
    normalized = new URL(link.trim()).toString();
  } catch {
    return null;
  }
  return definitions.find((app) =>
    app.urlPatterns.some((pattern) => wildcardPatternToRegExp(pattern).test(normalized))
  ) ?? null;
}

export function getAvailableConnectionMethods(app: AppDefinition): ConnectionMethodDef[] {
  const availability = app.ownershipAvailability ?? DEFAULT_OWNERSHIP_AVAILABILITY;
  return app.methods.filter((method) =>
    method.ownershipModes.some((ownership) => availability[ownership] !== false)
  );
}

/**
 * Pick the method that gives a new connection the app's useful write surface.
 *
 * Google Workspace publishes separate read and write capability groups. The
 * read method is intentionally listed first for documentation, but treating
 * array order as a product default silently created read-only connections and
 * left every write action Off. Capability metadata is the durable signal; apps
 * without an explicit write/draft capability retain their declared order.
 */
export function connectionMethodUsesManagedConnector(
  method: ConnectionMethodDef | null | undefined,
): boolean {
  return method?.oauthStrategy === "paperclip_cloud_connector"
    || method?.oauthStrategy === "paperclip_id_connector";
}

/**
 * Resolve the alternate non-managed method offered on the Paperclip Cloud
 * unavailable/enrollment screen when a managed OAuth profile is withheld.
 *
 * Reads availability-filtered methods from the runtime gallery entry so an
 * unavailable ownership mode is never offered, preferring customer-owned OAuth
 * apps first and falling back to an available tool API-key method.
 */
export function getManagedConnectorFallbackMethod(
  app: AppDefinition | null | undefined,
): ConnectionMethodDef | null {
  if (!app) return null;
  const availableMethods = getAvailableConnectionMethods(app);
  const customOAuthMethod = availableMethods.find((candidate) =>
    connectionMethodAcceptsCustomerOAuthClient(candidate)
    && !connectionMethodSupportsAutomaticOAuth(candidate),
  );
  if (customOAuthMethod) return customOAuthMethod;
  return availableMethods.find((candidate) =>
    candidate.auth === "api_key"
    && candidate.transport !== "runtime_auth"
    && candidate.purpose !== "ai"
    && candidate.purpose !== "channel",
  ) ?? null;
}

export function getRecommendedConnectionMethod(
  methods: readonly ConnectionMethodDef[],
): ConnectionMethodDef | null {
  const recommendedCapability = (candidates: readonly ConnectionMethodDef[]) => candidates.find((method) => {
    const capabilityKey = method.capabilityProfile?.key;
    return capabilityKey === "write" || capabilityKey === "draft";
  });
  const managedMethods = methods.filter(connectionMethodUsesManagedConnector);

  // Prefer the permissions needed for agent work, then the simplest sign-in.
  // Explicit read-only selections pass their own capability group here.
  return recommendedCapability(managedMethods)
    ?? recommendedCapability(methods)
    ?? managedMethods[0]
    ?? methods[0]
    ?? null;
}

export function getAvailableConnectionMethod(
  app: AppDefinition,
  methodKey?: string | null,
): ConnectionMethodDef | null {
  const methods = getAvailableConnectionMethods(app);
  return methodKey
    ? methods.find((method) => method.key === methodKey) ?? null
    : getRecommendedConnectionMethod(methods);
}

/**
 * Methods removed from new connection setup that remain reconnectable on the
 * server for previously persisted connections.
 */
const RETIRED_RECONNECTABLE_CONNECTION_METHODS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  buffer: new Set(["mcp-oauth"]),
};

export function isRetiredReconnectableConnectionMethod(
  slug: string | null | undefined,
  methodKey: string | null | undefined,
): boolean {
  return Boolean(
    slug && methodKey && RETIRED_RECONNECTABLE_CONNECTION_METHODS[slug]?.has(methodKey),
  );
}

export function connectionMethodSupportsAutomaticOAuth(method: ConnectionMethodDef | null | undefined): boolean {
  return method?.auth === "oauth" && (
    connectionMethodUsesManagedConnector(method)
    || method.ownershipModes.includes("dcr")
  );
}

export function connectionMethodAcceptsCustomerOAuthClient(method: ConnectionMethodDef | null | undefined): boolean {
  return method?.auth === "oauth"
    && !method.oauthStrategy
    && method.ownershipModes.includes("customer");
}

export function connectionMethodSupportsCatalogSetup(method: ConnectionMethodDef | null | undefined): boolean {
  if (!method) return false;
  if (method.transport === "runtime_auth") return Boolean(method.ai);
  if (method.auth === "none" || method.auth === "api_key") return true;
  return connectionMethodSupportsAutomaticOAuth(method)
    || connectionMethodAcceptsCustomerOAuthClient(method);
}

export function connectionMethodRequiresConfiguration(method: ConnectionMethodDef | null | undefined): boolean {
  if (!method) return false;
  const visibleTenantFields = method.tenantFields?.filter((field) => !field.hidden) ?? [];
  const visibleExtensionFields = method.extensionFields?.filter((field) => !field.hidden) ?? [];
  return Boolean(
    method.credentialFields?.length
    || visibleTenantFields.length
    || visibleExtensionFields.length
    || method.configRequirements?.atLeastOneOf?.length
    || Object.keys((method.settingsSchema?.properties as Record<string, unknown> | undefined) ?? {}).length
    // "Use your own OAuth app" is an advanced alternative when DCR/CIMD is
    // available, not a required setup field. Only customer-client-only methods
    // must stop on the configuration screen.
    || (
      connectionMethodAcceptsCustomerOAuthClient(method)
      && !connectionMethodSupportsAutomaticOAuth(method)
    ),
  );
}

export function appSupportsCatalogSetup(app: AppDefinition | null | undefined): boolean {
  return Boolean(app && getAvailableConnectionMethods(app).some(connectionMethodSupportsCatalogSetup));
}

export function isConnectableAppSlug(slug: string | null | undefined): boolean {
  return Boolean(slug && (CONNECTABLE_APP_SLUGS.has(slug) || pluginAppDefinitions.has(slug)));
}

export function appSupportsAutomaticOAuth(app: AppDefinition | null | undefined): boolean {
  return Boolean(app && getAvailableConnectionMethods(app).some(connectionMethodSupportsAutomaticOAuth));
}

export function appAcceptsCustomerOAuthClient(app: AppDefinition | null | undefined): boolean {
  return Boolean(app && getAvailableConnectionMethods(app).some(connectionMethodAcceptsCustomerOAuthClient));
}

export function credentialConfigPath(field: FieldDef, method?: ConnectionMethodDef | null): string {
  if (method?.transport === "local_stdio" && method.keyPlacement?.location === "env") return `env.${field.key}`;
  return `credentials.${field.key}`;
}

/** Older credential references used bare names; current references use paths. */
export function connectionCredentialConfigPath(ref: { name: string }): string {
  return /^(credentials|headers|oauth|remote)\./.test(ref.name)
    ? ref.name
    : `credentials.${ref.name}`;
}

export function resolveConnectionMethodServerUrl(
  method: ConnectionMethodDef,
  configValues: Record<string, string | boolean>,
): string | null {
  const template = method.defaults?.serverUrlTemplate;
  if (!template) return method.defaults?.serverUrl ?? null;

  let missingValue = false;
  const resolved = template.replace(/\{([a-zA-Z0-9_-]+)\}/g, (_placeholder, key: string) => {
    const value = configValues[key];
    if (value === undefined || String(value).trim().length === 0) {
      missingValue = true;
      return "";
    }
    return encodeURIComponent(String(value).trim());
  });
  if (missingValue) return null;

  try {
    return new URL(resolved).toString();
  } catch {
    return null;
  }
}

export function recommendedDefaultsForApp(app: AppDefinition, methodKey?: string | null): Record<string, unknown> {
  // Keep the parameters in the public contract: callers resolve defaults for a
  // concrete app/method. Connection finalization remains a configure-authorized,
  // audited operation, and Ask first stays available as an operator-selected
  // policy for any action after the connection is made.
  const method = methodKey
    ? app.methods.find((candidate) => candidate.key === methodKey)
    : null;
  if (app.slug === "gmail" && method?.capabilityProfile?.key === "archive") {
    return {
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    };
  }
  // Enterpret's run_graph_query self-reports readOnlyHint but executes Cypher
  // and has not been established as read-only. Classify it as write (server
  // classifyRisk) and require Ask first so new token connections do not ship
  // that action as Allowed.
  if (app.slug === "enterpret") {
    return {
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    };
  }
  // SpreadJam OAuth and workspace API keys inherit the signed-in user's full
  // workspace role (including publishing, credit-spending, billing allocation,
  // and delete actions), Okara's mcp:write scope allows mutations across all
  // accessible projects, Kitful's write_article spends account credits while
  // publish_article puts a post live, Lovable's MCP server can spend build
  // credits, publish live apps, and execute arbitrary SQL against Lovable Cloud
  // databases, Higgsfield's MCP server deducts paid plan credits on every
  // generation, SupaBird's mcp scope can schedule, publish and reply on connected
  // social accounts, and Greptile's dashboard API keys carry the organization ADMIN
  // role and its writes post PR reviews, change org-wide review settings, and
  // invite members. Start write and destructive actions on Ask first on new
  // connections while keeping read actions immediately usable.
  if (
    app.slug === "spreadjam" ||
    app.slug === "okara" ||
    app.slug === "kitful" ||
    app.slug === "lovable" ||
    app.slug === "higgsfield" ||
    app.slug === "x" ||
    app.slug === "supabird" ||
    app.slug === "greptile"
  ) {
    return {
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    };
  }
  return {
    access: "all_agents",
    askFirstRiskLevels: [],
  };
}
