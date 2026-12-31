import {
  nativeConnectorYieldsToAggregators,
  type AppDefinition,
  type InstanceExperimentalSettings,
  type NativeConnectorYieldOverride,
} from "@paperclipai/shared";
import {
  deriveLegacyCloudHostHealthContracts,
  getCloudStackContext,
  type CloudInstanceEnv,
} from "./cloud-instance.js";
import {
  NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY,
  resolveHostHealthContracts,
} from "./host-health-config.js";

export { NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY };

/**
 * Resolves deployment-owned per-connector overrides for aggregator yielding from
 * `PAPERCLIP_HOST_HEALTH_CONFIG.connectorPolicy.yieldOverrides` layered over
 * `PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES`.
 * Unset leaves connector defaults intact; invalid values log a warning (omitting
 * the raw value) and fall back to defaults.
 */
export function getNativeConnectorYieldOverrides(
  env: CloudInstanceEnv = process.env,
): Record<string, NativeConnectorYieldOverride> | undefined {
  const context = getCloudStackContext(env);
  return resolveHostHealthContracts(env, {
    legacyFallback: context ? deriveLegacyCloudHostHealthContracts(context) : undefined,
  }).connectorPolicy?.yieldOverrides;
}

/**
 * Decides, per discovery request, whether a native connector should yield new
 * setup to MCP aggregators using the exact same resolved `connectorPolicy` that
 * `GET /api/health` advertises to the Connectors catalog: respecting
 * `yieldCustomerOAuthToAggregators`, then deployment overrides, then connector
 * `preferNativeSetup` metadata, and otherwise yielding when every setup path
 * needs a customer-created OAuth app. Synchronous and never contacts the broker.
 */
export function createNativeConnectorYield(
  settings: Partial<InstanceExperimentalSettings>,
  env: CloudInstanceEnv = process.env,
) {
  const context = getCloudStackContext(env);
  const { connectorPolicy } = resolveHostHealthContracts(env, {
    legacyFallback: context ? deriveLegacyCloudHostHealthContracts(context) : undefined,
  });
  const yieldEnabled = connectorPolicy?.yieldCustomerOAuthToAggregators === true;
  const overrides = yieldEnabled ? connectorPolicy?.yieldOverrides : undefined;
  return (app: AppDefinition): boolean =>
    yieldEnabled && nativeConnectorYieldsToAggregators(app, settings, { overrides });
}
