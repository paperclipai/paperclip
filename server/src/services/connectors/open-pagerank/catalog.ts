import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OPEN_PAGERANK_BASE_URL = "https://openpagerank.keywordseverywhere.com/v1";
export const OPEN_PAGERANK_METHOD = "api-key";

export type OpenPageRankToolName =
  | "opr_get_domain_rank"
  | "opr_bulk_domain_ranks";

export interface OpenPageRankToolDescriptor {
  name: OpenPageRankToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const OPEN_PAGERANK_TOOLS: OpenPageRankToolDescriptor[] = [
  {
    name: "opr_get_domain_rank",
    title: "Get domain Open PageRank",
    description: "Look up Open PageRank score, global rank, referring domains, and optional monthly history for a single domain.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["domain"],
      properties: {
        domain: {
          type: "string",
          description: "Bare domain hostname without scheme or path (for example: example.com).",
        },
        include_history: {
          type: "boolean",
          description: "Include the monthly historical Open PageRank series (default false).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "opr_bulk_domain_ranks",
    title: "Bulk domain Open PageRank lookup",
    description: "Look up Open PageRank scores, global ranks, referring domains, and optional monthly history for up to 100 domains.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["domains"],
      properties: {
        domains: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "string",
            description: "Bare domain hostname without scheme or path (for example: example.com).",
          },
          description: "List of 1 to 100 bare domain hostnames to query.",
        },
        include_history: {
          type: "boolean",
          description: "Include the monthly historical Open PageRank series for each domain (default false).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const OPEN_PAGERANK_TOOL_NAMES = new Set<string>(OPEN_PAGERANK_TOOLS.map(tool => tool.name));

export function openPageRankRisk(name: string): ToolRiskLevel {
  return OPEN_PAGERANK_TOOL_NAMES.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  OPEN_PAGERANK_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, openPageRankRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: openPageRankRisk(tool.name),
    },
  ]),
);

export function isCurrentOpenPageRankCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isOpenPageRankConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "open-pagerank" &&
    connection.config.connectionMethodKey === OPEN_PAGERANK_METHOD &&
    (connection.config.url === OPEN_PAGERANK_BASE_URL ||
      connection.config.url === `${OPEN_PAGERANK_BASE_URL}/`)
  );
}
