import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DIFFBOT_KG_API_URL = "https://kg.diffbot.com/kg/v3";
export const DIFFBOT_EXTRACT_API_URL = "https://api.diffbot.com";
export const DIFFBOT_METHOD = "diffbot-api-key";

export interface DiffbotTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface DiffbotOperation {
  tool: DiffbotTool;
  risk: ToolRiskLevel;
}

const ENHANCE_TYPES = ["Organization", "Person", "Product", "Place", "Article"] as const;
const ANALYZE_MODES = ["article", "product", "discussion", "event", "image", "list", "video"] as const;

export const diffbotOperations: readonly DiffbotOperation[] = [
  {
    risk: "read",
    tool: {
      name: "diffbot_get_account",
      title: "Get Diffbot account",
      description:
        "Retrieve Diffbot account plan details, monthly credit allowance, and recent daily usage metrics without exposing credentials or personal email.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "diffbot_search_knowledge_graph",
      title: "Search Diffbot Knowledge Graph",
      description:
        "Query the Diffbot Knowledge Graph using Diffbot Query Language (DQL) or free-text search to find organizations, people, products, and articles.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Diffbot Query Language (DQL) expression or search text.",
            minLength: 1,
            maxLength: 2000,
          },
          type: {
            type: "string",
            enum: ["query", "text"],
            description: "Query mode: 'query' for DQL (default) or 'text' for free-text search.",
          },
          size: {
            type: "integer",
            minimum: 1,
            maximum: 25,
            description: "Maximum number of entities to return (1-25, default 10).",
          },
          from: {
            type: "integer",
            minimum: 0,
            maximum: 10000,
            description: "Zero-based pagination offset (default 0).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "diffbot_enhance_entity",
      title: "Enhance entity in Diffbot",
      description:
        "Enrich an organization, person, product, place, or article from the Diffbot Knowledge Graph using one or more identifying attributes.",
      inputSchema: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: [...ENHANCE_TYPES],
            description: "Target Diffbot entity type to enrich.",
          },
          id: { type: "string", description: "Diffbot entity ID, if already known.", minLength: 1, maxLength: 200 },
          name: { type: "string", description: "Entity name (company or person name).", minLength: 1, maxLength: 300 },
          url: { type: "string", description: "Website domain or profile URL.", minLength: 1, maxLength: 1000 },
          email: { type: "string", description: "Email address associated with the entity.", minLength: 1, maxLength: 320 },
          phone: { type: "string", description: "Phone number associated with the entity.", minLength: 1, maxLength: 60 },
          location: { type: "string", description: "City, region, or country.", minLength: 1, maxLength: 300 },
          employer: { type: "string", description: "Employer name (for Person entities).", minLength: 1, maxLength: 300 },
          title: { type: "string", description: "Job title (for Person entities).", minLength: 1, maxLength: 300 },
          size: { type: "integer", minimum: 1, maximum: 10, description: "Maximum matching entities to return (1-10, default 1)." },
        },
        required: ["type"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "diffbot_analyze_url",
      title: "Analyze web page with Diffbot",
      description:
        "Automatically classify a public web page URL and extract its structured content, title, language, and metadata.",
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Public HTTP or HTTPS web page URL to analyze.",
            minLength: 1,
            maxLength: 2000,
          },
          mode: {
            type: "string",
            enum: [...ANALYZE_MODES],
            description: "Optional Diffbot extraction mode override.",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "diffbot_extract_article",
      title: "Extract article with Diffbot",
      description:
        "Extract clean article text, title, author, publication date, site name, language, and tags from a public article URL.",
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Public HTTP or HTTPS article URL to extract.",
            minLength: 1,
            maxLength: 2000,
          },
          maxTags: {
            type: "integer",
            minimum: 0,
            maximum: 20,
            description: "Maximum number of semantic tags to include (0-20).",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
];

export const DIFFBOT_TOOLS: DiffbotTool[] = diffbotOperations.map((op) => op.tool);

const operationByName = new Map<string, DiffbotOperation>(
  diffbotOperations.map((op) => [op.tool.name, op]),
);

const currentCatalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }>(
  diffbotOperations.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function diffbotRisk(toolName: string): ToolRiskLevel {
  return operationByName.get(toolName)?.risk ?? "read";
}

export function isCurrentDiffbotCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = currentCatalogHashes.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === expected.riskLevel,
  );
}

export function isDiffbotConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  if (connection.config?.sourceTemplateKey !== "diffbot") return false;
  const methodKey =
    typeof connection.config.connectionMethodKey === "string"
      ? connection.config.connectionMethodKey
      : typeof connection.config.methodId === "string"
        ? connection.config.methodId
        : null;
  return methodKey === DIFFBOT_METHOD;
}
