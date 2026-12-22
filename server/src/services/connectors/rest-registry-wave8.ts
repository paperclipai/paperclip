import type { RestConnector } from "./rest-registry.js";
import { BROWSERLESS_TOOLS, isBrowserlessConnection, isCurrentBrowserlessCatalogEntry, browserlessClient, browserlessRisk } from "./browserless/index.js";
import { KICKBOX_TOOLS, isKickboxConnection, isCurrentKickboxCatalogEntry, kickboxClient, kickboxRisk } from "./kickbox/index.js";
import { CURRENCYFREAKS_TOOLS, isCurrencyFreaksConnection, isCurrentCurrencyFreaksCatalogEntry, currencyfreaksClient, currencyfreaksRisk } from "./currencyfreaks/index.js";
import {
  OPEN_PAGERANK_TOOLS,
  isOpenPageRankConnection,
  isCurrentOpenPageRankCatalogEntry,
  openPageRankClient,
  openPageRankRisk,
} from "./open-pagerank/index.js";
import {
  PIXABAY_TOOLS,
  isPixabayConnection,
  isCurrentPixabayCatalogEntry,
  pixabayClient,
  pixabayRisk,
} from "./pixabay/index.js";
import { URLSCAN_TOOLS, isUrlscanConnection, isCurrentUrlscanCatalogEntry, urlscanClient, urlscanRisk } from "./urlscan/index.js";
import { CRONITOR_TOOLS, isCronitorConnection, isCurrentCronitorCatalogEntry, cronitorClient, cronitorRisk } from "./cronitor/index.js";
import { NTFY_TOOLS, isNtfyConnection, isCurrentNtfyCatalogEntry, ntfyClient, ntfyRisk } from "./ntfy/index.js";
import { FIXER_TOOLS, isFixerConnection, isCurrentFixerCatalogEntry, fixerClient, fixerRisk } from "./fixer/index.js";
import { MEDIASTACK_TOOLS, isMediastackConnection, isCurrentMediastackCatalogEntry, mediastackClient, mediastackRisk } from "./mediastack/index.js";
import { IPSTACK_TOOLS, isIpstackConnection, isCurrentIpstackCatalogEntry, ipstackClient, ipstackRisk } from "./ipstack/index.js";
import {
  NUMVERIFY_TOOLS,
  isNumverifyConnection,
  isCurrentNumverifyCatalogEntry,
  numverifyClient,
  numverifyRisk,
} from "./apilayer-numverify/index.js";
import { OH_DEAR_TOOLS, isOhDearConnection, isCurrentOhDearCatalogEntry, ohDearClient, ohDearRisk } from "./oh-dear/index.js";
import { MAILBOXLAYER_TOOLS, isMailboxlayerConnection, isCurrentMailboxlayerCatalogEntry, mailboxlayerClient, mailboxlayerRisk } from "./mailboxlayer/index.js";
import { WHOISXML_TOOLS, isWhoisXmlConnection, isCurrentWhoisXmlCatalogEntry, whoisXmlClient, whoisXmlRisk } from "./whoisxml/index.js";
import { URLBOX_TOOLS, isUrlboxConnection, isCurrentUrlboxCatalogEntry, urlboxClient, urlboxRisk } from "./urlbox/index.js";
import {
  SHODAN_TOOLS,
  isCurrentShodanCatalogEntry,
  isShodanConnection,
  shodanClient,
  shodanRisk,
} from "./shodan/index.js";
import { IMGBB_TOOLS, isImgBbConnection, isCurrentImgBbCatalogEntry, imgBbClient, imgBbRisk } from "./imgbb/index.js";
import { DIFFBOT_TOOLS, isDiffbotConnection, isCurrentDiffbotCatalogEntry, diffbotClient, diffbotRisk } from "./diffbot/index.js";
import { WIKIPEDIA_TOOLS, isWikipediaConnection, isCurrentWikipediaCatalogEntry, wikipediaClient, wikipediaRisk } from "./wikipedia/index.js";
import { HACKER_NEWS_TOOLS, isHackerNewsConnection, isCurrentHackerNewsCatalogEntry, hackerNewsClient, hackerNewsRisk } from "./hacker-news/index.js";
import { WORLD_BANK_TOOLS, isWorldBankConnection, isCurrentWorldBankCatalogEntry, worldBankClient, worldBankRisk } from "./world-bank/index.js";
import { OPENALEX_TOOLS, isOpenAlexConnection, isCurrentOpenAlexCatalogEntry, openalexClient, openalexRisk } from "./openalex/index.js";
import { NPM_REGISTRY_TOOLS, isNpmRegistryConnection, isCurrentNpmRegistryCatalogEntry, npmRegistryClient, npmRegistryRisk } from "./npm-registry/index.js";
import { OPEN_METEO_TOOLS, isOpenMeteoConnection, isCurrentOpenMeteoCatalogEntry, openMeteoClient, openMeteoRisk } from "./open-meteo/index.js";
import { SCRAPINGANT_TOOLS, isScrapingAntConnection, isCurrentScrapingAntCatalogEntry, scrapingantClient, scrapingantRisk } from "./scrapingant/index.js";
import { GEOAPIFY_TOOLS, isGeoapifyConnection, isCurrentGeoapifyCatalogEntry, geoapifyClient, geoapifyRisk } from "./geoapify/index.js";
import { POSITIONSTACK_TOOLS, isPositionstackConnection, isCurrentPositionstackCatalogEntry, positionstackClient, positionstackRisk } from "./positionstack/index.js";
import { CROSSREF_TOOLS, isCrossrefConnection, isCurrentCrossrefCatalogEntry, crossrefClient, crossrefRisk } from "./crossref/index.js";
import { OPENCAGE_TOOLS, isOpenCageConnection, isCurrentOpenCageCatalogEntry, openCageClient, openCageRisk } from "./opencage/index.js";
import { MARKETSTACK_TOOLS, isMarketstackConnection, isCurrentMarketstackCatalogEntry, marketstackClient, marketstackRisk } from "./marketstack/index.js";

export const WAVE8_REST_CONNECTORS: RestConnector[] = [
  {
    sourceTemplateKey: "browserless", name: "Browserless",
    matches: isBrowserlessConnection, tools: BROWSERLESS_TOOLS,
    risk: browserlessRisk, isCurrent: isCurrentBrowserlessCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      browserlessClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "kickbox", name: "Kickbox",
    matches: isKickboxConnection, tools: KICKBOX_TOOLS,
    risk: kickboxRisk, isCurrent: isCurrentKickboxCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      kickboxClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "currencyfreaks", name: "CurrencyFreaks",
    matches: isCurrencyFreaksConnection, tools: CURRENCYFREAKS_TOOLS,
    risk: currencyfreaksRisk, isCurrent: isCurrentCurrencyFreaksCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      currencyfreaksClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "open-pagerank", name: "Open PageRank",
    matches: isOpenPageRankConnection, tools: OPEN_PAGERANK_TOOLS,
    risk: openPageRankRisk, isCurrent: isCurrentOpenPageRankCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      openPageRankClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "pixabay", name: "Pixabay",
    matches: isPixabayConnection, tools: PIXABAY_TOOLS,
    risk: pixabayRisk, isCurrent: isCurrentPixabayCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      pixabayClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "urlscan", name: "urlscan.io",
    matches: isUrlscanConnection, tools: URLSCAN_TOOLS,
    risk: urlscanRisk, isCurrent: isCurrentUrlscanCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      urlscanClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "cronitor", name: "Cronitor",
    matches: isCronitorConnection, tools: CRONITOR_TOOLS,
    risk: cronitorRisk, isCurrent: isCurrentCronitorCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      cronitorClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "ntfy", name: "ntfy",
    matches: isNtfyConnection, tools: NTFY_TOOLS,
    risk: ntfyRisk, isCurrent: isCurrentNtfyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ntfyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "fixer", name: "Fixer",
    matches: isFixerConnection, tools: FIXER_TOOLS,
    risk: fixerRisk, isCurrent: isCurrentFixerCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      fixerClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "mediastack", name: "Mediastack",
    matches: isMediastackConnection, tools: MEDIASTACK_TOOLS,
    risk: mediastackRisk, isCurrent: isCurrentMediastackCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      mediastackClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "ipstack", name: "ipstack",
    matches: isIpstackConnection, tools: IPSTACK_TOOLS,
    risk: ipstackRisk, isCurrent: isCurrentIpstackCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ipstackClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "apilayer-numverify", name: "Numverify",
    matches: isNumverifyConnection, tools: NUMVERIFY_TOOLS,
    risk: numverifyRisk, isCurrent: isCurrentNumverifyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      numverifyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "oh-dear", name: "Oh Dear",
    matches: isOhDearConnection, tools: OH_DEAR_TOOLS,
    risk: ohDearRisk, isCurrent: isCurrentOhDearCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      ohDearClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "mailboxlayer", name: "Mailboxlayer",
    matches: isMailboxlayerConnection, tools: MAILBOXLAYER_TOOLS,
    risk: mailboxlayerRisk, isCurrent: isCurrentMailboxlayerCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      mailboxlayerClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "whoisxml", name: "WhoisXML API",
    matches: isWhoisXmlConnection, tools: WHOISXML_TOOLS,
    risk: whoisXmlRisk, isCurrent: isCurrentWhoisXmlCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      whoisXmlClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "urlbox", name: "Urlbox",
    matches: isUrlboxConnection, tools: URLBOX_TOOLS,
    risk: urlboxRisk, isCurrent: isCurrentUrlboxCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      urlboxClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "shodan", name: "Shodan",
    matches: isShodanConnection, tools: SHODAN_TOOLS,
    risk: shodanRisk, isCurrent: isCurrentShodanCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      shodanClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "imgbb", name: "ImgBB",
    matches: isImgBbConnection, tools: IMGBB_TOOLS,
    risk: imgBbRisk, isCurrent: isCurrentImgBbCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      imgBbClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "diffbot", name: "Diffbot",
    matches: isDiffbotConnection, tools: DIFFBOT_TOOLS,
    risk: diffbotRisk, isCurrent: isCurrentDiffbotCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      diffbotClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "wikipedia", name: "Wikipedia",
    matches: isWikipediaConnection, tools: WIKIPEDIA_TOOLS,
    risk: wikipediaRisk, isCurrent: isCurrentWikipediaCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      wikipediaClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "hacker-news", name: "Hacker News",
    matches: isHackerNewsConnection, tools: HACKER_NEWS_TOOLS,
    risk: hackerNewsRisk, isCurrent: isCurrentHackerNewsCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      hackerNewsClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "world-bank", name: "World Bank",
    matches: isWorldBankConnection, tools: WORLD_BANK_TOOLS,
    risk: worldBankRisk, isCurrent: isCurrentWorldBankCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      worldBankClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "openalex", name: "OpenAlex",
    matches: isOpenAlexConnection, tools: OPENALEX_TOOLS,
    risk: openalexRisk, isCurrent: isCurrentOpenAlexCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      openalexClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "npm-registry", name: "npm Registry",
    matches: isNpmRegistryConnection, tools: NPM_REGISTRY_TOOLS,
    risk: npmRegistryRisk, isCurrent: isCurrentNpmRegistryCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      npmRegistryClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "open-meteo", name: "Open-Meteo",
    matches: isOpenMeteoConnection, tools: OPEN_METEO_TOOLS,
    risk: openMeteoRisk, isCurrent: isCurrentOpenMeteoCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      openMeteoClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "scrapingant", name: "ScrapingAnt",
    matches: isScrapingAntConnection, tools: SCRAPINGANT_TOOLS,
    risk: scrapingantRisk, isCurrent: isCurrentScrapingAntCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      scrapingantClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "geoapify", name: "Geoapify",
    matches: isGeoapifyConnection, tools: GEOAPIFY_TOOLS,
    risk: geoapifyRisk, isCurrent: isCurrentGeoapifyCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      geoapifyClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "positionstack", name: "Positionstack",
    matches: isPositionstackConnection, tools: POSITIONSTACK_TOOLS,
    risk: positionstackRisk, isCurrent: isCurrentPositionstackCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      positionstackClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "crossref", name: "Crossref",
    matches: isCrossrefConnection, tools: CROSSREF_TOOLS,
    risk: crossrefRisk, isCurrent: isCurrentCrossrefCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      crossrefClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "opencage", name: "OpenCage",
    matches: isOpenCageConnection, tools: OPENCAGE_TOOLS,
    risk: openCageRisk, isCurrent: isCurrentOpenCageCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      openCageClient(headers, request, signal, deadlineAt),
  },
  {
    sourceTemplateKey: "marketstack", name: "Marketstack",
    matches: isMarketstackConnection, tools: MARKETSTACK_TOOLS,
    risk: marketstackRisk, isCurrent: isCurrentMarketstackCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      marketstackClient(headers, request, signal, deadlineAt),
  },
];
