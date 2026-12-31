import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NEW_RELIC_API_URL = "https://api.newrelic.com/graphql";
export const NEW_RELIC_METHOD = "rest-api-key";

const accountId = z.number().int().min(1).describe("Numeric New Relic account ID (discover via new_relic_list_accounts).");
const entityGuid = z.string().regex(/^[A-Za-z0-9+/=_-]{10,160}$/).describe("New Relic Entity GUID.");
const cursor = z.string().min(1).max(512).optional().describe("Optional pagination cursor from a previous response.");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `new_relic_${name}`, title, description, risk, schema };
}

export const newRelicOperations = [
  operation(
    "list_accounts",
    "List New Relic accounts",
    "Return the authenticated New Relic user profile and accessible account IDs and names.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "search_entities",
    "Search New Relic entities",
    "Search New Relic entities (dashboards, APM services, hosts, monitors) using a NerdGraph entitySearch query string.",
    "read",
    z.object({
      query: z.string().min(1).max(1000).describe("NerdGraph entitySearch query (e.g. \"type = 'DASHBOARD'\" or \"domain = 'APM'\")."),
      cursor,
    }).strict(),
  ),
  operation(
    "get_entity",
    "Get New Relic entity",
    "Fetch metadata, permalink, and tags for a single New Relic entity by its GUID.",
    "read",
    z.object({
      guid: entityGuid,
    }).strict(),
  ),
  operation(
    "run_nrql",
    "Run New Relic NRQL query",
    "Execute a read-only NRQL telemetry query against a New Relic account.",
    "read",
    z.object({
      accountId,
      nrql: z.string().min(1).max(4000).describe("NRQL query string (e.g. \"SELECT count(*) FROM Transaction SINCE 1 hour ago\")."),
    }).strict(),
  ),
  operation(
    "list_alert_policies",
    "List New Relic alert policies",
    "List alert policies configured in a New Relic account.",
    "read",
    z.object({
      accountId,
      cursor,
    }).strict(),
  ),
  operation(
    "create_alert_policy",
    "Create New Relic alert policy",
    "Create a new alert policy in a New Relic account.",
    "write",
    z.object({
      accountId,
      name: z.string().min(1).max(200).describe("Alert policy name."),
      incidentPreference: z.enum(["PER_POLICY", "PER_CONDITION", "PER_CONDITION_AND_TARGET"]).optional().describe("Incident rollup preference (default: PER_POLICY)."),
    }).strict(),
  ),
  operation(
    "add_entity_tags",
    "Add tags to New Relic entity",
    "Attach one or more key/values tags to an existing New Relic entity by GUID.",
    "write",
    z.object({
      guid: entityGuid,
      tags: z.array(z.object({
        key: z.string().min(1).max(128),
        values: z.array(z.string().min(1).max(256)).min(1).max(20),
      }).strict()).min(1).max(20).describe("Tags to attach to the entity."),
    }).strict(),
  ),
  operation(
    "create_dashboard",
    "Create New Relic dashboard",
    "Create a new New Relic One dashboard in the target account.",
    "write",
    z.object({
      accountId,
      name: z.string().min(1).max(200).describe("Dashboard name."),
      description: z.string().max(1000).optional().describe("Optional dashboard description."),
      permissions: z.enum(["PRIVATE", "PUBLIC_READ_ONLY", "PUBLIC_READ_WRITE"]).optional().describe("Dashboard sharing permission (default: PUBLIC_READ_WRITE)."),
      pages: z.array(z.object({
        name: z.string().min(1).max(200),
        description: z.string().max(1000).optional(),
      }).strict()).min(1).max(10).optional().describe("Optional dashboard pages (defaults to one page named Overview)."),
    }).strict(),
  ),
];

export const NEW_RELIC_TOOLS = newRelicOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function newRelicRisk(name: string): "read" | "write" | "destructive" {
  return newRelicOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(NEW_RELIC_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, newRelicRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: newRelicRisk(tool.name),
}]));

export function isCurrentNewRelicCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isNewRelicConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "new-relic"
    && connection.config.connectionMethodKey === NEW_RELIC_METHOD
    && (connection.config.url === NEW_RELIC_API_URL || connection.config.url === `${NEW_RELIC_API_URL}/`);
}
