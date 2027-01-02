import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CONVEX_METHOD = "rest-api-key";
export const CONVEX_HOST_SUFFIX = ".convex.cloud";

const DEPLOYMENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const FUNCTION_PATH_RE = /^[a-zA-Z0-9_./:-]{1,200}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function parseConvexBaseUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(CONVEX_HOST_SUFFIX)) return null;
  const deployment = host.slice(0, -CONVEX_HOST_SUFFIX.length);
  if (!DEPLOYMENT_RE.test(deployment)) return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  return `https://${deployment}${CONVEX_HOST_SUFFIX}`;
}

export function resolveConvexBaseUrl(config?: Record<string, unknown>): string | null {
  const fromUrl = parseConvexBaseUrl(config?.url);
  if (fromUrl) return fromUrl;
  const methodConfig = config?.methodConfig;
  const deployment = methodConfig && typeof methodConfig === "object" && !Array.isArray(methodConfig)
    ? (methodConfig as Record<string, unknown>).deployment
    : undefined;
  if (typeof deployment === "string" && DEPLOYMENT_RE.test(deployment.trim())) {
    return `https://${deployment.trim().toLowerCase()}${CONVEX_HOST_SUFFIX}`;
  }
  return null;
}

export interface ConvexOperation {
  name: string;
  title: string;
  description: string;
  risk: "read" | "write";
  schema: z.ZodTypeAny;
}

const op = (
  name: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: z.ZodTypeAny,
): ConvexOperation => ({ name, title, description, risk, schema });

const functionPath = z.string().trim().regex(FUNCTION_PATH_RE).refine(
  (value) => !/(^|\/|:)_system(\/|:|$)/i.test(value) && !value.includes(".."),
  { message: "System function paths are not allowed." },
);
const functionArgs = z.record(z.string(), z.unknown()).default({});

export const convexOperations: ConvexOperation[] = [
  op(
    "convex_get_deployment_state",
    "Get Deployment State",
    "Check the current running state of the connected Convex deployment.",
    "read",
    z.object({}).strict(),
  ),
  op(
    "convex_list_tables",
    "List Tables",
    "List tables registered in the Convex deployment.",
    "read",
    z.object({}).strict(),
  ),
  op(
    "convex_get_shapes",
    "Get Table Shapes",
    "Inspect inferred document schemas and field shapes for tables in the Convex deployment.",
    "read",
    z.object({}).strict(),
  ),
  op(
    "convex_list_functions",
    "List Functions",
    "List deployed Convex queries, mutations, and actions from the deployment API spec.",
    "read",
    z.object({}).strict(),
  ),
  op(
    "convex_list_env_vars",
    "List Environment Variables",
    "List configured environment variable names in the Convex deployment (values are omitted for safety).",
    "read",
    z.object({}).strict(),
  ),
  op(
    "convex_run_query",
    "Run Query",
    "Execute a deployed Convex query function by path (e.g. 'tasks:list') with JSON arguments.",
    "read",
    z.object({
      path: functionPath,
      args: functionArgs.optional(),
    }).strict(),
  ),
  op(
    "convex_run_mutation",
    "Run Mutation",
    "Execute a deployed Convex mutation function by path (e.g. 'tasks:create') with JSON arguments.",
    "write",
    z.object({
      path: functionPath,
      args: functionArgs.optional(),
    }).strict(),
  ),
  op(
    "convex_run_action",
    "Run Action",
    "Execute a deployed Convex action function by path (e.g. 'ai:summarize') with JSON arguments.",
    "write",
    z.object({
      path: functionPath,
      args: functionArgs.optional(),
    }).strict(),
  ),
  op(
    "convex_update_env_vars",
    "Update Environment Variables",
    "Set or delete environment variables on the Convex deployment (pass value: null to delete a variable).",
    "write",
    z.object({
      changes: z.array(
        z.object({
          name: z.string().trim().regex(ENV_NAME_RE),
          value: z.string().max(8192).nullable(),
        }).strict(),
      ).min(1).max(20),
    }).strict(),
  ),
];

export const CONVEX_TOOLS = convexOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: false, openWorldHint: true },
}));

export function convexRisk(name: string): "read" | "write" | "destructive" {
  return convexOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(CONVEX_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, convexRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: convexRisk(tool.name),
}]));

export function isCurrentConvexCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isConvexConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "convex"
    && methodKey === CONVEX_METHOD
    && resolveConvexBaseUrl(connection.config) !== null;
}
