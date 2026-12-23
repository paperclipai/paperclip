import { assertMcpClientMirrorEnvelope } from "./public-mcp/client-mirror-wire.js";
import { providerRetryAt } from "./provider-retry-after.js";
import { SLACK_MANAGER_SCOPES, ASANA_CONNECTOR_SCOPES, BUFFER_CONNECTOR_SCOPES, DREAMDATA_CONNECTOR_SCOPES, LINKEDIN_CONNECTOR_SCOPES, appDefinitionForDeployment, isAsanaConnectorProfileId, isBufferConnectorProfileId, isDreamdataConnectorProfileId, isLinkedInConnectorProfileId, type AsanaConnectorProfileId, type BufferConnectorProfileId, type DreamdataConnectorProfileId, type LinkedInConnectorProfileId } from "@paperclipai/shared";
import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  DEFAULT_OWNERSHIP_AVAILABILITY,
  type AppDefinition,
  GITHUB_CONNECTOR_PROFILES,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  isGitHubConnectorProfileId,
  isGoogleWorkspaceConnectorProfileId,
  isGoogleWorkspaceScopeGrant,
  googleWorkspaceProfileWithinSubmittedScopes,
  googleWorkspaceSubmittedScopesIn,
  type GitHubConnectorProfileId,
  type GoogleWorkspaceConnectorProfileId,
  type ToolOAuthHandoff,
} from "@paperclipai/shared";
import {
  loadPaperclipCloudConnectorIdentity,
  paperclipCloudConnectorEnrollmentStatus,
} from "./paperclip-cloud-connector-enrollment.js";
import {
  parseMcpOAuthRelayConfig,
  parseMcpOAuthRelaySessionResponse,
  parseSealedMcpOAuthRelayCallback,
  type PaperclipCloudMcpOAuthRelayClient,
  type PaperclipCloudMcpOAuthRelayConfig,
  type PaperclipCloudMcpOAuthRelaySession,
  type SealedMcpOAuthRelayCallback,
} from "./paperclip-cloud-mcp-oauth-relay.js";

export type {
  PaperclipCloudMcpOAuthRelayClient,
  PaperclipCloudMcpOAuthRelayConfig,
  PaperclipCloudMcpOAuthRelaySession,
  SealedMcpOAuthRelayCallback,
};

export const GMAIL_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
export const GMAIL_CONNECTOR_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
] as const;
export { GOOGLE_WORKSPACE_CONNECTOR_PROFILES };

export type PaperclipCloudConnectorEnvironment = "development" | "test" | "staging" | "production";
export type PaperclipCloudConnectorOperation = "status" | "session" | "oauth-relay-session" | "claim" | "refresh" | "revoke" | "webhook-bind" | "event-lease" | "event-ack" | "github-app" | "slack-events" | "slack-forms" | "photon-receiver" | "mcp-client-mirror" | "mcp-revocation-index" | "mcp-dot-subscription-authority";
export type PaperclipCloudConnectorProfileId = GoogleWorkspaceConnectorProfileId | GitHubConnectorProfileId | AsanaConnectorProfileId | BufferConnectorProfileId | DreamdataConnectorProfileId | LinkedInConnectorProfileId | "slack.manager" | "github.bot" | "tailscale.tailnet";
export type PaperclipCloudConnectorProvider = "google" | "github" | "asana" | "buffer" | "dreamdata" | "linkedin" | "slack" | "imessage-photon" | "tailscale";
type SealedEnvelopeProvider = PaperclipCloudConnectorProvider | "mcp";

export type PaperclipCloudConnectorConfig = {
  baseUrl: string;
  instanceId: string;
  environment: PaperclipCloudConnectorEnvironment;
  signPrivateKey: string;
  sealPrivateKey: string;
};

export type SealedConnectorCredentials = {
  v: 1;
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  scopes: string[];
  subject: string;
  companyId: string;
  instanceId: string;
  environment: PaperclipCloudConnectorEnvironment;
  provider: PaperclipCloudConnectorProvider;
  profile: string;
  appSlug?: string;
  slackManager?: { appId: string; workspaceId: string; workspaceName: string; userId: string };
};

export type SealedGmailCredentials = SealedConnectorCredentials & { provider: "google" };
export type SealedGoogleWorkspaceCredentials = SealedGmailCredentials;

export type SealedConnectorEvents = {
  v: 1;
  instanceId: string;
  environment: PaperclipCloudConnectorEnvironment;
  leaseId: string;
  events: Array<{
    id: string;
    provider: "github" | "slack" | "imessage-photon";
    event: string;
    action: string | null;
    installationId: string | null;
    repositoryId: string | null;
    payload: Record<string, unknown>;
    createdAt: string;
    bindingIds: string[];
  }>;
};

type SealedEnvelopeProfileId = PaperclipCloudConnectorProfileId | "slack.events.v1" | "slack.form-open.v1" | "slack.callbacks.v1" | "photon.events.v1" | "mcp.oauth_relay";

type SealedEnvelope = {
  v: 1;
  alg: "X25519-HKDF-SHA256-A256GCM";
  purpose: "initial" | "access" | "events";
  provider: SealedEnvelopeProvider;
  profile: SealedEnvelopeProfileId;
  epk: string;
  iv: string;
  ct: string;
};

type ConnectorResponse = {
  slackManager?: unknown;
  confirmationUrl?: unknown;
  authorizationUrl?: unknown;
  handoff?: unknown;
  expiresAt?: unknown;
  scopes?: unknown;
  claimId?: unknown;
  sealed?: unknown;
  profiles?: unknown;
  protocolVersion?: unknown;
  providers?: unknown;
  active?: unknown;
  status?: unknown;
  leaseId?: unknown;
  events?: unknown;
  acknowledged?: unknown;
  formReceipts?: unknown;
  githubApps?: { version: number };
  slackEvents?: { version: number };
  mcpOAuthRelay?: unknown;
  state?: unknown;
  callbackUrl?: unknown;
  slackForm?: unknown;
  photonReceiver?: unknown;
  enrollment?: unknown;
  retirement?: unknown;
  eventWakeVersion?: unknown;
};

const ENDPOINTS: Record<PaperclipCloudConnectorOperation, string> = {
  "photon-receiver": "/v1/connector/photon-receiver",
  "mcp-client-mirror": "/v1/connector/mcp-client-mirror",
  "mcp-dot-subscription-authority": "/v1/connector/mcp-dot-subscription-authority",
  "mcp-revocation-index": "/v1/connector/mcp-revocation-index",
  "slack-events": "/v1/connector/slack-events",
  "slack-forms": "/v1/connector/slack-forms",
  "github-app": "/v1/connector/github-apps",
  status: "/v1/connector/instance-status",
  session: "/v1/connector/sessions",
  "oauth-relay-session": "/v1/connector/oauth-relay/sessions",
  claim: "/v1/connector/claims",
  refresh: "/v1/connector/refresh",
  revoke: "/v1/connector/revoke",
  "webhook-bind": "/v1/connector/webhook-bindings",
  "event-lease": "/v1/connector/events/lease",
  "event-ack": "/v1/connector/events/ack",
};
const JWS_TYP = "paperclip-cloud-connector-request+jwt";
const SEAL_ALGORITHM = "X25519-HKDF-SHA256-A256GCM";
const AES_TAG_BYTES = 16;
const RAW_PRIVATE_KEY_BYTES = 32;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

// Only fixed protocol codes may enter errors/logs. Never retain the broker's
// message, request data, return URI, or an arbitrary error/code string.
const BROKER_REJECTION_REASONS = new Set([
  "RETURN_ORIGIN_NOT_ENROLLED", "INVALID_RETURN_URI", "INVALID_REQUEST",
  "UNKNOWN_INSTANCE", "INSTANCE_APPROVAL_REQUIRED", "INSTANCE_SUSPENDED",
  "ENVIRONMENT_MISMATCH", "PROFILE_NOT_AVAILABLE", "PROFILE_NOT_ELIGIBLE",
  "CLAIM_NOT_AVAILABLE",
  "REQUEST_EXPIRED", "REQUEST_REPLAYED", "SIGNATURE_REJECTED",
  "AUDIENCE_MISMATCH", "OPERATION_MISMATCH", "PAYLOAD_MISMATCH",
  "MALFORMED_REQUEST", "UNSUPPORTED_ALGORITHM", "RATE_LIMITED",
  "PROVIDER_OPERATION_FAILED", "PROVIDER_REAUTHORIZATION_REQUIRED", "REVOCATION_NOT_AVAILABLE", "PROVIDER_CLOUD_ONLY",
  "SLACK_ENROLLMENT_GENERATION_CHANGED", "SLACK_ENROLLMENT_IDENTITY_CHANGED",
  "SLACK_ENROLLMENT_CHANGED", "SLACK_ENROLLMENT_UNSETTLED", "SLACK_ENROLLMENT_DISABLED",
  "SLACK_COMPANY_MISMATCH", "SLACK_EVENTS_UNAVAILABLE",
  "SLACK_FORM_SUBJECT_CHANGED", "SLACK_FORM_INSTANCE_CHANGED", "SLACK_FORM_ENROLLMENT_CHANGED", "SLACK_FORM_CREDENTIAL_CHANGED",
  "SLACK_FORM_RETIREMENT_CHANGED", "SLACK_FORM_RETIREMENT_PROOF_MISSING", "SLACK_FORM_CUSTODY_CHANGED", "SLACK_FORM_RETIREMENT_SIGNER_UNAVAILABLE", "SLACK_FORM_CANONICAL_FACT_CHANGED", "SLACK_FORM_CANONICAL_FACT_BUDGET_CHANGED", "SLACK_FORM_CANONICAL_FACT_PENDING",
]);
const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";

export const PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES = [
  "revoked", "other_connections_remain", "provider_revocation_failed",
  "binding_not_known", "provider_revocation_disabled", "revocation_in_progress",
] as const;
export type PaperclipCloudGrantRevocationOutcome = typeof PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES[number];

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
          ? reason : UNKNOWN_BROKER_REASON;
      })(),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(UNKNOWN_BROKER_REASON), 500);
      }),
    ]);
  } catch {
    return UNKNOWN_BROKER_REASON;
  } finally {
    clearTimeout(timer);
    // Diagnostic reads and cancellation must never delay the original failure.
    void reader.cancel().catch(() => {});
  }
}

/** Stable public code/status with only allowlisted broker diagnostics. */
export class PaperclipCloudConnectorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryAt?: number,
    readonly brokerReason?: string,
  ) {
    super(message);
    this.name = "PaperclipCloudConnectorError";
  }
}

/**
 * True when the broker never gave a verdict: it was unreachable, rate-limited
 * the request, or failed on its side. Such a failure says nothing about the
 * instance's enrollment or which sign-ins it has.
 */
export function isTransientPaperclipCloudConnectorError(error: unknown): boolean {
  if (!(error instanceof PaperclipCloudConnectorError)) return false;
  if (error.code === "CONNECTOR_UNAVAILABLE" || error.brokerReason === UNREADABLE_RESPONSE) return true;
  const status = error.status ?? 0;
  return status === 408 || status === 429 || status >= 500;
}

const UNREADABLE_RESPONSE = "UNREADABLE_RESPONSE";

// Last answers the broker confirmed, per connector identity, for this process.
// The generation stops a request that started before an invalidation from
// saving its older answer over the newer state.
const lastKnownCapabilities = new Map<string, PaperclipCloudConnectorProfileId[]>();
const lastKnownMcpOAuthRelay = new Map<string, PaperclipCloudMcpOAuthRelayConfig | null>();
const lastKnownInstanceStatus = new Map<string, "active" | "suspended" | "removed">();
let savedAnswerGeneration = 0;

function connectorConfigKey(config: PaperclipCloudConnectorConfig): string {
  return `${config.baseUrl}|${config.instanceId}|${config.environment}`;
}

export function paperclipCloudConnectorConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PaperclipCloudConnectorConfig | null {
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
    throw new PaperclipCloudConnectorError(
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
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector configuration is incomplete", "CONNECTOR_CONFIG_INCOMPLETE");
  }
  if (environment !== "development" && environment !== "test" && environment !== "staging" && environment !== "production") {
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector environment is invalid", "CONNECTOR_CONFIG_INVALID");
  }
  const parsedBaseUrl = new URL(baseUrl);
  if (parsedBaseUrl.protocol !== "https:" && !(parsedBaseUrl.protocol === "http:" && isLoopback(parsedBaseUrl.hostname))) {
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector URL must use HTTPS", "CONNECTOR_CONFIG_INVALID");
  }
  if (parsedBaseUrl.username || parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash) {
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector URL is invalid", "CONNECTOR_CONFIG_INVALID");
  }
  const brokerHost = parsedBaseUrl.hostname.toLowerCase();
  if ((brokerHost === "my.paperclip.app" && environment !== "production")
    || (brokerHost === "test.paperclip.app" && environment !== "test")
    || (brokerHost === "my-staging.paperclip.app" && environment !== "staging")) {
    throw new PaperclipCloudConnectorError(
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

function createPaperclipCloudConnectorInternal(input: {
  config: PaperclipCloudConnectorConfig;
  request?: typeof fetch;
  now?: () => number;
}) {
  const config = input.config;
  const request = input.request ?? fetch;
  const now = input.now ?? Date.now;
  const signingKey = privateKey(config.signPrivateKey, "ed25519");
  const sealKey = privateKey(config.sealPrivateKey, "x25519");
  const configKey = connectorConfigKey(config);
  function remember<T>(store: Map<string, T>, value: T, generation: number): T {
    if (generation === savedAnswerGeneration) store.set(configKey, value);
    return value;
  }
  let eventWakeVersion: 1 | null = null;

  async function call(
    operation: PaperclipCloudConnectorOperation,
    claims: { subject: string; companyId: string; profile?: PaperclipCloudConnectorProfileId | "mcp.oauth_relay"; scopes?: string[]; returnUri?: string; returnState?: string; claimId?: string; redemptionId?: string; eventWakeVersion?: 0 | 1 },
    secret?: { field: "refreshToken" | "token" | "binding" | "acknowledgement" | "enrollment" | "operation"; value: string },
    timeoutMs = 15_000,
  ): Promise<ConnectorResponse> {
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
    };
    if (claims.eventWakeVersion !== undefined) payload.ewv = claims.eventWakeVersion;
    if (claims.returnUri !== undefined) payload.ruri = claims.returnUri;
    if (claims.returnState !== undefined) payload.rst = claims.returnState;
    if (claims.claimId !== undefined) payload.cl = claims.claimId;
    if (claims.redemptionId !== undefined) payload.rid = claims.redemptionId;
    if (claims.profile === "mcp.oauth_relay") {
      payload.prv = "mcp";
      payload.prf = "mcp.oauth_relay";
      payload.scp = [];
    } else if (claims.profile !== undefined) {
      const definition = connectorProfileDefinition(claims.profile);
      payload.prv = definition.provider;
      payload.prf = claims.profile;
      if (claims.scopes && (claims.profile !== "workspace.all" || !isGoogleWorkspaceScopeGrant(claims.scopes))) {
        throw new PaperclipCloudConnectorError("Invalid requested service permissions", "CONNECTOR_CONFIG_INVALID");
      }
      payload.scp = [...(claims.scopes ?? definition.scopes)];
    }
    if (secret) payload.sh = await sha256Base64Url(secret.value);
    const body = {
      request: signRequest(payload, signingKey),
      ...(secret ? { [secret.field]: secret.value } : {}),
    };
    const encodedBody = JSON.stringify(body);
    if (operation === "mcp-client-mirror" && secret?.field === "binding") {
      assertMcpClientMirrorEnvelope(body.request, secret.value, encodedBody);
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
      throw new PaperclipCloudConnectorError("Paperclip Cloud connector is unavailable", "CONNECTOR_UNAVAILABLE");
    }
    if (operation === "revoke" && response.status === 204) return {};
    if (!response.ok) {
      const reason = await readBrokerRejectionReason(response);
      throw new PaperclipCloudConnectorError(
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
          return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as ConnectorResponse;
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      return await response.json() as ConnectorResponse;
    } catch {
      // A body that is not JSON (for example a gateway page during an outage)
      // is no verdict; a readable answer with the wrong shape stays a
      // protocol error.
      throw new PaperclipCloudConnectorError(
        "Paperclip Cloud connector returned an invalid response",
        "CONNECTOR_BAD_RESPONSE",
        response.status,
        undefined,
        UNREADABLE_RESPONSE,
      );
    }
  }

  function openCredentials(
    response: ConnectorResponse,
    purpose: SealedEnvelope["purpose"],
    subject: string,
    companyId: string,
    profile: PaperclipCloudConnectorProfileId,
    requestedScopes?: string[],
  ): SealedConnectorCredentials {
    const definition = connectorProfileDefinition(profile);
    const envelope = parseEnvelope(response.sealed, purpose, definition.provider, profile);
    const credentials = unseal(
      envelope,
      sealKey,
      config.instanceId,
      config.environment,
      definition.provider,
      profile,
      requestedScopes ?? definition.scopes,
    );
    if (
      credentials.instanceId !== config.instanceId
      || credentials.environment !== config.environment
      || credentials.subject !== subject
      || credentials.companyId !== companyId
      || credentials.provider !== definition.provider
    ) {
      throw new PaperclipCloudConnectorError("Paperclip Cloud credential binding did not match", "CONNECTOR_BINDING_MISMATCH");
    }
    if (credentials.profile !== profile) {
      throw new PaperclipCloudConnectorError("Paperclip Cloud connector profile binding did not match", "CONNECTOR_BINDING_MISMATCH");
    }
    if (profile === "workspace.all") credentials.scopes = googleWorkspaceSubmittedScopesIn(credentials.scopes);
    if (!(profile === "workspace.all" ? isGoogleWorkspaceScopeGrant(credentials.scopes) : sameStringSet(credentials.scopes, definition.scopes))) {
      throw new PaperclipCloudConnectorError("Paperclip Cloud scope grant did not match", "REAUTHORIZATION_REQUIRED");
    }
    return credentials;
  }

  const brokerOrigin = new URL(config.baseUrl).origin;
  let relayConfigCache: {
    generation: number;
    expiresAt: number;
    value: PaperclipCloudMcpOAuthRelayConfig | null;
  } | null = null;

  function cacheRelayConfig(
    relay: PaperclipCloudMcpOAuthRelayConfig | null,
    confirmed: boolean,
    cacheGeneration: number,
  ) {
    if (cacheGeneration === capabilityCacheGeneration) {
      relayConfigCache = {
        generation: cacheGeneration,
        expiresAt: now() + (confirmed ? 60_000 : UNCONFIRMED_CAPABILITIES_TTL_MS),
        value: relay,
      };
    }
  }

  async function readStatusCapabilities(): Promise<{
    profiles: PaperclipCloudConnectorProfileId[];
    mcpOAuthRelay: PaperclipCloudMcpOAuthRelayConfig | null;
    confirmed: boolean;
    transientFailure: boolean;
  }> {
    const generation = savedAnswerGeneration;
    const cacheGeneration = capabilityCacheGeneration;
    let response: ConnectorResponse;
    try {
      response = await call("status", {
        subject: "instance-capabilities",
        companyId: "instance-capabilities",
      });
    } catch (error) {
      // A rate limit or outage says nothing about which sign-ins this
      // instance has. Falling back to "none" hid managed sign-in and offered
      // a pasted key instead, so keep the last confirmed list.
      if (isTransientPaperclipCloudConnectorError(error)) {
        const relay = lastKnownMcpOAuthRelay.get(configKey) ?? null;
        cacheRelayConfig(relay, false, cacheGeneration);
        return {
          profiles: lastKnownCapabilities.get(configKey) ?? [],
          mcpOAuthRelay: relay,
          confirmed: false,
          transientFailure: true,
        };
      }
      // A rejection (for example a removed registration) is an answer: a
      // later outage must not bring the old sign-ins back.
      const relay = remember(lastKnownMcpOAuthRelay, null, generation);
      cacheRelayConfig(relay, false, cacheGeneration);
      return {
        profiles: remember(lastKnownCapabilities, [], generation),
        mcpOAuthRelay: relay,
        confirmed: false,
        transientFailure: false,
      };
    }
    if (response.active !== true || response.status !== "active" || !Array.isArray(response.profiles)) {
      const relay = remember(lastKnownMcpOAuthRelay, null, generation);
      cacheRelayConfig(relay, true, cacheGeneration);
      return {
        profiles: remember(lastKnownCapabilities, [], generation),
        mcpOAuthRelay: relay,
        confirmed: true,
        transientFailure: false,
      };
    }
    const relay = remember(
      lastKnownMcpOAuthRelay,
      parseMcpOAuthRelayConfig(response.mcpOAuthRelay, brokerOrigin),
      generation,
    );
    cacheRelayConfig(relay, true, cacheGeneration);
    return {
      profiles: remember(lastKnownCapabilities, [...new Set(response.profiles.flatMap((value) =>
        typeof value === "string" && isPaperclipCloudConnectorProfileId(value) ? [value] : []
      ))], generation),
      mcpOAuthRelay: relay,
      confirmed: true,
      transientFailure: false,
    };
  }

  async function readCapabilities(): Promise<{ profiles: PaperclipCloudConnectorProfileId[]; confirmed: boolean }> {
    const { profiles, confirmed } = await readStatusCapabilities();
    return { profiles, confirmed };
  }

  const mcpOAuthRelay: PaperclipCloudMcpOAuthRelayClient = {
    async getConfig(): Promise<PaperclipCloudMcpOAuthRelayConfig | null> {
      const currentMs = now();
      if (
        relayConfigCache
        && relayConfigCache.generation === capabilityCacheGeneration
        && relayConfigCache.expiresAt > currentMs
      ) {
        return relayConfigCache.value;
      }
      return (await readStatusCapabilities()).mcpOAuthRelay;
    },
    async startSession(values): Promise<PaperclipCloudMcpOAuthRelaySession> {
      const response = await call("oauth-relay-session", {
        subject: values.subject,
        companyId: values.companyId,
        profile: "mcp.oauth_relay",
        returnUri: values.returnUri,
        returnState: values.returnState,
      });
      const session = parseMcpOAuthRelaySessionResponse(response, brokerOrigin);
      if (!session) {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
      }
      return session;
    },
    async claim(values): Promise<SealedMcpOAuthRelayCallback> {
      const response = await call("claim", {
        subject: values.subject,
        companyId: values.companyId,
        profile: "mcp.oauth_relay",
        claimId: values.claimId,
        redemptionId: values.redemptionId,
      });
      const envelope = parseEnvelope(response.sealed, "initial", "mcp", "mcp.oauth_relay");
      const opened = decryptEnvelope(
        envelope,
        sealKey,
        config.instanceId,
        config.environment,
        "mcp",
        "mcp.oauth_relay",
        [],
      );
      const parsed = parseSealedMcpOAuthRelayCallback(opened, {
        instanceId: config.instanceId,
        environment: config.environment,
        subject: values.subject,
        companyId: values.companyId,
        brokerOrigin,
      });
      if (!parsed) throw badEnvelope();
      return parsed;
    },
  };

  async function instanceStatus(): Promise<{ status: "active" | "suspended" | "removed"; confirmed: boolean }> {
    const generation = savedAnswerGeneration;
    const settle = (status: "active" | "suspended" | "removed") => {
      remember(lastKnownInstanceStatus, status, generation);
      // An inactive registration has no usable sign-ins either, including
      // the gallery's cached list. Advancing both generations stops reads
      // already in flight from saving or caching their pre-removal list.
      // A response from before a later invalidation is stale: it must not
      // fence out the answers of checks that started after it.
      if (status !== "active" && generation === savedAnswerGeneration) {
        remember(lastKnownCapabilities, [], generation);
        remember(lastKnownMcpOAuthRelay, null, generation);
        savedAnswerGeneration += 1;
        capabilityCacheGeneration += 1;
        capabilityCache.delete(configKey);
        capabilityInFlight.delete(configKey);
      }
      return status;
    };
    let response: ConnectorResponse;
    try {
      response = await call("status", {
        subject: "instance-status",
        companyId: "instance-status",
      });
    } catch (error) {
      if (error instanceof PaperclipCloudConnectorError && error.status === 401) return { status: settle("removed"), confirmed: false };
      // A busy or unreachable broker gave no verdict on this instance. Keep
      // the standing it last confirmed rather than reporting it unenrolled.
      const known = lastKnownInstanceStatus.get(configKey);
      if (known && isTransientPaperclipCloudConnectorError(error)) return { status: known, confirmed: false };
      throw error;
    }
    if (response.status === "active" && response.active === true) return { status: settle("active"), confirmed: true };
    if (response.status === "suspended" && response.active === false) return { status: settle("suspended"), confirmed: true };
    if (response.status === "removed" && response.active === false) return { status: settle("removed"), confirmed: true };
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid instance status", "CONNECTOR_BAD_RESPONSE");
  }

  const connector = {
    brokerId: "legacy" as string,
    instanceIdentity: () => Object.freeze({ instanceId: config.instanceId, environment: config.environment }),
    async syncMcpClientMirror(serialized: string): Promise<unknown> {
      const response = await call("mcp-client-mirror", {subject:"instance-client-metadata",companyId:"instance-client-metadata"}, {field:"binding",value:serialized});
      return (response as ConnectorResponse & {mcpClientMirror?:unknown}).mcpClientMirror;
    },
    async syncMcpRevocationIndex(values: { subject: string; companyId: string; serialized: string }): Promise<unknown> {
      const response = await call("mcp-revocation-index", values, { field: "binding", value: values.serialized });
      return (response as ConnectorResponse & { mcpRevocationIndex?: unknown }).mcpRevocationIndex;
    },
    async dotSubscriptionAuthority(values: { subject: string; companyId: string; serialized: string }): Promise<unknown> {
      if (Buffer.byteLength(values.serialized, "utf8") > 28_000) {
        throw new PaperclipCloudConnectorError("Invalid Dot subscription binding", "CONNECTOR_CONFIG_INVALID");
      }
      const response = await call("mcp-dot-subscription-authority", values, { field: "binding", value: values.serialized });
      return (response as ConnectorResponse & { dotSubscriptionAuthority?: unknown }).dotSubscriptionAuthority;
    },
    eventWakeVersion: () => eventWakeVersion,
    async slackEventsAvailable() {
      const response = await call("status", { subject: "instance-capabilities", companyId: "instance-capabilities" });
      return response.active === true && response.slackEvents?.version === 1;
    },
    async photonReceiverAvailable(): Promise<boolean> {
      const response = await call("status", { subject: "instance-capabilities", companyId: "instance-capabilities" });
      if (response.active !== true || response.status !== "active" || (!Array.isArray(response.profiles) || !response.profiles.every(value => typeof value === "string"))) throw badEnvelope();
      // Only a valid authenticated legacy status is positive lack of support.
      // Unknown versions, malformed responses and rejected requests retain debt.
      if (response.photonReceiver === undefined) return false;
      if (!isRecord(response.photonReceiver) || response.photonReceiver.version !== 1) throw badEnvelope();
      if (response.photonReceiver.enrollmentEnabled !== undefined && typeof response.photonReceiver.enrollmentEnabled !== "boolean") throw badEnvelope();
      return response.photonReceiver.enrollmentEnabled !== false;
    },
    async photonReceiverOperation(values: { subject: string; companyId: string; operation: Record<string, unknown> }): Promise<unknown> {
      const response = await call("photon-receiver", values, { field: "operation", value: JSON.stringify(values.operation) });
      if (!isRecord(response.photonReceiver)) throw badEnvelope();
      return response.photonReceiver;
    },
    async slackFormOperation(values: { subject: string; companyId: string; operation: Record<string, unknown> }) {
      const response = await call("slack-forms", values, { field: "operation", value: JSON.stringify(values.operation) });
      if (!isRecord(response.slackForm)) throw badEnvelope();
      if (values.operation.kind === "receipt" && values.operation.refreshAckReceipt !== undefined) {
        if (values.operation.acceptedAckReceipt !== undefined || values.operation.releaseAckFact !== undefined
          || Object.keys(response.slackForm).join() !== "ackReceiptJws" || typeof response.slackForm.ackReceiptJws !== "string"
          || Buffer.byteLength(response.slackForm.ackReceiptJws, "ascii") > 12000
          || !/^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/.test(response.slackForm.ackReceiptJws)) throw badEnvelope();
        return response.slackForm;
      }
      if (values.operation.kind === "receipt" && values.operation.releaseAckFact !== undefined) {
        if (values.operation.acceptedAckReceipt !== undefined || Object.keys(response.slackForm).join() !== "releasedAckDigest"
          || typeof response.slackForm.releasedAckDigest !== "string" || !/^[a-f0-9]{64}$/.test(response.slackForm.releasedAckDigest)) throw badEnvelope();
        return response.slackForm;
      }
      if (values.operation.kind === "receipt" && values.operation.acceptedAckReceipt !== undefined) {
        if (Object.keys(response.slackForm).sort().join() !== "acceptedReceiptDigest,needsTerminalOriginal" || typeof response.slackForm.acceptedReceiptDigest !== "string"
          || !/^[a-f0-9]{64}$/.test(response.slackForm.acceptedReceiptDigest) || typeof response.slackForm.needsTerminalOriginal !== "boolean") throw badEnvelope();
        return response.slackForm;
      }
      if (!["receipt", "terminal-ack"].includes(String(values.operation.kind))) return response.slackForm;
      const envelope = parseEnvelope(response.slackForm.sealed, "events", "slack", "slack.form-open.v1");
      const receipt = decryptEnvelope(envelope, sealKey, config.instanceId, config.environment, "slack", "slack.form-open.v1", []);
      if (!isRecord(receipt) || receipt.version !== 1 || receipt.instanceId !== config.instanceId || receipt.environment !== config.environment) throw badEnvelope();
      if (!isRecord(receipt.operation)) throw badEnvelope();
      if (receipt.operation.closed !== null) {
        if (!isRecord(receipt.operation.closed)) throw badEnvelope();
        const closeEnvelope = parseEnvelope(receipt.operation.closed.evidence, "events", "slack", "slack.form-open.v1");
        const evidence = decryptEnvelope(closeEnvelope, sealKey, config.instanceId, config.environment, "slack", "slack.form-open.v1", []);
        if (!isRecord(evidence) || evidence.version !== 1 || !["close", "submission"].includes(String(evidence.kind)) || evidence.instanceId !== config.instanceId
          || evidence.environment !== config.environment || evidence.operationId !== receipt.operation.id) throw badEnvelope();
        receipt.operation.closed = { ...receipt.operation.closed, evidence };
      }
      if (receipt.operation.rejection !== null) {
        if (!isRecord(receipt.operation.rejection)) throw badEnvelope();
        const rejectionEnvelope = parseEnvelope(receipt.operation.rejection.evidence, "events", "slack", "slack.form-open.v1");
        const evidence = decryptEnvelope(rejectionEnvelope, sealKey, config.instanceId, config.environment, "slack", "slack.form-open.v1", []);
        if (!isRecord(evidence) || evidence.version !== 1 || evidence.kind !== "rejection" || evidence.instanceId !== config.instanceId
          || evidence.environment !== config.environment || evidence.operationId !== receipt.operation.id
          || evidence.responseDigest !== receipt.operation.rejection.responseDigest) throw badEnvelope();
        receipt.operation.rejection = { ...receipt.operation.rejection, evidence };
      }
      return receipt;
    },
    async slackEventEnrollment(values: { subject: string; companyId: string; enrollment: Record<string, unknown> }) {
      const response = await call("slack-events", values, { field: "enrollment", value: JSON.stringify(values.enrollment) });
      return values.enrollment.active === false ? response.retirement : response.enrollment;
    },
    async githubAppsAvailable() {
      const response = await call("status", { subject: "instance-capabilities", companyId: "instance-capabilities" });
      return response.active === true && response.githubApps?.version === 2;
    },
    async githubApp(values: { subject: string; companyId: string; binding: Record<string, unknown> }) {
      return await call("github-app", values, { field: "binding", value: JSON.stringify(values.binding) }) as unknown as import("@paperclipai/shared").GitHubAppCloudState;
    },
    async claimGitHubApp(values: { subject: string; companyId: string; claimId: string; redemptionId: string }) {
      const response = await call("claim", { ...values, profile: "github.bot" });
      const envelope = parseEnvelope(response.sealed, "initial", "github", "github.bot");
      const opened = decryptEnvelope(envelope, sealKey, config.instanceId, config.environment, "github", "github.bot", []) as Record<string, unknown>;
      if (opened.v !== 1 || opened.instanceId !== config.instanceId || opened.environment !== config.environment
        || opened.subject !== values.subject || opened.companyId !== values.companyId || opened.provider !== "github"
        || opened.profile !== "github.bot" || !sameStringSet(opened.scopes, [])) throw badEnvelope();
      return opened;
    },
    async getInstanceStatus(): Promise<"active" | "suspended" | "removed"> {
      return (await instanceStatus()).status;
    },
    async getConfirmedInstanceStatus(): Promise<"active" | "suspended" | "removed" | "unknown_instance"> {
      const { status, confirmed } = await instanceStatus();
      return status === "removed" && !confirmed ? "unknown_instance" : status;
    },
    readCapabilities,
    async getCapabilities(): Promise<PaperclipCloudConnectorProfileId[]> {
      return (await readCapabilities()).profiles;
    },
    mcpOAuthRelay,
    async getSlackManagerAppId(): Promise<string | null> {
      const response = await call("status", { subject: "instance-capabilities", companyId: "instance-capabilities" });
      const manager = response.slackManager;
      if (response.active !== true || response.status !== "active" || !Array.isArray(response.profiles) || !response.profiles.includes("slack.manager")
        || !manager || typeof manager !== "object" || !("appId" in manager) || typeof manager.appId !== "string" || !/^A[A-Z0-9]+$/.test(manager.appId)) return null;
      return manager.appId;
    },
    async startAuthorization(values: { subject: string; companyId: string; profile?: PaperclipCloudConnectorProfileId; scopes?: string[]; returnUri: string; returnState: string }) {
      const profile = values.profile ?? "gmail.draft";
      if (!paperclipCloudConnectorConsentAllowed(profile)) {
        throw new PaperclipCloudConnectorError("This permission set is not offered through Paperclip's Google app", "CONNECTOR_CONFIG_INVALID");
      }
      const response = await call("session", { ...values, profile });
      if (typeof response.confirmationUrl !== "string" || typeof response.expiresAt !== "string") {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid session", "CONNECTOR_BAD_RESPONSE");
      }
      let confirmationUrl: URL;
      try {
        confirmationUrl = new URL(response.confirmationUrl);
      } catch {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid confirmation URL", "CONNECTOR_BAD_RESPONSE");
      }
      const expectedBroker = new URL(config.baseUrl);
      if (
        confirmationUrl.origin !== expectedBroker.origin
        || confirmationUrl.pathname !== "/connections/confirm"
        || confirmationUrl.username
        || confirmationUrl.password
        || confirmationUrl.hash
      ) {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid confirmation URL", "CONNECTOR_BAD_RESPONSE");
      }
      let authorizationUrl: URL | undefined;
      if (response.authorizationUrl !== undefined) {
        if (typeof response.authorizationUrl !== "string") {
          throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid provider URL", "CONNECTOR_BAD_RESPONSE");
        }
        try {
          authorizationUrl = new URL(response.authorizationUrl);
        } catch {
          throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid provider URL", "CONNECTOR_BAD_RESPONSE");
        }
        if (
          authorizationUrl.protocol !== "https:"
          || authorizationUrl.username
          || authorizationUrl.password
          || authorizationUrl.hash
          || !isExpectedProviderAuthorizationUrl(profile, authorizationUrl)
        ) {
          throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid provider URL", "CONNECTOR_BAD_RESPONSE");
        }
      }
      const handoff = parseCloudHandoff(response.handoff);
      return {
        authorizationUrl: authorizationUrl?.toString() ?? confirmationUrl.toString(),
        expiresAt: response.expiresAt,
        ...(handoff ? { handoff } : {}),
      };
    },
    async claim(values: { subject: string; companyId: string; profile?: PaperclipCloudConnectorProfileId; scopes?: string[]; claimId: string; redemptionId: string }) {
      const profile = values.profile ?? "gmail.draft";
      return openCredentials(await call("claim", { ...values, profile }), sealPurpose("initial", profile), values.subject, values.companyId, profile, values.scopes);
    },
    async refresh(values: { subject: string; companyId: string; profile?: PaperclipCloudConnectorProfileId; refreshToken: string }) {
      const profile = values.profile ?? "gmail.draft";
      return openCredentials(
        await call("refresh", { ...values, profile }, { field: "refreshToken", value: values.refreshToken }),
        sealPurpose("access", profile),
        values.subject,
        values.companyId,
        profile,
      );
    },
    async revoke(values: { subject: string; companyId: string; profile?: PaperclipCloudConnectorProfileId; token: string; timeoutMs?: number }): Promise<{ outcome?: PaperclipCloudGrantRevocationOutcome }> {
      const { timeoutMs, ...claims } = values;
      const response = await call("revoke", { ...claims, profile: claims.profile ?? "gmail.draft" }, { field: "token", value: claims.token }, timeoutMs);
      const outcome = (response as ConnectorResponse & { outcome?: unknown }).outcome;
      return typeof outcome === "string" && (PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES as readonly string[]).includes(outcome)
        ? { outcome: outcome as PaperclipCloudGrantRevocationOutcome }
        : {};
    },
    async setWebhookBinding(values: {
      subject: string;
      companyId: string;
      id: string;
      installationId: string;
      connectionId: string;
      grantId: string;
      active: boolean;
      accessToken?: string;
    }) {
      if (values.active && !values.accessToken) {
        throw new PaperclipCloudConnectorError(
          "GitHub access token is required to authorize a webhook binding",
          "CONNECTOR_CONFIG_INVALID",
        );
      }
      const binding = JSON.stringify({
        id: values.id,
        installationId: values.installationId,
        connectionId: values.connectionId,
        grantId: values.grantId,
        active: values.active,
        ...(values.active ? { accessToken: values.accessToken } : {}),
      });
      await call("webhook-bind", { ...values, profile: "github.code" }, { field: "binding", value: binding });
    },
    async leaseEvents(values: { subject: string; companyId: string; eventWakeVersion?: 0 | 1 }): Promise<{ leaseId: string; events: SealedConnectorEvents["events"]; failedEventIds?: string[] } | null> {
      const response = await call("event-lease", values);
      eventWakeVersion = response.eventWakeVersion === 1 && values.eventWakeVersion !== 0 ? 1 : null;
      if (Array.isArray(response.events) && response.events.length === 0) return null;
      if (typeof response.leaseId !== "string") {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid event lease", "CONNECTOR_BAD_RESPONSE");
      }
      const envelope = parseEnvelope(response.sealed, "events", "github", "github.code");
      const opened = unsealEvents(envelope, sealKey, config.instanceId, config.environment);
      if (opened.leaseId !== response.leaseId) {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector event lease did not match", "CONNECTOR_BINDING_MISMATCH");
      }
      const events: SealedConnectorEvents["events"] = [];
      const failedEventIds: string[] = [];
      for (const event of opened.events) {
        const packet = event.payload.githubApp;
        try {
          if (isRecord(packet) && packet.sealed !== undefined) {
            const sealed = parseEnvelope(packet.sealed, "events", "github", "github.bot");
            const delivery = decryptEnvelope(sealed, sealKey, config.instanceId, config.environment, "github", "github.bot", []) as Record<string, unknown>;
            if (!isRecord(delivery) || delivery.v !== 1 || delivery.instanceId !== config.instanceId || delivery.environment !== config.environment
              || delivery.registrationId !== packet.registrationId) throw badEnvelope();
            event.payload = { githubApp: delivery };
          }
          if (event.provider === "slack") {
            if (event.payload.slackCallback !== undefined) {
              const packet = event.payload.slackCallback;
              if (!isRecord(packet) || typeof packet.bindingId !== "string" || packet.sealed === undefined) throw badEnvelope();
              const sealed = parseEnvelope(packet.sealed, "events", "slack", "slack.callbacks.v1");
              const delivery = decryptEnvelope(sealed, sealKey, config.instanceId, config.environment, "slack", "slack.callbacks.v1", []);
              if (!isRecord(delivery) || delivery.version !== 1 || delivery.instanceId !== config.instanceId || delivery.environment !== config.environment
                || delivery.bindingId !== packet.bindingId || delivery.acceptedAt !== event.createdAt || delivery.lane !== event.event
                || !["command", "action"].includes(String(delivery.lane))) throw badEnvelope();
              event.payload = { slackCallback: delivery };
            } else if (event.payload.slackFormOpen !== undefined) {
              const packet = event.payload.slackFormOpen;
              if (!isRecord(packet) || typeof packet.operationId !== "string" || packet.bindingId !== `slack-form-open:${packet.operationId}`) throw badEnvelope();
              const sealed = parseEnvelope(packet.sealed, "events", "slack", "slack.form-open.v1");
              const delivery = decryptEnvelope(sealed, sealKey, config.instanceId, config.environment, "slack", "slack.form-open.v1", []);
              if (!isRecord(delivery) || delivery.version !== 1 || delivery.instanceId !== config.instanceId || delivery.environment !== config.environment
                || !isRecord(delivery.operation) || delivery.operation.id !== packet.operationId || delivery.acceptedAt !== event.createdAt) throw badEnvelope();
              event.payload = { slackFormOpen: delivery };
            } else {
            const packet = event.payload.slackEvent;
            if (!isRecord(packet) || typeof packet.bindingId !== "string" || packet.sealed === undefined) throw badEnvelope();
            const sealed = parseEnvelope(packet.sealed, "events", "slack", "slack.events.v1");
            const delivery = decryptEnvelope(sealed, sealKey, config.instanceId, config.environment, "slack", "slack.events.v1", []);
            if (!isRecord(delivery) || delivery.version !== 1 || delivery.instanceId !== config.instanceId
              || delivery.environment !== config.environment || delivery.bindingId !== packet.bindingId
              || delivery.acceptedAt !== event.createdAt) throw badEnvelope();
            event.payload = { slackEvent: delivery };
            }
          }
          if (event.provider === "imessage-photon") {
            const packet = event.payload.photonEvent;
            if (!isRecord(packet) || typeof packet.bindingId !== "string" || packet.sealed === undefined) throw badEnvelope();
            const sealed = parseEnvelope(packet.sealed, "events", "imessage-photon", "photon.events.v1");
            const delivery = decryptEnvelope(sealed, sealKey, config.instanceId, config.environment, "imessage-photon", "photon.events.v1", []);
            if (!isRecord(delivery) || delivery.version !== 1 || !isRecord(delivery.binding)
              || delivery.binding.instanceId !== config.instanceId || delivery.binding.environment !== config.environment
              || delivery.binding.bindingId !== packet.bindingId || delivery.acceptedAt !== event.createdAt) throw badEnvelope();
            event.payload = { photonEvent: delivery };
          }
          events.push(event);
        } catch {
          failedEventIds.push(event.id);
        }
      }
      return { leaseId: opened.leaseId, events, ...(failedEventIds.length ? { failedEventIds } : {}) };
    },
    async acknowledgeEventsWithReceipts(values: { subject: string; companyId: string; leaseId: string; deliveryIds: string[] }): Promise<{ acknowledged: number; formReceipts: { deliveryId: string; receiptJws: string }[] }> {
      const response = await call("event-ack", values, { field: "acknowledgement", value: JSON.stringify({ leaseId: values.leaseId, deliveryIds: values.deliveryIds }) });
      if (typeof response.acknowledged !== "number" || !Number.isSafeInteger(response.acknowledged) || response.acknowledged < 0
        || !Array.isArray(response.formReceipts) || response.formReceipts.length > 50) throw badEnvelope();
      const seen = new Set<string>();
      const formReceipts = response.formReceipts.map((value: unknown) => {
        if (!isRecord(value) || Object.keys(value).sort().join() !== "deliveryId,receiptJws" || typeof value.deliveryId !== "string"
          || !/^slack_form_[a-f0-9]{64}$/.test(value.deliveryId) || !values.deliveryIds.includes(value.deliveryId) || seen.has(value.deliveryId)
          || typeof value.receiptJws !== "string" || Buffer.byteLength(value.receiptJws, "ascii") > 12000) throw badEnvelope();
        seen.add(value.deliveryId); return { deliveryId: value.deliveryId, receiptJws: value.receiptJws };
      });
      if (values.deliveryIds.filter(id => /^slack_form_[a-f0-9]{64}$/.test(id)).some(id => !seen.has(id))) throw badEnvelope();
      return { acknowledged: response.acknowledged, formReceipts };
    },
    async acknowledgeEvents(values: { subject: string; companyId: string; leaseId: string; deliveryIds: string[] }): Promise<number> {
      const acknowledgement = JSON.stringify({ leaseId: values.leaseId, deliveryIds: values.deliveryIds });
      const response = await call("event-ack", values, { field: "acknowledgement", value: acknowledgement });
      const acknowledged = response.acknowledged;
      if (typeof acknowledged !== "number" || !Number.isSafeInteger(acknowledged) || acknowledged < 0) {
        throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid acknowledgement", "CONNECTOR_BAD_RESPONSE");
      }
      return acknowledged;
    },
  };
  return { connector, readStatusCapabilities };
}

export function createPaperclipCloudConnector(input: {
  config: PaperclipCloudConnectorConfig;
  request?: typeof fetch;
  now?: () => number;
}) {
  return createPaperclipCloudConnectorInternal(input).connector;
}

function validateSameOriginHandoffPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f\s?#]/.test(value)) return null;
  try {
    const resolved = new URL(value, "https://paperclip.invalid");
    if (
      resolved.origin !== "https://paperclip.invalid"
      || resolved.pathname !== value
      || resolved.username
      || resolved.password
      || resolved.search
      || resolved.hash
    ) {
      return null;
    }
    return resolved.pathname;
  } catch {
    return null;
  }
}

function parseCloudHandoff(value: unknown): ToolOAuthHandoff | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
  }
  const record = value as Record<string, unknown>;
  const session = record.session;
  if (
    record.kind !== "tenant_background"
    || typeof session !== "string"
    || session.length < 16
    || session.length > 512
    || !/^[A-Za-z0-9_-]+$/.test(session)
  ) {
    throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
  }
  let handoffPath: string | undefined;
  if (record.handoffPath !== undefined) {
    const validated = validateSameOriginHandoffPath(record.handoffPath);
    if (!validated) {
      throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
    }
    handoffPath = validated;
  }
  let reauthPath: string | undefined;
  if (record.reauthPath !== undefined) {
    const validated = validateSameOriginHandoffPath(record.reauthPath);
    if (!validated) {
      throw new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
    }
    reauthPath = validated;
  }
  return {
    kind: "paperclip_cloud",
    session,
    ...(handoffPath ? { handoffPath } : {}),
    ...(reauthPath ? { reauthPath } : {}),
  };
}

export type PaperclipCloudConnector = Omit<
  ReturnType<typeof createPaperclipCloudConnector>,
  | "brokerId"
  | "instanceIdentity"
  | "slackFormOperation"
  | "photonReceiverOperation"
  | "photonReceiverAvailable"
  | "readCapabilities"
  | "mcpOAuthRelay"
> & {
  readonly brokerId?: string;
  readCapabilities?: ReturnType<typeof createPaperclipCloudConnector>["readCapabilities"];
  instanceIdentity?: () => Readonly<{ instanceId: string; environment: PaperclipCloudConnectorEnvironment }>;
  photonReceiverOperation?: ReturnType<typeof createPaperclipCloudConnector>["photonReceiverOperation"];
  photonReceiverAvailable?: ReturnType<typeof createPaperclipCloudConnector>["photonReceiverAvailable"];
  slackFormOperation?: ReturnType<typeof createPaperclipCloudConnector>["slackFormOperation"];
  mcpOAuthRelay?: PaperclipCloudMcpOAuthRelayClient;
};
export type PaperclipCloudGoogleWorkspaceConnector = PaperclipCloudConnector;

/** Accept persisted Paperclip ID-era records while all new records use the Cloud strategy. */
export function isPaperclipCloudConnectorStrategy(value: unknown): boolean {
  return value === "paperclip_cloud_connector" || value === "paperclip_id_connector";
}

/** Use the same signed instance profiles for catalog display and setup validation. */
export function appWithPaperclipCloudConnectorAvailability(
  app: AppDefinition,
  profiles: readonly string[],
  cloudHosted: boolean,
  options?: { brokerManagedProfiles?: boolean },
): AppDefinition {
  const enabledProfiles = new Set(profiles);
  const allowBrokerProfiles = options?.brokerManagedProfiles === true;
  const methods = appDefinitionForDeployment(app, { cloudHosted: cloudHosted || allowBrokerProfiles }).methods.filter((method) =>
    !isPaperclipCloudConnectorStrategy(method.oauthStrategy)
    || Boolean(method.connectorProfile && enabledProfiles.has(method.connectorProfile)
      && (allowBrokerProfiles || paperclipCloudConnectorConsentAllowed(method.connectorProfile)))
  );
  return {
    ...app,
    methods,
    ownershipAvailability: {
      ...DEFAULT_OWNERSHIP_AVAILABILITY,
      ...app.ownershipAvailability,
      platform_shared: methods.some((method) => isPaperclipCloudConnectorStrategy(method.oauthStrategy)),
    },
  };
}

export function paperclipCloudConnectorConsentAllowed(profile: string): boolean {
  return !isGoogleWorkspaceConnectorProfileId(profile) || googleWorkspaceProfileWithinSubmittedScopes(profile);
}

type CapabilityState = {
  profiles: PaperclipCloudConnectorProfileId[];
  mcpOAuthRelay: PaperclipCloudMcpOAuthRelayConfig | null;
};
type CapabilityCacheEntry = CapabilityState & {
  expiresAt: number;
  staleUntil: number;
  confirmed: boolean;
};

const capabilityCache = new Map<string, CapabilityCacheEntry>();
const capabilityInFlight = new Map<string, Promise<CapabilityState>>();
let capabilityCacheGeneration = 0;
const CONFIRMED_CAPABILITIES_TTL_MS = 60_000;
const CONFIRMED_CAPABILITIES_MAX_STALE_MS = 10 * 60_000;
const UNCONFIRMED_CAPABILITIES_TTL_MS = 5_000;
const CAPABILITY_CACHE_MAX_ENTRIES = 16;

export function invalidatePaperclipCloudConnectorCapabilities(): void {
  capabilityCacheGeneration += 1;
  capabilityCache.clear();
  capabilityInFlight.clear();
  savedAnswerGeneration += 1;
  lastKnownCapabilities.clear();
  lastKnownMcpOAuthRelay.clear();
  lastKnownInstanceStatus.clear();
}

function refreshCapabilitiesForKey(
  config: PaperclipCloudConnectorConfig,
  key: string,
): Promise<CapabilityState> {
  const existing = capabilityInFlight.get(key);
  if (existing) return existing;

  const generation = capabilityCacheGeneration;
  const promise = (async (): Promise<CapabilityState> => {
    const { readStatusCapabilities } = createPaperclipCloudConnectorInternal({ config });
    const { profiles, mcpOAuthRelay, confirmed, transientFailure } = await readStatusCapabilities();
    const nowMs = Date.now();
    // An unanswered check keeps its fallback only briefly, so the next gallery
    // read soon asks Cloud again without sending one request per read to a
    // broker that is already failing. If a confirmed entry is already within
    // its stale-while-revalidate window, preserve that window across transient
    // broker errors while backing off retries by UNCONFIRMED_CAPABILITIES_TTL_MS.
    if (generation === capabilityCacheGeneration) {
      const previous = capabilityCache.get(key);
      const preserveConfirmedStaleWindow =
        !confirmed && transientFailure && Boolean(previous?.confirmed) && previous!.staleUntil > nowMs;
      if (capabilityCache.has(key)) capabilityCache.delete(key);
      capabilityCache.set(key, {
        expiresAt: nowMs + (confirmed ? CONFIRMED_CAPABILITIES_TTL_MS : UNCONFIRMED_CAPABILITIES_TTL_MS),
        staleUntil: confirmed
          ? nowMs + CONFIRMED_CAPABILITIES_TTL_MS + CONFIRMED_CAPABILITIES_MAX_STALE_MS
          : preserveConfirmedStaleWindow
            ? previous!.staleUntil
            : nowMs + UNCONFIRMED_CAPABILITIES_TTL_MS,
        confirmed: confirmed || preserveConfirmedStaleWindow,
        profiles,
        mcpOAuthRelay,
      });
      while (capabilityCache.size > CAPABILITY_CACHE_MAX_ENTRIES) {
        const oldestKey = capabilityCache.keys().next().value;
        if (oldestKey === undefined) break;
        capabilityCache.delete(oldestKey);
      }
    }
    return { profiles, mcpOAuthRelay };
  })().finally(() => {
    if (capabilityInFlight.get(key) === promise) {
      capabilityInFlight.delete(key);
    }
  });
  capabilityInFlight.set(key, promise);
  return promise;
}

async function paperclipCloudConnectorStateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CapabilityState> {
  let config: PaperclipCloudConnectorConfig | null;
  try {
    config = paperclipCloudConnectorConfigFromEnv(env);
  } catch (error) {
    // Gallery discovery is useful even while connector enrollment is pending or
    // local connector settings are incomplete. Treat every connector-config
    // error as "no managed profiles" here; enrollment/status surfaces still
    // report the actionable configuration problem.
    if (error instanceof PaperclipCloudConnectorError) return { profiles: [], mcpOAuthRelay: null };
    throw error;
  }
  if (!config) return { profiles: [], mcpOAuthRelay: null };
  const key = connectorConfigKey(config);
  const cached = capabilityCache.get(key);
  const nowMs = Date.now();
  if (cached && cached.expiresAt > nowMs) {
    return {
      profiles: cached.profiles,
      mcpOAuthRelay: cached.mcpOAuthRelay,
    };
  }
  if (cached && cached.confirmed && cached.staleUntil > nowMs) {
    void refreshCapabilitiesForKey(config, key).catch(() => {});
    return {
      profiles: cached.profiles,
      mcpOAuthRelay: cached.mcpOAuthRelay,
    };
  }
  return await refreshCapabilitiesForKey(config, key);
}

export async function paperclipCloudConnectorCapabilitiesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PaperclipCloudConnectorProfileId[]> {
  return (await paperclipCloudConnectorStateFromEnv(env)).profiles;
}

export async function paperclipCloudMcpOAuthRelayFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PaperclipCloudMcpOAuthRelayConfig | null> {
  return (await paperclipCloudConnectorStateFromEnv(env)).mcpOAuthRelay;
}

function signRequest(payload: Record<string, unknown>, key: KeyObject): string {
  const header = { alg: "EdDSA", typ: JWS_TYP };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  return `${signingInput}.${sign(null, Buffer.from(signingInput, "utf8"), key).toString("base64url")}`;
}

function privateKey(value: string, curve: "ed25519" | "x25519"): KeyObject {
  try {
    let parsed: KeyObject;
    if (value.includes("BEGIN PRIVATE KEY")) {
      parsed = createPrivateKey(value);
    } else {
      const raw = Buffer.from(value, "base64url");
      parsed = raw.length === RAW_PRIVATE_KEY_BYTES
        ? createPrivateKey({
        key: Buffer.concat([curve === "ed25519" ? ED25519_PKCS8_PREFIX : X25519_PKCS8_PREFIX, raw]),
        format: "der",
        type: "pkcs8",
        })
        : createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
    }
    if (parsed.asymmetricKeyType !== curve) throw new Error("wrong key type");
    return parsed;
  } catch {
    throw new PaperclipCloudConnectorError(`Paperclip Cloud ${curve} private key is invalid`, "CONNECTOR_CONFIG_INVALID");
  }
}

function parseEnvelope(
  value: unknown,
  purpose: SealedEnvelope["purpose"],
  provider: SealedEnvelopeProvider,
  profile: SealedEnvelopeProfileId,
): SealedEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badEnvelope();
  const candidate = value as Partial<SealedEnvelope>;
  if (candidate.v !== 1 || candidate.alg !== SEAL_ALGORITHM || candidate.purpose !== purpose
    || candidate.provider !== provider || candidate.profile !== profile
    || typeof candidate.epk !== "string" || typeof candidate.iv !== "string" || typeof candidate.ct !== "string") {
    throw badEnvelope();
  }
  return candidate as SealedEnvelope;
}

function unseal(
  envelope: SealedEnvelope,
  recipientPrivateKey: KeyObject,
  instanceId: string,
  environment: string,
  provider: PaperclipCloudConnectorProvider,
  profile: PaperclipCloudConnectorProfileId,
  scopes: readonly string[],
): SealedConnectorCredentials {
  try {
    const parsed = decryptEnvelope(envelope, recipientPrivateKey, instanceId, environment, provider, profile, scopes) as Partial<SealedConnectorCredentials>;
    if (parsed.v !== 1 || typeof parsed.accessToken !== "string" || parsed.accessToken.length === 0
      || !(parsed.refreshToken === null || typeof parsed.refreshToken === "string")
      || typeof parsed.tokenType !== "string"
      || !(parsed.accessTokenExpiresAt === null || typeof parsed.accessTokenExpiresAt === "string")
      || !(parsed.refreshTokenExpiresAt === null || typeof parsed.refreshTokenExpiresAt === "string")
      || !Array.isArray(parsed.scopes) || !parsed.scopes.every((scope) => typeof scope === "string")
      || typeof parsed.subject !== "string" || typeof parsed.companyId !== "string"
      || typeof parsed.instanceId !== "string" || typeof parsed.environment !== "string"
      || !(parsed.appSlug === undefined || (typeof parsed.appSlug === "string" && /^[a-z0-9-]{1,100}$/.test(parsed.appSlug)))
      || parsed.provider !== provider || parsed.profile !== profile) {
      throw badEnvelope();
    }
    return parsed as SealedConnectorCredentials;
  } catch (error) {
    if (error instanceof PaperclipCloudConnectorError) throw error;
    throw badEnvelope();
  }
}

function unsealEvents(
  envelope: SealedEnvelope,
  recipientPrivateKey: KeyObject,
  instanceId: string,
  environment: PaperclipCloudConnectorEnvironment,
): SealedConnectorEvents {
  try {
    const parsed = decryptEnvelope(envelope, recipientPrivateKey, instanceId, environment, "github", "github.code", []) as Partial<SealedConnectorEvents>;
    if (parsed.v !== 1 || parsed.instanceId !== instanceId || parsed.environment !== environment
      || typeof parsed.leaseId !== "string" || !Array.isArray(parsed.events)) throw badEnvelope();
    for (const event of parsed.events) {
      if (!isRecord(event) || typeof event.id !== "string" || !["github", "slack", "imessage-photon"].includes(event.provider)
        || typeof event.event !== "string" || !isRecord(event.payload) || !Array.isArray(event.bindingIds)
        || !event.bindingIds.every((id) => typeof id === "string")) throw badEnvelope();
    }
    return parsed as SealedConnectorEvents;
  } catch (error) {
    if (error instanceof PaperclipCloudConnectorError) throw error;
    throw badEnvelope();
  }
}

function decryptEnvelope(
  envelope: SealedEnvelope,
  recipientPrivateKey: KeyObject,
  instanceId: string,
  environment: string,
  provider: SealedEnvelopeProvider,
  profile: SealedEnvelopeProfileId,
  scopes: readonly string[],
): unknown {
  const ephemeralRaw = Buffer.from(envelope.epk, "base64url");
  if (ephemeralRaw.length !== 32) throw badEnvelope();
  const ephemeralKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, ephemeralRaw]),
    format: "der",
    type: "spki",
  });
  const recipientJwk = createPublicKey(recipientPrivateKey).export({ format: "jwk" }) as { x?: string };
  if (!recipientJwk.x) throw badEnvelope();
  const recipientRaw = Buffer.from(recipientJwk.x, "base64url");
  if (envelope.provider !== provider || envelope.profile !== profile) throw badEnvelope();
  const aad = Buffer.from([
    1,
    SEAL_ALGORITHM,
    envelope.purpose,
    instanceId,
    environment,
    provider,
    profile,
    [...scopes].sort().join(" "),
  ].join("\n"), "utf8");
  const key = Buffer.from(hkdfSync(
    "sha256",
    diffieHellman({ privateKey: recipientPrivateKey, publicKey: ephemeralKey }),
    Buffer.concat([ephemeralRaw, recipientRaw]),
    // The combined profile's scope binding exceeds Node's 1024-byte HKDF-info
    // limit. Its new wire contract hashes that binding; legacy profiles retain
    // their original derivation. GCM still authenticates the complete AAD.
    provider === "google" && profile === "workspace.all" ? createHash("sha256").update(aad).digest() : aad,
    32,
  ));
  const iv = Buffer.from(envelope.iv, "base64url");
  const combined = Buffer.from(envelope.ct, "base64url");
  if (iv.length !== 12 || combined.length <= AES_TAG_BYTES) throw badEnvelope();
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AES_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(combined.subarray(-AES_TAG_BYTES));
  const plaintext = Buffer.concat([
    decipher.update(combined.subarray(0, -AES_TAG_BYTES)),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8")) as unknown;
}

function badEnvelope() {
  return new PaperclipCloudConnectorError("Paperclip Cloud connector returned an invalid sealed credential", "CONNECTOR_BAD_RESPONSE");
}

function sealPurpose(
  kind: "initial" | "access",
  _profile: PaperclipCloudConnectorProfileId,
): SealedEnvelope["purpose"] {
  return kind;
}

function connectorProfileDefinition(profile: PaperclipCloudConnectorProfileId): {
  provider: PaperclipCloudConnectorProvider;
  scopes: readonly string[];
} {
  if (profile === "tailscale.tailnet") return { provider: "tailscale", scopes: ["auth_keys:create:once"] };
  if (profile === "slack.manager") return { provider: "slack", scopes: SLACK_MANAGER_SCOPES };
  if (profile === "github.bot") return { provider: "github", scopes: [] };
  if (isAsanaConnectorProfileId(profile)) {
    return { provider: "asana", scopes: ASANA_CONNECTOR_SCOPES };
  }
  if (isBufferConnectorProfileId(profile)) {
    return { provider: "buffer", scopes: BUFFER_CONNECTOR_SCOPES };
  }
  if (isDreamdataConnectorProfileId(profile)) {
    return { provider: "dreamdata", scopes: DREAMDATA_CONNECTOR_SCOPES };
  }
  if (isLinkedInConnectorProfileId(profile)) {
    return { provider: "linkedin", scopes: LINKEDIN_CONNECTOR_SCOPES };
  }
  if (isGitHubConnectorProfileId(profile)) {
    return { provider: "github", scopes: GITHUB_CONNECTOR_PROFILES[profile].scopes };
  }
  return { provider: "google", scopes: GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes };
}

function isExpectedProviderAuthorizationUrl(
  profile: PaperclipCloudConnectorProfileId,
  url: URL,
): boolean {
  if (profile === "tailscale.tailnet") return url.origin === "https://login.tailscale.com" && url.pathname === "/a/oauth_authorize";
  if (profile === "slack.manager") return url.origin === "https://slack.com" && url.pathname === "/oauth/v2/authorize";
  if (isAsanaConnectorProfileId(profile)) {
    return url.origin === "https://app.asana.com" && url.pathname === "/-/oauth_authorize";
  }
  if (isBufferConnectorProfileId(profile)) {
    return url.origin === "https://auth.buffer.com" && url.pathname === "/auth";
  }
  if (isDreamdataConnectorProfileId(profile)) {
    return url.origin === "https://authenticate.dreamdata.io" && url.pathname === "/oauth/2.1/authorize";
  }
  if (isLinkedInConnectorProfileId(profile)) {
    return url.origin === "https://www.linkedin.com" && url.pathname === "/oauth/v2/authorization";
  }
  if (isGitHubConnectorProfileId(profile)) {
    return url.origin === "https://github.com" && url.pathname === "/login/oauth/authorize";
  }
  return url.origin === "https://accounts.google.com" && url.pathname === "/o/oauth2/v2/auth";
}

function isPaperclipCloudConnectorProfileId(value: string): value is PaperclipCloudConnectorProfileId {
  return value === "tailscale.tailnet" || value === "slack.manager" || isGoogleWorkspaceConnectorProfileId(value) || isGitHubConnectorProfileId(value) || isAsanaConnectorProfileId(value) || isBufferConnectorProfileId(value) || isDreamdataConnectorProfileId(value) || isLinkedInConnectorProfileId(value);
}

async function sha256Base64Url(value: string): Promise<string> {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function sameStringSet(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.every((item) => typeof item === "string")
    && value.length === expected.length
    && expected.every((item) => value.includes(item));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}
