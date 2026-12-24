import type { ToolRiskLevel } from "@paperclipai/shared";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NGROK_API_URL = "https://api.ngrok.com";
export const NGROK_METHOD = "rest-api-key";

const NGROK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const safeId = (label: string) =>
  z.string().trim().regex(NGROK_ID_RE, `${label} must contain only letters, numbers, hyphens, or underscores.`);

const pagination = {
  limit: z.number().int().min(1).max(100).optional().describe("Maximum items to return (default 25, max 100)."),
  beforeId: safeId("beforeId").optional().describe("Cursor ID from a previous page for pagination."),
};

export interface NgrokOperation {
  name: string;
  title: string;
  description: string;
  risk: ToolRiskLevel;
  schema: z.ZodTypeAny;
}

const operation = (
  action: string,
  title: string,
  description: string,
  risk: ToolRiskLevel,
  schema: z.ZodTypeAny,
): NgrokOperation => ({
  name: `ngrok_${action}`,
  title,
  description,
  risk,
  schema,
});

export const NGROK_OPERATIONS: readonly NgrokOperation[] = [
  operation(
    "list_reserved_domains",
    "List ngrok reserved domains",
    "List reserved domains configured in the ngrok account.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "get_reserved_domain",
    "Get ngrok reserved domain",
    "Retrieve details for a single reserved domain by ID.",
    "read",
    z.object({
      id: safeId("id").describe("Reserved domain ID (e.g. rd_...)."),
    }).strict(),
  ),
  operation(
    "list_endpoints",
    "List ngrok endpoints",
    "List active endpoints currently online in the ngrok account.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "get_endpoint",
    "Get ngrok endpoint",
    "Retrieve details for a single ngrok endpoint by ID.",
    "read",
    z.object({
      id: safeId("id").describe("Endpoint ID (e.g. ep_...)."),
    }).strict(),
  ),
  operation(
    "list_tunnels",
    "List ngrok tunnels",
    "List active tunnels currently connected to ngrok.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "list_tunnel_sessions",
    "List ngrok tunnel sessions",
    "List active ngrok agent tunnel sessions.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "list_ip_policies",
    "List ngrok IP policies",
    "List IP policies configured in the ngrok account.",
    "read",
    z.object(pagination).strict(),
  ),
  operation(
    "create_ip_policy",
    "Create ngrok IP policy",
    "Create a new ngrok IP policy with optional description and metadata.",
    "write",
    z.object({
      description: z.string().trim().max(255).optional().describe("Human-readable description of the IP policy."),
      metadata: z.string().max(4096).optional().describe("Arbitrary user-defined metadata string."),
    }).strict(),
  ),
  operation(
    "update_ip_policy",
    "Update ngrok IP policy",
    "Update the description or metadata of an existing ngrok IP policy.",
    "write",
    z.object({
      id: safeId("id").describe("IP policy ID (e.g. ipp_...)."),
      description: z.string().trim().max(255).optional().describe("Updated description."),
      metadata: z.string().max(4096).optional().describe("Updated metadata string."),
    }).strict(),
  ),
  operation(
    "create_ip_policy_rule",
    "Create ngrok IP policy rule",
    "Add an allow or deny CIDR rule to an existing ngrok IP policy.",
    "write",
    z.object({
      ipPolicyId: safeId("ipPolicyId").describe("Target IP policy ID (e.g. ipp_...)."),
      cidr: z.string().trim().min(3).max(64).describe("IP address or CIDR range (e.g. 203.0.113.0/24)."),
      action: z.enum(["allow", "deny"]).describe("Rule action: allow or deny."),
      description: z.string().trim().max(255).optional().describe("Human-readable rule description."),
      metadata: z.string().max(4096).optional().describe("Arbitrary user-defined metadata string."),
    }).strict(),
  ),
  operation(
    "update_reserved_domain",
    "Update ngrok reserved domain",
    "Update the description or metadata of an existing reserved domain.",
    "write",
    z.object({
      id: safeId("id").describe("Reserved domain ID (e.g. rd_...)."),
      description: z.string().trim().max(255).optional().describe("Updated description."),
      metadata: z.string().max(4096).optional().describe("Updated metadata string."),
    }).strict(),
  ),
];

export const NGROK_OPERATION_MAP = new Map(NGROK_OPERATIONS.map((op) => [op.name, op]));

export const NGROK_TOOLS = NGROK_OPERATIONS.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function ngrokRisk(name: string): ToolRiskLevel {
  return NGROK_OPERATION_MAP.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  NGROK_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, ngrokRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: ngrokRisk(tool.name),
    },
  ]),
);

export function isCurrentNgrokCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}
