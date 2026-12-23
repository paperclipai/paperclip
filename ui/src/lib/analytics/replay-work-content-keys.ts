/**
 * Query keys for replay work-content visibility checks, kept apart from the
 * Apps page's keys so a reset masks replays without touching other screens.
 */
export const replayWorkContentQueryKeys = {
  all: ["replay-work-content"] as const,
  connections: (companyId: string) => ["replay-work-content", companyId, "connections"] as const,
  chatEndpoints: (companyId: string) => ["replay-work-content", companyId, "chat-endpoints"] as const,
};

/**
 * Activity that can add a Google or Slack source, by the family of the action
 * the server logs: a tool connection or app (`tool_connection.*`,
 * `tool_app.*`, `tool_example.*`, `tool_application.*`,
 * `connection_installs.*`), a model connection (`ai_connection.*`), a chat or
 * email channel (`chat_endpoint.*`, `chat_github.*`, `email_endpoint.*`), or
 * an imported company. Several routes add a connection row and some build the
 * action name at run time, so the check matches the whole family: a new
 * action re-checks without a change here. `LiveUpdatesProvider` resets the
 * check on these, so work content stays masked until the source lists load.
 */
const SOURCE_CHANGE_FAMILIES = [
  "tool_connection.",
  "tool_app.",
  "tool_example.",
  "tool_application.",
  "connection_installs.",
  "ai_connection.",
  "chat_endpoint.",
  "chat_github.",
  "email_endpoint.",
];

const SOURCE_CHANGE_ACTIONS = new Set(["company.imported"]);

/**
 * Frequent actions in those families that cannot add a source: health and
 * catalog checks, credential reads and refreshes, and incoming webhooks. A
 * re-check on each of them would mask work content over and over.
 */
const NOT_A_SOURCE_CHANGE = new Set([
  "tool_connection.health_check",
  "tool_connection.catalog_refresh",
  "tool_connection.credential_resolution",
  "tool_connection.webhook_processed",
  "ai_connection.credential_refreshed",
  "chat_endpoint.webhook_verified",
]);

export function isReplayWorkContentSourceChange(action: string | null | undefined): boolean {
  if (!action || NOT_A_SOURCE_CHANGE.has(action)) return false;
  return SOURCE_CHANGE_ACTIONS.has(action) || SOURCE_CHANGE_FAMILIES.some((family) => action.startsWith(family));
}
