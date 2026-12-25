import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { vi } from "vitest";
import type { CloudStackEnvironment } from "../../../services/cloud-stack-jws.js";
import { PaperclipCloudConnectorError } from "../../../services/oauth-broker-types.js";
import * as webhookBrokerPlugin from "../../../services/webhook-broker-plugin.js";
import type { WebhookBrokerConnector } from "../../../services/webhook-broker-plugin.js";

export type SlackCloudTestBrokerConfig = {
  baseUrl: string;
  instanceId: string;
  environment: CloudStackEnvironment;
  signPrivateKey: string;
  sealPrivateKey: string;
};

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function parseEd25519PrivateKey(value: string): KeyObject {
  const trimmed = value.trim();
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    return createPrivateKey(trimmed);
  }
  const raw = Buffer.from(trimmed, "base64url");
  if (raw.length !== 32) {
    throw new Error("Expected 32-byte raw Ed25519 private key");
  }
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

function signTestBrokerRequest(payload: Record<string, unknown>, signingKey: KeyObject): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: "paperclip-cloud-connector-request+jwt" }),
    "utf8",
  ).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${header}.${encodedPayload}`;
  return `${signingInput}.${sign(null, Buffer.from(signingInput, "utf8"), signingKey).toString("base64url")}`;
}

function parseX25519PrivateKey(value: string): KeyObject {
  const trimmed = value.trim();
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    return createPrivateKey(trimmed);
  }
  const raw = Buffer.from(trimmed, "base64url");
  if (raw.length !== 32) {
    throw new Error("Expected 32-byte raw X25519 private key");
  }
  const pkcs8Header = Buffer.from("302e020100300506032b656e04220420", "hex");
  return createPrivateKey({ key: Buffer.concat([pkcs8Header, raw]), format: "der", type: "pkcs8" });
}

function unsealEnvelope(
  envelope: Record<string, unknown>,
  sealPrivateKey: KeyObject,
  instanceId: string,
  environment: string,
): Record<string, unknown> {
  const recipient = createPublicKey(sealPrivateKey).export({ format: "jwk" }).x!;
  const epk = String(envelope.epk);
  const ephemeralPublic = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: epk }, format: "jwk" });
  const sharedSecret = diffieHellman({ privateKey: sealPrivateKey, publicKey: ephemeralPublic });
  const aad = Buffer.from([
    String(envelope.v),
    String(envelope.alg),
    String(envelope.purpose),
    instanceId,
    environment,
    String(envelope.provider),
    String(envelope.profile),
    "",
  ].join("\n"));
  const key = Buffer.from(hkdfSync(
    "sha256",
    sharedSecret,
    Buffer.concat([Buffer.from(epk, "base64url"), Buffer.from(recipient, "base64url")]),
    aad,
    32,
  ));
  const raw = Buffer.from(String(envelope.ct), "base64url");
  const iv = Buffer.from(String(envelope.iv), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

/**
 * Test-only HTTP bridge from Core's `WebhookBrokerConnector` interface to a local
 * `paperclip-cloud` `ConnectorBroker` HTTP server for cross-repo Postgres tests.
 */
export function createSlackCloudTestBrokerConnector(config?: SlackCloudTestBrokerConfig): WebhookBrokerConnector {
  const resolved = config ?? readSlackCloudTestBrokerConfig();
  if (!resolved) throw new Error("Test broker connector requires PAPERCLIP_CLOUD_CONNECTOR_* env config");
  const signKey = parseEd25519PrivateKey(resolved.signPrivateKey);
  const sealKey = parseX25519PrivateKey(resolved.sealPrivateKey);
  let wakeVersion: 1 | null = null;

  async function postJson(
    pathname: string,
    op: string,
    extraClaims: Record<string, unknown>,
    extraBody: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const url = `${resolved!.baseUrl}${pathname}`;
    const iat = Math.floor(Date.now() / 1000);
    const requestJws = signTestBrokerRequest({
      v: 1,
      iss: resolved!.instanceId,
      aud: url,
      env: resolved!.environment,
      op,
      iat,
      exp: iat + 60,
      jti: randomUUID(),
      ...extraClaims,
    }, signKey);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request: requestJws, ...extraBody }),
      });
    } catch {
      throw new PaperclipCloudConnectorError("Test broker request failed", "CONNECTOR_UNAVAILABLE", 503);
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      throw new PaperclipCloudConnectorError(
        String(body.error ?? `HTTP ${response.status}`),
        response.status === 403 ? "CONNECTOR_FORBIDDEN" : "CONNECTOR_UNAVAILABLE",
        response.status,
      );
    }
    return body;
  }

  const connector: WebhookBrokerConnector = {
    pluginId: "test-slack-cloud-broker-plugin",
    pluginKey: "test.slack-cloud-broker",
    processToken: null,
    managed: true,
    instanceIdentity: () => ({ instanceId: resolved.instanceId, environment: resolved.environment }),
    ensureIdentity: async () => ({ instanceId: resolved.instanceId, environment: resolved.environment }),
    ensureIdentityStatus: async () => ({
      identity: { instanceId: resolved.instanceId, environment: resolved.environment },
      transientFailure: false,
    }),
    eventWakeVersion: () => wakeVersion,
    setWebhookBinding: async () => { throw new Error("setWebhookBinding not implemented in test broker"); },
    slackEventsAvailable: async () => {
      const body = await postJson("/v1/connector/instance-status", "status", {});
      const slackEvents = body.slackEvents as { version?: unknown } | undefined;
      return slackEvents?.version === 1;
    },
    photonReceiverAvailable: async () => false,
    githubAppsAvailable: async () => false,
    slackEventEnrollment: async ({ subject, companyId, enrollment }) => {
      const payload = JSON.stringify(enrollment);
      const sh = createHash("sha256").update(payload).digest("base64url");
      const body = await postJson("/v1/connector/slack-events", "slack-events", { sub: subject, cid: companyId, sh }, { enrollment: payload });
      return body.retirement ?? body.enrollment ?? body;
    },
    slackFormOperation: async () => { throw new Error("slackFormOperation not implemented in test broker"); },
    githubApp: async () => { throw new Error("githubApp not implemented in test broker"); },
    claimGitHubApp: async () => { throw new Error("claimGitHubApp not implemented in test broker"); },
    photonReceiverOperation: async () => { throw new Error("photonReceiverOperation not implemented in test broker"); },
    leaseEvents: async ({ subject, companyId, eventWakeVersion }) => {
      const body = await postJson("/v1/connector/events/lease", "event-lease", {
        sub: subject,
        cid: companyId,
        ...(eventWakeVersion === 1 ? { ewv: 1 } : {}),
      });
      if (body.eventWakeVersion === 1) wakeVersion = 1;
      if (!body.sealed) return null;
      const opened = unsealEnvelope(body.sealed as Record<string, unknown>, sealKey, resolved.instanceId, resolved.environment);
      const rawEvents = (opened.events as Array<Record<string, unknown>>) ?? [];
      const events = rawEvents.map((event) => {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        const slackEvent = payload.slackEvent as Record<string, unknown> | undefined;
        if (slackEvent && slackEvent.sealed) {
          const openedSlack = unsealEnvelope(slackEvent.sealed as Record<string, unknown>, sealKey, resolved.instanceId, resolved.environment);
          return { ...event, payload: { ...payload, slackEvent: openedSlack } };
        }
        return event;
      });
      return { leaseId: String(opened.leaseId ?? body.leaseId), events: events as never };
    },
    acknowledgeEvents: async ({ subject, companyId, leaseId, deliveryIds }) => {
      const acknowledgement = JSON.stringify({ leaseId, deliveryIds });
      const sh = createHash("sha256").update(acknowledgement).digest("base64url");
      const body = await postJson("/v1/connector/events/ack", "event-ack", { sub: subject, cid: companyId, sh }, { acknowledgement });
      return Number(body.acknowledged ?? 0);
    },
    acknowledgeEventsWithReceipts: async (values) => {
      const acknowledged = await connector.acknowledgeEvents(values);
      return { acknowledged, formReceipts: [] };
    },
  };

  return connector;
}

export function readSlackCloudTestBrokerConfig(
  env: NodeJS.ProcessEnv = process.env,
): SlackCloudTestBrokerConfig | null {
  const baseUrlRaw = env.PAPERCLIP_CLOUD_CONNECTOR_BASE_URL?.trim();
  const instanceId = env.PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID?.trim();
  const signPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim();
  const sealPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY?.trim();
  const environment = env.PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT?.trim();
  if (!baseUrlRaw || !instanceId || !signPrivateKey || !sealPrivateKey) return null;
  if (
    environment !== "development"
    && environment !== "test"
    && environment !== "staging"
    && environment !== "production"
  ) {
    return null;
  }
  try {
    const parsed = new URL(baseUrlRaw);
    parsed.pathname = parsed.pathname.replace(/\/$/, "");
    return {
      baseUrl: parsed.toString().replace(/\/$/, ""),
      instanceId,
      environment,
      signPrivateKey,
      sealPrivateKey,
    };
  } catch {
    return null;
  }
}

export function installSlackCloudTestBrokerConnector(
  getConfig: () => SlackCloudTestBrokerConfig | null = () => readSlackCloudTestBrokerConfig(),
) {
  const safeGetConfig = (): SlackCloudTestBrokerConfig | null => {
    try {
      return getConfig();
    } catch {
      return null;
    }
  };
  const processTokensByConfigKey = new Map<string, symbol>();
  const tokenForConfig = (config: SlackCloudTestBrokerConfig): symbol => {
    const key = [
      config.baseUrl,
      config.instanceId,
      config.environment,
      config.signPrivateKey,
      config.sealPrivateKey,
    ].join("\0");
    let token = processTokensByConfigKey.get(key);
    if (!token) {
      token = Symbol(`test-slack-cloud-broker:${config.instanceId}`);
      processTokensByConfigKey.set(key, token);
    }
    return token;
  };
  const currentPluginRef = (): webhookBrokerPlugin.AuthorizedWebhookBrokerPlugin | null => {
    const config = safeGetConfig();
    if (!config) return null;
    const processToken = tokenForConfig(config);
    const workerManager = {
      isRunning: (id: string) => id === "test-slack-cloud-broker-plugin" && Boolean(safeGetConfig()),
      getWorker: (id: string) =>
        id === "test-slack-cloud-broker-plugin"
          ? {
              processToken,
              supportedMethods: [
                "setWebhookBinding",
                "leaseBrokerEvents",
                "acknowledgeBrokerEvents",
                "runChannelBrokerOperation",
              ],
            }
          : undefined,
    };
    return {
      pluginId: "test-slack-cloud-broker-plugin",
      pluginKey: "test.slack-cloud-broker",
      managed: true,
      processToken,
      workerManager,
      manifest: {
        id: "test.slack-cloud-broker",
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Test Slack Cloud Broker",
        description: "Test broker",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["webhooks.broker.provide"],
        webhookBroker: {
          channels: ["slack-events", "slack-forms", "github-app", "photon-receiver"],
        },
        entrypoints: { worker: "dist/worker.js" },
      },
    } as unknown as webhookBrokerPlugin.AuthorizedWebhookBrokerPlugin;
  };
  const resolve = async () => {
    const config = safeGetConfig();
    return config ? createSlackCloudTestBrokerConnector(config) : null;
  };
  vi.spyOn(webhookBrokerPlugin, "hasRegisteredWebhookBrokerManager").mockReturnValue(true);
  vi.spyOn(webhookBrokerPlugin, "workerSupportsMethod").mockReturnValue(true);
  vi.spyOn(webhookBrokerPlugin, "listManagedWebhookBrokerPlugins").mockImplementation(async () => {
    const plugin = currentPluginRef();
    return plugin ? [plugin] : [];
  });
  vi.spyOn(webhookBrokerPlugin, "listCompanyScopedWebhookBrokerPlugins").mockImplementation(async () => []);
  vi.spyOn(webhookBrokerPlugin, "createWebhookBrokerConnectorFromPlugin").mockImplementation(() => {
    const config = safeGetConfig();
    if (!config) {
      throw new PaperclipCloudConnectorError("Test broker unavailable", "CONNECTOR_UNAVAILABLE", 503);
    }
    return createSlackCloudTestBrokerConnector(config);
  });
  vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokerPlugin").mockImplementation(async () =>
    currentPluginRef(),
  );
  vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokersForCompanies").mockImplementation(async (_db, companyIds) => {
    const plugin = currentPluginRef();
    return new Map(plugin ? companyIds.map((id) => [id, plugin]) : []);
  });
  vi.spyOn(webhookBrokerPlugin, "resolveCompanyWebhookBrokerConnector").mockImplementation(resolve);
  vi.spyOn(webhookBrokerPlugin, "resolveInstanceWebhookBrokerConnector").mockImplementation(resolve);
  vi.spyOn(webhookBrokerPlugin, "probeWebhookBrokerPluginIdentityStatus").mockImplementation(async () => {
    const config = safeGetConfig();
    if (!config) return { identity: null, transientFailure: false };
    try {
      const connector = createSlackCloudTestBrokerConnector(config);
      const available = await connector.slackEventsAvailable();
      return {
        identity: available ? { instanceId: config.instanceId, environment: config.environment } : null,
        transientFailure: false,
      };
    } catch (error) {
      return { identity: null, transientFailure: true, error };
    }
  });
}
