import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEventService } from "../../../services/github-connection-events.js";
import * as webhookBrokerPlugin from "../../../services/webhook-broker-plugin.js";
import {
  installSlackCloudTestBrokerConnector,
  readSlackCloudTestBrokerConfig,
} from "./broker-test-connector.js";

describe("slack cloud broker test connector helper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("returns null cleanly instead of throwing when PAPERCLIP_CLOUD_CONNECTOR_BASE_URL is cleared under test env", () => {
    const signKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
    const sealKey = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" }).d!;
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID", "inst-cleared");
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT", "test");
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY", signKey);
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY", sealKey);
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_BASE_URL", "");

    expect(readSlackCloudTestBrokerConfig()).toBeNull();
    installSlackCloudTestBrokerConnector();

    return expect(webhookBrokerPlugin.listManagedWebhookBrokerPlugins({} as never)).resolves.toEqual([]);
  });

  it("wires managed plugin discovery into githubConnectionEventService(db) without an explicit connector and refreshes across identity transitions", async () => {
    const keysA = { sign: generateKeyPairSync("ed25519"), seal: generateKeyPairSync("x25519") };
    const keysB = { sign: generateKeyPairSync("ed25519"), seal: generateKeyPairSync("x25519") };
    const seenIssuers: string[] = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: string };
      const payloadB64 = String(body.request ?? "").split(".")[1] ?? "";
      const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as { iss?: string };
      if (claims.iss) seenIssuers.push(claims.iss);
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/connector/instance-status") {
        res.end(JSON.stringify({ slackEvents: { version: 1 } }));
        return;
      }
      if (req.url === "/v1/connector/events/lease") {
        res.end(JSON.stringify({ events: [], eventWakeVersion: 1 }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing broker address");
    const base = `http://127.0.0.1:${address.port}`;

    try {
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_BASE_URL", base);
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT", "test");
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID", "inst-a");
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY", keysA.sign.privateKey.export({ format: "jwk" }).d!);
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY", keysA.seal.privateKey.export({ format: "jwk" }).d!);

      installSlackCloudTestBrokerConnector();

      const fakeEndpoint = {
        id: randomUUID(),
        companyId: randomUUID(),
        provider: "slack",
        status: "active",
        setup: { slackCloudEvents: { runtimeGeneration: 1 } },
      };
      const emptyChain = Object.assign(Promise.resolve([]), {
        limit: async () => [],
        orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
      });
      const fakeDb = {
        select: () => ({
          from: () => ({
            innerJoin: () => ({ where: () => emptyChain }),
            where: () => Object.assign(Promise.resolve([fakeEndpoint]), {
              limit: async () => [],
              orderBy: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
            }),
          }),
        }),
      } as never;

      const events = githubConnectionEventService(fakeDb);
      await events.pollOnce({ forDelivery: true });
      expect(seenIssuers).toContain("inst-a");

      // Transition identity to inst-b and verify event service rotates cached connector cleanly.
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID", "inst-b");
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY", keysB.sign.privateKey.export({ format: "jwk" }).d!);
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY", keysB.seal.privateKey.export({ format: "jwk" }).d!);

      await events.pollOnce({ forDelivery: true });
      expect(seenIssuers).toContain("inst-b");

      // Clearing BASE_URL makes the broker cleanly unavailable without throwing.
      vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_BASE_URL", "");
      expect(await webhookBrokerPlugin.probeWebhookBrokerPluginIdentityStatus({} as never, {})).toEqual({
        identity: null,
        transientFailure: false,
      });
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
