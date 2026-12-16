import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CLOCKIFY_API_URL = "https://api.clockify.me/api/v1";
export const CLOCKIFY_METHOD = "rest-api-key";

export interface ClockifyToolSpec {
  name: string;
  title: string;
  description: string;
  risk: ToolRiskLevel;
  inputSchema: Record<string, unknown>;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const CLOCKIFY_TOOL_SPECS: readonly ClockifyToolSpec[] = [
  {
    name: "clockify_get_user",
    title: "Get current Clockify user",
    description: "Fetch the authenticated Clockify user profile, active workspace ID, default workspace ID, and status.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "clockify_list_workspaces",
    title: "List Clockify workspaces",
    description: "List all Clockify workspaces accessible to the authenticated user.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "clockify_list_projects",
    title: "List Clockify projects",
    description: "List projects in a Clockify workspace with optional name, archive state, and pagination filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Clockify workspace ID." },
        name: { type: "string", description: "Optional project name filter." },
        archived: { type: "boolean", description: "Optional filter by archived status." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (1-200, default 50)." },
      },
    },
  },
  {
    name: "clockify_list_tags",
    title: "List Clockify tags",
    description: "List tags in a Clockify workspace with optional name, archive state, and pagination filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Clockify workspace ID." },
        name: { type: "string", description: "Optional tag name filter." },
        archived: { type: "boolean", description: "Optional filter by archived status." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (1-200, default 50)." },
      },
    },
  },
  {
    name: "clockify_list_time_entries",
    title: "List Clockify time entries",
    description: "List time entries for a user in a Clockify workspace with optional project, description, and ISO-8601 UTC date range filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "userId"],
      properties: {
        workspaceId: { type: "string", description: "Clockify workspace ID." },
        userId: { type: "string", description: "Clockify user ID (from clockify_get_user)." },
        description: { type: "string", description: "Optional description substring filter." },
        project: { type: "string", description: "Optional Clockify project ID filter." },
        start: { type: "string", description: "Optional ISO-8601 UTC start timestamp (YYYY-MM-DDTHH:MM:SSZ)." },
        end: { type: "string", description: "Optional ISO-8601 UTC end timestamp (YYYY-MM-DDTHH:MM:SSZ)." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 200, description: "Results per page (1-200, default 50)." },
      },
    },
  },
  {
    name: "clockify_create_time_entry",
    title: "Create Clockify time entry",
    description: "Create a time entry (or start a running timer by omitting end) in a Clockify workspace.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "start"],
      properties: {
        workspaceId: { type: "string", description: "Clockify workspace ID." },
        start: { type: "string", description: "ISO-8601 UTC start timestamp (YYYY-MM-DDTHH:MM:SSZ)." },
        end: { type: "string", description: "Optional ISO-8601 UTC end timestamp (YYYY-MM-DDTHH:MM:SSZ). Omit to start a running timer." },
        description: { type: "string", description: "Optional time entry description." },
        projectId: { type: "string", description: "Optional Clockify project ID." },
        tagIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional array of Clockify tag IDs.",
        },
        billable: { type: "boolean", description: "Whether the time entry is billable." },
      },
    },
  },
  {
    name: "clockify_create_project",
    title: "Create Clockify project",
    description: "Create a new project in a Clockify workspace.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "name"],
      properties: {
        workspaceId: { type: "string", description: "Clockify workspace ID." },
        name: { type: "string", description: "Project name." },
        clientId: { type: "string", description: "Optional Clockify client ID." },
        billable: { type: "boolean", description: "Whether project time entries are billable by default." },
        color: { type: "string", description: "Optional hex color (e.g. #03A9F4)." },
        note: { type: "string", description: "Optional project note." },
        isPublic: { type: "boolean", description: "Whether the project is public to workspace members." },
      },
    },
  },
];

export const CLOCKIFY_TOOLS = CLOCKIFY_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: spec.inputSchema,
  annotations: spec.risk === "read" ? READ_ANNOTATIONS : WRITE_ANNOTATIONS,
}));

const SPEC_BY_NAME = new Map(CLOCKIFY_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function clockifyRisk(toolName: string): ToolRiskLevel {
  return SPEC_BY_NAME.get(toolName)?.risk ?? "write";
}

const TOOL_HASHES = new Map(
  CLOCKIFY_TOOLS.map((tool) => {
    const riskLevel = clockifyRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isClockifyConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "clockify") return false;
  const methodKey =
    typeof config.connectionMethodKey === "string"
      ? config.connectionMethodKey
      : typeof config.methodKey === "string"
        ? config.methodKey
        : null;
  if (methodKey !== CLOCKIFY_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.replace(/\/+$/, "") : null;
  return url === CLOCKIFY_API_URL;
}

export function isCurrentClockifyCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = TOOL_HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
