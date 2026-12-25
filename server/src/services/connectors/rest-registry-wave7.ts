import type { RestConnector } from "./rest-registry.js";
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

export const WAVE7_REST_CONNECTORS: RestConnector[] = [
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
