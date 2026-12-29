/**
 * Generic MCP control-plane broker RPC contracts for plugins declaring the
 * `"mcp.broker.provide"` capability.
 *
 * Security & redaction:
 * - Selection is strictly restricted by the host to operator-trusted plugins.
 * - Requests for `syncMcpClientMirror`, `syncMcpRevocationIndex`, and
 *   `verifyMcpSubscriptionAuthority` carry sensitive HMAC keys or bearer proofs.
 * - Host and worker processes MUST NEVER log parameters, responses, or raw
 *   error payloads of these RPCs in plaintext.
 * - Only fixed, non-sensitive error codes and allowlisted diagnostic reasons
 *   may cross the RPC boundary in structured error metadata.
 */

/**
 * Input for the `getMcpBrokerIdentity` host→worker RPC method.
 */
export interface McpBrokerIdentityParams {
  /** Optional company scope; omit for instance-wide MCP broker identity. */
  companyId?: string;
}

/**
 * Result returned by the `getMcpBrokerIdentity` host→worker RPC method.
 *
 * Private signing or sealing keys MUST NEVER be returned over RPC. Use
 * `credentialGeneration` to expose a non-secret rotation fingerprint instead.
 */
export interface McpBrokerIdentityResult {
  /** Whether the MCP broker is configured and active for this instance. */
  configured: boolean;
  /** Stable instance identifier bound to this deployment's broker enrollment. */
  instanceId?: string | null;
  /** Deployment environment reported by the broker (e.g. `"development" | "test" | "staging" | "production"`). */
  environment?: string | null;
  /** Optional canonical HTTPS (or loopback HTTP in local dev) broker origin URL. */
  brokerBaseUrl?: string | null;
  /** Optional opaque non-secret fingerprint that changes whenever broker signing/sealing credentials rotate. */
  credentialGeneration?: string | null;
}

/**
 * Input for the `syncMcpClientMirror` host→worker RPC method.
 *
 * Security: `serialized` may contain a `deviceKey` secret on `"begin"` calls
 * and MUST NEVER be logged in plaintext.
 */
export interface McpBrokerSyncClientMirrorParams {
  /** Authorizing subject identifier (e.g. `"instance-client-metadata"`). */
  subject: string;
  /** Scope identifier (e.g. `"instance-client-metadata"`). */
  companyId: string;
  /** Canonical JSON-serialized MCP client mirror request payload. */
  serialized: string;
}

/**
 * Result returned by the `syncMcpClientMirror` host→worker RPC method.
 * Core strictly parses and verifies `mcpClientMirror` against its receipt schema.
 */
export interface McpBrokerSyncClientMirrorResult {
  mcpClientMirror: unknown;
}

/**
 * Input for the `syncMcpRevocationIndex` host→worker RPC method.
 *
 * Security: `serialized` contains an HMAC revocation `key` on `"begin"` calls
 * and MUST NEVER be logged in plaintext.
 */
export interface McpBrokerSyncRevocationIndexParams {
  /** Authorizing operator/subject identifier. */
  subject: string;
  /** Owning Paperclip company ID. */
  companyId: string;
  /** Canonical JSON-serialized MCP revocation index request payload. */
  serialized: string;
}

/**
 * Result returned by the `syncMcpRevocationIndex` host→worker RPC method.
 * Core strictly parses and verifies `mcpRevocationIndex` against its receipt schema.
 */
export interface McpBrokerSyncRevocationIndexResult {
  mcpRevocationIndex: unknown;
}

/**
 * Input for the `verifyMcpSubscriptionAuthority` host→worker RPC method.
 *
 * Security: `serialized` contains a live subscription authority `proof` token
 * and MUST NEVER be logged in plaintext.
 */
export interface McpBrokerVerifySubscriptionAuthorityParams {
  /** Authorizing principal subject identifier (user ID). */
  subject: string;
  /** Owning Paperclip company ID. */
  companyId: string;
  /** Canonical JSON-serialized subscription authority verification request payload. */
  serialized: string;
}

/**
 * Result returned by the `verifyMcpSubscriptionAuthority` host→worker RPC method.
 * Core strictly parses and verifies `authority` against local grant state.
 */
export interface McpBrokerVerifySubscriptionAuthorityResult {
  authority: unknown;
}

/**
 * Non-sensitive structured error metadata an MCP broker worker may attach to
 * thrown errors so the host preserves status/retry/rejection semantics without
 * leaking raw upstream messages, keys, or tokens.
 */
export interface McpBrokerErrorData {
  mcpBrokerError: true;
  brokerErrorCode: string;
  status?: number;
  retryAt?: number;
  brokerReason?: string;
}

const FIXED_PROTOCOL_CODE_PATTERN = /^[A-Z0-9_]{2,64}$/;

/**
 * Extracts only fixed, non-sensitive broker error metadata from an error thrown
 * by an MCP broker worker handler. Arbitrary messages, keys, tokens, URLs, and
 * unknown properties are discarded.
 */
export function mcpBrokerErrorData(err: unknown): McpBrokerErrorData | undefined {
  if (!err || typeof err !== "object") return undefined;
  const top = err as Record<string, unknown>;
  const nested = top.data && typeof top.data === "object" && !Array.isArray(top.data)
    ? (top.data as Record<string, unknown>)
    : null;
  const pick = (key: string) => (top[key] !== undefined ? top[key] : nested?.[key]);
  const rawCode = typeof top.brokerErrorCode === "string"
    ? top.brokerErrorCode
    : typeof nested?.brokerErrorCode === "string"
      ? nested.brokerErrorCode
      : typeof top.code === "string"
        ? top.code
        : typeof nested?.code === "string"
          ? nested.code
          : null;
  if (!rawCode || !FIXED_PROTOCOL_CODE_PATTERN.test(rawCode)) return undefined;
  const rawStatus = pick("status");
  const status = typeof rawStatus === "number"
    && Number.isInteger(rawStatus)
    && rawStatus >= 100
    && rawStatus <= 599
    ? rawStatus
    : undefined;
  const rawRetryAt = pick("retryAt");
  const parsedRetryAt = typeof rawRetryAt === "number" && Number.isFinite(rawRetryAt) && rawRetryAt >= 0
    ? rawRetryAt
    : typeof rawRetryAt === "string" && rawRetryAt.length <= 100
      ? Date.parse(rawRetryAt)
      : Number.NaN;
  const retryAt = Number.isFinite(parsedRetryAt) && parsedRetryAt >= 0
    ? parsedRetryAt
    : undefined;
  const rawReason = pick("brokerReason");
  const brokerReason = typeof rawReason === "string" && FIXED_PROTOCOL_CODE_PATTERN.test(rawReason)
    ? rawReason
    : undefined;
  return {
    mcpBrokerError: true,
    brokerErrorCode: rawCode,
    ...(status !== undefined ? { status } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(brokerReason !== undefined ? { brokerReason } : {}),
  };
}
