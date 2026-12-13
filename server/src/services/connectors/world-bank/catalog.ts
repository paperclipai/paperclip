import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WORLD_BANK_API_URL = "https://api.worldbank.org/v2";
export const WORLD_BANK_METHOD = "world-bank-public";

export interface WorldBankTool {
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

export interface WorldBankOperation {
  tool: WorldBankTool;
  risk: ToolRiskLevel;
}

export const worldBankOperations: readonly WorldBankOperation[] = [
  {
    risk: "read",
    tool: {
      name: "world_bank_list_countries",
      title: "List World Bank countries",
      description:
        "List countries and regional aggregates in the World Bank catalog with ISO codes, regions, income levels, and capital cities.",
      inputSchema: {
        type: "object",
        properties: {
          region: {
            type: "string",
            description: "Optional 3-letter World Bank region code filter (for example: NAC, ECS, EAS).",
            minLength: 2,
            maxLength: 10,
          },
          incomeLevel: {
            type: "string",
            description: "Optional 3-letter World Bank income level code (for example: HIC, UMC, LMC, LIC).",
            minLength: 2,
            maxLength: 10,
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Page number (1-based, default 1).",
          },
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Results per page (1-100, default 25).",
          },
        },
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
      name: "world_bank_get_country",
      title: "Get World Bank country",
      description:
        "Retrieve metadata for a specific country or regional aggregate by its ISO-2 or ISO-3 code.",
      inputSchema: {
        type: "object",
        properties: {
          countryCode: {
            type: "string",
            description: "ISO-2 or ISO-3 country code (for example: US, USA, GB, DEU).",
            minLength: 2,
            maxLength: 3,
          },
        },
        required: ["countryCode"],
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
      name: "world_bank_list_indicators",
      title: "List or get World Bank indicators",
      description:
        "Browse World Bank macroeconomic indicators or look up metadata for a specific indicator ID (for example: NY.GDP.MKTP.CD).",
      inputSchema: {
        type: "object",
        properties: {
          indicatorId: {
            type: "string",
            description: "Optional exact World Bank indicator code to fetch directly (for example: NY.GDP.MKTP.CD).",
            minLength: 1,
            maxLength: 100,
            pattern: "^(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$",
          },
          source: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional World Bank data source ID (for example: 2 for World Development Indicators).",
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Page number (1-based, default 1).",
          },
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Results per page (1-100, default 25).",
          },
        },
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
      name: "world_bank_get_indicator_data",
      title: "Get World Bank indicator time series",
      description:
        "Fetch historical macroeconomic and country indicator observations (such as GDP, population, or inflation) for one or more countries.",
      inputSchema: {
        type: "object",
        properties: {
          countryCode: {
            type: "string",
            description: "ISO-2/ISO-3 country code, semicolon-separated list (e.g. US;GB;DE), or 'all'.",
            minLength: 2,
            maxLength: 64,
          },
          indicatorId: {
            type: "string",
            description: "World Bank indicator code (for example: NY.GDP.MKTP.CD, SP.POP.TOTL, FP.CPI.TOTL.ZG).",
            minLength: 1,
            maxLength: 100,
            pattern: "^(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$",
          },
          date: {
            type: "string",
            description: "Optional year or year range (YYYY or YYYY:YYYY, for example: 2020:2025).",
            minLength: 4,
            maxLength: 9,
          },
          mrv: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: "Optional most recent values count (1-50).",
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Page number (1-based, default 1).",
          },
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Results per page (1-100, default 25).",
          },
        },
        required: ["countryCode", "indicatorId"],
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

export const WORLD_BANK_TOOLS: WorldBankTool[] = worldBankOperations.map((op) => op.tool);

const operationByName = new Map<string, WorldBankOperation>(
  worldBankOperations.map((op) => [op.tool.name, op]),
);

const currentCatalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }>(
  worldBankOperations.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function worldBankRisk(toolName: string): ToolRiskLevel {
  return operationByName.get(toolName)?.risk ?? "read";
}

export function isCurrentWorldBankCatalogEntry(entry: {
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

export function isWorldBankConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "world-bank" &&
    (connection.config?.methodId === undefined || connection.config.methodId === WORLD_BANK_METHOD)
  );
}
