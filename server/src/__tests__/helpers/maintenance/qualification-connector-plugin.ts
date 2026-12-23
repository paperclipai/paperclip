import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { distributionBundleDigest } from "../../../services/distribution-plugin-catalog.js";

export const QUALIFICATION_CONNECTOR_CATALOG_KEY = "qualification-connector";
export const QUALIFICATION_CONNECTOR_PLUGIN_KEY = "paperclip.qualification-connector";

export interface QualificationConnectorPluginBundle {
  catalogRoot: string | null;
  pluginDir: string;
  catalogKey: string;
  pluginKey: string;
  instanceId: string;
  environment: "test";
  jwksJson: string;
  networkStatsPath: string;
}

/**
 * Materializes a real Paperclip plugin bundle implementing `oauth.broker.provide`
 * and `webhooks.broker.provide` backed by a local test/qualification HTTP broker.
 *
 * Used by maintenance and sleep qualification harnesses so the child server
 * exercises the real plugin-broker path end to end (signed JWS requests,
 * sealed event unsealing, host-verified `brokerEventJws` attestation, and
 * `onIdleDrain: () => "none"`).
 */
export async function writeQualificationConnectorPlugin(options: {
  directory: string;
  connector: { origin: string; signPrivateKey: string; sealPrivateKey: string; instanceId?: string };
  managed: boolean;
}): Promise<QualificationConnectorPluginBundle> {
  const instanceId = options.connector.instanceId ?? "maintenance-connector";
  const environment = "test" as const;
  const eventSigner = generateKeyPairSync("ed25519");
  const eventKid = "qualification-broker-event";
  const eventPublicJwk = {
    ...eventSigner.publicKey.export({ format: "jwk" }),
    kid: eventKid,
    alg: "EdDSA",
    use: "sig",
  };
  const eventPrivateJwkD = eventSigner.privateKey.export({ format: "jwk" }).d;
  if (typeof eventPrivateJwkD !== "string" || !eventPrivateJwkD) {
    throw new Error("Failed to export qualification broker event signing key");
  }

  const catalogRoot = options.managed ? path.join(options.directory, "bundled-plugins") : null;
  const pluginDir = catalogRoot
    ? path.join(catalogRoot, "distribution", QUALIFICATION_CONNECTOR_CATALOG_KEY)
    : path.join(options.directory, "qualification-connector-plugin");

  await mkdir(path.join(pluginDir, "dist"), { recursive: true });

  const sdkUrl = pathToFileURL(
    fileURLToPath(new URL("../../../../../packages/plugins/sdk/dist/index.js", import.meta.url)),
  ).href;

  const manifest = {
    id: QUALIFICATION_CONNECTOR_PLUGIN_KEY,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Qualification Connector Broker",
    description: "Test qualification OAuth and webhook broker plugin",
    author: "Paperclip Tests",
    categories: ["connector"],
    capabilities: ["oauth.broker.provide", "webhooks.broker.provide"],
    webhookBroker: {
      channels: ["github-app", "slack-events", "slack-forms", "photon-receiver"],
    },
    entrypoints: {
      worker: "./dist/worker.js",
    },
  };

  await writeFile(
    path.join(pluginDir, "package.json"),
    JSON.stringify({
      name: QUALIFICATION_CONNECTOR_CATALOG_KEY,
      version: "1.0.0",
      type: "module",
      paperclipPlugin: {
        manifest: "./dist/manifest.js",
        worker: "./dist/worker.js",
      },
    }),
    { mode: 0o600 },
  );

  await writeFile(
    path.join(pluginDir, "dist", "manifest.js"),
    `export default ${JSON.stringify(manifest)};\n`,
    { mode: 0o600 },
  );

  const networkStatsPath = path.join(options.directory, "qualification-connector-network.json");
  const workerConfig = {
    origin: options.connector.origin.replace(/\/+$/, ""),
    instanceId,
    environment,
    signPrivateKey: options.connector.signPrivateKey,
    sealPrivateKey: options.connector.sealPrivateKey,
    eventSignPrivateKey: eventPrivateJwkD,
    eventKid,
    networkStatsPath,
  };

  const workerSource = `import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomUUID,
  sign,
} from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { renameSync, writeFileSync } from "node:fs";
import { definePlugin, runWorker } from ${JSON.stringify(sdkUrl)};

const CONFIG = ${JSON.stringify(workerConfig)};
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

let workerOutgoingHttpRequests = 0;
const workerSockets = [];

function persistWorkerNetworkStats() {
  const payload = JSON.stringify({
    outgoingHttpRequests: workerOutgoingHttpRequests,
    nonDatabaseConnections: workerSockets.length,
    nonDatabaseBytesWritten: workerSockets.reduce((sum, socket) => sum + (socket.bytesWritten || 0), 0),
  });
  const tmpPath = CONFIG.networkStatsPath + ".tmp";
  writeFileSync(tmpPath, payload, { mode: 0o600 });
  renameSync(tmpPath, CONFIG.networkStatsPath);
}

const observeWorkerRequest = () => {
  workerOutgoingHttpRequests += 1;
  persistWorkerNetworkStats();
};
channel("undici:request:create").subscribe(observeWorkerRequest);
channel("http.client.request.start").subscribe(observeWorkerRequest);
channel("net.client.socket").subscribe((message) => {
  const socket = message && message.socket;
  if (!socket) return;
  socket.once("connect", () => {
    workerSockets.push(socket);
    persistWorkerNetworkStats();
  });
  socket.once("close", () => {
    persistWorkerNetworkStats();
  });
});

function parseRawOrPemKey(value, prefix) {
  const trimmed = String(value).trim();
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    return createPrivateKey(trimmed.includes("\\\\n") ? trimmed.replaceAll("\\\\n", "\\n") : trimmed);
  }
  const raw = Buffer.from(trimmed, "base64url");
  if (raw.length !== 32) {
    throw new Error("Expected 32-byte raw private key");
  }
  return createPrivateKey({ key: Buffer.concat([prefix, raw]), format: "der", type: "pkcs8" });
}

const signKey = parseRawOrPemKey(CONFIG.signPrivateKey, ED25519_PKCS8_PREFIX);
const sealKey = parseRawOrPemKey(CONFIG.sealPrivateKey, X25519_PKCS8_PREFIX);
const eventSignKey = parseRawOrPemKey(CONFIG.eventSignPrivateKey, ED25519_PKCS8_PREFIX);

function signStackRequest(claims) {
  const header = Buffer.from(JSON.stringify({
    alg: "EdDSA",
    typ: "paperclip-cloud-connector-request+jwt",
  })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign(null, Buffer.from(header + "." + payload, "ascii"), signKey).toString("base64url");
  return header + "." + payload + "." + signature;
}

function unsealEnvelope(envelope) {
  const recipient = createPublicKey(sealKey).export({ format: "jwk" }).x;
  const epk = String(envelope.epk);
  const ephemeralPublic = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: epk }, format: "jwk" });
  const sharedSecret = diffieHellman({ privateKey: sealKey, publicKey: ephemeralPublic });
  const aad = Buffer.from([
    String(envelope.v),
    String(envelope.alg),
    String(envelope.purpose),
    CONFIG.instanceId,
    CONFIG.environment,
    String(envelope.provider),
    String(envelope.profile),
    "",
  ].join("\\n"));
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
  return JSON.parse(plain.toString("utf8"));
}

function canonicalJsonValue(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJsonValue(item))).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + canonicalJsonValue(value[key]));
    return "{" + entries.join(",") + "}";
  }
  return "null";
}

function signBrokerEvent(event, leaseId) {
  const eventSha256 = createHash("sha256").update(canonicalJsonValue({
    id: event.id,
    provider: event.provider,
    event: event.event,
    action: event.action,
    installationId: event.installationId,
    repositoryId: event.repositoryId,
    payload: event.payload,
    createdAt: event.createdAt,
    bindingIds: event.bindingIds,
  }), "utf8").digest("hex");
  const header = Buffer.from(JSON.stringify({
    alg: "EdDSA",
    kid: CONFIG.eventKid,
    typ: "paperclip-webhook-broker-event+jwt",
  })).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    iss: "qualification-broker",
    aud: "paperclip-webhook-broker-event/v1",
    sub: CONFIG.instanceId,
    env: CONFIG.environment,
    leaseId,
    eventSha256,
    iat,
    exp: iat + 1800,
  })).toString("base64url");
  const signature = sign(null, Buffer.from(header + "." + payload, "ascii"), eventSignKey).toString("base64url");
  return header + "." + payload + "." + signature;
}

async function postBroker(pathname, op, extraClaims, extraBody = {}) {
  const url = CONFIG.origin + pathname;
  const iat = Math.floor(Date.now() / 1000);
  const request = signStackRequest({
    v: 1,
    iss: CONFIG.instanceId,
    aud: url,
    env: CONFIG.environment,
    op,
    iat,
    exp: iat + 60,
    jti: randomUUID(),
    ...extraClaims,
  });
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ request, ...extraBody }),
  });
  const body = await response.json().catch(() => ({}));
  persistWorkerNetworkStats();
  if (!response.ok) {
    throw new Error("Qualification broker HTTP " + response.status + ": " + String(body.error ?? "request_failed"));
  }
  return body;
}

const plugin = definePlugin({
  async setup() {},
  async onHealth() {
    return { status: "ok" };
  },
  async onIdleDrain() {
    return "none";
  },
  async onGetOAuthBrokerStatus() {
    return {
      configured: true,
      status: "active",
      confirmed: false,
      transientFailure: false,
      brokerBaseUrl: CONFIG.origin,
      capabilities: ["github.code"],
      instanceIdentity: {
        instanceId: CONFIG.instanceId,
        environment: CONFIG.environment,
      },
    };
  },
  async onSetWebhookBinding(params) {
    const binding = JSON.stringify({
      id: params.id,
      installationId: params.installationId,
      connectionId: params.connectionId,
      grantId: params.grantId,
      active: params.active,
      ...(params.active ? { accessToken: params.accessToken } : {}),
    });
    const sh = createHash("sha256").update(binding, "utf8").digest("base64url");
    await postBroker(
      "/v1/connector/webhook-bindings",
      "webhook-bind",
      {
        sub: params.subject,
        cid: params.companyId,
        prv: "github",
        prf: "github.code",
        scp: [],
        sh,
      },
      { binding },
    );
    return { ok: true };
  },
  async onLeaseBrokerEvents(params) {
    const body = await postBroker("/v1/connector/events/lease", "event-lease", {
      sub: params.subject,
      cid: params.companyId,
      ...(params.eventWakeVersion === 0 || params.eventWakeVersion === 1 ? { ewv: params.eventWakeVersion } : {}),
    });
    const eventWakeVersion = body.eventWakeVersion === 1 ? 1 : undefined;
    if (!body.sealed) {
      return {
        events: [],
        ...(eventWakeVersion ? { eventWakeVersion } : {}),
      };
    }
    const opened = unsealEnvelope(body.sealed);
    const leaseId = String(opened.leaseId ?? body.leaseId ?? "");
    const rawEvents = Array.isArray(opened.events) ? opened.events : [];
    const events = rawEvents.map((event) => ({
      ...event,
      brokerEventJws: signBrokerEvent(event, leaseId),
    }));
    return {
      leaseId,
      ...(eventWakeVersion ? { eventWakeVersion } : {}),
      events,
    };
  },
  async onAcknowledgeBrokerEvents(params) {
    const acknowledgement = JSON.stringify({
      leaseId: params.leaseId,
      deliveryIds: params.deliveryIds,
    });
    const sh = createHash("sha256").update(acknowledgement, "utf8").digest("base64url");
    const body = await postBroker(
      "/v1/connector/events/ack",
      "event-ack",
      {
        sub: params.subject,
        cid: params.companyId,
        sh,
      },
      { acknowledgement },
    );
    return {
      acknowledged: typeof body.acknowledged === "number" ? body.acknowledged : params.deliveryIds.length,
      formReceipts: [],
    };
  },
});

runWorker(plugin, import.meta.url);
`;

  await writeFile(path.join(pluginDir, "dist", "worker.js"), workerSource, { mode: 0o600 });

  if (catalogRoot) {
    await writeFile(
      path.join(catalogRoot, "distribution", "catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          key: QUALIFICATION_CONNECTOR_CATALOG_KEY,
          pluginKey: QUALIFICATION_CONNECTOR_PLUGIN_KEY,
          version: "1.0.0",
          directory: QUALIFICATION_CONNECTOR_CATALOG_KEY,
          digest: distributionBundleDigest(pluginDir),
        }],
      }),
      { mode: 0o600 },
    );
  }

  return {
    catalogRoot,
    pluginDir,
    catalogKey: QUALIFICATION_CONNECTOR_CATALOG_KEY,
    pluginKey: QUALIFICATION_CONNECTOR_PLUGIN_KEY,
    instanceId,
    environment,
    jwksJson: JSON.stringify({ keys: [eventPublicJwk] }),
    networkStatsPath,
  };
}
