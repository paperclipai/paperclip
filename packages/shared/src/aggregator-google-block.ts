import { aggregatorAppIdentity } from "./aggregator-app-catalog.js";
import { connectionSourceSlug } from "./plugin-apps.js";
import { isRemoteMcpConnectorId } from "./remote-mcp-connectors.js";

/**
 * Remediation G-1: no Google app is offered or called through an aggregator
 * connection (Composio, Arcade, Executor, Zapier). The block is default-deny:
 * a Google-owned toolkit identity — the `google`, `youtube`, and `firebase`
 * identity prefixes plus explicit names like `gmail` — is refused on every
 * aggregator offering, listing, and call path. Native Google Workspace
 * connectors are keyed on their own source slugs and are never matched here.
 */

export const GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_REASON_CODE = "google_aggregator_toolkit_blocked";

export const GOOGLE_AGGREGATOR_TOOLKIT_BLOCKED_MESSAGE =
  "Google apps are not offered through aggregator connections. Connect Google through the native Google Workspace connector, or remove this Google app from the aggregator gateway. The aggregator was not called.";

/**
 * Google-owned toolkit identities that carry neither the `google` prefix nor
 * the `gmail` name: YouTube (including `youtube_transcript`) and Firebase.
 * Prefix matching is deliberate: a future `youtube-*` or `firebase-*` toolkit
 * is Google-owned too, and a false block is cheaper to unwind than a missed
 * Google app.
 */
const GOOGLE_TOOLKIT_IDENTITY_PREFIXES = ["google", "youtube", "firebase"];

/** Google-owned toolkits whose normalized identity carries no Google marker. */
const GOOGLE_TOOLKIT_IDENTITY_OVERRIDES = new Set(["gmail"]);

function metadataText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Default-deny Google identity check: Google-family prefixes plus explicit Google-owned names. */
export function isAggregatorGoogleToolkitIdentity(identity: string): boolean {
  return GOOGLE_TOOLKIT_IDENTITY_PREFIXES.some(prefix => identity.startsWith(prefix))
    || GOOGLE_TOOLKIT_IDENTITY_OVERRIDES.has(identity);
}

/** Toolkit or app slug, e.g. Composio `googlesheets`, Arcade `google-sheets`, `gmail`. */
export function isAggregatorGoogleToolkit(toolkit: string | null | undefined): boolean {
  if (!toolkit) return false;
  return isAggregatorGoogleToolkitIdentity(aggregatorAppIdentity(toolkit));
}

/**
 * Leading toolkit segment of an upstream tool name. Composio names tools
 * `GMAIL_SEND_EMAIL`, Arcade `Gmail_SendEmail` or `Gmail.SendEmail`; the first
 * `.`/`_`/`:` segment is the toolkit. Gateway-level meta tools (`COMPOSIO_*`)
 * keep their own identity and stay allowed.
 */
export function aggregatorToolkitFromToolName(toolName: string): string {
  return toolName.split(/[._:]/)[0] || toolName;
}

export function isAggregatorGoogleToolName(toolName: string | null | undefined): boolean {
  if (!toolName) return false;
  return isAggregatorGoogleToolkit(aggregatorToolkitFromToolName(toolName));
}

/**
 * Source identity of a connection, coalescing the application's metadata the
 * same way `toolSourceTemplateKeySql` does for the call path.
 */
export function aggregatorConnectionSourceTemplateKey(
  connection: {
    config?: Record<string, unknown> | null;
    transportConfig?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
  } | null | undefined,
  application?: { metadata?: Record<string, unknown> | null } | null,
): string | null {
  return connectionSourceSlug(connection ?? {})
    ?? metadataText(application?.metadata?.sourceTemplateKey)
    ?? metadataText(application?.metadata?.source);
}

/** True for aggregator-routed connections: Composio, Arcade, Executor, Zapier. */
export function isAggregatorConnectionSource(source: unknown): boolean {
  return isRemoteMcpConnectorId(source);
}

/** The G-1 deny check for one catalogued tool: an aggregator connection serving a Google toolkit. */
export function isAggregatorGoogleCatalogTool(
  connection: {
    config?: Record<string, unknown> | null;
    transportConfig?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
  } | null | undefined,
  toolName: string | null | undefined,
  application?: { metadata?: Record<string, unknown> | null } | null,
): boolean {
  return isRemoteMcpConnectorId(aggregatorConnectionSourceTemplateKey(connection, application))
    && isAggregatorGoogleToolName(toolName);
}