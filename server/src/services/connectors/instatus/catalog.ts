import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const INSTATUS_API_URL = "https://api.instatus.com";
export const INSTATUS_METHOD = "rest-api-key";

const safeId = z.string().trim().regex(/^[a-zA-Z0-9_-]{4,64}$/, "Must be a valid Instatus identifier.");
const componentStatus = z.enum(["OPERATIONAL", "UNDERMAINTENANCE", "DEGRADEDPERFORMANCE", "PARTIALOUTAGE", "MAJOROUTAGE"]);
const incidentStatus = z.enum(["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"]);
const pageNumber = z.number().int().min(1).max(1000).optional();
const perPage = z.number().int().min(1).max(100).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `instatus_${name}`, title, description, risk, schema };
}

export const instatusOperations = [
  operation(
    "list_pages",
    "List Instatus status pages",
    "List status pages accessible to the connected Instatus API key with subdomain, page type, status, and custom domain.",
    "read",
    z.object({
      page: pageNumber.describe("Optional page number (default 1)."),
      perPage: perPage.describe("Optional items per page (1–100)."),
    }).strict(),
  ),
  operation(
    "list_components",
    "List status page components",
    "List service components and their current operational status for a given Instatus status page.",
    "read",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
    }).strict(),
  ),
  operation(
    "list_incidents",
    "List status page incidents",
    "List incidents on an Instatus status page with status, impact, timestamps, and affected components.",
    "read",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      page: pageNumber.describe("Optional page number."),
      perPage: perPage.describe("Optional items per page (1–100)."),
    }).strict(),
  ),
  operation(
    "get_incident",
    "Get incident details",
    "Return full details and update timeline for a specific Instatus incident.",
    "read",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      incidentId: safeId.describe("Instatus incident ID."),
    }).strict(),
  ),
  operation(
    "list_maintenances",
    "List scheduled maintenances",
    "List scheduled maintenance windows for an Instatus status page.",
    "read",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      page: pageNumber.describe("Optional page number."),
      perPage: perPage.describe("Optional items per page (1–100)."),
    }).strict(),
  ),
  operation(
    "create_incident",
    "Create status page incident",
    "Create a new incident on an Instatus status page with initial status, message, affected components, and notification settings.",
    "write",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      name: z.string().trim().min(1).max(255).describe("Incident title."),
      message: z.string().trim().min(1).max(4000).describe("Initial incident update message."),
      status: incidentStatus.describe("Initial incident status (INVESTIGATING, IDENTIFIED, MONITORING, or RESOLVED)."),
      components: z.array(safeId).min(1).max(50).describe("Component IDs impacted by this incident."),
      componentStatus: componentStatus.optional().describe("Status to set on impacted components (e.g. DEGRADEDPERFORMANCE, PARTIALOUTAGE, MAJOROUTAGE)."),
      notify: z.boolean().optional().describe("Notify status page subscribers (default false)."),
    }).strict(),
  ),
  operation(
    "add_incident_update",
    "Post incident update",
    "Post a new status update to an existing Instatus incident.",
    "write",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      incidentId: safeId.describe("Instatus incident ID."),
      message: z.string().trim().min(1).max(4000).describe("Update message body."),
      status: incidentStatus.describe("Updated incident status."),
      notify: z.boolean().optional().describe("Notify status page subscribers (default false)."),
    }).strict(),
  ),
  operation(
    "update_component_status",
    "Update component status",
    "Update the operational status (and optional name/description) of a status page component.",
    "write",
    z.object({
      pageId: safeId.describe("Instatus status page ID."),
      componentId: safeId.describe("Instatus component ID."),
      status: componentStatus.describe("New component status."),
      name: z.string().trim().min(1).max(255).optional().describe("Optional updated component name."),
      description: z.string().max(2000).optional().describe("Optional updated component description."),
    }).strict(),
  ),
];

export const INSTATUS_TOOLS = instatusOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function instatusRisk(name: string): "read" | "write" | "destructive" {
  return instatusOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(INSTATUS_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, instatusRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: instatusRisk(tool.name),
}]));

export function isCurrentInstatusCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isInstatusConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "instatus"
    && connection.config.connectionMethodKey === INSTATUS_METHOD
    && (connection.config.url === INSTATUS_API_URL || connection.config.url === `${INSTATUS_API_URL}/`);
}
