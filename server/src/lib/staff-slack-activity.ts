// Provider errors can contain message text and credentials under arbitrary keys.
// Expose a closed vocabulary instead of relying on named-field redaction.
const errorCodes = [
  "missing_scope", "not_in_channel", "channel_not_found", "invalid_auth",
  "token_revoked", "account_inactive", "ratelimited", "restricted_action", "is_archived",
] as const;

export function slackActivityDiagnostic(kind: "delivery" | "publication", detail: string | null | undefined) {
  const code = errorCodes.find(code =>
    new RegExp(`(^|[^a-zA-Z0-9_])${code}($|[^a-zA-Z0-9_])`).test(detail ?? ""),
  );
  return {
    summary: kind === "delivery" ? "Slack message delivery" : "Slack message publication",
    detail: code ? `Slack error: ${code}` : detail ? "Connector reported an error; protected details omitted" : null,
  };
}
