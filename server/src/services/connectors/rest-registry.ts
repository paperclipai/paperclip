import type { ToolRiskLevel } from "@paperclipai/shared";
import { DROPBOX_TOOLS, isDropboxConnection, isCurrentDropboxCatalogEntry, dropboxClient, dropboxRisk } from "./dropbox/index.js";
import { HUBSPOT_TOOLS, isHubspotConnection, isCurrentHubspotCatalogEntry, hubspotClient, hubspotRisk } from "./hubspot/index.js";
import { FIGMA_TOOLS, isFigmaConnection, isCurrentFigmaCatalogEntry, figmaClient, figmaRisk } from "./figma/index.js";
import { TRELLO_TOOLS, isTrelloConnection, isCurrentTrelloCatalogEntry, trelloClient, trelloRisk } from "./trello/index.js";
import { LINKEDIN_TOOLS, isLinkedInConnection, isCurrentLinkedInCatalogEntry, linkedInClient, linkedInRisk } from "./linkedin/index.js";
import { SUPABASE_TOOLS, isSupabaseConnection, isCurrentSupabaseCatalogEntry, supabaseClient, supabaseRisk } from "./supabase/index.js";
import { VERCEL_TOOLS, isVercelConnection, isCurrentVercelCatalogEntry, vercelClient, vercelRisk } from "./vercel/index.js";
import { COPPER_TOOLS, isCopperConnection, isCurrentCopperCatalogEntry, copperClient, copperRisk } from "./copper/index.js";
import { PANDADOC_TOOLS, isPandadocConnection, isCurrentPandadocCatalogEntry, pandadocClient, pandadocRisk } from "./pandadoc/index.js";
import { FOLK_TOOLS, isFolkConnection, isCurrentFolkCatalogEntry, folkClient, folkRisk } from "./folk/index.js";
import { MAILCHIMP_TOOLS, isMailchimpConnection, isCurrentMailchimpCatalogEntry, mailchimpClient, mailchimpRisk } from "./mailchimp/index.js";
import { TYPEFORM_TOOLS, isTypeformConnection, isCurrentTypeformCatalogEntry, typeformClient, typeformRisk } from "./typeform/index.js";
import { SURVEY_MONKEY_TOOLS, isSurveyMonkeyConnection, isCurrentSurveyMonkeyCatalogEntry, surveyMonkeyClient, surveyMonkeyRisk } from "./survey-monkey/index.js";
import { MAILERLITE_TOOLS, isMailerLiteConnection, isCurrentMailerLiteCatalogEntry, mailerLiteClient, mailerLiteRisk } from "./mailerlite/index.js";
import { JOTFORM_TOOLS, isJotformConnection, isCurrentJotformCatalogEntry, jotformClient, jotformRisk } from "./jotform/index.js";
import { KIT_TOOLS, isKitConnection, isCurrentKitCatalogEntry, kitClient, kitRisk } from "./kit/index.js";
import { PLAUSIBLE_TOOLS, isPlausibleConnection, isCurrentPlausibleCatalogEntry, plausibleClient, plausibleRisk } from "./plausible/index.js";
import { CANNY_TOOLS, isCannyConnection, isCurrentCannyCatalogEntry, cannyClient, cannyRisk } from "./canny/index.js";
import { CHARTMOGUL_TOOLS, isChartMogulConnection, isCurrentChartMogulCatalogEntry, chartmogulClient, chartmogulRisk } from "./chartmogul/index.js";
import { DATADOG_TOOLS, isDatadogConnection, isCurrentDatadogCatalogEntry, datadogClient, datadogRisk } from "./datadog/index.js";
import { GRAFANA_TOOLS, isGrafanaConnection, isCurrentGrafanaCatalogEntry, grafanaClient, grafanaRisk } from "./grafana/index.js";
import { NEW_RELIC_TOOLS, isNewRelicConnection, isCurrentNewRelicCatalogEntry, newRelicClient, newRelicRisk } from "./new-relic/index.js";
import { STATSIG_TOOLS, isStatsigConnection, isCurrentStatsigCatalogEntry, statsigClient, statsigRisk } from "./statsig/index.js";
import { BETTER_STACK_TOOLS, isBetterStackConnection, isCurrentBetterStackCatalogEntry, betterStackClient, betterStackRisk } from "./better-stack/index.js";
import { CONVEX_TOOLS, isConvexConnection, isCurrentConvexCatalogEntry, convexClient, convexRisk, resolveConvexBaseUrl } from "./convex/index.js";
import { WORKOS_TOOLS, isWorkosConnection, isCurrentWorkosCatalogEntry, workosClient, workosRisk } from "./workos/index.js";
import { CLERK_TOOLS, isClerkConnection, isCurrentClerkCatalogEntry, clerkClient, clerkRisk } from "./clerk/index.js";
import {
  AUTH0_TOOLS,
  auth0Client,
  auth0Risk,
  isAuth0Connection,
  isCurrentAuth0CatalogEntry,
} from "./auth0/index.js";
import { PINECONE_TOOLS, isPineconeConnection, isCurrentPineconeCatalogEntry, pineconeClient, pineconeRisk } from "./pinecone/index.js";
import { REPLICATE_TOOLS, isReplicateConnection, isCurrentReplicateCatalogEntry, replicateClient, replicateRisk } from "./replicate/index.js";
import { DEEPGRAM_TOOLS, isDeepgramConnection, isCurrentDeepgramCatalogEntry, deepgramClient, deepgramRisk } from "./deepgram/index.js";
import { LOOPS_TOOLS, isLoopsConnection, isCurrentLoopsCatalogEntry, loopsClient, loopsRisk } from "./loops/index.js";
import { ONESIGNAL_TOOLS, isOneSignalConnection, isCurrentOneSignalCatalogEntry, onesignalClient, onesignalRisk } from "./onesignal/index.js";
import { BROWSERBASE_TOOLS, isBrowserbaseConnection, isCurrentBrowserbaseCatalogEntry, browserbaseClient, browserbaseRisk } from "./browserbase/index.js";
import { DOCUSEAL_TOOLS, isDocusealConnection, isCurrentDocusealCatalogEntry, docusealClient, docusealRisk } from "./docuseal/index.js";
import { EVENTBRITE_TOOLS, isEventbriteConnection, isCurrentEventbriteCatalogEntry, eventbriteClient, eventbriteRisk } from "./eventbrite/index.js";
import { MUX_TOOLS, isMuxConnection, isCurrentMuxCatalogEntry, muxClient, muxRisk } from "./mux/index.js";
import { WISTIA_TOOLS, isWistiaConnection, isCurrentWistiaCatalogEntry, wistiaClient, wistiaRisk } from "./wistia/index.js";
import { TOGGL_TOOLS, isTogglConnection, isCurrentTogglCatalogEntry, togglClient, togglRisk } from "./toggl/index.js";
import { HARVEST_CATALOG_TOOLS, isHarvestConnection, isCurrentHarvestCatalogEntry, harvestClient, harvestRisk } from "./harvest/index.js";
import { GUMROAD_TOOLS, isGumroadConnection, isCurrentGumroadCatalogEntry, gumroadClient, gumroadRisk } from "./gumroad/index.js";
import { NGROK_TOOLS, isNgrokConnection, isCurrentNgrokCatalogEntry, ngrokClient, ngrokRisk } from "./ngrok/index.js";
import { TURSO_CATALOG_TOOLS, isTursoConnection, isCurrentTursoCatalogEntry, tursoClient, tursoRisk } from "./turso/index.js";
import { TRIGGER_DEV_TOOLS, isTriggerDevConnection, isCurrentTriggerDevCatalogEntry, triggerDevClient, triggerDevRisk } from "./trigger-dev/index.js";
import { DATAFORSEO_TOOLS, isDataForSeoConnection, isCurrentDataForSeoCatalogEntry, dataForSeoClient, dataForSeoRisk } from "./dataforseo/index.js";
import { SEC_EDGAR_TOOLS, isSecEdgarConnection, isCurrentSecEdgarCatalogEntry, secEdgarClient, secEdgarRisk } from "./sec-edgar/index.js";
import { FIBERY_TOOLS, isFiberyConnection, isCurrentFiberyCatalogEntry, fiberyClient, fiberyRisk } from "./fibery/index.js";
import { E2B_TOOLS, isE2bConnection, isCurrentE2bCatalogEntry, e2bClient, e2bRisk } from "./e2b/index.js";
import { CLOCKIFY_TOOLS, isClockifyConnection, isCurrentClockifyCatalogEntry, clockifyClient, clockifyRisk } from "./clockify/index.js";
import { CHECKLY_TOOLS, isChecklyConnection, isCurrentChecklyCatalogEntry, checklyClient, checklyRisk } from "./checkly/index.js";
import { UPTIMEROBOT_TOOLS, isUptimerobotConnection, isCurrentUptimerobotCatalogEntry, uptimerobotClient, uptimerobotRisk } from "./uptimerobot/index.js";
import { INNGEST_TOOLS, isInngestConnection, isCurrentInngestCatalogEntry, inngestClient, inngestRisk } from "./inngest/index.js";
import { FLAGSMITH_CATALOG_TOOLS, isFlagsmithConnection, isCurrentFlagsmithCatalogEntry, flagsmithClient, flagsmithRisk } from "./flagsmith/index.js";
import { ROLLBAR_TOOLS, isRollbarConnection, isCurrentRollbarCatalogEntry, rollbarClient, rollbarRisk } from "./rollbar/index.js";
import { BUGSNAG_TOOLS, isBugsnagConnection, isCurrentBugsnagCatalogEntry, bugsnagClient, bugsnagRisk } from "./bugsnag/index.js";
import { CAPSULE_CRM_TOOLS, isCapsuleCrmConnection, isCurrentCapsuleCrmCatalogEntry, capsuleCrmClient, capsuleCrmRisk } from "./capsule-crm/index.js";
import { BUTTONDOWN_TOOLS, isButtondownConnection, isCurrentButtondownCatalogEntry, buttondownClient, buttondownRisk } from "./buttondown/index.js";
import { EMAILOCTOPUS_TOOLS, isEmailoctopusConnection, isCurrentEmailoctopusCatalogEntry, emailoctopusClient, emailoctopusRisk } from "./emailoctopus/index.js";
import { INSTATUS_TOOLS, isInstatusConnection, isCurrentInstatusCatalogEntry, instatusClient, instatusRisk } from "./instatus/index.js";
import { WEAVIATE_TOOLS, isWeaviateConnection, isCurrentWeaviateCatalogEntry, weaviateClient, weaviateRisk } from "./weaviate/index.js";
import { DESCOPE_TOOLS, isDescopeConnection, isCurrentDescopeCatalogEntry, descopeClient, descopeRisk } from "./descope/index.js";
import { SVIX_TOOLS, isSvixConnection, isCurrentSvixCatalogEntry, svixClient, svixRisk } from "./svix/index.js";
import { COURIER_TOOLS, isCourierConnection, isCurrentCourierCatalogEntry, courierClient, courierRisk } from "./courier/index.js";
import { MEILISEARCH_TOOLS, isMeilisearchConnection, isCurrentMeilisearchCatalogEntry, meilisearchClient, meilisearchRisk } from "./meilisearch/index.js";
import { LIVEBLOCKS_TOOLS, isLiveblocksConnection, isCurrentLiveblocksCatalogEntry, liveblocksClient, liveblocksRisk } from "./liveblocks/index.js";
import { STYTCH_TOOLS, isStytchConnection, isCurrentStytchCatalogEntry, stytchClient, stytchRisk } from "./stytch/index.js";
import { NOVU_TOOLS, isNovuConnection, isCurrentNovuCatalogEntry, novuClient, novuRisk } from "./novu/index.js";
import {
  PUSHER_TOOLS,
  isPusherConnection,
  isCurrentPusherCatalogEntry,
  pusherClient,
  pusherRisk,
} from "./pusher/index.js";
import { BUNNY_NET_TOOLS, isBunnyNetConnection, isCurrentBunnyNetCatalogEntry, bunnyNetClient, bunnyNetRisk } from "./bunny-net/index.js";
import { NHOST_TOOLS, isNhostConnection, isCurrentNhostCatalogEntry, nhostClient, nhostRisk } from "./nhost/index.js";
import { SALESFLARE_TOOLS, isSalesflareConnection, isCurrentSalesflareCatalogEntry, salesflareClient, salesflareRisk } from "./salesflare/index.js";
import { SAVVYCAL_TOOLS, isSavvyCalConnection, isCurrentSavvyCalCatalogEntry, savvyCalClient, savvyCalRisk } from "./savvycal/index.js";

type Connection = { transport: string; config?: Record<string, unknown> };
type CatalogEntry = { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string };
type Request = (url: string, init: RequestInit) => Promise<Response>;
interface RestConnector {
  sourceTemplateKey: string;
  name: string;
  matches(connection: Connection): boolean;
  tools: Array<{ name: string; title?: string | null; description?: string | null; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> }>;
  risk(name: string): ToolRiskLevel;
  isCurrent(entry: CatalogEntry): boolean;
  client(connection: Connection, headers: Record<string, string>, request: Request, signal?: AbortSignal, deadlineAt?: number): {
    probe(): Promise<unknown>;
    invoke(name: string, parameters: unknown): Promise<unknown>;
  };
}

function settings(connection: Connection): Record<string, unknown> {
  const value = connection.config?.methodConfig;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Only reviewed adapters enter the REST gateway. Provider code owns endpoints,
// schemas and payloads; the existing gateway owns grants, policy and audit.
export const REST_CONNECTORS: readonly RestConnector[] = [
  {
    sourceTemplateKey: "supabase", name: "Supabase",
    matches: isSupabaseConnection, tools: SUPABASE_TOOLS,
    risk: supabaseRisk, isCurrent: isCurrentSupabaseCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      supabaseClient(headers, request, settings(connection).projectRef, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "vercel", name: "Vercel",
    matches: isVercelConnection, tools: VERCEL_TOOLS,
    risk: vercelRisk, isCurrent: isCurrentVercelCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      vercelClient(headers, request, settings(connection).teamId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "linkedin", name: "LinkedIn",
    matches: isLinkedInConnection, tools: LINKEDIN_TOOLS,
    risk: linkedInRisk, isCurrent: isCurrentLinkedInCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      linkedInClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "trello", name: "Trello",
    matches: isTrelloConnection, tools: TRELLO_TOOLS,
    risk: trelloRisk, isCurrent: isCurrentTrelloCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      trelloClient(headers, request, settings(connection).consumerKey, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "figma", name: "Figma",
    matches: isFigmaConnection, tools: FIGMA_TOOLS,
    risk: figmaRisk, isCurrent: isCurrentFigmaCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      figmaClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "hubspot", name: "HubSpot",
    matches: isHubspotConnection, tools: HUBSPOT_TOOLS,
    risk: hubspotRisk, isCurrent: isCurrentHubspotCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      hubspotClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "dropbox", name: "Dropbox",
    matches: isDropboxConnection, tools: DROPBOX_TOOLS,
    risk: dropboxRisk, isCurrent: isCurrentDropboxCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      dropboxClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "copper", name: "Copper",
    matches: isCopperConnection, tools: COPPER_TOOLS,
    risk: copperRisk, isCurrent: isCurrentCopperCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      copperClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pandadoc", name: "PandaDoc",
    matches: isPandadocConnection, tools: PANDADOC_TOOLS,
    risk: pandadocRisk, isCurrent: isCurrentPandadocCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pandadocClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "folk", name: "Folk",
    matches: isFolkConnection, tools: FOLK_TOOLS,
    risk: folkRisk, isCurrent: isCurrentFolkCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      folkClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "mailchimp", name: "Mailchimp",
    matches: isMailchimpConnection, tools: MAILCHIMP_TOOLS,
    risk: mailchimpRisk, isCurrent: isCurrentMailchimpCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      mailchimpClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "typeform", name: "Typeform",
    matches: isTypeformConnection, tools: TYPEFORM_TOOLS,
    risk: typeformRisk, isCurrent: isCurrentTypeformCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      typeformClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "survey-monkey", name: "SurveyMonkey",
    matches: isSurveyMonkeyConnection, tools: SURVEY_MONKEY_TOOLS,
    risk: surveyMonkeyRisk, isCurrent: isCurrentSurveyMonkeyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      surveyMonkeyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "mailerlite", name: "MailerLite",
    matches: isMailerLiteConnection, tools: MAILERLITE_TOOLS,
    risk: mailerLiteRisk, isCurrent: isCurrentMailerLiteCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      mailerLiteClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "jotform", name: "Jotform",
    matches: isJotformConnection, tools: JOTFORM_TOOLS,
    risk: jotformRisk, isCurrent: isCurrentJotformCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      jotformClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "kit", name: "Kit",
    matches: isKitConnection, tools: KIT_TOOLS,
    risk: kitRisk, isCurrent: isCurrentKitCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      kitClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "plausible", name: "Plausible",
    matches: isPlausibleConnection, tools: PLAUSIBLE_TOOLS,
    risk: plausibleRisk, isCurrent: isCurrentPlausibleCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      plausibleClient(headers, request, settings(connection).siteId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "canny", name: "Canny",
    matches: isCannyConnection, tools: CANNY_TOOLS,
    risk: cannyRisk, isCurrent: isCurrentCannyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      cannyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "chartmogul", name: "ChartMogul",
    matches: isChartMogulConnection, tools: CHARTMOGUL_TOOLS,
    risk: chartmogulRisk, isCurrent: isCurrentChartMogulCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      chartmogulClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "datadog", name: "Datadog",
    matches: isDatadogConnection, tools: DATADOG_TOOLS,
    risk: datadogRisk, isCurrent: isCurrentDatadogCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      datadogClient(headers, request, settings(connection).site, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "grafana", name: "Grafana",
    matches: isGrafanaConnection, tools: GRAFANA_TOOLS,
    risk: grafanaRisk, isCurrent: isCurrentGrafanaCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      grafanaClient(headers, request, connection.config?.url, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "new-relic", name: "New Relic",
    matches: isNewRelicConnection, tools: NEW_RELIC_TOOLS,
    risk: newRelicRisk, isCurrent: isCurrentNewRelicCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      newRelicClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "statsig", name: "Statsig",
    matches: isStatsigConnection, tools: STATSIG_TOOLS,
    risk: statsigRisk, isCurrent: isCurrentStatsigCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      statsigClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "better-stack", name: "Better Stack",
    matches: isBetterStackConnection, tools: BETTER_STACK_TOOLS,
    risk: betterStackRisk, isCurrent: isCurrentBetterStackCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      betterStackClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "convex", name: "Convex",
    matches: isConvexConnection, tools: CONVEX_TOOLS,
    risk: convexRisk, isCurrent: isCurrentConvexCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      convexClient(resolveConvexBaseUrl(connection.config) ?? "", headers, request, { signal, deadlineAt }),
  },
  {
    sourceTemplateKey: "workos", name: "WorkOS",
    matches: isWorkosConnection, tools: WORKOS_TOOLS,
    risk: workosRisk, isCurrent: isCurrentWorkosCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      workosClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "clerk", name: "Clerk",
    matches: isClerkConnection, tools: CLERK_TOOLS,
    risk: clerkRisk, isCurrent: isCurrentClerkCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      clerkClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "auth0", name: "Auth0",
    matches: isAuth0Connection, tools: AUTH0_TOOLS,
    risk: auth0Risk, isCurrent: isCurrentAuth0CatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      auth0Client(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pinecone", name: "Pinecone",
    matches: isPineconeConnection, tools: PINECONE_TOOLS,
    risk: pineconeRisk, isCurrent: isCurrentPineconeCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pineconeClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "replicate", name: "Replicate",
    matches: isReplicateConnection, tools: REPLICATE_TOOLS,
    risk: replicateRisk, isCurrent: isCurrentReplicateCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      replicateClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "deepgram", name: "Deepgram",
    matches: isDeepgramConnection, tools: DEEPGRAM_TOOLS,
    risk: deepgramRisk, isCurrent: isCurrentDeepgramCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      deepgramClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "loops", name: "Loops",
    matches: isLoopsConnection, tools: LOOPS_TOOLS,
    risk: loopsRisk, isCurrent: isCurrentLoopsCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      loopsClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "onesignal", name: "OneSignal",
    matches: isOneSignalConnection, tools: ONESIGNAL_TOOLS,
    risk: onesignalRisk, isCurrent: isCurrentOneSignalCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      onesignalClient(headers, request, settings(connection).appId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "browserbase", name: "Browserbase",
    matches: isBrowserbaseConnection, tools: BROWSERBASE_TOOLS,
    risk: browserbaseRisk, isCurrent: isCurrentBrowserbaseCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      browserbaseClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "docuseal", name: "DocuSeal",
    matches: isDocusealConnection, tools: DOCUSEAL_TOOLS,
    risk: docusealRisk, isCurrent: isCurrentDocusealCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      docusealClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "eventbrite", name: "Eventbrite",
    matches: isEventbriteConnection, tools: EVENTBRITE_TOOLS,
    risk: eventbriteRisk, isCurrent: isCurrentEventbriteCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      eventbriteClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "mux", name: "Mux",
    matches: isMuxConnection, tools: MUX_TOOLS,
    risk: muxRisk, isCurrent: isCurrentMuxCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      muxClient(headers, request, settings(connection).tokenId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "wistia", name: "Wistia",
    matches: isWistiaConnection, tools: WISTIA_TOOLS,
    risk: wistiaRisk, isCurrent: isCurrentWistiaCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      wistiaClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "toggl", name: "Toggl Track",
    matches: isTogglConnection, tools: TOGGL_TOOLS,
    risk: togglRisk, isCurrent: isCurrentTogglCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      togglClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "harvest", name: "Harvest",
    matches: isHarvestConnection, tools: HARVEST_CATALOG_TOOLS,
    risk: harvestRisk, isCurrent: isCurrentHarvestCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      harvestClient(headers, request, settings(connection).accountId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "gumroad", name: "Gumroad",
    matches: isGumroadConnection, tools: GUMROAD_TOOLS,
    risk: gumroadRisk, isCurrent: isCurrentGumroadCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      gumroadClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "ngrok", name: "ngrok",
    matches: isNgrokConnection, tools: NGROK_TOOLS,
    risk: ngrokRisk, isCurrent: isCurrentNgrokCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ngrokClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "turso", name: "Turso",
    matches: isTursoConnection, tools: TURSO_CATALOG_TOOLS,
    risk: tursoRisk, isCurrent: isCurrentTursoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      tursoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "trigger-dev", name: "Trigger.dev",
    matches: isTriggerDevConnection, tools: TRIGGER_DEV_TOOLS,
    risk: triggerDevRisk, isCurrent: isCurrentTriggerDevCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      triggerDevClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "dataforseo", name: "DataForSEO",
    matches: isDataForSeoConnection, tools: DATAFORSEO_TOOLS,
    risk: dataForSeoRisk, isCurrent: isCurrentDataForSeoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      dataForSeoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "sec-edgar", name: "SEC EDGAR",
    matches: isSecEdgarConnection, tools: SEC_EDGAR_TOOLS,
    risk: secEdgarRisk, isCurrent: isCurrentSecEdgarCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      secEdgarClient(headers, request, settings(connection).contactEmail, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "fibery", name: "Fibery",
    matches: isFiberyConnection, tools: FIBERY_TOOLS,
    risk: fiberyRisk, isCurrent: isCurrentFiberyCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      fiberyClient(headers, request, settings(connection).workspace, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "e2b", name: "E2B",
    matches: isE2bConnection, tools: E2B_TOOLS,
    risk: e2bRisk, isCurrent: isCurrentE2bCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      e2bClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "clockify", name: "Clockify",
    matches: isClockifyConnection, tools: CLOCKIFY_TOOLS,
    risk: clockifyRisk, isCurrent: isCurrentClockifyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      clockifyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "checkly", name: "Checkly",
    matches: isChecklyConnection, tools: CHECKLY_TOOLS,
    risk: checklyRisk, isCurrent: isCurrentChecklyCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      checklyClient(headers, request, settings(connection).accountId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "uptimerobot", name: "UptimeRobot",
    matches: isUptimerobotConnection, tools: UPTIMEROBOT_TOOLS,
    risk: uptimerobotRisk, isCurrent: isCurrentUptimerobotCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      uptimerobotClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "inngest", name: "Inngest",
    matches: isInngestConnection, tools: INNGEST_TOOLS,
    risk: inngestRisk, isCurrent: isCurrentInngestCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      inngestClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "flagsmith", name: "Flagsmith",
    matches: isFlagsmithConnection, tools: FLAGSMITH_CATALOG_TOOLS,
    risk: flagsmithRisk, isCurrent: isCurrentFlagsmithCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      flagsmithClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "rollbar", name: "Rollbar",
    matches: isRollbarConnection, tools: ROLLBAR_TOOLS,
    risk: rollbarRisk, isCurrent: isCurrentRollbarCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      rollbarClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "bugsnag", name: "Bugsnag",
    matches: isBugsnagConnection, tools: BUGSNAG_TOOLS,
    risk: bugsnagRisk, isCurrent: isCurrentBugsnagCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      bugsnagClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "capsule-crm", name: "Capsule CRM",
    matches: isCapsuleCrmConnection, tools: CAPSULE_CRM_TOOLS,
    risk: capsuleCrmRisk, isCurrent: isCurrentCapsuleCrmCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      capsuleCrmClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "buttondown", name: "Buttondown",
    matches: isButtondownConnection, tools: BUTTONDOWN_TOOLS,
    risk: buttondownRisk, isCurrent: isCurrentButtondownCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      buttondownClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "emailoctopus", name: "EmailOctopus",
    matches: isEmailoctopusConnection, tools: EMAILOCTOPUS_TOOLS,
    risk: emailoctopusRisk, isCurrent: isCurrentEmailoctopusCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      emailoctopusClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "instatus", name: "Instatus",
    matches: isInstatusConnection, tools: INSTATUS_TOOLS,
    risk: instatusRisk, isCurrent: isCurrentInstatusCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      instatusClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "weaviate", name: "Weaviate Cloud",
    matches: isWeaviateConnection, tools: WEAVIATE_TOOLS,
    risk: weaviateRisk, isCurrent: isCurrentWeaviateCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      weaviateClient(headers, request, settings(connection).clusterHost, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "descope", name: "Descope",
    matches: isDescopeConnection, tools: DESCOPE_TOOLS,
    risk: descopeRisk, isCurrent: isCurrentDescopeCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      descopeClient(headers, request, settings(connection).projectId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "svix", name: "Svix",
    matches: isSvixConnection, tools: SVIX_TOOLS,
    risk: svixRisk, isCurrent: isCurrentSvixCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      svixClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "courier", name: "Courier",
    matches: isCourierConnection, tools: COURIER_TOOLS,
    risk: courierRisk, isCurrent: isCurrentCourierCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      courierClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "meilisearch", name: "Meilisearch",
    matches: isMeilisearchConnection, tools: MEILISEARCH_TOOLS,
    risk: meilisearchRisk, isCurrent: isCurrentMeilisearchCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      meilisearchClient(headers, request, settings(connection).projectHost, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "liveblocks", name: "Liveblocks",
    matches: isLiveblocksConnection, tools: LIVEBLOCKS_TOOLS,
    risk: liveblocksRisk, isCurrent: isCurrentLiveblocksCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      liveblocksClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "stytch", name: "Stytch",
    matches: isStytchConnection, tools: STYTCH_TOOLS,
    risk: stytchRisk, isCurrent: isCurrentStytchCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      stytchClient(headers, request, settings(connection).projectId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "novu", name: "Novu",
    matches: isNovuConnection, tools: NOVU_TOOLS,
    risk: novuRisk, isCurrent: isCurrentNovuCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      novuClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pusher", name: "Pusher",
    matches: isPusherConnection, tools: PUSHER_TOOLS,
    risk: pusherRisk, isCurrent: isCurrentPusherCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pusherClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "bunny-net", name: "Bunny.net",
    matches: isBunnyNetConnection, tools: BUNNY_NET_TOOLS,
    risk: bunnyNetRisk, isCurrent: isCurrentBunnyNetCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      bunnyNetClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "nhost", name: "Nhost",
    matches: isNhostConnection, tools: NHOST_TOOLS,
    risk: nhostRisk, isCurrent: isCurrentNhostCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      nhostClient(headers, request, settings(connection).subdomain, settings(connection).region, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "salesflare", name: "Salesflare",
    matches: isSalesflareConnection, tools: SALESFLARE_TOOLS,
    risk: salesflareRisk, isCurrent: isCurrentSalesflareCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      salesflareClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "savvycal", name: "SavvyCal",
    matches: isSavvyCalConnection, tools: SAVVYCAL_TOOLS,
    risk: savvyCalRisk, isCurrent: isCurrentSavvyCalCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      savvyCalClient(headers, request, signal, deadlineAt),
  },
];

export function restConnectorFor(connection: Connection): RestConnector | undefined {
  return REST_CONNECTORS.find(connector => connector.matches(connection));
}
