import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import type { SealedConnectorEvents } from "./paperclip-cloud-connector.js";
import {
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  cloudRuntimePublicKeyForKid,
} from "./cloud-runtime-identity.js";
import { cloudStackAuthConfigFromEnv, type CloudStackEnvironment } from "./cloud-stack-jws.js";

export const WEBHOOK_BROKER_EVENT_JWS_TYPE = "paperclip-webhook-broker-event+jwt";
export const WEBHOOK_BROKER_EVENT_JWS_AUDIENCE = "paperclip-webhook-broker-event/v1";
export const WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY = "PAPERCLIP_WEBHOOK_BROKER_JWKS";
export const WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY = "PAPERCLIP_WEBHOOK_BROKER_INSTANCE_ID";
export const WEBHOOK_BROKER_ENVIRONMENT_ENV_KEY = "PAPERCLIP_WEBHOOK_BROKER_ENVIRONMENT";

const MAX_BROKER_EVENT_JWS_BYTES = 16_384;
const MAX_CANONICAL_JSON_DEPTH = 32;
const MAX_CLOCK_SKEW_SECONDS = 30;
const MAX_ATTESTATION_LIFETIME_SECONDS = 3_600;
const MAX_RAW_BODY_BASE64_LENGTH = 1_398_104;
const COMPACT_JWS_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);

export type LeasedBrokerEvent = SealedConnectorEvents["events"][number];

export type BrokerEventAuthenticityResult =
  | { ok: true; mode: "provider_signature" | "broker_jws" }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isValidBase64(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= MAX_RAW_BODY_BASE64_LENGTH
    && BASE64_PATTERN.test(value)
  );
}

function canonicalJsonValue(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new Error("Broker event payload exceeds maximum canonical depth");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonValue(item, depth + 1))).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJsonValue(value[key], depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

/**
 * Compute the deterministic SHA-256 hex digest of a leased webhook broker event
 * (excluding any outer `brokerEventJws` attestation).
 */
export function computeWebhookBrokerEventDigest(event: LeasedBrokerEvent): string {
  const canonical = canonicalJsonValue({
    id: event.id,
    provider: event.provider,
    event: event.event,
    action: event.action,
    installationId: event.installationId,
    repositoryId: event.repositoryId,
    payload: event.payload,
    createdAt: event.createdAt,
    bindingIds: event.bindingIds,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Determine whether Core independently verifies a canonical provider signature
 * over raw bytes for this leased event:
 * - `slack`: `slackEvent`, `slackCallback`, and `slackFormOpen` carry raw
 *   Slack bytes + timestamp + `v0=` HMAC verified by Core's Slack ingress.
 * - `github` bot app events (`payload.githubApp`): carry raw GitHub bytes +
 *   `x-hub-signature-256` verified by Core's GitHub bot ingress.
 *
 * Ordinary normalized `github` connection events (`installation`,
 * `installation_repositories`, `pull_request`) and `imessage-photon` events do
 * NOT carry a tenant-verifiable provider HMAC and therefore return `false`.
 */
export function hasCoreVerifiableProviderSignature(event: LeasedBrokerEvent): boolean {
  if (event.provider === "slack") {
    const packet =
      event.payload.slackFormOpen !== undefined
        ? event.payload.slackFormOpen
        : event.payload.slackCallback !== undefined
          ? event.payload.slackCallback
          : event.payload.slackEvent;
    if (!isRecord(packet)) return false;
    return (
      isValidBase64(packet.rawBody)
      && typeof packet.timestamp === "string"
      && /^[0-9]{1,16}$/.test(packet.timestamp)
      && typeof packet.signature === "string"
      && /^v0=[a-f0-9]{64}$/.test(packet.signature)
    );
  }

  if (event.provider === "github" && event.payload.githubApp !== undefined) {
    const packet = event.payload.githubApp;
    if (!isRecord(packet)) return false;
    if (
      typeof packet.registrationId !== "string"
      || packet.registrationId.length === 0
      || !event.bindingIds.includes(`github-app:${packet.registrationId}`)
      || !isValidBase64(packet.rawBody)
      || !isRecord(packet.headers)
    ) {
      return false;
    }
    const headers = packet.headers;
    return (
      typeof headers["x-github-event"] === "string"
      && headers["x-github-event"].length > 0
      && headers["x-github-event"].length <= 200
      && typeof headers["x-github-delivery"] === "string"
      && headers["x-github-delivery"].length > 0
      && headers["x-github-delivery"].length <= 200
      && typeof headers["x-hub-signature-256"] === "string"
      && /^sha256=[a-f0-9]{64}$/i.test(headers["x-hub-signature-256"])
    );
  }

  return false;
}

function decodeBase64UrlJson(part: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveBrokerPublicKeyForKid(
  env: NodeJS.ProcessEnv,
  kid: string,
): { key: KeyObject; requireCloudIssuer: boolean } | null {
  const dedicatedJwks = nonEmpty(env[WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]);
  if (dedicatedJwks) {
    try {
      const parsed: unknown = JSON.parse(dedicatedJwks);
      const keys = isRecord(parsed) && Array.isArray(parsed.keys) ? parsed.keys : null;
      if (!keys) return null;
      const matches = keys.filter((candidate): candidate is JsonWebKey & { kid: string } => {
        if (!isRecord(candidate)) return false;
        return candidate.kid === kid;
      });
      if (matches.length !== 1) return null;
      const jwk = matches[0];
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.use !== "sig" || jwk.alg !== "EdDSA" || !jwk.x || jwk.d) {
        return null;
      }
      return {
        key: createPublicKey({ key: jwk, format: "jwk" }),
        requireCloudIssuer: false,
      };
    } catch {
      return null;
    }
  }

  if (nonEmpty(env.PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS)) {
    try {
      return {
        key: cloudRuntimePublicKeyForKid(env, kid),
        requireCloudIssuer: true,
      };
    } catch {
      return null;
    }
  }

  return null;
}

function resolveHostPinnedInstanceIdentity(env: NodeJS.ProcessEnv): {
  instanceId: string | null;
  environment: CloudStackEnvironment | null;
} {
  let stackAuth: { instanceId: string; environment: CloudStackEnvironment } | null = null;
  try {
    const config = cloudStackAuthConfigFromEnv(env);
    if (config) stackAuth = { instanceId: config.instanceId, environment: config.environment };
  } catch {
    stackAuth = null;
  }
  const instanceId =
    nonEmpty(env[WEBHOOK_BROKER_INSTANCE_ID_ENV_KEY])
    ?? nonEmpty(env.PAPERCLIP_CLOUD_STACK_ID)
    ?? stackAuth?.instanceId
    ?? null;
  const rawEnv =
    nonEmpty(env[WEBHOOK_BROKER_ENVIRONMENT_ENV_KEY])
    ?? nonEmpty(env.PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT)
    ?? stackAuth?.environment
    ?? null;
  const environment = rawEnv && VALID_ENVIRONMENTS.has(rawEnv as CloudStackEnvironment)
    ? (rawEnv as CloudStackEnvironment)
    : null;
  return { instanceId, environment };
}

function verifyHostPinnedBrokerEventJws(input: {
  event: LeasedBrokerEvent;
  brokerEventJws: string;
  leaseId: string;
  env: NodeJS.ProcessEnv;
  now: Date;
}): BrokerEventAuthenticityResult {
  if (
    Buffer.byteLength(input.brokerEventJws, "ascii") > MAX_BROKER_EVENT_JWS_BYTES
    || !COMPACT_JWS_PATTERN.test(input.brokerEventJws)
  ) {
    return { ok: false, reason: "invalid_broker_jws_encoding" };
  }
  const [headerPart, payloadPart, signaturePart] = input.brokerEventJws.split(".");
  const header = decodeBase64UrlJson(headerPart);
  if (
    !header
    || Object.keys(header).sort().join() !== "alg,kid,typ"
    || header.alg !== "EdDSA"
    || header.typ !== WEBHOOK_BROKER_EVENT_JWS_TYPE
    || typeof header.kid !== "string"
    || header.kid.length === 0
  ) {
    return { ok: false, reason: "invalid_broker_jws_header" };
  }

  const resolvedKey = resolveBrokerPublicKeyForKid(input.env, header.kid);
  if (!resolvedKey) {
    return { ok: false, reason: "broker_public_key_unavailable" };
  }

  const pinnedIdentity = resolveHostPinnedInstanceIdentity(input.env);
  if (!pinnedIdentity.instanceId) {
    return { ok: false, reason: "host_instance_identity_not_pinned" };
  }

  const signature = Buffer.from(signaturePart, "base64url");
  const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, "ascii");
  if (!verify(null, signingInput, resolvedKey.key, signature)) {
    return { ok: false, reason: "invalid_broker_jws_signature" };
  }

  const claims = decodeBase64UrlJson(payloadPart);
  if (
    !claims
    || Object.keys(claims).sort().join() !== "aud,env,eventSha256,exp,iat,iss,leaseId,sub,v"
    || claims.v !== 1
    || claims.aud !== WEBHOOK_BROKER_EVENT_JWS_AUDIENCE
    || typeof claims.iss !== "string"
    || claims.iss.length === 0
    || (resolvedKey.requireCloudIssuer && claims.iss !== CLOUD_RUNTIME_IDENTITY_ISSUER)
    || claims.sub !== pinnedIdentity.instanceId
    || typeof claims.env !== "string"
    || !VALID_ENVIRONMENTS.has(claims.env as CloudStackEnvironment)
    || (pinnedIdentity.environment !== null && claims.env !== pinnedIdentity.environment)
    || claims.leaseId !== input.leaseId
    || typeof claims.iat !== "number"
    || !Number.isSafeInteger(claims.iat)
    || typeof claims.exp !== "number"
    || !Number.isSafeInteger(claims.exp)
    || typeof claims.eventSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(claims.eventSha256)
  ) {
    return { ok: false, reason: "invalid_broker_jws_claims" };
  }

  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (
    claims.exp <= claims.iat
    || claims.exp - claims.iat > MAX_ATTESTATION_LIFETIME_SECONDS
    || claims.iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS
    || claims.exp <= nowSeconds
  ) {
    return { ok: false, reason: "broker_jws_expired_or_invalid_window" };
  }

  let expectedDigest: string;
  try {
    expectedDigest = computeWebhookBrokerEventDigest(input.event);
  } catch {
    return { ok: false, reason: "invalid_event_payload_structure" };
  }
  if (!timingSafeEqual(Buffer.from(claims.eventSha256, "hex"), Buffer.from(expectedDigest, "hex"))) {
    return { ok: false, reason: "broker_jws_event_digest_mismatch" };
  }

  return { ok: true, mode: "broker_jws" };
}

/**
 * Strict authenticity gate for events leased from an untrusted
 * `webhooks.broker.provide` plugin worker.
 *
 * Fail-closed invariant:
 * 1. When `PAPERCLIP_WEBHOOK_BROKER_JWKS` is explicitly configured by the
 *    operator, EVERY leased event (including Slack and GitHub App events) MUST
 *    carry a valid host-verified Ed25519 `brokerEventJws` signed by that
 *    host-pinned broker key.
 * 2. Otherwise (when `PAPERCLIP_WEBHOOK_BROKER_JWKS` is unset):
 *    - Events carrying canonical provider signatures over raw bytes (`slack`
 *      events/callbacks/form-opens and `github` bot `githubApp` events) are
 *      allowed through to Core's canonical HMAC verifiers (third-party plugins
 *      never receive tenant signing secrets).
 *    - All other events (ordinary normalized `github` connection events and
 *      `imessage-photon` events) MUST carry a valid host-verified Ed25519
 *      `brokerEventJws` signed by a host-pinned broker key (e.g.
 *      `PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS`) and bound to the host's pinned
 *      instance ID, `leaseId`, and canonical event digest.
 * 3. Any event failing these checks is rejected (fail-closed) and never reaches
 *    Core's event mutation handlers.
 */
export function verifyPluginLeasedEventAuthenticity(input: {
  event: LeasedBrokerEvent;
  brokerEventJws?: string;
  leaseId: string;
  env: NodeJS.ProcessEnv;
  now?: Date;
}): BrokerEventAuthenticityResult {
  const dedicatedBrokerJwksConfigured = nonEmpty(input.env[WEBHOOK_BROKER_EVENT_JWKS_ENV_KEY]) !== null;
  if (!dedicatedBrokerJwksConfigured && hasCoreVerifiableProviderSignature(input.event)) {
    return { ok: true, mode: "provider_signature" };
  }
  if (!input.brokerEventJws) {
    return {
      ok: false,
      reason: dedicatedBrokerJwksConfigured
        ? "missing_required_broker_jws"
        : "missing_verifiable_authenticity",
    };
  }
  return verifyHostPinnedBrokerEventJws({
    event: input.event,
    brokerEventJws: input.brokerEventJws,
    leaseId: input.leaseId,
    env: input.env,
    now: input.now ?? new Date(),
  });
}
