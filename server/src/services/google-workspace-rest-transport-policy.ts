/**
 * Build-time policy for the `paperclip_rest` Google transport fallback.
 *
 * Remediation G-3 ([PAP-59]): the Paperclip server must not call Google's REST
 * APIs directly for Gmail, Drive, Docs, Sheets, Slides or Calendar in
 * third-party/hosted builds — an AI-driven tool must go through Google's
 * Workspace MCP servers (the Workspace AI Tools Addendum).
 *
 * `GOOGLE_WORKSPACE_TOOL_TRANSPORT` in `@paperclipai/shared` is a plain source
 * constant, but a constant alone is not a block: a mutated or removed entry,
 * or a future code path, could still route a call to the REST implementations.
 * So every runtime path that can select `paperclip_rest` — catalog discovery,
 * gateway dispatch, the advertised tool definitions and the REST adapter
 * itself — checks `googleWorkspaceRestTransportEnabled()` before it touches a
 * REST tool. A blocked attempt returns an explicit blocked error and is
 * recorded and audited like any other Paperclip refusal, before any network
 * call.
 *
 * Fail-closed rules:
 *
 * - The decision is the source constant below. Flipping it is a reviewed code
 *   change; no environment variable, instance setting, database row, API or
 *   request can enable the fallback.
 * - Only a literal `true` enables it; anything else fails closed.
 * - Third-party and hosted builds ship the default `false`. Re-enabling
 *   requires a written legal exception and a new review (the G-3 rollback
 *   rules: deliberately no runtime switch; emergency containment is the
 *   global Google kill switch).
 */
export const GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED: boolean = false;

/** Stable code agents and the activity log see when a REST-routed call is blocked. */
export const GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_CODE = "google_rest_transport_blocked";

export const GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_MESSAGE =
  "This Google Workspace action routes to Paperclip's REST fallback, which this build blocks. Nothing was sent to Google.";

/** Backstop: thrown by the REST adapter when a call reaches it on a blocked build. */
export class GoogleWorkspaceRestTransportBlockedError extends Error {
  readonly service: string;
  readonly code = GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_CODE;

  constructor(service: string) {
    super(GOOGLE_WORKSPACE_REST_TRANSPORT_BLOCKED_MESSAGE);
    this.name = "GoogleWorkspaceRestTransportBlockedError";
    this.service = service;
  }
}

export function googleWorkspaceRestTransportEnabled(): boolean {
  return GOOGLE_WORKSPACE_REST_TRANSPORT_BUILD_ENABLED === true;
}