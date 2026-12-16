import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BROWSERBASE_API_URL = "https://api.browserbase.com/v1";
export const BROWSERBASE_METHOD = "rest-api-key";

const safeId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      v !== "." &&
      v !== ".." &&
      !v.includes("/") &&
      !v.includes("\\") &&
      !v.includes("..") &&
      !/[\r\n]/.test(v),
    "Identifier must not be '.' or '..', or contain path separators or control characters.",
  );

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `browserbase_${name}`, title, description, risk, schema };
}

export const browserbaseOperations = [
  operation(
    "list_projects",
    "List Browserbase projects",
    "List projects accessible to the connected Browserbase API key.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_project",
    "Get Browserbase project",
    "Return configuration and concurrency limits for a single Browserbase project.",
    "read",
    z
      .object({
        projectId: safeId.describe("Browserbase project UUID."),
      })
      .strict(),
  ),
  operation(
    "get_project_usage",
    "Get Browserbase project usage",
    "Return browserMinutes and proxyBytes usage metrics for a Browserbase project.",
    "read",
    z
      .object({
        projectId: safeId.describe("Browserbase project UUID."),
      })
      .strict(),
  ),
  operation(
    "list_sessions",
    "List Browserbase sessions",
    "List browser sessions, optionally filtered by status or search query.",
    "read",
    z
      .object({
        status: z
          .enum(["RUNNING", "ERROR", "TIMED_OUT", "COMPLETED"])
          .optional()
          .describe("Optional session status filter."),
        q: z.string().min(1).max(256).optional().describe("Optional query filter for userMetadata."),
      })
      .strict(),
  ),
  operation(
    "get_session",
    "Get Browserbase session",
    "Return status, timestamps, and metadata for a single Browserbase session.",
    "read",
    z
      .object({
        sessionId: safeId.describe("Browserbase session UUID."),
      })
      .strict(),
  ),
  operation(
    "get_session_logs",
    "Get Browserbase session logs",
    "Return CDP command and page event logs for a Browserbase session.",
    "read",
    z
      .object({
        sessionId: safeId.describe("Browserbase session UUID."),
      })
      .strict(),
  ),
  operation(
    "get_session_debug",
    "Get Browserbase session debug URLs",
    "Return live debugger and DevTools inspection URLs for a running Browserbase session.",
    "read",
    z
      .object({
        sessionId: safeId.describe("Browserbase session UUID."),
      })
      .strict(),
  ),
  operation(
    "create_session",
    "Create Browserbase session",
    "Create a new remote headless browser session in a Browserbase project.",
    "write",
    z
      .object({
        projectId: safeId.describe("Browserbase project UUID."),
        keepAlive: z.boolean().optional().describe("Keep session alive after disconnect."),
        timeout: z
          .number()
          .int()
          .min(60)
          .max(21600)
          .optional()
          .describe("Session timeout in seconds (60-21600)."),
        region: z
          .enum(["us-west-2", "us-east-1", "eu-central-1", "ap-southeast-1"])
          .optional()
          .describe("Preferred Browserbase region."),
        userMetadata: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe("Optional flat key-value metadata attached to the session."),
      })
      .strict(),
  ),
  operation(
    "update_session",
    "Release Browserbase session",
    "Request release (termination) of a running Browserbase session.",
    "write",
    z
      .object({
        sessionId: safeId.describe("Browserbase session UUID."),
        projectId: safeId.describe("Browserbase project UUID."),
        status: z.literal("REQUEST_RELEASE").describe("Set to REQUEST_RELEASE to stop the session."),
      })
      .strict(),
  ),
] as const;

export const BROWSERBASE_TOOLS = browserbaseOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    idempotentHint: risk === "read",
    openWorldHint: true,
  },
}));

export const BROWSERBASE_TOOL_BY_NAME = new Map<string, (typeof browserbaseOperations)[number]>(
  browserbaseOperations.map((op) => [op.name, op]),
);

export function browserbaseRisk(name: string): "read" | "write" | "destructive" {
  return BROWSERBASE_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  BROWSERBASE_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, browserbaseRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: browserbaseRisk(tool.name),
    },
  ]),
);

export function isCurrentBrowserbaseCatalogEntry(entry: {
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

export function isBrowserbaseConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "browserbase" &&
    connection.config.connectionMethodKey === BROWSERBASE_METHOD &&
    (connection.config.url === BROWSERBASE_API_URL ||
      connection.config.url === `${BROWSERBASE_API_URL}/`)
  );
}
