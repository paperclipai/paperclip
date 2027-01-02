import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DATADOG_SITES = {
  "datadoghq.com": "https://api.datadoghq.com",
  "us3.datadoghq.com": "https://api.us3.datadoghq.com",
  "us5.datadoghq.com": "https://api.us5.datadoghq.com",
  "datadoghq.eu": "https://api.datadoghq.eu",
  "ap1.datadoghq.com": "https://api.ap1.datadoghq.com",
} as const;

export type DatadogSite = keyof typeof DATADOG_SITES;
export const DATADOG_API_URL = DATADOG_SITES["datadoghq.com"];
export const DATADOG_METHOD = "rest-api-key";
export const datadogSiteSchema = z.enum([
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
]);

const dashboardId = z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).describe("Datadog dashboard ID (e.g. '5n3-dtq-zqi').");
const monitorId = z.number().int().positive().describe("Numeric Datadog monitor ID.");
const unixSeconds = z.number().int().min(0).max(4_102_444_800).describe("Unix timestamp in seconds.");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `datadog_${name}`, title, description, risk, schema };
}

export const datadogOperations = [
  operation(
    "validate",
    "Validate Datadog credentials",
    "Verify that the connected Datadog API key and Application key are valid.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_dashboards",
    "List Datadog dashboards",
    "List dashboards in the Datadog organization with IDs, titles, URLs, and layout types.",
    "read",
    z.object({
      count: z.number().int().min(1).max(100).optional().describe("Maximum dashboards to return (default 25, max 100)."),
      start: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      filterShared: z.boolean().optional().describe("When true, return only shared dashboards."),
    }).strict(),
  ),
  operation(
    "get_dashboard",
    "Get Datadog dashboard",
    "Retrieve a Datadog dashboard definition, widgets, and metadata by dashboard ID.",
    "read",
    z.object({
      dashboardId,
    }).strict(),
  ),
  operation(
    "list_monitors",
    "List Datadog monitors",
    "List Datadog monitors with optional name, tag, or group-state filters.",
    "read",
    z.object({
      name: z.string().min(1).max(200).optional().describe("Filter monitors by name substring."),
      tags: z.string().min(1).max(500).optional().describe("Comma-separated list of monitor tags."),
      groupStates: z.string().min(1).max(100).optional().describe("Comma-separated monitor states (e.g. 'alert,warn,no data')."),
      page: z.number().int().min(0).max(1000).optional().describe("Zero-based page index."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Monitors per page (default 25, max 100)."),
    }).strict(),
  ),
  operation(
    "get_monitor",
    "Get Datadog monitor",
    "Fetch a single Datadog monitor's query, state, thresholds, message, and tags by monitor ID.",
    "read",
    z.object({
      monitorId,
    }).strict(),
  ),
  operation(
    "create_monitor",
    "Create Datadog monitor",
    "Create a new Datadog monitor with a query, type, name, and notification message.",
    "write",
    z.object({
      name: z.string().min(1).max(500).describe("Monitor name."),
      type: z.enum([
        "metric alert",
        "query alert",
        "service check",
        "event alert",
        "event-v2 alert",
        "log alert",
        "composite",
        "slo alert",
      ]).describe("Datadog monitor type."),
      query: z.string().min(1).max(4000).describe("Datadog monitor query expression."),
      message: z.string().max(4000).optional().describe("Notification message sent when the monitor triggers."),
      tags: z.array(z.string().min(1).max(200)).max(50).optional().describe("Tags to attach to the monitor."),
      priority: z.number().int().min(1).max(5).optional().describe("Optional priority from 1 (high) to 5 (low)."),
    }).strict(),
  ),
  operation(
    "mute_monitor",
    "Mute Datadog monitor",
    "Mute alerts for a Datadog monitor, optionally scoped to a tag or until a Unix timestamp.",
    "write",
    z.object({
      monitorId,
      scope: z.string().min(1).max(200).optional().describe("Optional tag scope to mute (e.g. 'env:staging')."),
      end: unixSeconds.optional().describe("Optional Unix timestamp in seconds when the mute expires."),
    }).strict(),
  ),
  operation(
    "query_metrics",
    "Query Datadog timeseries metrics",
    "Query timeseries points for a Datadog metric expression between Unix timestamps `from` and `to`.",
    "read",
    z.object({
      query: z.string().min(1).max(2000).describe("Datadog metric query (e.g. 'avg:system.cpu.user{*}')."),
      from: unixSeconds.describe("Start of query window (Unix seconds)."),
      to: unixSeconds.describe("End of query window (Unix seconds)."),
    }).strict(),
  ),
  operation(
    "list_events",
    "List Datadog events",
    "Query the Datadog event stream between Unix timestamps `start` and `end`.",
    "read",
    z.object({
      start: unixSeconds.describe("Start of event window (Unix seconds)."),
      end: unixSeconds.describe("End of event window (Unix seconds)."),
      priority: z.enum(["normal", "low"]).optional().describe("Optional event priority filter."),
      tags: z.string().min(1).max(500).optional().describe("Comma-separated tag filter."),
      unaggregated: z.boolean().optional().describe("Set true to return unaggregated events."),
    }).strict(),
  ),
  operation(
    "create_event",
    "Post Datadog event",
    "Post a new event to the Datadog event stream.",
    "write",
    z.object({
      title: z.string().min(1).max(200).describe("Event title."),
      text: z.string().min(1).max(4000).describe("Event body text (supports Markdown)."),
      alertType: z.enum(["error", "warning", "info", "success"]).optional().describe("Event alert severity (default: info)."),
      priority: z.enum(["normal", "low"]).optional().describe("Event priority (default: normal)."),
      tags: z.array(z.string().min(1).max(200)).max(50).optional().describe("Tags to attach to the event."),
    }).strict(),
  ),
  operation(
    "search_logs",
    "Search Datadog logs",
    "Search Datadog log events via Logs API v2 using a query string and time range.",
    "read",
    z.object({
      query: z.string().max(2000).optional().describe("Datadog log search query (default '*')."),
      from: z.string().min(1).max(64).optional().describe("Start time (ISO-8601 or relative like 'now-15m', default 'now-1h')."),
      to: z.string().min(1).max(64).optional().describe("End time (ISO-8601 or relative like 'now', default 'now')."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum logs to return (default 25, max 100)."),
      sort: z.enum(["timestamp", "-timestamp"]).optional().describe("Sort order (default '-timestamp')."),
    }).strict(),
  ),
  operation(
    "list_hosts",
    "List Datadog hosts",
    "List active infrastructure hosts reporting to Datadog.",
    "read",
    z.object({
      filter: z.string().min(1).max(200).optional().describe("Filter hosts by name, alias, or tag."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum hosts to return (default 25, max 100)."),
      start: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
];

export const DATADOG_TOOLS = datadogOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function datadogRisk(name: string): "read" | "write" | "destructive" {
  return datadogOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(DATADOG_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, datadogRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: datadogRisk(tool.name),
}]));

export function isCurrentDatadogCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

const ALLOWED_DATADOG_URLS = new Set<string>(
  Object.values(DATADOG_SITES).flatMap(base => [base, `${base}/`]),
);

export function isDatadogConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "datadog"
    && connection.config.connectionMethodKey === DATADOG_METHOD
    && typeof connection.config.url === "string"
    && ALLOWED_DATADOG_URLS.has(connection.config.url);
}
