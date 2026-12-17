import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const STATSIG_API_URL = "https://statsigapi.net/console/v1";
export const STATSIG_METHOD = "rest-api-key";

const statsigId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "Statsig resource ID must contain only letters, digits, dots, underscores, or hyphens.")
  .refine((value) => value !== "." && value !== "..", "Statsig resource ID cannot be '.' or '..'.")
  .describe("Statsig gate, experiment, or config ID (e.g. 'paperclip_test_gate').");

const pagination = {
  limit: z.number().int().min(1).max(100).optional().describe("Items per page (1-100, default: 100)."),
  page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default: 1)."),
};

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `statsig_${name}`, title, description, risk, schema };
}

export const statsigOperations = [
  operation(
    "list_gates",
    "List Statsig feature gates",
    "List feature gates in the Statsig project with optional pagination.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "get_gate",
    "Get Statsig feature gate",
    "Inspect a single Statsig feature gate's configuration, rules, and enabled state by ID.",
    "read",
    z.object({
      id: statsigId,
    }).strict(),
  ),
  operation(
    "list_experiments",
    "List Statsig experiments",
    "List experiments in the Statsig project with optional pagination.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "get_experiment",
    "Get Statsig experiment",
    "Inspect a single Statsig experiment's groups, status, and hypothesis by ID.",
    "read",
    z.object({
      id: statsigId,
    }).strict(),
  ),
  operation(
    "list_dynamic_configs",
    "List Statsig dynamic configs",
    "List dynamic configs in the Statsig project with optional pagination.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "list_segments",
    "List Statsig segments",
    "List user segments in the Statsig project with optional pagination.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "create_gate",
    "Create Statsig feature gate",
    "Create a new feature gate in the Statsig project.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(128).describe("Feature gate name."),
      description: z.string().max(4000).optional().describe("Optional human-readable description."),
      idType: z.string().trim().min(1).max(64).optional().describe("Unit ID type (default: 'userID')."),
      isEnabled: z.boolean().optional().describe("Whether the gate is initially enabled (default: false)."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Optional tag names."),
      rules: z.array(z.record(z.string(), z.unknown())).max(50).optional().describe("Optional targeting rules."),
    }).strict(),
  ),
  operation(
    "update_gate",
    "Update Statsig feature gate",
    "Partially update an existing Statsig feature gate's enabled state, description, tags, or rules.",
    "write",
    z.object({
      id: statsigId,
      description: z.string().max(4000).optional().describe("Updated description."),
      isEnabled: z.boolean().optional().describe("Enable or disable the feature gate."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Updated tag list."),
      rules: z.array(z.record(z.string(), z.unknown())).max(50).optional().describe("Updated targeting rules."),
    }).strict(),
  ),
];

export const STATSIG_TOOLS = statsigOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function statsigRisk(name: string): "read" | "write" | "destructive" {
  return statsigOperations.find(op => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(STATSIG_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, statsigRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: statsigRisk(tool.name),
}]));

export function isCurrentStatsigCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
      && current.versionHash === entry.versionHash
      && current.schemaHash === entry.schemaHash
      && current.riskLevel === entry.riskLevel,
  );
}

export function isStatsigConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "statsig"
    && connection.config.connectionMethodKey === STATSIG_METHOD
    && (connection.config.url === STATSIG_API_URL || connection.config.url === `${STATSIG_API_URL}/`);
}
