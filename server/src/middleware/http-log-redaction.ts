export const HTTP_LOG_REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-paperclip-source-run-token"]',
  "res.headers.location",
  'req.headers["proxy-authorization"]',
  "req.headers.cookie",
  // "set-cookie" is normally a response header; keep the request-side
  // path as defensive coverage in case a proxy forwards it inbound.
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  // Credential- and session-paired headers with no debugging value.
  'req.headers["x-csrf-token"]',
  'req.headers["x-xsrf-token"]',
  'req.headers["x-api-key"]',
  // Cloud proxy credentials and signed assertions authorize tenant access.
  'req.headers["x-paperclip-cloud-tenant-token"]',
  'req.headers["x-paperclip-cloud-session-id"]',
  'req.headers["x-paperclip-cloud-runtime-identity"]',
  'req.headers["x-paperclip-cloud-control"]',
  'req.headers["x-paperclip-cloud-inspection"]',
  // Runtime GitHub capabilities authorize credential acquisition for a live run.
  'req.headers["x-paperclip-github-capability"]',
  'req.headers["x-paperclip-runner-scope-token"]',
  // Agent tool-gateway sessions and headless queue claims are bearer tokens.
  'req.headers["x-paperclip-tool-gateway-token"]',
  'req.headers["x-paperclip-claim-token"]',
  // Telegram's optional webhook verification header is a reusable bearer
  // secret sent on every provider callback.
  'req.headers["x-telegram-bot-api-secret-token"]',
  // The structured failure logger adds a sanitized request-body copy under
  // `reqBody`. Keep the standard connector credential envelope covered again
  // at the final serialization boundary in case a future custom serializer
  // bypasses the recursive redactor.
  "reqBody.credentials",
  // The app-connect/reconnect body groups every provider credential under
  // `credentialValues`: a map of provider config paths
  // (`credentials.authorization`, `headers.X-Api-Key`) to the secret string for
  // each. The key names are chosen by the caller, so no fixed list of leaf
  // names can cover them. Redact the whole envelope instead.
  "reqBody.credentialValues",
  "reqBody.browserCode",
  "reqBody.redirectUrl",
  "errorContext.details.credentials",
] as const;

/**
 * Header names that look like they carry a credential. Fixed paths above cover
 * the known headers; this rule covers new or custom ones by name, so a new
 * credential header is redacted without anyone remembering to list it.
 */
const CREDENTIAL_HEADER_NAME_PATTERN = /token|auth|secret|session|cookie|signature|key/i;

export const REDACTED_HEADER_VALUE = "[Redacted]";

export function isCredentialHeaderName(name: string): boolean {
  return CREDENTIAL_HEADER_NAME_PATTERN.test(name);
}

export function redactCredentialHeaders(
  headers: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value !== undefined && isCredentialHeaderName(name) ? REDACTED_HEADER_VALUE : value,
    ]),
  );
}
