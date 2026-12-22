import {
  createHash,
  createPrivateKey,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  loadPaperclipCloudConnectorIdentity,
  paperclipCloudConnectorEnrollmentStatus,
} from "./paperclip-cloud-connector-enrollment.js";
import { providerRetryAt } from "./provider-retry-after.js";
import { assertMcpClientMirrorEnvelope } from "./public-mcp/client-mirror-wire.js";

export type CloudStackEnvironment = "development" | "test" | "staging" | "production";

export type CloudStackJwsOperation =
  | "mcp-client-mirror"
  | "mcp-revocation-index"
  | "mcp-dot-subscription-authority";

export type CloudStackAuthConfig = {
  baseUrl: string;
  instanceId: string;
  environment: CloudStackEnvironment;
  signPrivateKey: string;
  sealPrivateKey: string;
};

const ENDPOINTS: Record<CloudStackJwsOperation, string> = {
  "mcp-client-mirror": "/v1/connector/mcp-client-mirror",
  "mcp-dot-subscription-authority": "/v1/connector/mcp-dot-subscription-authority",
  "mcp-revocation-index": "/v1/connector/mcp-revocation-index",
};

const JWS_TYP = "paperclip-cloud-connector-request+jwt";
const RAW_PRIVATE_KEY_BYTES = 32;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const BROKER_REJECTION_REASONS = new Set([
  "RETURN_ORIGIN_NOT_ENROLLED",
  "INVALID_RETURN_URI",
  "INVALID_REQUEST",
  "UNKNOWN_INSTANCE",
  "INSTANCE_APPROVAL_REQUIRED",
  "INSTANCE_SUSPENDED",
  "ENVIRONMENT_MISMATCH",
  "PROFILE_NOT_AVAILABLE",
  "PROFILE_NOT_ELIGIBLE",
  "CLAIM_NOT_AVAILABLE",
  "REQUEST_EXPIRED",
  "REQUEST_REPLAYED",
  "SIGNATURE_REJECTED",
  "AUDIENCE_MISMATCH",
  "OPERATION_MISMATCH",
  "PAYLOAD_MISMATCH",
  "MALFORMED_REQUEST",
  "UNSUPPORTED_ALGORITHM",
  "RATE_LIMITED",
  "PROVIDER_OPERATION_FAILED",
  "PROVIDER_REAUTHORIZATION_REQUIRED",
  "REVOCATION_NOT_AVAILABLE",
  "PROVIDER_CLOUD_ONLY",
]);
const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";
const UNREADABLE_RESPONSE = "UNREADABLE_RESPONSE";

/** Stable public code/status with only allowlisted broker diagnostics. */
export class CloudStackJwsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryAt?: number,
    readonly brokerReason?: string,
  ) {
    super(message);
    this.name = "CloudStackJwsError";
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function parseEd25519PrivateKey(value: string): KeyObject {
  try {
    let parsed: KeyObject;
    if (value.includes("BEGIN PRIVATE KEY")) {
      parsed = createPrivateKey(value);
    } else {
      const raw = Buffer.from(value, "base64url");
      parsed = raw.length === RAW_PRIVATE_KEY_BYTES
        ? createPrivateKey({
            key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]),
            format: "der",
            type: "pkcs8",
          })
        : createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
    }
    if (parsed.asymmetricKeyType !== "ed25519") throw new Error("wrong key type");
    return parsed;
  } catch {
    throw new CloudStackJwsError("Paperclip Cloud ed25519 private key is invalid", "CONNECTOR_CONFIG_INVALID");
  }
}

export function signCloudStackRequest(payload: Record<string, unknown>, signingKey: KeyObject): string {
  const header = { alg: "EdDSA", typ: JWS_TYP };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  return `${signingInput}.${sign(null, Buffer.from(signingInput, "utf8"), signingKey).toString("base64url")}`;
}

export function cloudStackAuthConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CloudStackAuthConfig | null {
  const localIdentity = loadPaperclipCloudConnectorIdentity();
  const legacyConfigured = [
    env.PAPERCLIP_ID_CONNECTOR_INSTANCE_ID,
    env.PAPERCLIP_ID_CONNECTOR_SIGN_PRIVATE_KEY,
    env.PAPERCLIP_ID_CONNECTOR_SEAL_PRIVATE_KEY,
    env.PAPERCLIP_ID_CONNECTOR_ENVIRONMENT,
    env.PAPERCLIP_ID_CONNECTOR_BASE_URL,
  ].some((value) => Boolean(value?.trim()));
  const managedInstanceId = env.PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID?.trim();
  const managedSignPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim();
  const managedSealPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY?.trim();
  const managedEnvironment = env.PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT?.trim();
  const hasManagedIdentityOverride = [managedInstanceId, managedSignPrivateKey, managedSealPrivateKey]
    .some(Boolean);
  const localStatus = hasManagedIdentityOverride ? null : paperclipCloudConnectorEnrollmentStatus(env);
  const hasActiveLocalIdentity = localIdentity?.status === "active" && localStatus?.configured === true;
  if (!hasManagedIdentityOverride && !hasActiveLocalIdentity && legacyConfigured) {
    throw new CloudStackJwsError(
      "Paperclip ID connector settings use an incompatible legacy protocol; enroll this instance with Paperclip Cloud",
      "CONNECTOR_MIGRATION_REQUIRED",
    );
  }
  if (!hasManagedIdentityOverride && !hasActiveLocalIdentity) return null;

  const instanceId = hasManagedIdentityOverride ? managedInstanceId : localIdentity!.instanceId;
  const signPrivateKey = hasManagedIdentityOverride ? managedSignPrivateKey : localIdentity!.signPrivateKey;
  const sealPrivateKey = hasManagedIdentityOverride ? managedSealPrivateKey : localIdentity!.sealPrivateKey;
  const environment = hasManagedIdentityOverride ? managedEnvironment : localIdentity!.environment;
  const baseUrl = env.PAPERCLIP_CLOUD_CONNECTOR_BASE_URL?.trim()
    || (hasActiveLocalIdentity ? localIdentity!.brokerBaseUrl : undefined)
    || "https://my.paperclip.app";
  const values = [instanceId, signPrivateKey, sealPrivateKey, environment];
  if (values.some((value) => !value)) {
    throw new CloudStackJwsError("Paperclip Cloud connector configuration is incomplete", "CONNECTOR_CONFIG_INCOMPLETE");
  }
  if (environment !== "development" && environment !== "test" && environment !== "staging" && environment !== "production") {
    throw new CloudStackJwsError("Paperclip Cloud connector environment is invalid", "CONNECTOR_CONFIG_INVALID");
  }
  const parsedBaseUrl = new URL(baseUrl);
  if (parsedBaseUrl.protocol !== "https:" && !(parsedBaseUrl.protocol === "http:" && isLoopback(parsedBaseUrl.hostname))) {
    throw new CloudStackJwsError("Paperclip Cloud connector URL must use HTTPS", "CONNECTOR_CONFIG_INVALID");
  }
  if (parsedBaseUrl.username || parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash) {
    throw new CloudStackJwsError("Paperclip Cloud connector URL is invalid", "CONNECTOR_CONFIG_INVALID");
  }
  const brokerHost = parsedBaseUrl.hostname.toLowerCase();
  if ((brokerHost === "my.paperclip.app" && environment !== "production")
    || (brokerHost === "test.paperclip.app" && environment !== "test")
    || (brokerHost === "my-staging.paperclip.app" && environment !== "staging")) {
    throw new CloudStackJwsError(
      "Paperclip Cloud connector broker and environment do not match",
      "CONNECTOR_CONFIG_INVALID",
    );
  }
  parsedBaseUrl.pathname = parsedBaseUrl.pathname.replace(/\/$/, "");
  return {
    baseUrl: parsedBaseUrl.toString().replace(/\/$/, ""),
    instanceId: instanceId!,
    environment,
    signPrivateKey: signPrivateKey!,
    sealPrivateKey: sealPrivateKey!,
  };
}

async function readBrokerRejectionReason(response: Response): Promise<string> {
  if (response.bodyUsed || response.body?.locked) return UNKNOWN_BROKER_REASON;
  const reader = response.body?.getReader();
  if (!reader) return UNKNOWN_BROKER_REASON;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4_096) return UNKNOWN_BROKER_REASON;
          chunks.push(value);
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const reason = body && typeof body === "object" && "error" in body ? body.error : null;
        return typeof reason === "string" && BROKER_REJECTION_REASONS.has(reason)
          ? reason
          : UNKNOWN_BROKER_REASON;
      })(),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(UNKNOWN_BROKER_REASON), 500);
      }),
    ]);
  } catch {
    return UNKNOWN_BROKER_REASON;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

/**
 * Minimal Ed25519 stack-JWS client for non-connector Cloud control-plane RPCs
 * (public-MCP client mirror, revocation index, and Dot subscription authority).
 */
export function createCloudStackJwsClient(input: {
  config: CloudStackAuthConfig;
  request?: typeof fetch;
  now?: () => number;
}) {
  const { config } = input;
  const request = input.request ?? fetch;
  const now = input.now ?? Date.now;
  const signingKey = parseEd25519PrivateKey(config.signPrivateKey);

  async function call(
    operation: CloudStackJwsOperation,
    claims: { subject: string; companyId: string },
    binding: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    const endpoint = new URL(ENDPOINTS[operation], `${config.baseUrl}/`).toString();
    const issuedAt = Math.floor(now() / 1000);
    const payload: Record<string, unknown> = {
      iss: config.instanceId,
      aud: endpoint,
      sub: claims.subject,
      cid: claims.companyId,
      env: config.environment,
      op: operation,
      iat: issuedAt,
      exp: issuedAt + 60,
      jti: randomUUID(),
      sh: sha256Base64Url(binding),
    };
    const body = {
      request: signCloudStackRequest(payload, signingKey),
      binding,
    };
    const encodedBody = JSON.stringify(body);
    if (operation === "mcp-client-mirror") {
      assertMcpClientMirrorEnvelope(body.request, binding, encodedBody);
    }
    let response: Response;
    try {
      response = await request(endpoint, {
        method: "POST",
        ...(operation === "mcp-dot-subscription-authority" ? { redirect: "error" as const } : {}),
        headers: { "content-type": "application/json", accept: "application/json" },
        body: encodedBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CloudStackJwsError("Paperclip Cloud connector is unavailable", "CONNECTOR_UNAVAILABLE");
    }
    if (!response.ok) {
      const reason = await readBrokerRejectionReason(response);
      throw new CloudStackJwsError(
        `Paperclip Cloud connector rejected the request (operation=${operation}, status=${response.status}, reason=${reason})`,
        response.status === 409 ? "REAUTHORIZATION_REQUIRED" : "CONNECTOR_REQUEST_FAILED",
        response.status,
        providerRetryAt(response.headers.get("retry-after"), now()),
        reason,
      );
    }
    try {
      if (operation === "mcp-dot-subscription-authority") {
        const reader = response.body?.getReader();
        if (!reader) throw new Error();
        try {
          const chunks: Uint8Array[] = [];
          let size = 0;
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > 16_384) throw new Error();
            chunks.push(part.value);
          }
          return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as Record<string, unknown>;
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      return await response.json() as Record<string, unknown>;
    } catch {
      throw new CloudStackJwsError(
        "Paperclip Cloud connector returned an invalid response",
        "CONNECTOR_BAD_RESPONSE",
        response.status,
        undefined,
        UNREADABLE_RESPONSE,
      );
    }
  }

  return {
    async syncMcpClientMirror(serialized: string): Promise<unknown> {
      const response = await call(
        "mcp-client-mirror",
        { subject: "instance-client-metadata", companyId: "instance-client-metadata" },
        serialized,
      );
      return response.mcpClientMirror;
    },
    async syncMcpRevocationIndex(values: { subject: string; companyId: string; serialized: string }): Promise<unknown> {
      const response = await call(
        "mcp-revocation-index",
        { subject: values.subject, companyId: values.companyId },
        values.serialized,
      );
      return response.mcpRevocationIndex;
    },
    async dotSubscriptionAuthority(values: { subject: string; companyId: string; serialized: string }): Promise<unknown> {
      if (Buffer.byteLength(values.serialized, "utf8") > 28_000) {
        throw new CloudStackJwsError("Invalid Dot subscription binding", "CONNECTOR_CONFIG_INVALID");
      }
      const response = await call(
        "mcp-dot-subscription-authority",
        { subject: values.subject, companyId: values.companyId },
        values.serialized,
      );
      return response.dotSubscriptionAuthority;
    },
  };
}
