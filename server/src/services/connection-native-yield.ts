import {
  nativeConnectorYieldsToAggregators,
  type AppDefinition,
  type InstanceExperimentalSettings,
  type NativeConnectorYieldOverride,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { isCloudManagedInstance, type CloudInstanceEnv } from "./cloud-instance.js";

export const NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY = "PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES";
const CONNECTOR_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_OVERRIDE_ENTRIES = 128;
const MAX_OVERRIDE_BYTES = 16_384;

let overridesCache:
  | { raw: string | undefined; overrides: Record<string, NativeConnectorYieldOverride> | undefined }
  | undefined;

/**
 * Parses deployment-owned per-connector overrides for Cloud aggregator yielding.
 * Unset leaves connector defaults intact; invalid values log a warning (omitting
 * the raw value) and fall back to defaults.
 */
export function getNativeConnectorYieldOverrides(
  env: CloudInstanceEnv = process.env,
): Record<string, NativeConnectorYieldOverride> | undefined {
  const raw = env[NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY];
  if (overridesCache && overridesCache.raw === raw) return overridesCache.overrides;
  let overrides: Record<string, NativeConnectorYieldOverride> | undefined;
  if (raw !== undefined && raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = raw.length <= MAX_OVERRIDE_BYTES ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logger.warn(`${NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY} is invalid; using connector defaults`);
    } else {
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (
        entries.length > MAX_OVERRIDE_ENTRIES
        || entries.some(([slug, policy]) =>
          !CONNECTOR_SLUG_PATTERN.test(slug) || (policy !== "native" && policy !== "yield"))
      ) {
        logger.warn(`${NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY} is invalid; using connector defaults`);
      } else {
        overrides = Object.fromEntries(entries) as Record<string, NativeConnectorYieldOverride>;
      }
    }
  }
  overridesCache = { raw, overrides };
  return overrides;
}

/**
 * Decides, per discovery request, whether a native connector should yield new
 * setup to MCP aggregators: on Paperclip Cloud, respecting deployment overrides
 * first, then connector `preferNativeSetup` metadata, and otherwise yielding
 * when every setup path needs a customer-created OAuth app. This is the same
 * rule the Connectors catalog uses; it is synchronous and never contacts the
 * Cloud broker.
 */
export function createNativeConnectorYield(
  settings: Partial<InstanceExperimentalSettings>,
  env: CloudInstanceEnv = process.env,
) {
  const cloudManaged = isCloudManagedInstance(env);
  const overrides = cloudManaged ? getNativeConnectorYieldOverrides(env) : undefined;
  return (app: AppDefinition): boolean =>
    cloudManaged && nativeConnectorYieldsToAggregators(app, settings, { overrides });
}
