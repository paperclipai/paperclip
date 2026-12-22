import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FLAGSMITH_API_URL = "https://api.flagsmith.com/api/v1";
export const FLAGSMITH_METHOD = "rest-api-key";

export interface FlagsmithToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  inputSchema: Record<string, unknown>;
}

const POSITIVE_INT = { type: "integer", minimum: 1 };
const ENV_KEY_SCHEMA = {
  type: "string",
  pattern: "^[A-Za-z0-9._-]{4,128}$",
  description: "Flagsmith environment key (from flagsmith_list_environments).",
};

export const FLAGSMITH_TOOLS: readonly FlagsmithToolDefinition[] = [
  {
    name: "flagsmith_list_organisations",
    title: "List Flagsmith organisations",
    description: "List Flagsmith organisations accessible to the connected Organisation Admin API key.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "flagsmith_list_projects",
    title: "List Flagsmith projects",
    description: "List Flagsmith projects, optionally filtered by organisation ID.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        organisationId: { ...POSITIVE_INT, description: "Optional Flagsmith organisation ID filter." },
      },
    },
  },
  {
    name: "flagsmith_list_environments",
    title: "List Flagsmith environments",
    description: "List environments and their environment keys for a Flagsmith project.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId"],
      properties: {
        projectId: { ...POSITIVE_INT, description: "Flagsmith project ID." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "flagsmith_list_features",
    title: "List Flagsmith features",
    description: "List feature flags and remote configs in a Flagsmith project.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId"],
      properties: {
        projectId: { ...POSITIVE_INT, description: "Flagsmith project ID." },
        search: { type: "string", minLength: 1, maxLength: 128, description: "Optional feature name search query." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "flagsmith_list_feature_states",
    title: "List Flagsmith environment feature states",
    description: "List enabled/disabled states and remote config values for flags in a Flagsmith environment.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["environmentKey"],
      properties: {
        environmentKey: ENV_KEY_SCHEMA,
        featureId: { ...POSITIVE_INT, description: "Optional Flagsmith feature ID filter." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "flagsmith_list_segments",
    title: "List Flagsmith segments",
    description: "List targeting segments configured in a Flagsmith project.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId"],
      properties: {
        projectId: { ...POSITIVE_INT, description: "Flagsmith project ID." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "flagsmith_create_feature",
    title: "Create Flagsmith feature flag",
    description: "Create a new feature flag or remote config in a Flagsmith project.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "name"],
      properties: {
        projectId: { ...POSITIVE_INT, description: "Flagsmith project ID." },
        name: {
          type: "string",
          pattern: "^[A-Za-z0-9_.-]{1,128}$",
          description: "Feature flag key name (letters, digits, underscores, dots, or hyphens).",
        },
        description: { type: "string", maxLength: 512, description: "Optional flag description." },
        defaultEnabled: { type: "boolean", description: "Whether the flag is enabled by default in new environments." },
        initialValue: { type: "string", maxLength: 2000, description: "Optional initial remote config string value." },
        type: { type: "string", enum: ["STANDARD", "MULTIVARIATE"], description: "Flag type (default STANDARD)." },
      },
    },
  },
  {
    name: "flagsmith_update_feature_state",
    title: "Update Flagsmith feature state",
    description: "Enable or disable a feature flag or update its remote config value in a Flagsmith environment.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["environmentKey", "featureStateId"],
      anyOf: [{ required: ["enabled"] }, { required: ["featureStateValue"] }],
      properties: {
        environmentKey: ENV_KEY_SCHEMA,
        featureStateId: { ...POSITIVE_INT, description: "Feature state ID from flagsmith_list_feature_states." },
        enabled: { type: "boolean", description: "Whether the feature flag is enabled in this environment." },
        featureStateValue: {
          type: ["string", "null"],
          maxLength: 2000,
          description: "Remote config value (string or null to clear).",
        },
      },
    },
  },
] as const;

export const FLAGSMITH_CATALOG_TOOLS = FLAGSMITH_TOOLS.map(({ name, title, description, riskLevel, inputSchema }) => ({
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

const TOOL_BY_NAME = new Map<string, FlagsmithToolDefinition>(FLAGSMITH_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" | "write" }>(
  FLAGSMITH_CATALOG_TOOLS.map((t) => {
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

export function flagsmithRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isFlagsmithConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "flagsmith" &&
    connection.config.connectionMethodKey === FLAGSMITH_METHOD &&
    (connection.config.url === FLAGSMITH_API_URL || connection.config.url === `${FLAGSMITH_API_URL}/`)
  );
}

export function isCurrentFlagsmithCatalogEntry(entry: {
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
