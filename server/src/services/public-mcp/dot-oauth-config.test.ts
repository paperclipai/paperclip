import type { Db } from "@paperclipai/db";
import { describe, expect, it } from "vitest";
import { DOT_RUNNER_MCP_PATH } from "@paperclipai/shared";
import { mcpDiscoveryDocuments } from "./discovery.js";
import { createPublicMcpOAuth, liveDotPublicMcpConfig } from "./oauth.js";

describe("Dot OAuth deployment paths", () => {
  it("keeps the resource and OAuth endpoints below the deployment path", () => {
    const config = liveDotPublicMcpConfig({
      origin: "https://paperclip.example",
      authorizationOrigin: "https://auth.example",
      basePath: "/paperclip",
    });
    const oauth = createPublicMcpOAuth({} as Db, config);

    expect(config.resource).toBe(`https://paperclip.example/paperclip${DOT_RUNNER_MCP_PATH}`);
    expect(oauth.mode).toBe("openai_dot_agent");
    expect(oauth.issuer).toBe(`https://paperclip.example/paperclip${DOT_RUNNER_MCP_PATH}/oauth`);

    const discovery = mcpDiscoveryDocuments({
      origin: "https://paperclip.example",
      authorizationOrigin: "https://auth.example",
      profiles: ["dot-mcp"],
    }, config.basePath);
    const authorizationServer = discovery.find(row =>
      row.path.endsWith("oauth-authorization-server/paperclip/mcp/runner/oauth"),
    )?.document;
    expect(authorizationServer).toMatchObject({
      issuer: `https://paperclip.example/paperclip${DOT_RUNNER_MCP_PATH}/oauth`,
      authorization_endpoint: `https://auth.example/paperclip${DOT_RUNNER_MCP_PATH}/oauth/authorize`,
      token_endpoint: `https://paperclip.example/paperclip${DOT_RUNNER_MCP_PATH}/oauth/token`,
    });
    expect(discovery.find(row =>
      row.path.endsWith(`oauth-protected-resource/paperclip${DOT_RUNNER_MCP_PATH}`),
    )?.document)
      .toMatchObject({ resource: config.resource, authorization_servers: [oauth.issuer] });
  });
});
