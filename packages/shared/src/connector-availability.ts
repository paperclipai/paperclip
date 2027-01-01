import {
  connectionMethodAcceptsCustomerOAuthClient,
  connectionMethodSupportsAutomaticOAuth,
  getAvailableConnectionMethods,
} from "./app-definitions.js";
import type { AppDefinition, ConnectionMethodDef } from "./types/app-definition.js";
import type { InstanceExperimentalSettings } from "./types/instance.js";

export type ExperimentalChatFeatureKey =
  | "enableChatConnectors"
  | "enableMicrosoftTeamsBot"
  | "enableTelegramBot";

const ALWAYS_ENABLED_CHAT_PROVIDERS = new Set([
  "agentmail",
  "github",
  "github-code-review-bot",
  "speko",
]);

const DEDICATED_CHAT_PROVIDER_FEATURES: Readonly<Record<string, ExperimentalChatFeatureKey>> = {
  "microsoft-teams": "enableMicrosoftTeamsBot",
  "microsoft-teams-bot": "enableMicrosoftTeamsBot",
  telegram: "enableTelegramBot",
};

export function chatProviderExperimentalFeatureKey(
  providerOrSlug: string | null | undefined,
): ExperimentalChatFeatureKey | null {
  if (!providerOrSlug) return "enableChatConnectors";
  if (ALWAYS_ENABLED_CHAT_PROVIDERS.has(providerOrSlug)) return null;
  return DEDICATED_CHAT_PROVIDER_FEATURES[providerOrSlug] ?? "enableChatConnectors";
}

export function isChatProviderEnabled(
  providerOrSlug: string | null | undefined,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
): boolean {
  const featureKey = chatProviderExperimentalFeatureKey(providerOrSlug);
  if (featureKey === null) return true;
  if (featureKey === "enableTelegramBot") {
    return (
      settings?.enableTelegramBot === true ||
      (settings?.enableTelegramBot === undefined && settings?.enableChatConnectors === true)
    );
  }
  return settings?.[featureKey] === true;
}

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
  return isChatProviderEnabled(method.provider, settings);
}

/** Deployment-owned per-slug override for Cloud aggregator yielding. */
export type NativeConnectorYieldOverride = "native" | "yield";

export interface NativeConnectorYieldOptions {
  /**
   * Optional deployment-owned per-slug overrides (`"native"` keeps new setup on
   * the native connector; `"yield"` lets customer-OAuth-only connectors yield to
   * aggregators even when `app.preferNativeSetup` is true).
   */
  overrides?: Readonly<Record<string, NativeConnectorYieldOverride>> | null;
}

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
 * connector to MCP aggregators on Cloud. Respects deployment overrides first,
 * then the connector's `preferNativeSetup` metadata, and otherwise yields when
 * every setup path requires a customer-created OAuth app.
 */
export function nativeConnectorYieldsToAggregators(
  app: AppDefinition | null | undefined,
  settings: Partial<InstanceExperimentalSettings> | null | undefined,
  options?: NativeConnectorYieldOptions | null,
): boolean {
  if (!app) return false;
  const override = options?.overrides?.[app.slug];
  if (override === "native") return false;
  if (override === "yield") return nativeConnectorRequiresCustomerOAuthApp(app, settings);
  if (app.preferNativeSetup) return false;
  return nativeConnectorRequiresCustomerOAuthApp(app, settings);
}
