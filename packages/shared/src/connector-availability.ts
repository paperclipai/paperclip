import {
  connectionMethodAcceptsCustomerOAuthClient,
  connectionMethodSupportsAutomaticOAuth,
  getAvailableConnectionMethods,
} from "./app-definitions.js";
import type { AppDefinition, ConnectionMethodDef } from "./types/app-definition.js";
import type { InstanceExperimentalSettings } from "./types/instance.js";

export function isConnectorFeatureEnabled(
  app: Pick<AppDefinition, "experimentalFeatureKey"> | null | undefined,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
): boolean {
  return !app?.experimentalFeatureKey || settings?.[app.experimentalFeatureKey] === true;
}

function channelMethodEnabled(
  method: ConnectionMethodDef,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
): boolean {
  if (method.provider === "agentmail" || method.provider === "github") return true;
  return settings?.enableChatConnectors === true;
}

/** Native connectors that must never yield new setup to MCP aggregators. */
const NATIVE_ONLY_CONNECTOR_SLUGS = new Set(["slack", "slackbot"]);

/**
 * True when every setup path of a native connector first needs the customer to
 * create an OAuth app with the provider (no dynamic registration and no enabled
 * chat setup). A connector that declares a Paperclip Cloud managed method is
 * never flagged: whether its broker profile is live is a runtime fact, and a
 * failed or slow capability read must not change setup routes.
 */
export function nativeConnectorRequiresCustomerOAuthApp(
  app: AppDefinition | null | undefined,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
): boolean {
  if (!app || !isConnectorFeatureEnabled(app, settings)) return false;
  if (app.methods.some((method) => method.oauthStrategy === "paperclip_cloud_connector"
    || method.oauthStrategy === "paperclip_id_connector")) return false;
  const methods = getAvailableConnectionMethods(app).filter((method) => method.purpose !== "ai"
    && (method.purpose !== "channel" || channelMethodEnabled(method, settings)));
  return methods.length > 0 && methods.every((method) => method.purpose !== "channel"
    && connectionMethodAcceptsCustomerOAuthClient(method)
    && !connectionMethodSupportsAutomaticOAuth(method));
}

/**
 * True when catalog and agent discovery should yield new setup of this native
 * connector to MCP aggregators on Cloud. Slack and Slackbot always stay native.
 */
export function nativeConnectorYieldsToAggregators(
  app: AppDefinition | null | undefined,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
): boolean {
  if (!app || NATIVE_ONLY_CONNECTOR_SLUGS.has(app.slug)) return false;
  return nativeConnectorRequiresCustomerOAuthApp(app, settings);
}
