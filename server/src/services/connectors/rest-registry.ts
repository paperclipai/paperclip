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
import { CROWDIN_TOOLS, isCrowdinConnection, isCurrentCrowdinCatalogEntry, crowdinClient, crowdinRisk } from "./crowdin/index.js";
import { PUBMED_TOOLS, isPubmedConnection, isCurrentPubmedCatalogEntry, pubmedClient, pubmedRisk } from "./pubmed/index.js";
import {
  CLINICALTRIALS_GOV_TOOLS,
  isClinicalTrialsGovConnection,
  isCurrentClinicalTrialsGovCatalogEntry,
  clinicalTrialsGovClient,
  clinicalTrialsGovRisk,
} from "./clinicaltrials-gov/index.js";
import { SEMANTIC_SCHOLAR_TOOLS, isSemanticScholarConnection, isCurrentSemanticScholarCatalogEntry, semanticScholarClient, semanticScholarRisk } from "./semantic-scholar/index.js";
import { COINGECKO_TOOLS, isCoingeckoConnection, isCurrentCoingeckoCatalogEntry, coingeckoClient, coingeckoRisk } from "./coingecko/index.js";
import { ZENODO_TOOLS, isZenodoConnection, isCurrentZenodoCatalogEntry, zenodoClient, zenodoRisk } from "./zenodo/index.js";
import { FIGSHARE_TOOLS, isFigshareConnection, isCurrentFigshareCatalogEntry, figshareClient, figshareRisk } from "./figshare/index.js";
import { DEV_TO_TOOLS, isDevToConnection, isCurrentDevToCatalogEntry, devToClient, devToRisk } from "./dev-to/index.js";
import { ZEPLIN_TOOLS, isZeplinConnection, isCurrentZeplinCatalogEntry, zeplinClient, zeplinRisk } from "./zeplin/index.js";
import { STORYBLOK_TOOLS, isStoryblokConnection, isCurrentStoryblokCatalogEntry, storyblokClient, storyblokRisk } from "./storyblok/index.js";
import { PRINTIFY_TOOLS, isPrintifyConnection, isCurrentPrintifyCatalogEntry, printifyClient, printifyRisk } from "./printify/index.js";
import { SHIPPO_CATALOG_TOOLS, isShippoConnection, isCurrentShippoCatalogEntry, shippoClient, shippoRisk } from "./shippo/index.js";
import { ALPHA_VANTAGE_TOOLS, isAlphaVantageConnection, isCurrentAlphaVantageCatalogEntry, alphaVantageClient, alphaVantageRisk } from "./alpha-vantage/index.js";
import { COINMARKETCAP_TOOLS, isCoinmarketcapConnection, isCurrentCoinmarketcapCatalogEntry, coinmarketcapClient, coinmarketcapRisk } from "./coinmarketcap/index.js";
import { TWELVE_DATA_CATALOG_TOOLS, isTwelveDataConnection, isCurrentTwelveDataCatalogEntry, twelveDataClient, twelveDataRisk } from "./twelve-data/index.js";
import { CLOUDCONVERT_TOOLS, isCloudconvertConnection, isCurrentCloudconvertCatalogEntry, cloudconvertClient, cloudconvertRisk } from "./cloudconvert/index.js";
import { CONVERTAPI_TOOLS, isConvertapiConnection, isCurrentConvertapiCatalogEntry, convertapiClient, convertapiRisk } from "./convertapi/index.js";
import { ZEROBOUNCE_TOOLS, isZeroBounceConnection, isCurrentZeroBounceCatalogEntry, zerobounceClient, zerobounceRisk } from "./zerobounce/index.js";
import { HCTI_CATALOG_TOOLS, isHctiConnection, isCurrentHctiCatalogEntry, hctiClient, hctiRisk } from "./htmlcss-to-image/index.js";
import { VISUALPING_TOOLS, isVisualpingConnection, isCurrentVisualpingCatalogEntry, visualpingClient, visualpingRisk } from "./visualping/index.js";
import { HYGRAPH_TOOLS, isHygraphConnection, isCurrentHygraphCatalogEntry, hygraphClient, hygraphRisk } from "./hygraph/index.js";
import { TEMPLATED_TOOLS, isTemplatedConnection, isCurrentTemplatedCatalogEntry, templatedClient, templatedRisk } from "./templated/index.js";
import { OLOSTEP_TOOLS, isOlostepConnection, isCurrentOlostepCatalogEntry, olostepClient, olostepRisk } from "./olostep/index.js";
import { ORSHOT_TOOLS, isOrshotConnection, isCurrentOrshotCatalogEntry, orshotClient, orshotRisk } from "./orshot/index.js";
import { REFINER_TOOLS, isRefinerConnection, isCurrentRefinerCatalogEntry, refinerClient, refinerRisk } from "./refiner/index.js";
import { PDF4ME_TOOLS, isPdf4meConnection, isCurrentPdf4meCatalogEntry, pdf4meClient, pdf4meRisk } from "./pdf4me/index.js";
import { FINNHUB_TOOLS, isFinnhubConnection, isCurrentFinnhubCatalogEntry, finnhubClient, finnhubRisk } from "./finnhub/index.js";
import { SHORT_IO_TOOLS, isShortIoConnection, isCurrentShortIoCatalogEntry, shortIoClient, shortIoRisk } from "./short-io/index.js";
import { SURVICATE_TOOLS, isSurvicateConnection, isCurrentSurvicateCatalogEntry, survicateClient, survicateRisk } from "./survicate/index.js";
import { SERPER_TOOLS, isSerperConnection, isCurrentSerperCatalogEntry, serperClient, serperRisk } from "./serper/index.js";
import { PEOPLEDATALABS_TOOLS, isPeopledatalabsConnection, isCurrentPeopledatalabsCatalogEntry, peopledatalabsClient, peopledatalabsRisk } from "./peopledatalabs/index.js";
import { PROSPEO_TOOLS, isProspeoConnection, isCurrentProspeoCatalogEntry, prospeoClient, prospeoRisk } from "./prospeo/index.js";
import { ROCKET_REACH_TOOLS, isRocketReachConnection, isCurrentRocketReachCatalogEntry, rocketReachClient, rocketReachRisk } from "./rocket-reach/index.js";
import { TYPEBOT_TOOLS, isTypebotConnection, isCurrentTypebotCatalogEntry, typebotClient, typebotRisk } from "./typebot/index.js";
import { TINYURL_TOOLS, isTinyurlConnection, isCurrentTinyurlCatalogEntry, tinyurlClient, tinyurlRisk } from "./tinyurl/index.js";
import { REBRANDLY_TOOLS, isRebrandlyConnection, isCurrentRebrandlyCatalogEntry, rebrandlyClient, rebrandlyRisk } from "./rebrandly/index.js";
import { UNSPLASH_TOOLS, isUnsplashConnection, isCurrentUnsplashCatalogEntry, unsplashClient, unsplashRisk } from "./unsplash/index.js";
import { IPINFO_TOOLS, isIpinfoConnection, isCurrentIpinfoCatalogEntry, ipinfoClient, ipinfoRisk } from "./ipinfo/index.js";
import { GIPHY_TOOLS, isGiphyConnection, isCurrentGiphyCatalogEntry, giphyClient, giphyRisk } from "./giphy/index.js";
import { SCRAPINGBEE_TOOLS, isScrapingbeeConnection, isCurrentScrapingbeeCatalogEntry, scrapingbeeClient, scrapingbeeRisk } from "./scrapingbee/index.js";
import { WEATHERAPI_TOOLS, isWeatherApiConnection, isCurrentWeatherApiCatalogEntry, weatherapiClient, weatherapiRisk } from "./weatherapi/index.js";
import { POLYGON_IO_TOOLS, isPolygonIoConnection, isCurrentPolygonIoCatalogEntry, polygonIoClient, polygonIoRisk } from "./polygon-io/index.js";
import { HEALTHCHECKS_TOOLS, isHealthchecksConnection, isCurrentHealthchecksCatalogEntry, healthchecksClient, healthchecksRisk } from "./healthchecks/index.js";
import { CRON_JOB_ORG_TOOLS, isCronJobOrgConnection, isCurrentCronJobOrgCatalogEntry, cronJobOrgClient, cronJobOrgRisk } from "./cron-job-org/index.js";
import { TMDB_TOOLS, isTmdbConnection, isCurrentTmdbCatalogEntry, tmdbClient, tmdbRisk } from "./tmdb/index.js";
import { ABSTRACTAPI_TOOLS, isAbstractApiConnection, isCurrentAbstractApiCatalogEntry, abstractApiClient, abstractApiRisk } from "./abstractapi/index.js";
import { MICROLINK_TOOLS, isMicrolinkConnection, isCurrentMicrolinkCatalogEntry, microlinkClient, microlinkRisk } from "./microlink/index.js";
import { OPEN_LIBRARY_TOOLS, isOpenLibraryConnection, isCurrentOpenLibraryCatalogEntry, openLibraryClient, openLibraryRisk } from "./open-library/index.js";
import { BASEROW_TOOLS, isBaserowConnection, isCurrentBaserowCatalogEntry, baserowClient, baserowRisk } from "./baserow/index.js";
import { NOCODB_TOOLS, isNocoDbConnection, isCurrentNocoDbCatalogEntry, nocodbClient, nocodbRisk } from "./nocodb/index.js";
import { BRANDFETCH_TOOLS, isBrandfetchConnection, isCurrentBrandfetchCatalogEntry, brandfetchClient, brandfetchRisk } from "./brandfetch/index.js";
import { NEWSDATA_TOOLS, isNewsdataConnection, isCurrentNewsdataCatalogEntry, newsdataClient, newsdataRisk } from "./newsdata-io/index.js";
import { GNEWS_TOOLS, isGnewsConnection, isCurrentGnewsCatalogEntry, gnewsClient, gnewsRisk } from "./gnews/index.js";
import { IPGEOLOCATION_TOOLS, isIpGeolocationConnection, isCurrentIpGeolocationCatalogEntry, ipgeolocationClient, ipgeolocationRisk } from "./ipgeolocation/index.js";
import { EXCHANGERATE_TOOLS, isExchangerateConnection, isCurrentExchangerateCatalogEntry, exchangerateClient, exchangerateRisk } from "./exchangerate-api/index.js";
import { AFTERSHIP_TOOLS, isAfterShipConnection, isCurrentAfterShipCatalogEntry, aftershipClient, aftershipRisk } from "./aftership/index.js";
import {
  SCREENSHOTONE_TOOLS,
  isScreenshotOneConnection,
  isCurrentScreenshotOneCatalogEntry,
  screenshotOneClient,
  screenshotOneRisk,
} from "./screenshotone/index.js";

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
  {
    sourceTemplateKey: "crowdin", name: "Crowdin",
    matches: isCrowdinConnection, tools: CROWDIN_TOOLS,
    risk: crowdinRisk, isCurrent: isCurrentCrowdinCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      crowdinClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pubmed", name: "PubMed",
    matches: isPubmedConnection, tools: PUBMED_TOOLS,
    risk: pubmedRisk, isCurrent: isCurrentPubmedCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pubmedClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "clinicaltrials-gov", name: "ClinicalTrials.gov",
    matches: isClinicalTrialsGovConnection, tools: CLINICALTRIALS_GOV_TOOLS,
    risk: clinicalTrialsGovRisk, isCurrent: isCurrentClinicalTrialsGovCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      clinicalTrialsGovClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "semantic-scholar", name: "Semantic Scholar",
    matches: isSemanticScholarConnection, tools: SEMANTIC_SCHOLAR_TOOLS,
    risk: semanticScholarRisk, isCurrent: isCurrentSemanticScholarCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      semanticScholarClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "coingecko", name: "CoinGecko",
    matches: isCoingeckoConnection, tools: COINGECKO_TOOLS,
    risk: coingeckoRisk, isCurrent: isCurrentCoingeckoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      coingeckoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "zenodo", name: "Zenodo",
    matches: isZenodoConnection, tools: ZENODO_TOOLS,
    risk: zenodoRisk, isCurrent: isCurrentZenodoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      zenodoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "figshare", name: "Figshare",
    matches: isFigshareConnection, tools: FIGSHARE_TOOLS,
    risk: figshareRisk, isCurrent: isCurrentFigshareCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      figshareClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "dev-to", name: "DEV.to",
    matches: isDevToConnection, tools: DEV_TO_TOOLS,
    risk: devToRisk, isCurrent: isCurrentDevToCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      devToClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "zeplin", name: "Zeplin",
    matches: isZeplinConnection, tools: ZEPLIN_TOOLS,
    risk: zeplinRisk, isCurrent: isCurrentZeplinCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      zeplinClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "storyblok", name: "Storyblok",
    matches: isStoryblokConnection, tools: STORYBLOK_TOOLS,
    risk: storyblokRisk, isCurrent: isCurrentStoryblokCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      storyblokClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "printify", name: "Printify",
    matches: isPrintifyConnection, tools: PRINTIFY_TOOLS,
    risk: printifyRisk, isCurrent: isCurrentPrintifyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      printifyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "shippo", name: "Shippo",
    matches: isShippoConnection, tools: SHIPPO_CATALOG_TOOLS,
    risk: shippoRisk, isCurrent: isCurrentShippoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      shippoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "alpha-vantage", name: "Alpha Vantage",
    matches: isAlphaVantageConnection, tools: ALPHA_VANTAGE_TOOLS,
    risk: alphaVantageRisk, isCurrent: isCurrentAlphaVantageCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      alphaVantageClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "coinmarketcap", name: "CoinMarketCap",
    matches: isCoinmarketcapConnection, tools: COINMARKETCAP_TOOLS,
    risk: coinmarketcapRisk, isCurrent: isCurrentCoinmarketcapCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      coinmarketcapClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "twelve-data", name: "Twelve Data",
    matches: isTwelveDataConnection, tools: TWELVE_DATA_CATALOG_TOOLS,
    risk: twelveDataRisk, isCurrent: isCurrentTwelveDataCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      twelveDataClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "cloudconvert", name: "CloudConvert",
    matches: isCloudconvertConnection, tools: CLOUDCONVERT_TOOLS,
    risk: cloudconvertRisk, isCurrent: isCurrentCloudconvertCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      cloudconvertClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "convertapi", name: "ConvertAPI",
    matches: isConvertapiConnection, tools: CONVERTAPI_TOOLS,
    risk: convertapiRisk, isCurrent: isCurrentConvertapiCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      convertapiClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "zerobounce", name: "ZeroBounce",
    matches: isZeroBounceConnection, tools: ZEROBOUNCE_TOOLS,
    risk: zerobounceRisk, isCurrent: isCurrentZeroBounceCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      zerobounceClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "htmlcss-to-image", name: "HTML/CSS to Image",
    matches: isHctiConnection, tools: HCTI_CATALOG_TOOLS,
    risk: hctiRisk, isCurrent: isCurrentHctiCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      hctiClient(headers, request, settings(connection).userId, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "visualping", name: "Visualping",
    matches: isVisualpingConnection, tools: VISUALPING_TOOLS,
    risk: visualpingRisk, isCurrent: isCurrentVisualpingCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      visualpingClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "hygraph", name: "Hygraph",
    matches: isHygraphConnection, tools: HYGRAPH_TOOLS,
    risk: hygraphRisk, isCurrent: isCurrentHygraphCatalogEntry,
    client: (connection, headers, request, signal, deadlineAt) =>
      hygraphClient(headers, request, settings(connection).contentEndpoint, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "templated", name: "Templated",
    matches: isTemplatedConnection, tools: TEMPLATED_TOOLS,
    risk: templatedRisk, isCurrent: isCurrentTemplatedCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      templatedClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "olostep", name: "Olostep",
    matches: isOlostepConnection, tools: OLOSTEP_TOOLS,
    risk: olostepRisk, isCurrent: isCurrentOlostepCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      olostepClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "orshot", name: "Orshot",
    matches: isOrshotConnection, tools: ORSHOT_TOOLS,
    risk: orshotRisk, isCurrent: isCurrentOrshotCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      orshotClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "refiner", name: "Refiner",
    matches: isRefinerConnection, tools: REFINER_TOOLS,
    risk: refinerRisk, isCurrent: isCurrentRefinerCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      refinerClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pdf4me", name: "PDF4me",
    matches: isPdf4meConnection, tools: PDF4ME_TOOLS,
    risk: pdf4meRisk, isCurrent: isCurrentPdf4meCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pdf4meClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "finnhub", name: "Finnhub",
    matches: isFinnhubConnection, tools: FINNHUB_TOOLS,
    risk: finnhubRisk, isCurrent: isCurrentFinnhubCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      finnhubClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "short-io", name: "Short.io",
    matches: isShortIoConnection, tools: SHORT_IO_TOOLS,
    risk: shortIoRisk, isCurrent: isCurrentShortIoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      shortIoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "survicate", name: "Survicate",
    matches: isSurvicateConnection, tools: SURVICATE_TOOLS,
    risk: survicateRisk, isCurrent: isCurrentSurvicateCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      survicateClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "serper", name: "Serper",
    matches: isSerperConnection, tools: SERPER_TOOLS,
    risk: serperRisk, isCurrent: isCurrentSerperCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      serperClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "peopledatalabs", name: "People Data Labs",
    matches: isPeopledatalabsConnection, tools: PEOPLEDATALABS_TOOLS,
    risk: peopledatalabsRisk, isCurrent: isCurrentPeopledatalabsCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      peopledatalabsClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "prospeo", name: "Prospeo",
    matches: isProspeoConnection, tools: PROSPEO_TOOLS,
    risk: prospeoRisk, isCurrent: isCurrentProspeoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      prospeoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "rocket-reach", name: "RocketReach",
    matches: isRocketReachConnection, tools: ROCKET_REACH_TOOLS,
    risk: rocketReachRisk, isCurrent: isCurrentRocketReachCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      rocketReachClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "typebot", name: "Typebot",
    matches: isTypebotConnection, tools: TYPEBOT_TOOLS,
    risk: typebotRisk, isCurrent: isCurrentTypebotCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      typebotClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "tinyurl", name: "TinyURL",
    matches: isTinyurlConnection, tools: TINYURL_TOOLS,
    risk: tinyurlRisk, isCurrent: isCurrentTinyurlCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      tinyurlClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "rebrandly", name: "Rebrandly",
    matches: isRebrandlyConnection, tools: REBRANDLY_TOOLS,
    risk: rebrandlyRisk, isCurrent: isCurrentRebrandlyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      rebrandlyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "unsplash", name: "Unsplash",
    matches: isUnsplashConnection, tools: UNSPLASH_TOOLS,
    risk: unsplashRisk, isCurrent: isCurrentUnsplashCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      unsplashClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "ipinfo", name: "IPinfo",
    matches: isIpinfoConnection, tools: IPINFO_TOOLS,
    risk: ipinfoRisk, isCurrent: isCurrentIpinfoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ipinfoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "giphy", name: "GIPHY",
    matches: isGiphyConnection, tools: GIPHY_TOOLS,
    risk: giphyRisk, isCurrent: isCurrentGiphyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      giphyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "scrapingbee", name: "ScrapingBee",
    matches: isScrapingbeeConnection, tools: SCRAPINGBEE_TOOLS,
    risk: scrapingbeeRisk, isCurrent: isCurrentScrapingbeeCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      scrapingbeeClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "weatherapi", name: "WeatherAPI",
    matches: isWeatherApiConnection, tools: WEATHERAPI_TOOLS,
    risk: weatherapiRisk, isCurrent: isCurrentWeatherApiCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      weatherapiClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "polygon-io", name: "Polygon.io",
    matches: isPolygonIoConnection, tools: POLYGON_IO_TOOLS,
    risk: polygonIoRisk, isCurrent: isCurrentPolygonIoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      polygonIoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "healthchecks", name: "Healthchecks.io",
    matches: isHealthchecksConnection, tools: HEALTHCHECKS_TOOLS,
    risk: healthchecksRisk, isCurrent: isCurrentHealthchecksCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      healthchecksClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "cron-job-org", name: "cron-job.org",
    matches: isCronJobOrgConnection, tools: CRON_JOB_ORG_TOOLS,
    risk: cronJobOrgRisk, isCurrent: isCurrentCronJobOrgCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      cronJobOrgClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "tmdb", name: "TMDB",
    matches: isTmdbConnection, tools: TMDB_TOOLS,
    risk: tmdbRisk, isCurrent: isCurrentTmdbCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      tmdbClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "abstractapi", name: "Abstract API",
    matches: isAbstractApiConnection, tools: ABSTRACTAPI_TOOLS,
    risk: abstractApiRisk, isCurrent: isCurrentAbstractApiCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      abstractApiClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "microlink", name: "Microlink",
    matches: isMicrolinkConnection, tools: MICROLINK_TOOLS,
    risk: microlinkRisk, isCurrent: isCurrentMicrolinkCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      microlinkClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "open-library", name: "Open Library",
    matches: isOpenLibraryConnection, tools: OPEN_LIBRARY_TOOLS,
    risk: openLibraryRisk, isCurrent: isCurrentOpenLibraryCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      openLibraryClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "baserow", name: "Baserow",
    matches: isBaserowConnection, tools: BASEROW_TOOLS,
    risk: baserowRisk, isCurrent: isCurrentBaserowCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      baserowClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "nocodb", name: "NocoDB",
    matches: isNocoDbConnection, tools: NOCODB_TOOLS,
    risk: nocodbRisk, isCurrent: isCurrentNocoDbCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      nocodbClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "brandfetch", name: "Brandfetch",
    matches: isBrandfetchConnection, tools: BRANDFETCH_TOOLS,
    risk: brandfetchRisk, isCurrent: isCurrentBrandfetchCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      brandfetchClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "newsdata-io", name: "NewsData.io",
    matches: isNewsdataConnection, tools: NEWSDATA_TOOLS,
    risk: newsdataRisk, isCurrent: isCurrentNewsdataCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      newsdataClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "gnews", name: "GNews",
    matches: isGnewsConnection, tools: GNEWS_TOOLS,
    risk: gnewsRisk, isCurrent: isCurrentGnewsCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      gnewsClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "ipgeolocation", name: "IPGeolocation",
    matches: isIpGeolocationConnection, tools: IPGEOLOCATION_TOOLS,
    risk: ipgeolocationRisk, isCurrent: isCurrentIpGeolocationCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ipgeolocationClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "exchangerate-api", name: "ExchangeRate-API",
    matches: isExchangerateConnection, tools: EXCHANGERATE_TOOLS,
    risk: exchangerateRisk, isCurrent: isCurrentExchangerateCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      exchangerateClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "aftership", name: "AfterShip",
    matches: isAfterShipConnection, tools: AFTERSHIP_TOOLS,
    risk: aftershipRisk, isCurrent: isCurrentAfterShipCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      aftershipClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "screenshotone", name: "ScreenshotOne",
    matches: isScreenshotOneConnection, tools: SCREENSHOTONE_TOOLS,
    risk: screenshotOneRisk, isCurrent: isCurrentScreenshotOneCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      screenshotOneClient(headers, request, signal, deadlineAt),
  },
];

export function restConnectorFor(connection: Connection): RestConnector | undefined {
  return REST_CONNECTORS.find(connector => connector.matches(connection));
}
