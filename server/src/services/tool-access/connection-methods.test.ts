import { describe, expect, it } from "vitest";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import {
  connectionMethodFor,
  connectionMethodForConnection,
  credentialFieldsForMethod,
  normalizeConnectionMethodConfig,
  projectedConnectionHeaders,
  projectedConnectionToolArguments,
} from "./connection-methods.js";

describe("GitHub toolset headers", () => {
  const transport = "mcp_remote" as const;
  const config = { sourceTemplateKey: "github", url: "https://api.githubcopilot.com/mcp/" };

  it("uses the same canonical projection for saved and staged discovery settings", () => {
    const selection = { mode: "custom" as const, additionalToolsets: ["security_advisories" as const] };
    expect(projectedConnectionHeaders({ transport, config })).toEqual({ "X-MCP-Toolsets": "default,actions" });
    expect(projectedConnectionHeaders({ transport, config }, selection)).toEqual({
      "X-MCP-Toolsets": "default,actions,security_advisories",
    });
    expect(projectedConnectionHeaders({ transport, config: { ...config, githubToolsets: selection } }))
      .toEqual(projectedConnectionHeaders({ transport, config }, selection));
    expect(projectedConnectionHeaders({ transport, config: { ...config, githubToolsets: { mode: "all", additionalToolsets: [] } } }))
      .toEqual({ "X-MCP-Toolsets": "all" });
  });
});

describe("connection-methods retired persisted Buffer OAuth compatibility", () => {
  it("still rejects starting new Buffer setup with retired managed or mcp-oauth method keys", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeTruthy();
    expect(() => connectionMethodFor(buffer!, "managed")).toThrow(
      "This app does not have an available connection method",
    );
    expect(() => connectionMethodFor(buffer!, "mcp-oauth")).toThrow(
      "This app does not have an available connection method",
    );
  });

  it("resolves an already-persisted Buffer managed connection without throwing", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeTruthy();

    const persistedManagedConnection = {
      transport: "mcp_remote" as const,
      config: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "managed",
        url: "https://mcp.buffer.com/mcp",
        oauth: {
          strategy: "paperclip_cloud_connector",
          connectorProfile: "buffer.mcp",
        },
      },
      transportConfig: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "managed",
        url: "https://mcp.buffer.com/mcp",
      },
    };

    const resolved = connectionMethodForConnection(buffer!, persistedManagedConnection);
    expect(resolved).toMatchObject({
      key: "managed",
      transport: "mcp_remote",
      auth: "oauth",
      oauthStrategy: "paperclip_cloud_connector",
      connectorProfile: "buffer.mcp",
      ownershipModes: ["platform_shared"],
      defaults: {
        serverUrl: "https://mcp.buffer.com/mcp",
      },
      capabilityProfile: {
        key: "write",
      },
    });
    expect(credentialFieldsForMethod(resolved)).toEqual([]);
    expect(normalizeConnectionMethodConfig(resolved, {})).toEqual({
      values: {},
      url: "https://mcp.buffer.com/mcp",
    });
    expect(projectedConnectionHeaders(persistedManagedConnection)).toEqual({});
    expect(
      projectedConnectionToolArguments(persistedManagedConnection, { channelId: "ch_1" }, "list_posts"),
    ).toEqual({ channelId: "ch_1" });
  });

  it("resolves an already-persisted Buffer mcp-oauth connection without throwing", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeTruthy();

    const persistedDcrConnection = {
      transport: "mcp_remote" as const,
      config: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "mcp-oauth",
        url: "https://mcp.buffer.com/mcp",
      },
      transportConfig: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "mcp-oauth",
        url: "https://mcp.buffer.com/mcp",
      },
    };

    const resolved = connectionMethodForConnection(buffer!, persistedDcrConnection);
    expect(resolved).toMatchObject({
      key: "mcp-oauth",
      transport: "mcp_remote",
      auth: "oauth",
      ownershipModes: ["dcr"],
      defaults: {
        serverUrl: "https://mcp.buffer.com/mcp",
        oauthAuthorizationParams: { prompt: "consent" },
      },
      capabilityProfile: {
        key: "write",
      },
    });
    expect(credentialFieldsForMethod(resolved)).toEqual([]);
    expect(normalizeConnectionMethodConfig(resolved, {})).toEqual({
      values: {},
      url: "https://mcp.buffer.com/mcp",
    });
    expect(projectedConnectionHeaders(persistedDcrConnection)).toEqual({});
  });

  it("still throws for unknown persisted connection method keys", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeTruthy();
    expect(() =>
      connectionMethodForConnection(buffer!, {
        transport: "mcp_remote",
        config: {
          sourceTemplateKey: "buffer",
          connectionMethodKey: "nonexistent-method",
        },
      }),
    ).toThrow("This app does not have an available connection method");
  });
});
