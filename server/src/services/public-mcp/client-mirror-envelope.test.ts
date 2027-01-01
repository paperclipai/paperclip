import { mcpClientMirrorClientPages } from "./client-mirror-pages.js";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { createMcpBrokerClientFromPlugin } from "../mcp-broker-plugin.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { mcpClientMirrorRequestSchema } from "./client-mirror-contract.js";
import { MCP_MIRROR_MAX_BINDING_BYTES } from "./client-mirror-wire.js";

function owner(instanceId = "unit-mirror-instance") {
  const captured: string[] = [];
  const token = Symbol("mirror-envelope-worker");
  const workerManager = {
    isRunning: () => true,
    getWorker: () => ({ pluginId: "plugin-mirror", processToken: token }),
    call: vi.fn(async (_pluginId: string, _method: string, params: unknown) => {
      const { serialized } = params as { serialized: string };
      captured.push(serialized);
      return { mcpClientMirror: { complete: false, nextSequence: 0, receivedRecords: 0 } };
    }),
  } as unknown as PluginWorkerManager;
  const broker = createMcpBrokerClientFromPlugin(
    {
      pluginId: "plugin-mirror",
      pluginKey: "paperclip.cloud-mcp-broker",
      managed: true,
      processToken: token,
      workerManager,
      manifest: { capabilities: ["mcp.broker.provide"] } as never,
    },
    {
      instanceId,
      environment: "production",
      brokerBaseUrl: "https://broker.example.test",
      credentialGeneration: "gen-1",
      pluginId: "plugin-mirror",
      pluginKey: "paperclip.cloud-mcp-broker",
      processToken: token,
    },
  );
  return { broker, captured };
}

test("unit controlled transport forwards bounded escaped MCP singleton body through MCP broker plugin", async () => {
  const f = owner();
  const origin = "https://tenant.example.test";
  const redirect = "https://example.test/" + "\u0000".repeat(2048 - 21);
  const value = mcpClientMirrorRequestSchema.parse({
    version: 1,
    instanceId: "unit-mirror-instance",
    origin,
    revision: 1,
    baseRevision: null,
    expectedRecords: 1,
    operation: "append",
    sequence: 0,
    changes: [
      {
        operation: "upsert",
        client: {
          id: "client",
          name: "client",
          redirectUris: Array(10).fill(redirect),
          grantTypes: ["authorization_code"],
        },
      },
    ],
  });
  const binding = JSON.stringify(value);
  await f.broker.syncMcpClientMirror({
    subject: "instance-client-metadata",
    companyId: "instance-client-metadata",
    serialized: binding,
  });
  assert.equal(f.captured.length, 1);
  const encoded = f.captured[0]!;
  assert.ok(Buffer.byteLength(encoded, "utf8") <= MCP_MIRROR_MAX_BINDING_BYTES);
  assert.equal(encoded, binding);
});

test("unit controlled transport refuses oversized MCP binding before invoking worker RPC", async () => {
  const f = owner();
  await assert.rejects(
    f.broker.syncMcpClientMirror({
      subject: "instance-client-metadata",
      companyId: "instance-client-metadata",
      serialized: JSON.stringify({ padding: "x".repeat(MCP_MIRROR_MAX_BINDING_BYTES + 1) }),
    }),
    /maximum wire size/,
  );
  assert.deepEqual(f.captured, []);
});

test("unit actual producer pages traverse the MCP broker plugin once each with exact lossless bindings", async () => {
  const f = owner();
  const origin = "https://tenant.example.test";
  const identity = {
    version: 1 as const,
    instanceId: "unit-mirror-instance",
    origin,
    revision: 1,
    baseRevision: null,
    expectedRecords: 205,
  };
  const changes = Array.from({ length: 205 }, (_, index) => ({
    operation: "delete" as const,
    clientId: "client-" + index,
  }));
  const pages = mcpClientMirrorClientPages(identity, 0, changes);
  for (const page of pages) {
    await f.broker.syncMcpClientMirror({
      subject: "instance-client-metadata",
      companyId: "instance-client-metadata",
      serialized: JSON.stringify(page),
    });
  }
  assert.equal(f.captured.length, pages.length);
  const sent = f.captured.map((encoded) => JSON.parse(encoded));
  assert.deepEqual(sent, pages);
  assert.deepEqual(sent.flatMap((page) => page.changes), changes);
  for (const body of f.captured) {
    assert.ok(Buffer.byteLength(body, "utf8") <= MCP_MIRROR_MAX_BINDING_BYTES);
  }
});
