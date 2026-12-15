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
];

export function restConnectorFor(connection: Connection): RestConnector | undefined {
  return REST_CONNECTORS.find(connector => connector.matches(connection));
}
