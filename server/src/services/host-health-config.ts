import type { NativeConnectorYieldOverride } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type { CloudInstanceEnv } from "./cloud-instance.js";

export const HOST_HEALTH_CONFIG_ENV_KEY = "PAPERCLIP_HOST_HEALTH_CONFIG";
export const EXTERNAL_SIGN_OUT_URL_ENV_KEY = "PAPERCLIP_EXTERNAL_SIGN_OUT_URL";
export const NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY = "PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES";

const MAX_CONFIG_BYTES = 16_384;
const MAX_LABEL_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 500;
const MAX_OVERRIDE_ENTRIES = 128;
const CONNECTOR_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface HostHealthAuthConfig {
  externalSignInUrl?: string | null;
  externalSignOutUrl?: string | null;
  providerLabel?: string | null;
}

export interface HostHealthCompanyCreationConfig {
  mode: "local" | "external" | "unavailable";
  externalUrl?: string | null;
  unavailableMessage?: string | null;
}

export interface HostHealthFeaturesConfig {
  companyCreation?: HostHealthCompanyCreationConfig;
  organizationPortfolioUrl?: string | null;
  companyRenameRenumbersPrefix?: boolean;
  managedByLabel?: string | null;
  managedRuntime?: boolean;
  managedOAuthBroker?: boolean;
  trialInferenceAvailable?: boolean;
}

export interface HostHealthConnectorPolicyConfig {
  yieldCustomerOAuthToAggregators?: boolean;
  yieldOverrides?: Record<string, NativeConnectorYieldOverride>;
}

export interface HostHealthContracts {
  auth?: HostHealthAuthConfig;
  features?: HostHealthFeaturesConfig;
  connectorPolicy?: HostHealthConnectorPolicyConfig;
}

let configCache:
  | { raw: string | undefined; parsed: HostHealthContracts | undefined }
  | undefined;

let envOverridesCache:
  | { raw: string | undefined; overrides: Record<string, NativeConnectorYieldOverride> | undefined }
  | undefined;

/**
 * Parses deployment-owned per-connector overrides from `PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES`.
 * Unset leaves connector defaults intact; invalid values log a warning (omitting
 * the raw value) and fall back to defaults.
 */
export function getEnvNativeConnectorYieldOverrides(
  env: CloudInstanceEnv = process.env,
): Record<string, NativeConnectorYieldOverride> | undefined {
  const raw = env[NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY];
  if (envOverridesCache && envOverridesCache.raw === raw) return envOverridesCache.overrides;
  let overrides: Record<string, NativeConnectorYieldOverride> | undefined;
  if (raw !== undefined && raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = raw.length <= MAX_CONFIG_BYTES ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logger.warn(`${NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY} is invalid; using connector defaults`);
    } else {
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (
        entries.length > MAX_OVERRIDE_ENTRIES ||
        entries.some(
          ([slug, policy]) =>
            !CONNECTOR_SLUG_PATTERN.test(slug) || (policy !== "native" && policy !== "yield"),
        )
      ) {
        logger.warn(`${NATIVE_CONNECTOR_YIELD_OVERRIDES_ENV_KEY} is invalid; using connector defaults`);
      } else {
        overrides = Object.fromEntries(entries) as Record<string, NativeConnectorYieldOverride>;
      }
    }
  }
  envOverridesCache = { raw, overrides };
  return overrides;
}

export function resolveSafeHttpUrl(rawUrl: string | null | undefined, relativePath?: string): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const url = relativePath !== undefined ? new URL(relativePath, trimmed) : new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function resolveSafeSignOutUrl(rawTarget: string | null | undefined): string | null {
  const trimmed = rawTarget?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || /[\\\x00-\x20]/.test(trimmed)) return null;
    try {
      const url = new URL(trimmed, "https://tenant.invalid");
      if (url.origin !== "https://tenant.invalid" || url.pathname.startsWith("//")) return null;
      return `${url.pathname}${url.search}${url.hash}`;
    } catch {
      return null;
    }
  }
  return resolveSafeHttpUrl(trimmed);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeBoundedString(value: unknown, maxLength: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function parseYieldOverrides(raw: unknown): Record<string, NativeConnectorYieldOverride> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const entries = Object.entries(raw);
  if (
    entries.length === 0 ||
    entries.length > MAX_OVERRIDE_ENTRIES ||
    entries.some(
      ([slug, policy]) => !CONNECTOR_SLUG_PATTERN.test(slug) || (policy !== "native" && policy !== "yield"),
    )
  ) {
    logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.connectorPolicy.yieldOverrides is invalid; ignoring overrides`);
    return undefined;
  }
  return Object.fromEntries(entries) as Record<string, NativeConnectorYieldOverride>;
}

function parseAuthConfig(raw: unknown): HostHealthAuthConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const auth: HostHealthAuthConfig = {};

  if ("externalSignInUrl" in raw) {
    if (raw.externalSignInUrl === null) {
      auth.externalSignInUrl = null;
    } else if (typeof raw.externalSignInUrl === "string") {
      const safe = resolveSafeHttpUrl(raw.externalSignInUrl);
      if (!safe) {
        logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.auth.externalSignInUrl is unsafe or invalid; failing closed`);
      }
      auth.externalSignInUrl = safe;
    } else {
      logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.auth.externalSignInUrl has invalid type; failing closed`);
      auth.externalSignInUrl = null;
    }
  }

  if ("externalSignOutUrl" in raw) {
    if (raw.externalSignOutUrl === null) {
      auth.externalSignOutUrl = null;
    } else if (typeof raw.externalSignOutUrl === "string") {
      const safe = resolveSafeSignOutUrl(raw.externalSignOutUrl);
      if (safe) {
        auth.externalSignOutUrl = safe;
      } else {
        logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.auth.externalSignOutUrl is unsafe or invalid; ignoring`);
      }
    }
  }

  if ("providerLabel" in raw) {
    const label = normalizeBoundedString(raw.providerLabel, MAX_LABEL_LENGTH);
    if (label !== undefined) auth.providerLabel = label;
  }

  return Object.keys(auth).length > 0 ? auth : undefined;
}

function parseCompanyCreationConfig(raw: unknown): HostHealthCompanyCreationConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const mode = raw.mode;
  if (mode !== "local" && mode !== "external" && mode !== "unavailable") {
    logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.features.companyCreation.mode is invalid; ignoring`);
    return undefined;
  }

  const unavailableMessage = normalizeBoundedString(raw.unavailableMessage, MAX_MESSAGE_LENGTH);

  if (mode === "local") {
    return { mode: "local" };
  }

  if (mode === "external") {
    const safeUrl = typeof raw.externalUrl === "string" ? resolveSafeHttpUrl(raw.externalUrl) : null;
    if (safeUrl) {
      return {
        mode: "external",
        externalUrl: safeUrl,
        ...(unavailableMessage !== undefined ? { unavailableMessage } : {}),
      };
    }
    logger.warn(
      `${HOST_HEALTH_CONFIG_ENV_KEY}.features.companyCreation.externalUrl is unsafe or missing; marking unavailable`,
    );
    return {
      mode: "unavailable",
      externalUrl: null,
      ...(unavailableMessage !== undefined ? { unavailableMessage } : {}),
    };
  }

  return {
    mode: "unavailable",
    externalUrl: null,
    ...(unavailableMessage !== undefined ? { unavailableMessage } : {}),
  };
}

function parseFeaturesConfig(raw: unknown): HostHealthFeaturesConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const features: HostHealthFeaturesConfig = {};

  if ("companyCreation" in raw) {
    const companyCreation = parseCompanyCreationConfig(raw.companyCreation);
    if (companyCreation) features.companyCreation = companyCreation;
  }

  if ("organizationPortfolioUrl" in raw) {
    if (raw.organizationPortfolioUrl === null) {
      features.organizationPortfolioUrl = null;
    } else if (typeof raw.organizationPortfolioUrl === "string") {
      const safe = resolveSafeHttpUrl(raw.organizationPortfolioUrl);
      if (!safe) {
        logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY}.features.organizationPortfolioUrl is unsafe or invalid; ignoring`);
      }
      features.organizationPortfolioUrl = safe;
    }
  }

  if (typeof raw.companyRenameRenumbersPrefix === "boolean") {
    features.companyRenameRenumbersPrefix = raw.companyRenameRenumbersPrefix;
  }
  if ("managedByLabel" in raw) {
    const label = normalizeBoundedString(raw.managedByLabel, MAX_LABEL_LENGTH);
    if (label !== undefined) features.managedByLabel = label;
  }
  if (typeof raw.managedRuntime === "boolean") {
    features.managedRuntime = raw.managedRuntime;
  }
  if (typeof raw.managedOAuthBroker === "boolean") {
    features.managedOAuthBroker = raw.managedOAuthBroker;
  }
  if (typeof raw.trialInferenceAvailable === "boolean") {
    features.trialInferenceAvailable = raw.trialInferenceAvailable;
  }

  return Object.keys(features).length > 0 ? features : undefined;
}

function parseConnectorPolicyConfig(raw: unknown): HostHealthConnectorPolicyConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const policy: HostHealthConnectorPolicyConfig = {};
  if (typeof raw.yieldCustomerOAuthToAggregators === "boolean") {
    policy.yieldCustomerOAuthToAggregators = raw.yieldCustomerOAuthToAggregators;
  }
  if ("yieldOverrides" in raw) {
    const overrides = parseYieldOverrides(raw.yieldOverrides);
    if (overrides) policy.yieldOverrides = overrides;
  }
  return Object.keys(policy).length > 0 ? policy : undefined;
}

/**
 * Parses operator-supplied generic host health contracts from `PAPERCLIP_HOST_HEALTH_CONFIG`.
 * Unset or blank returns `undefined` so unconfigured self-hosted deployments keep byte-identical
 * `/api/health` responses. Invalid JSON or unsafe URLs log a warning without leaking raw values.
 */
export function getConfiguredHostHealthContracts(
  env: CloudInstanceEnv = process.env,
): HostHealthContracts | undefined {
  const raw = env[HOST_HEALTH_CONFIG_ENV_KEY];
  if (configCache && configCache.raw === raw) return configCache.parsed;

  let parsed: HostHealthContracts | undefined;
  if (raw !== undefined && raw.trim() !== "") {
    let doc: unknown;
    try {
      doc = raw.length <= MAX_CONFIG_BYTES ? JSON.parse(raw) : null;
    } catch {
      doc = null;
    }
    if (!isPlainObject(doc)) {
      logger.warn(`${HOST_HEALTH_CONFIG_ENV_KEY} is invalid; ignoring host health config`);
    } else {
      const auth = parseAuthConfig(doc.auth);
      const features = parseFeaturesConfig(doc.features);
      const connectorPolicy = parseConnectorPolicyConfig(doc.connectorPolicy);
      if (auth || features || connectorPolicy) {
        parsed = {
          ...(auth ? { auth } : {}),
          ...(features ? { features } : {}),
          ...(connectorPolicy ? { connectorPolicy } : {}),
        };
      }
    }
  }

  configCache = { raw, parsed };
  return parsed;
}

/**
 * Resolves effective host-neutral `/api/health` contracts by layering explicit
 * operator configuration (`PAPERCLIP_HOST_HEALTH_CONFIG`, `PAPERCLIP_EXTERNAL_SIGN_OUT_URL`,
 * `PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES`) over an optional legacy fallback.
 * Explicit generic host config always takes precedence over legacy fallback values.
 */
export function resolveHostHealthContracts(
  env: CloudInstanceEnv = process.env,
  options: {
    legacyFallback?: HostHealthContracts;
    /**
     * When true, `POST /api/companies` forbids local organization creation on
     * this deployment. Explicit config never advertises `companyCreation.mode: "local"`,
     * falling back to a non-local fallback or `{ mode: "unavailable", externalUrl: null }`.
     */
    localCompanyCreationForbidden?: boolean;
  } = {},
): HostHealthContracts {
  const configured = getConfiguredHostHealthContracts(env);
  const fallback = options.legacyFallback;
  const standaloneSignOutUrl = resolveSafeSignOutUrl(env[EXTERNAL_SIGN_OUT_URL_ENV_KEY]);
  if (env[EXTERNAL_SIGN_OUT_URL_ENV_KEY]?.trim() && !standaloneSignOutUrl) {
    logger.warn(`${EXTERNAL_SIGN_OUT_URL_ENV_KEY} is unsafe or invalid; ignoring`);
  }
  const envYieldOverrides = getEnvNativeConnectorYieldOverrides(env);

  const authCandidate: HostHealthAuthConfig = {
    ...(fallback?.auth ?? {}),
    ...(standaloneSignOutUrl ? { externalSignOutUrl: standaloneSignOutUrl } : {}),
    ...(configured?.auth ?? {}),
  };
  const auth = Object.keys(authCandidate).length > 0 ? authCandidate : undefined;

  const featuresCandidate: HostHealthFeaturesConfig = {
    ...(fallback?.features ?? {}),
    ...(configured?.features ?? {}),
  };
  if (
    options.localCompanyCreationForbidden &&
    (featuresCandidate.companyCreation === undefined || featuresCandidate.companyCreation.mode === "local")
  ) {
    if (configured?.features?.companyCreation?.mode === "local") {
      logger.warn(
        `${HOST_HEALTH_CONFIG_ENV_KEY}.features.companyCreation.mode="local" ignored while local company creation is forbidden`,
      );
    }
    const fallbackCreation = fallback?.features?.companyCreation;
    featuresCandidate.companyCreation =
      fallbackCreation && fallbackCreation.mode !== "local"
        ? fallbackCreation
        : {
            mode: "unavailable",
            externalUrl: null,
          };
  }
  const features = Object.keys(featuresCandidate).length > 0 ? featuresCandidate : undefined;

  const mergedYieldOverrides =
    fallback?.connectorPolicy?.yieldOverrides || envYieldOverrides || configured?.connectorPolicy?.yieldOverrides
      ? {
          ...(fallback?.connectorPolicy?.yieldOverrides ?? {}),
          ...(envYieldOverrides ?? {}),
          ...(configured?.connectorPolicy?.yieldOverrides ?? {}),
        }
      : undefined;
  const yieldCustomerOAuth =
    configured?.connectorPolicy?.yieldCustomerOAuthToAggregators ??
    fallback?.connectorPolicy?.yieldCustomerOAuthToAggregators ??
    (mergedYieldOverrides !== undefined ? false : undefined);
  const connectorPolicyCandidate: HostHealthConnectorPolicyConfig = {
    ...(yieldCustomerOAuth !== undefined ? { yieldCustomerOAuthToAggregators: yieldCustomerOAuth } : {}),
    ...(mergedYieldOverrides !== undefined ? { yieldOverrides: mergedYieldOverrides } : {}),
  };
  const connectorPolicy =
    Object.keys(connectorPolicyCandidate).length > 0 ? connectorPolicyCandidate : undefined;

  return {
    ...(auth ? { auth } : {}),
    ...(features ? { features } : {}),
    ...(connectorPolicy ? { connectorPolicy } : {}),
  };
}
