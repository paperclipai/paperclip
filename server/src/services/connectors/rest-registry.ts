import type { ToolRiskLevel } from "@paperclipai/shared";
import { DROPBOX_TOOLS, isDropboxConnection, isCurrentDropboxCatalogEntry, dropboxClient, dropboxRisk } from "./dropbox/index.js";
import { HUBSPOT_TOOLS, isHubspotConnection, isCurrentHubspotCatalogEntry, hubspotClient, hubspotRisk } from "./hubspot/index.js";
import { FIGMA_TOOLS, isFigmaConnection, isCurrentFigmaCatalogEntry, figmaClient, figmaRisk } from "./figma/index.js";
import { TRELLO_TOOLS, isTrelloConnection, isCurrentTrelloCatalogEntry, trelloClient, trelloRisk } from "./trello/index.js";
import { LINKEDIN_TOOLS, isLinkedInConnection, isCurrentLinkedInCatalogEntry, linkedInClient, linkedInRisk } from "./linkedin/index.js";
import { SUPABASE_TOOLS, isSupabaseConnection, isCurrentSupabaseCatalogEntry, supabaseClient, supabaseRisk } from "./supabase/index.js";
import { VERCEL_TOOLS, isVercelConnection, isCurrentVercelCatalogEntry, vercelClient, vercelRisk } from "./vercel/index.js";
import {
  CLINICALTRIALS_GOV_TOOLS,
  isClinicalTrialsGovConnection,
  isCurrentClinicalTrialsGovCatalogEntry,
  clinicalTrialsGovClient,
  clinicalTrialsGovRisk,
} from "./clinicaltrials-gov/index.js";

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
    sourceTemplateKey: "clinicaltrials-gov", name: "ClinicalTrials.gov",
    matches: isClinicalTrialsGovConnection, tools: CLINICALTRIALS_GOV_TOOLS,
    risk: clinicalTrialsGovRisk, isCurrent: isCurrentClinicalTrialsGovCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      clinicalTrialsGovClient(headers, request, signal, deadlineAt),
  },
];

export function restConnectorFor(connection: Connection): RestConnector | undefined {
  return REST_CONNECTORS.find(connector => connector.matches(connection));
}
