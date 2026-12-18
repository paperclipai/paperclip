import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const COPPER_BASE_URL = "https://api.copper.com/developer_api/v1";
export const COPPER_METHOD = "api-key";

export interface CopperTool {
  name: CopperToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export type CopperToolName =
  | "copper_get_account"
  | "copper_search_companies"
  | "copper_get_company"
  | "copper_search_people"
  | "copper_get_person"
  | "copper_search_opportunities"
  | "copper_search_tasks"
  | "copper_create_task"
  | "copper_create_company";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

const READ_TOOL_NAMES = new Set<CopperToolName>([
  "copper_get_account",
  "copper_search_companies",
  "copper_get_company",
  "copper_search_people",
  "copper_get_person",
  "copper_search_opportunities",
  "copper_search_tasks",
]);

export const COPPER_TOOLS: CopperTool[] = [
  {
    name: "copper_get_account",
    title: "Get Copper account",
    description: "Read the authenticated Copper CRM account metadata, timezone, and workspace settings.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_search_companies",
    title: "Search Copper companies",
    description: "Search Copper CRM companies by name with pagination and sorting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Optional company name substring filter." },
        page_number: { type: "integer", minimum: 1, maximum: 1000, description: "1-based page number (default 1)." },
        page_size: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (default 20, max 200)." },
        sort_by: { type: "string", enum: ["name", "date_modified", "date_created"], description: "Field to sort companies by." },
        sort_direction: { type: "string", enum: ["asc", "desc"], description: "Sort direction." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_get_company",
    title: "Get Copper company",
    description: "Fetch full details for a single Copper CRM company by numeric ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["company_id"],
      properties: {
        company_id: { type: "integer", minimum: 1, description: "Numeric Copper company ID." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_search_people",
    title: "Search Copper people",
    description: "Search Copper CRM contacts by name, email, or company ID with pagination and sorting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Optional contact name substring filter." },
        emails: { type: "string", minLength: 3, maxLength: 254, description: "Optional contact email filter." },
        company_id: { type: "integer", minimum: 1, description: "Optional Copper company ID filter." },
        page_number: { type: "integer", minimum: 1, maximum: 1000, description: "1-based page number (default 1)." },
        page_size: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (default 20, max 200)." },
        sort_by: { type: "string", enum: ["name", "date_modified", "date_created"], description: "Field to sort contacts by." },
        sort_direction: { type: "string", enum: ["asc", "desc"], description: "Sort direction." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_get_person",
    title: "Get Copper person",
    description: "Fetch full details for a single Copper CRM person by numeric ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["person_id"],
      properties: {
        person_id: { type: "integer", minimum: 1, description: "Numeric Copper person ID." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_search_opportunities",
    title: "Search Copper opportunities",
    description: "Search Copper CRM sales opportunities by name, status, or company ID with pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Optional opportunity name filter." },
        status: { type: "string", enum: ["Open", "Won", "Lost", "Abandoned"], description: "Optional opportunity status filter." },
        company_id: { type: "integer", minimum: 1, description: "Optional Copper company ID filter." },
        page_number: { type: "integer", minimum: 1, maximum: 1000, description: "1-based page number (default 1)." },
        page_size: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (default 20, max 200)." },
        sort_by: { type: "string", enum: ["name", "monetary_value", "date_modified", "date_created"], description: "Field to sort opportunities by." },
        sort_direction: { type: "string", enum: ["asc", "desc"], description: "Sort direction." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_search_tasks",
    title: "Search Copper tasks",
    description: "Search Copper CRM tasks by name or status with pagination and sorting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Optional task name filter." },
        statuses: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", enum: ["Open", "Completed"] },
          description: "Optional list of task statuses to include.",
        },
        page_number: { type: "integer", minimum: 1, maximum: 1000, description: "1-based page number (default 1)." },
        page_size: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (default 20, max 200)." },
        sort_by: { type: "string", enum: ["name", "due_date", "date_modified", "date_created"], description: "Field to sort tasks by." },
        sort_direction: { type: "string", enum: ["asc", "desc"], description: "Sort direction." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "copper_create_task",
    title: "Create Copper task",
    description: "Create a new task in Copper CRM, optionally linked to a person, company, or opportunity.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Task title." },
        details: { type: "string", maxLength: 4000, description: "Optional task description." },
        due_date: { type: "integer", minimum: 1, description: "Optional Unix timestamp in seconds for the due date." },
        priority: { type: "string", enum: ["None", "Low", "Medium", "High"], description: "Optional task priority." },
        status: { type: "string", enum: ["Open", "Completed"], description: "Optional task status (default Open)." },
        related_resource: {
          type: "object",
          additionalProperties: false,
          required: ["id", "type"],
          properties: {
            id: { type: "integer", minimum: 1, description: "Related Copper entity ID." },
            type: { type: "string", enum: ["person", "company", "opportunity", "lead", "project"], description: "Related entity type." },
          },
          description: "Optional Copper record to attach this task to.",
        },
      },
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "copper_create_company",
    title: "Create Copper company",
    description: "Create a new company record in Copper CRM.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 255, description: "Company name." },
        email_domain: { type: "string", minLength: 3, maxLength: 253, description: "Optional company email domain (e.g. example.com)." },
        details: { type: "string", maxLength: 4000, description: "Optional company notes." },
        tags: {
          type: "array",
          maxItems: 20,
          items: { type: "string", minLength: 1, maxLength: 64 },
          description: "Optional list of tags.",
        },
      },
    },
    annotations: WRITE_ANNOTATIONS,
  },
];

const TOOL_BY_NAME = new Map<string, CopperTool>(COPPER_TOOLS.map(tool => [tool.name, tool]));

export function copperRisk(name: string): ToolRiskLevel {
  return READ_TOOL_NAMES.has(name as CopperToolName) ? "read" : "write";
}

export function isCopperConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "copper" || config.connectionMethodKey !== COPPER_METHOD) {
    return false;
  }
  return config.url === COPPER_BASE_URL || config.url === `${COPPER_BASE_URL}/`;
}

export function isCurrentCopperCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = copperRisk(tool.name);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}
