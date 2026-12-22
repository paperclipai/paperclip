import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GRAFANA_METHOD = "rest-api-key";
export const GRAFANA_URL_RE = /^https:\/\/([a-z0-9][a-z0-9-]{0,62})\.grafana\.net\/api\/?$/;

const uid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).describe("Grafana UID (1–40 alphanumeric, dash, or underscore characters).");
const limit = z.number().int().min(1).max(200).optional().describe("Maximum number of results to return (1–200).");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `grafana_${name}`, title, description, risk, schema };
}

export const grafanaOperations = [
  operation(
    "list_folders",
    "List Grafana folders",
    "List dashboard folders accessible to the Grafana service account.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum number of folders to return."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number."),
    }).strict(),
  ),
  operation(
    "search",
    "Search Grafana dashboards and folders",
    "Search dashboards and folders by text query, tag, type, or folder UID.",
    "read",
    z.object({
      query: z.string().min(1).max(200).optional().describe("Search query matching dashboard or folder titles."),
      tag: z.array(z.string().min(1).max(64)).max(20).optional().describe("Filter by one or more tags."),
      type: z.enum(["dash-folder", "dash-db"]).optional().describe("Filter by resource type."),
      folderUIDs: z.array(uid).max(20).optional().describe("Filter to dashboards inside specific folder UIDs."),
      starred: z.boolean().optional().describe("If true, return only starred dashboards."),
      limit,
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number."),
    }).strict(),
  ),
  operation(
    "get_dashboard",
    "Get Grafana dashboard",
    "Retrieve a Grafana dashboard model and metadata by its UID.",
    "read",
    z.object({
      uid: uid.describe("Dashboard UID."),
    }).strict(),
  ),
  operation(
    "list_datasources",
    "List Grafana data sources",
    "List configured data sources in the Grafana stack (requires datasources:read permission).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_annotations",
    "List Grafana annotations",
    "List timeline annotations, optionally filtered by dashboard UID, tags, or epoch-ms time range.",
    "read",
    z.object({
      dashboardUID: uid.optional().describe("Filter annotations to a specific dashboard UID."),
      tags: z.array(z.string().min(1).max(64)).max(20).optional().describe("Filter annotations by tags."),
      from: z.number().int().min(0).optional().describe("Start timestamp in epoch milliseconds."),
      to: z.number().int().min(0).optional().describe("End timestamp in epoch milliseconds."),
      limit,
    }).strict(),
  ),
  operation(
    "list_alert_rules",
    "List Grafana alert rules",
    "List provisioned Grafana alerting rules (requires alert.rules:read permission).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_firing_alerts",
    "List active Grafana alerts",
    "List currently active alerts from the Grafana Alertmanager.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_folder",
    "Create Grafana folder",
    "Create a new dashboard folder in Grafana.",
    "write",
    z.object({
      title: z.string().min(1).max(200).describe("Folder title."),
      uid: uid.optional().describe("Optional custom folder UID."),
      parentUid: uid.optional().describe("Optional parent folder UID for nested folders."),
    }).strict(),
  ),
  operation(
    "create_annotation",
    "Create Grafana annotation",
    "Create an event annotation on a Grafana dashboard or globally.",
    "write",
    z.object({
      text: z.string().min(1).max(2000).describe("Annotation text."),
      dashboardUID: uid.optional().describe("Optional dashboard UID to attach the annotation to."),
      panelId: z.number().int().min(1).optional().describe("Optional panel ID within the dashboard."),
      time: z.number().int().min(0).optional().describe("Event start timestamp in epoch milliseconds."),
      timeEnd: z.number().int().min(0).optional().describe("Optional range end timestamp in epoch milliseconds."),
      tags: z.array(z.string().min(1).max(64)).max(20).optional().describe("Optional tags for the annotation."),
    }).strict(),
  ),
  operation(
    "save_dashboard",
    "Create or update Grafana dashboard",
    "Create a new Grafana dashboard or update an existing dashboard model.",
    "write",
    z.object({
      dashboard: z.record(z.string(), z.unknown()).describe("Grafana dashboard JSON object (must include title)."),
      folderUid: uid.optional().describe("Target folder UID."),
      message: z.string().min(1).max(500).optional().describe("Commit message describing the dashboard change."),
      overwrite: z.boolean().optional().describe("Whether to overwrite an existing dashboard with the same UID/title."),
    }).strict(),
  ),
];

export const GRAFANA_TOOLS = grafanaOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function grafanaRisk(name: string): "read" | "write" | "destructive" {
  return grafanaOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(GRAFANA_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, grafanaRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: grafanaRisk(tool.name),
}]));

export function isCurrentGrafanaCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function normalizeGrafanaBaseUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  const match = GRAFANA_URL_RE.exec(trimmed);
  if (!match) return null;
  return `https://${match[1]}.grafana.net/api`;
}

export function isGrafanaConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "grafana"
    && connection.config.connectionMethodKey === GRAFANA_METHOD
    && normalizeGrafanaBaseUrl(connection.config.url) !== null;
}
