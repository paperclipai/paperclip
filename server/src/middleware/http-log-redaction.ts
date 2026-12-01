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
  // Linear key pasted in Settings → Connected sources.
  "reqBody.apiKey",
  // SimpleFIN Setup Token pasted in Connected sources → Finance (Mercury uses apiKey).
  "reqBody.setupToken",
  "reqBody.redirectUrl",
  "errorContext.details.credentials",
  // Texts webhook (/api/external-inbox/webhooks/sms/:token): the path token is
  // the credential and the body is a private message. The request logger
  // already replaces that URL with a placeholder and drops the body; these
  // cover any custom log that copies params or the parsed text.
  "req.params.token",
  "reqBody.text",
  "reqBody.message",
  "reqBody.body",
  "reqBody.content",
] as const;
