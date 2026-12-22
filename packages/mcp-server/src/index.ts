import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PaperclipApiClient } from "./client.js";
import { readConfigFromEnv, type PaperclipMcpConfig } from "./config.js";
import { createToolDefinitions, type CreateToolDefinitionsOptions } from "./tools.js";

export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2_000;

export async function resolveEnableInteractiveDecisionViews(
  client: PaperclipApiClient,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const health = await client.requestJson<{
      features?: { interactiveDecisionViewsEnabled?: unknown };
    }>("GET", "/health", { signal: controller.signal });
    return health?.features?.interactiveDecisionViewsEnabled === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createPaperclipMcpServer(
  config: PaperclipMcpConfig = readConfigFromEnv(),
  options: CreateToolDefinitionsOptions = {},
) {
  const server = new McpServer({
    name: "paperclip",
    version: "0.1.0",
  });

  const client = new PaperclipApiClient(config);
  const tools = createToolDefinitions(client, {
    enableInteractiveDecisionViews: options.enableInteractiveDecisionViews === true,
  });
  for (const tool of tools) {
    server.tool(tool.name, tool.description, tool.schema.shape, tool.execute);
  }

  return {
    server,
    tools,
    client,
  };
}

export async function runServer(config: PaperclipMcpConfig = readConfigFromEnv()) {
  const client = new PaperclipApiClient(config);
  const enableInteractiveDecisionViews = await resolveEnableInteractiveDecisionViews(client);
  const { server } = createPaperclipMcpServer(config, { enableInteractiveDecisionViews });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
