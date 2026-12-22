import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HARVEST_API_URL = "https://api.harvestapp.com/v2";
export const HARVEST_METHOD = "rest-api-key";

export interface HarvestToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  inputSchema: Record<string, unknown>;
}

const POSITIVE_INT = { type: "integer", minimum: 1 };
const DATE_SCHEMA = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };

export const HARVEST_TOOLS: readonly HarvestToolDefinition[] = [
  {
    name: "harvest_get_current_user",
    title: "Get current Harvest user",
    description: "Return the authenticated Harvest user's ID, name, email, timezone, and active status.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "harvest_get_company",
    title: "Get Harvest company",
    description: "Return Harvest company profile, domain, plan type, currency, and time-tracking settings.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "harvest_list_clients",
    title: "List Harvest clients",
    description: "List clients in the Harvest account with optional active filter and pagination.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        isActive: { type: "boolean", description: "Optional filter for active (true) or archived (false) clients." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "harvest_list_projects",
    title: "List Harvest projects",
    description: "List projects in the Harvest account with optional client, active, and pagination filters.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        clientId: { ...POSITIVE_INT, description: "Optional Harvest client ID filter." },
        isActive: { type: "boolean", description: "Optional filter for active (true) or archived (false) projects." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "harvest_list_tasks",
    title: "List Harvest tasks",
    description: "List billable and non-billable task categories in the Harvest account.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        isActive: { type: "boolean", description: "Optional filter for active (true) or archived (false) tasks." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "harvest_list_time_entries",
    title: "List Harvest time entries",
    description: "List Harvest time entries filtered by user, client, project, running status, or date range.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        userId: { ...POSITIVE_INT, description: "Optional Harvest user ID filter." },
        clientId: { ...POSITIVE_INT, description: "Optional Harvest client ID filter." },
        projectId: { ...POSITIVE_INT, description: "Optional Harvest project ID filter." },
        isRunning: { type: "boolean", description: "Optional filter for currently running timers." },
        from: { ...DATE_SCHEMA, description: "Optional start date inclusive (YYYY-MM-DD)." },
        to: { ...DATE_SCHEMA, description: "Optional end date inclusive (YYYY-MM-DD)." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "harvest_create_time_entry",
    title: "Create Harvest time entry",
    description: "Log a time entry or start a running timer on a Harvest project and task.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "taskId", "spentDate"],
      properties: {
        projectId: { ...POSITIVE_INT, description: "Harvest project ID." },
        taskId: { ...POSITIVE_INT, description: "Harvest task ID." },
        spentDate: { ...DATE_SCHEMA, description: "Date the time was spent (YYYY-MM-DD)." },
        hours: { type: "number", minimum: 0, maximum: 24, description: "Hours logged (omit to start a running timer)." },
        notes: { type: "string", maxLength: 2000, description: "Optional work notes." },
        userId: { ...POSITIVE_INT, description: "Optional user ID (defaults to authenticated user)." },
      },
    },
  },
  {
    name: "harvest_stop_time_entry",
    title: "Stop Harvest running timer",
    description: "Stop a currently running Harvest time entry by its ID.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["timeEntryId"],
      properties: {
        timeEntryId: { ...POSITIVE_INT, description: "Harvest time entry ID to stop." },
      },
    },
  },
] as const;

export const HARVEST_CATALOG_TOOLS = HARVEST_TOOLS.map(({ name, title, description, riskLevel, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: riskLevel === "read",
    destructiveHint: false,
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, HarvestToolDefinition>(HARVEST_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" | "write" }>(
  HARVEST_CATALOG_TOOLS.map((t) => {
    const riskLevel = TOOL_BY_NAME.get(t.name)!.riskLevel;
    return [
      t.name,
      {
        schemaHash: stableHash(t.inputSchema),
        versionHash: descriptorHash(t, riskLevel),
        riskLevel,
      },
    ];
  }),
);

export function harvestRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isHarvestConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "harvest" &&
    connection.config.connectionMethodKey === HARVEST_METHOD &&
    (connection.config.url === HARVEST_API_URL || connection.config.url === `${HARVEST_API_URL}/`)
  );
}

export function isCurrentHarvestCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = HASH_BY_NAME.get(entry.toolName);
  if (!current) return false;
  return (
    entry.riskLevel === current.riskLevel &&
    entry.schemaHash === current.schemaHash &&
    entry.versionHash === current.versionHash
  );
}
