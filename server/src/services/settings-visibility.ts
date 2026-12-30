import type { Request } from "express";
import { type InstanceFeatureKey, experimentalSettingKey, INSTANCE_FEATURE_KEYS, parseHiddenSettingsList } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  getLiveManagedConfigGeneration,
  getManagedInstanceConfig,
  MANAGED_CONFIG_ENV_KEY,
  type ManagedInstanceConfig,
} from "./managed-config.js";

/**
 * Operator-hidden settings, from the `PAPERCLIP_HIDDEN_SETTINGS` env var
 * (comma-separated keys from the shared settings-visibility registry). Unknown
 * keys are warned about once and ignored so one list can be rolled across a
 * fleet of mixed app versions without refusing boot on older images.
 */
export const HIDDEN_SETTINGS_ENV_KEY = "PAPERCLIP_HIDDEN_SETTINGS";

/**
 * Optional operator-configured list of experimental feature keys exposed in the
 * UI (comma-separated feature keys). When set (or when `visibleExperimentalSettings`
 * is declared in `PAPERCLIP_MANAGED_CONFIG`), Core exposes those experimental
 * controls even when `instance.experimental` or `instance.experimental.*` is hidden.
 */
export const VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY = "PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS";

export type HiddenSettingsEnv = Record<string, string | undefined>;

export function hasExperimentalFeatureGrant(
  actor: Request["actor"],
  key: InstanceFeatureKey,
  env: HiddenSettingsEnv = process.env,
): boolean {
  if (actor.type !== "board" || !actor.userId || actor.supportSession) return false;
  if (actor.source !== "session" && actor.source !== "cloud_tenant") return false;
  if (actor.source === "cloud_tenant" && actor.experimentalFeatureGrants?.includes(key)) return true;
  const raw = env.PAPERCLIP_EXPERIMENTAL_FEATURE_GRANTS;
  if (!raw) return false;
  try {
    const ids: unknown = JSON.parse(raw)?.[key];
    return Array.isArray(ids) && ids.every(id => typeof id === "string") && ids.includes(actor.userId);
  } catch {
    return false;
  }
}

export type ResolvedVisibleExperimentalSettings =
  | { configured: true; keys: ReadonlySet<string> }
  | { configured: false };

const KNOWN_EXPERIMENTAL_FEATURE_KEYS: ReadonlySet<string> = new Set(INSTANCE_FEATURE_KEYS);

function parseCommaSeparatedKeys(raw: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export function resolveVisibleExperimentalSettingsForManagedConfig(
  managedConfig: ManagedInstanceConfig | null,
  env: HiddenSettingsEnv = process.env,
): ResolvedVisibleExperimentalSettings {
  if (managedConfig?.visibleExperimentalSettings !== undefined) {
    return {
      configured: true,
      keys: new Set(managedConfig.visibleExperimentalSettings),
    };
  }

  const rawVisible = env[VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY];
  if (rawVisible !== undefined) {
    return {
      configured: true,
      keys: new Set(parseCommaSeparatedKeys(rawVisible)),
    };
  }

  return { configured: false };
}

export function resolveVisibleExperimentalSettings(
  env: HiddenSettingsEnv = process.env,
): ResolvedVisibleExperimentalSettings {
  const rawManaged = env[MANAGED_CONFIG_ENV_KEY];
  const hasLiveOverlay = env === process.env && getLiveManagedConfigGeneration() > 0;
  let managedConfig: ManagedInstanceConfig | null = null;
  if ((rawManaged !== undefined && rawManaged.trim().length > 0) || hasLiveOverlay) {
    try {
      managedConfig = getManagedInstanceConfig(env);
    } catch {
      // Malformed PAPERCLIP_MANAGED_CONFIG fails closed at startup/instanceSettingsService.
    }
  }
  return resolveVisibleExperimentalSettingsForManagedConfig(managedConfig, env);
}

let cache: {
  raw: string | undefined;
  rawManaged: string | undefined;
  rawVisible: string | undefined;
  liveGeneration: number;
  hidden: ReadonlySet<string>;
} | null = null;

export function getHiddenSettings(
  env: HiddenSettingsEnv = process.env,
): ReadonlySet<string> {
  const raw = env[HIDDEN_SETTINGS_ENV_KEY];
  const rawManaged = env[MANAGED_CONFIG_ENV_KEY];
  const rawVisible = env[VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY];
  const liveGeneration = env === process.env ? getLiveManagedConfigGeneration() : 0;
  if (
    cache
    && cache.raw === raw
    && cache.rawManaged === rawManaged
    && cache.rawVisible === rawVisible
    && cache.liveGeneration === liveGeneration
  ) {
    return cache.hidden;
  }

  const { hidden, unknown } = parseHiddenSettingsList(raw);
  if (unknown.length > 0) {
    logger.warn(
      { unknownKeys: unknown },
      `${HIDDEN_SETTINGS_ENV_KEY} contains unknown keys; they are ignored`,
    );
  }

  const explicitVisible = resolveVisibleExperimentalSettings(env);
  if (explicitVisible.configured) {
    const knownVisible = new Set<string>();
    const unknownVisible: string[] = [];
    for (const key of explicitVisible.keys) {
      if (KNOWN_EXPERIMENTAL_FEATURE_KEYS.has(key)) {
        knownVisible.add(key);
      } else {
        unknownVisible.push(key);
      }
    }
    if (unknownVisible.length > 0) {
      logger.warn(
        { unknownKeys: unknownVisible },
        `${VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY} contains unknown experimental keys; they are ignored`,
      );
    }
    if (knownVisible.size === 0) {
      cache = { raw, rawManaged, rawVisible, liveGeneration, hidden: new Set(hidden) };
      return cache.hidden;
    }
    const isVisibleExperimental = (key: string) =>
      key === "instance.experimental"
      || (key.startsWith("instance.experimental.") && knownVisible.has(key.slice("instance.experimental.".length)));
    const expanded = hidden.includes("instance.experimental")
      ? [...hidden, ...INSTANCE_FEATURE_KEYS.map(experimentalSettingKey)]
      : hidden;
    cache = {
      raw,
      rawManaged,
      rawVisible,
      liveGeneration,
      hidden: new Set(expanded.filter((key) => !isVisibleExperimental(key))),
    };
    return cache.hidden;
  }

  cache = {
    raw,
    rawManaged,
    rawVisible,
    liveGeneration,
    hidden: new Set(hidden),
  };
  return cache.hidden;
}
