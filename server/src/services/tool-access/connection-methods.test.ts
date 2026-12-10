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

describe("connection-methods retired persisted Buffer managed compatibility", () => {
  it("still rejects starting new Buffer setup with the retired managed method key", () => {
    const buffer = getConnectableAppDefinition("buffer");
    expect(buffer).toBeTruthy();
    expect(() => connectionMethodFor(buffer!, "managed")).toThrow(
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
