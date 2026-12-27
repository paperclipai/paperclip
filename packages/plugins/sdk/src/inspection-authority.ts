import type { InspectionQuery } from "@paperclipai/shared";

/**
 * Generic read-only operator inspection authority RPC contracts for
 * operator-trusted plugins declaring the `"inspection.authority.provide"`
 * capability.
 *
 * Security & redaction:
 * - Selection is strictly restricted by the host to operator-managed
 *   auto-installed plugins (`PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`)
 *   whose per-company setting `pluginCompanySettings.enabled !== false`.
 * - Core always owns query parsing, read-only database execution,
 *   secret/credential redaction, company-scope enforcement, and response
 *   byte-size bounds.
 * - Requests for `authorizeInspectionRead` and `authorizeInspectionLiveness`
 *   carry caller request headers (which may include single-use signed permit
 *   tokens). Host and worker processes MUST NEVER log parameters, responses,
 *   or raw error payloads of these RPCs in plaintext.
 */

/**
 * Non-sensitive audit metadata returned by an inspection authority plugin for
 * structured host audit logging.
 */
export interface InspectionAuthorityAuditContext {
  /** Stable external grant identifier for structured audit correlation. */
  grantId?: string | null;
  /** Stable external request identifier for structured audit correlation. */
  requestId?: string | null;
  /** Identifier of the external operator or principal requesting inspection. */
  subjectId?: string | null;
  /** Optional external run identifier bound to the inspection request. */
  runId?: string | null;
  /** Optional non-secret signing key identifier or credential fingerprint. */
  keyId?: string | null;
}

/**
 * Input for the `authorizeInspectionRead` host→worker RPC method.
 *
 * Security: `headers` may carry single-use signed permit tokens and MUST NEVER
 * be logged in plaintext.
 */
export interface InspectionAuthorizeReadParams {
  /** Request path relative to the inspection endpoint mount (e.g. `"/read"`, `"/read-v2"`, `"/read-v3"`). */
  requestPath: string;
  /** Validated, read-only inspection query parsed by Core. */
  query: InspectionQuery;
  /** Canonical JSON encoding of `query` for cryptographic permit binding verification. */
  canonicalQuery: string;
  /**
   * Normalized lowercase request headers (excluding `authorization`, `cookie`,
   * `proxy-authorization`, and `set-cookie`).
   * Sensitive: never log.
   */
  headers: Record<string, string>;
}

/**
 * Result returned by the `authorizeInspectionRead` host→worker RPC method.
 */
export interface InspectionAuthorizeReadResult {
  /** Must be strictly `true` for Core to execute the read-only inspection query. */
  allowed: boolean;
  /**
   * Optional HTTP denial status when `allowed` is `false`.
   * Core accepts only `401` or `403`; any other value defaults to `403`.
   */
  statusCode?: 401 | 403;
  /** Optional fixed, non-sensitive denial code (e.g. `"INVALID_PERMIT"`). */
  code?: string;
  /** Optional safe, non-sensitive denial message (never contains tokens or secrets). */
  reason?: string;
  /**
   * Optional company scope enforced by the verified permit.
   * When present and non-null, Core verifies `query.companyId === scopedCompanyId`
   * (fail-closed if omitted or mismatched).
   */
  scopedCompanyId?: string | null;
  /**
   * Optional maximum serialized response size in bytes for this authorized read.
   * Core clamps this to `[1024, MAX_INSPECTION_RESPONSE_BYTES]`.
   */
  maxResponseBytes?: number;
  /** Optional non-sensitive audit metadata for host structured audit logs. */
  audit?: InspectionAuthorityAuditContext;
}

/**
 * Target run identity for an inspection run-liveness query.
 */
export interface InspectionLivenessTarget {
  companyId: string;
  agentId: string;
  runId: string;
}

/**
 * Input for the `authorizeInspectionLiveness` host→worker RPC method.
 *
 * Security: `headers` may carry signed liveness verification tokens and MUST
 * NEVER be logged in plaintext.
 */
export interface InspectionAuthorizeLivenessParams {
  /** Request path relative to the inspection endpoint mount (e.g. `"/run-liveness"`). */
  requestPath: string;
  /** Validated target run-liveness question parsed from the request body. */
  target: InspectionLivenessTarget;
  /** Canonical JSON encoding of `target` for cryptographic binding verification. */
  canonicalTarget: string;
  /**
   * Normalized lowercase request headers (excluding `authorization`, `cookie`,
   * `proxy-authorization`, and `set-cookie`).
   * Sensitive: never log.
   */
  headers: Record<string, string>;
}

/**
 * Result returned by the `authorizeInspectionLiveness` host→worker RPC method.
 */
export interface InspectionAuthorizeLivenessResult {
  /** Must be strictly `true` for Core to execute the read-only liveness check. */
  allowed: boolean;
  /**
   * Optional HTTP denial status when `allowed` is `false`.
   * Core accepts only `401` or `403`; any other value defaults to `403`.
   */
  statusCode?: 401 | 403;
  /** Optional fixed, non-sensitive denial code. */
  code?: string;
  /** Optional safe, non-sensitive denial message. */
  reason?: string;
  /** Optional non-sensitive audit metadata for host structured audit logs. */
  audit?: InspectionAuthorityAuditContext;
}

/**
 * Input for the optional `formatInspectionResponse` host→worker RPC method.
 *
 * Core passes only the already-redacted, size-bounded result produced by its
 * read-only inspection query layer.
 */
export interface InspectionFormatResponseParams {
  /** Request path relative to the inspection endpoint mount. */
  requestPath: string;
  /** Validated, read-only inspection query that produced `result`. */
  query: InspectionQuery;
  /** Already-redacted, size-bounded result produced by Core's read-only query layer. */
  result: unknown;
  /** Maximum serialized byte length permitted for the formatted response. */
  maxResponseBytes: number;
  /** Optional non-sensitive audit metadata returned by `authorizeInspectionRead`. */
  audit?: InspectionAuthorityAuditContext;
}

/**
 * Result returned by the optional `formatInspectionResponse` host→worker RPC method.
 */
export interface InspectionFormatResponseResult {
  /**
   * Formatted response payload. Serialized as JSON when `contentType` is
   * `"application/json"` (default) or sent verbatim as a UTF-8 string when
   * `contentType` is `"text/plain; charset=utf-8"`.
   */
  body: unknown;
  /**
   * Allowed response content type. Core strictly restricts this to
   * `"application/json"` or `"text/plain; charset=utf-8"`.
   */
  contentType?: "application/json" | "text/plain; charset=utf-8";
}
