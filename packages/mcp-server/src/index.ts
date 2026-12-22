import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PaperclipApiClient } from "./client.js";
import { readConfigFromEnv, type PaperclipMcpConfig } from "./config.js";
import { createToolDefinitions, type CreateToolDefinitionsOptions } from "./tools.js";

export async function resolveEnableInteractiveDecisionViews(client: PaperclipApiClient): Promise<boolean> {
  try {
    const health = await client.requestJson<{
      features?: { interactiveDecisionViewsEnabled?: unknown };
    }>("GET", "/health");
    return health?.features?.interactiveDecisionViewsEnabled === true;
  } catch {
    return false;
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
