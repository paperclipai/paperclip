import type { IncomingHttpHeaders } from "node:http";
import { and, asc, eq, inArray, ne, type SQLWrapper } from "drizzle-orm";
import { pluginCompanySettings, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1, PluginStatus } from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName,
  type HostToWorkerMethods,
  type InspectionAuthorityAuditContext,
  type InspectionAuthorizeLivenessParams,
  type InspectionAuthorizeLivenessResult,
  type InspectionAuthorizeReadParams,
  type InspectionAuthorizeReadResult,
  type InspectionFormatResponseParams,
} from "@paperclipai/plugin-sdk";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import { logger } from "../middleware/logger.js";
import { getManagedInstanceConfig } from "./managed-config.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

export const INSPECTION_AUTHORITY_CAPABILITY = "inspection.authority.provide" as const;
export const INSPECTION_AUTHORITY_DEFAULT_TIMEOUT_MS = 10_000;
export const INSPECTION_AUTHORITY_MIN_TIMEOUT_MS = 500;
export const INSPECTION_AUTHORITY_MAX_TIMEOUT_MS = 15_000;

export const MAX_INSPECTION_FORWARDED_HEADERS = 64;
export const MAX_INSPECTION_HEADER_VALUE_BYTES = 16_384;
export const MIN_INSPECTION_RESPONSE_BYTES = 1024;
export const MAX_INSPECTION_AUTHORITY_RESPONSE_BYTES = 2 * 1024 * 1024;

export type InspectionAuthorityMethodName =
  | "authorizeInspectionRead"
  | "authorizeInspectionLiveness"
  | "formatInspectionResponse";

export interface AuthorizedInspectionAuthorityPlugin {
  pluginId: string;
  pluginKey: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
  managed: true;
  supportsFormatResponse: boolean;
}

export type ReadyInspectionAuthorityPluginRow = {
  id: string;
  pluginKey: string;
  status?: PluginStatus;
  manifestJson: PaperclipPluginManifestV1 | null;
};

export type InspectionAuthorityCandidateResolution =
  | { status: "none" }
  | { status: "unavailable"; pluginKey: string; reason: string }
  | { status: "excluded"; pluginKey: string; reason: string }
  | {
      status: "candidates";
      candidates: ReadyInspectionAuthorityPluginRow[];
      workerManager: PluginWorkerManager;
    };

export type InspectionAuthorityPluginResolution =
  | { status: "none" }
  | { status: "unavailable"; pluginKey: string; reason: string }
  | { status: "excluded"; pluginKey: string; reason: string }
  | { status: "authorized"; plugin: AuthorizedInspectionAuthorityPlugin };

export interface ResolveInspectionAuthorityOptions {
  companyId?: string | null;
  pluginKey?: string;
  method: "authorizeInspectionRead" | "authorizeInspectionLiveness";
  workerManager?: PluginWorkerManager | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface InspectionAuthorityRpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ValidatedInspectionFormatResponse {
  serialized: string;
  contentType: "application/json" | "text/plain; charset=utf-8";
}

export interface InspectionAuthorityPluginClient {
  readonly pluginId: string;
  readonly pluginKey: string;
  readonly processToken: symbol | null;
  readonly supportsFormatResponse: boolean;
  authorizeRead(
    params: InspectionAuthorizeReadParams,
    callOptions?: InspectionAuthorityRpcCallOptions,
  ): Promise<InspectionAuthorizeReadResult>;
  authorizeLiveness(
    params: InspectionAuthorizeLivenessParams,
    callOptions?: InspectionAuthorityRpcCallOptions,
  ): Promise<InspectionAuthorizeLivenessResult>;
  formatResponse(
    params: InspectionFormatResponseParams,
    maxResponseBytes: number,
    callOptions?: InspectionAuthorityRpcCallOptions,
  ): Promise<ValidatedInspectionFormatResponse | null>;
}

export class InspectionResponseTooLargeError extends Error {
  constructor(message = "Formatted inspection response exceeds byte limit") {
    super(message);
    this.name = "InspectionResponseTooLargeError";
  }
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "set-cookie",
  "__proto__",
  "constructor",
  "prototype",
]);

const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9_.:/-]{1,128}$/;
const SAFE_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_COMPANY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_FORMAT_CONTENT_TYPES = new Set([
  "application/json",
  "text/plain; charset=utf-8",
]);

function uuidSetFilter(column: SQLWrapper, ids: readonly string[]) {
  if (ids.length === 1) return eq(column as never, ids[0]!);
  if (ids.every(isCanonicalUuid)) return inUuidArray(column, ids);
  return inArray(column as never, ids as string[]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function clampInspectionAuthorityTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return INSPECTION_AUTHORITY_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    INSPECTION_AUTHORITY_MAX_TIMEOUT_MS,
    Math.max(INSPECTION_AUTHORITY_MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

function hasAnyManagedAutoInstalledPlugin(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const config = getManagedInstanceConfig(env);
    return Boolean(config && config.plugins.autoInstall.length > 0);
  } catch {
    return false;
  }
}

/**
 * Operator-trust check for `inspection.authority.provide` plugins.
 * Strictly limited to auto-installed plugins declared in
 * `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` (fail-closed on any error).
 */
export function isOperatorTrustedInspectionAuthorityPlugin(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return isManagedAutoInstalledPlugin(pluginKey, env);
  } catch {
    return false;
  }
}

export function isInspectionAuthorityManagedScopeAllowedForCompany(
  pluginKey: string,
  companyId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (
      hasManagedPluginEnabledCompaniesScope(pluginKey, env)
      && !managedPluginEnabledCompanies(pluginKey, env).includes(companyId)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isInspectionAuthorityManagedScopeUnrestricted(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return !hasManagedPluginEnabledCompaniesScope(pluginKey, env);
  } catch {
    return false;
  }
}

export function inspectionAuthorityWorkerSupportsMethod(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method: InspectionAuthorityMethodName,
): boolean {
  const worker = workerManager.getWorker?.(pluginId) as { supportedMethods?: readonly string[] } | undefined;
  if (!worker || !Array.isArray(worker.supportedMethods)) {
    // Only treat formatInspectionResponse as opt-in when supportedMethods is omitted.
    return method !== "formatInspectionResponse";
  }
  return worker.supportedMethods.includes(method);
}

/**
 * Extract normalized lowercase HTTP headers suitable for forwarding to an
 * operator-trusted `inspection.authority.provide` worker.
 *
 * Security invariants:
 * - Always strips `authorization`, `cookie`, `proxy-authorization`, `set-cookie`,
 *   and prototype keys.
 * - Fails closed (returns `null`) if any header value exceeds 16 KiB or the
 *   header count exceeds 64.
 */
export function extractInspectionRequestHeaders(
  rawHeaders: IncomingHttpHeaders,
): Record<string, string> | null {
  const normalized: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
    const key = rawKey.trim().toLowerCase();
    if (!key || STRIPPED_REQUEST_HEADERS.has(key) || rawValue === undefined) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue);
    if (Buffer.byteLength(value, "utf8") > MAX_INSPECTION_HEADER_VALUE_BYTES) {
      return null;
    }
    count += 1;
    if (count > MAX_INSPECTION_FORWARDED_HEADERS) {
      return null;
    }
    normalized[key] = value;
  }
  return normalized;
}

function validateAuditField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_IDENTIFIER_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export function validateInspectionAuditContext(
  raw: unknown,
): InspectionAuthorityAuditContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return undefined;
  const grantId = validateAuditField(raw.grantId);
  const requestId = validateAuditField(raw.requestId);
  const subjectId = validateAuditField(raw.subjectId);
  const runId = validateAuditField(raw.runId);
  const keyId = validateAuditField(raw.keyId);
  const audit: InspectionAuthorityAuditContext = {
    ...(grantId !== undefined ? { grantId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(subjectId !== undefined ? { subjectId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
  };
  return Object.keys(audit).length > 0 ? audit : undefined;
}

function validateSafeReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 200);
}

function validateSafeCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function validateAuthorizeReadResult(
  raw: unknown,
): InspectionAuthorizeReadResult {
  if (!isRecord(raw) || typeof raw.allowed !== "boolean") {
    throw new Error("Inspection authority plugin returned an invalid read authorization payload");
  }
  const statusCode = raw.statusCode === 401 || raw.statusCode === 403
    ? raw.statusCode
    : undefined;
  const code = validateSafeCode(raw.code);
  const reason = validateSafeReason(raw.reason);
  const audit = validateInspectionAuditContext(raw.audit);

  let scopedCompanyId: string | null | undefined;
  if (raw.scopedCompanyId !== undefined) {
    if (raw.scopedCompanyId === null) {
      scopedCompanyId = null;
    } else if (
      typeof raw.scopedCompanyId === "string"
      && SAFE_COMPANY_ID_PATTERN.test(raw.scopedCompanyId)
    ) {
      scopedCompanyId = raw.scopedCompanyId;
    } else {
      throw new Error("Inspection authority plugin returned an invalid scopedCompanyId");
    }
  }

  let maxResponseBytes: number | undefined;
  if (raw.maxResponseBytes !== undefined) {
    if (typeof raw.maxResponseBytes !== "number" || !Number.isFinite(raw.maxResponseBytes)) {
      throw new Error("Inspection authority plugin returned an invalid maxResponseBytes");
    }
    maxResponseBytes = Math.min(
      MAX_INSPECTION_AUTHORITY_RESPONSE_BYTES,
      Math.max(MIN_INSPECTION_RESPONSE_BYTES, Math.trunc(raw.maxResponseBytes)),
    );
  }

  return {
    allowed: raw.allowed,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(scopedCompanyId !== undefined ? { scopedCompanyId } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    ...(audit !== undefined ? { audit } : {}),
  };
}

export function validateAuthorizeLivenessResult(
  raw: unknown,
): InspectionAuthorizeLivenessResult {
  if (!isRecord(raw) || typeof raw.allowed !== "boolean") {
    throw new Error("Inspection authority plugin returned an invalid liveness authorization payload");
  }
  const statusCode = raw.statusCode === 401 || raw.statusCode === 403
    ? raw.statusCode
    : undefined;
  const code = validateSafeCode(raw.code);
  const reason = validateSafeReason(raw.reason);
  const audit = validateInspectionAuditContext(raw.audit);

  return {
    allowed: raw.allowed,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(audit !== undefined ? { audit } : {}),
  };
}

export function validateFormatResponseResult(
  raw: unknown,
  maxResponseBytes: number,
): ValidatedInspectionFormatResponse | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || !("body" in raw) || raw.body === undefined) {
    throw new Error("Inspection authority plugin returned an invalid formatted response payload");
  }
  const contentType = raw.contentType === undefined
    ? "application/json"
    : typeof raw.contentType === "string" && ALLOWED_FORMAT_CONTENT_TYPES.has(raw.contentType)
      ? (raw.contentType as "application/json" | "text/plain; charset=utf-8")
      : null;
  if (!contentType) {
    throw new Error("Inspection authority plugin returned a disallowed response contentType");
  }
  let serialized: string;
  if (contentType === "text/plain; charset=utf-8") {
    if (typeof raw.body !== "string") {
      throw new Error("Inspection authority plugin text/plain formatter must return a string body");
    }
    serialized = raw.body;
  } else {
    const encoded = JSON.stringify(raw.body);
    if (typeof encoded !== "string") {
      throw new Error("Inspection authority plugin returned a non-serializable JSON body");
    }
    serialized = encoded;
  }
  if (Buffer.byteLength(serialized, "utf8") > maxResponseBytes) {
    throw new InspectionResponseTooLargeError();
  }
  return { serialized, contentType };
}

async function loadInstalledInspectionAuthorityPluginRows(
  db: Db,
): Promise<ReadyInspectionAuthorityPluginRow[]> {
  return db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      status: plugins.status,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(ne(plugins.status, "uninstalled"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));
}

async function loadDisabledInspectionPluginsForCompany(
  db: Db,
  candidateIds: readonly string[],
  companyId: string,
): Promise<Set<string>> {
  const disabled = new Set<string>();
  if (candidateIds.length === 0) return disabled;

  const rows = await db
    .select({
      pluginId: pluginCompanySettings.pluginId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
        eq(pluginCompanySettings.companyId, companyId),
        eq(pluginCompanySettings.enabled, false),
      ),
    );

  for (const row of rows) {
    if (row.enabled !== false) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : candidateIds.length === 1
        ? candidateIds[0]!
        : "";
    if (pluginId) disabled.add(pluginId);
  }
  return disabled;
}

async function loadPluginsDisabledForAnyCompany(
  db: Db,
  candidateIds: readonly string[],
): Promise<Set<string>> {
  const disabled = new Set<string>();
  if (candidateIds.length === 0) return disabled;

  const rows = await db
    .select({
      pluginId: pluginCompanySettings.pluginId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
        eq(pluginCompanySettings.enabled, false),
      ),
    );

  for (const row of rows) {
    if (row.enabled !== false) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : candidateIds.length === 1
        ? candidateIds[0]!
        : "";
    if (pluginId) disabled.add(pluginId);
  }
  return disabled;
}

/**
 * Step 1 of plugin resolution: determine whether any operator-trusted
 * `inspection.authority.provide` plugin is active on this instance for the
 * requested authorization method.
 *
 * Security invariants:
 * - Performs ZERO DB reads when no `PluginWorkerManager` is registered or when
 *   `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` has no managed plugins.
 * - Ignores third-party (non-auto-installed) plugins declaring the capability.
 * - If a configured operator-trusted plugin declares `"inspection.authority.provide"`
 *   but is in `"error"`, `"installed"`, or `"upgrade_pending"` state, or is `"ready"`
 *   with a non-running worker, returns `{ status: "unavailable" }` so the caller
 *   fails closed instead of downgrading to legacy env verification.
 * - If a configured operator-trusted plugin is in `"disabled"` state, returns
 *   `{ status: "excluded" }` so the caller fails closed instead of downgrading.
 * - If a ready running worker explicitly omits `method` from `supportedMethods`,
 *   it does not claim that endpoint and returns `{ status: "none" }`.
 */
export async function resolveInspectionAuthorityCandidates(
  db: Db,
  options: Omit<ResolveInspectionAuthorityOptions, "companyId">,
): Promise<InspectionAuthorityCandidateResolution> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return { status: "none" };
  if (typeof (db as { select?: unknown })?.select !== "function") return { status: "none" };

  const env = options.env ?? process.env;
  if (!hasAnyManagedAutoInstalledPlugin(env)) return { status: "none" };

  const installedPlugins = await loadInstalledInspectionAuthorityPluginRows(db);
  const trustedCapable = installedPlugins.filter((plugin) => {
    if (plugin.status === "uninstalled") return false;
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) return false;
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes(INSPECTION_AUTHORITY_CAPABILITY)) return false;
    if (!isOperatorTrustedInspectionAuthorityPlugin(plugin.pluginKey, env)) return false;
    return true;
  });

  if (trustedCapable.length === 0) return { status: "none" };

  const runningSupporting: ReadyInspectionAuthorityPluginRow[] = [];
  let unavailable: { pluginKey: string; reason: string } | null = null;
  let disabled: { pluginKey: string; reason: string } | null = null;

  for (const plugin of trustedCapable) {
    if (plugin.status === "disabled") {
      if (!disabled) {
        disabled = {
          pluginKey: plugin.pluginKey,
          reason: "Inspection authority plugin is disabled",
        };
      }
      continue;
    }
    if (plugin.status !== undefined && plugin.status !== "ready") {
      if (!unavailable) {
        unavailable = {
          pluginKey: plugin.pluginKey,
          reason: `Inspection authority plugin is not ready (status: ${plugin.status})`,
        };
      }
      continue;
    }
    if (!workerManager.isRunning(plugin.id)) {
      if (!unavailable) {
        unavailable = {
          pluginKey: plugin.pluginKey,
          reason: "Inspection authority plugin worker is not running",
        };
      }
      continue;
    }
    if (!inspectionAuthorityWorkerSupportsMethod(workerManager, plugin.id, options.method)) {
      continue;
    }
    runningSupporting.push(plugin);
  }

  if (runningSupporting.length > 0) {
    return { status: "candidates", candidates: runningSupporting, workerManager };
  }

  if (unavailable) {
    return {
      status: "unavailable",
      pluginKey: unavailable.pluginKey,
      reason: unavailable.reason,
    };
  }

  if (disabled) {
    return {
      status: "excluded",
      pluginKey: disabled.pluginKey,
      reason: disabled.reason,
    };
  }

  return { status: "none" };
}

/**
 * Step 2 of plugin resolution: enforce per-company managed allowlists and
 * `pluginCompanySettings.enabled !== false` against the active candidates.
 */
export async function selectInspectionAuthorityPluginForCompany(
  db: Db,
  candidates: readonly ReadyInspectionAuthorityPluginRow[],
  workerManager: PluginWorkerManager,
  options: { companyId?: string | null; env?: NodeJS.ProcessEnv } = {},
): Promise<
  | { status: "excluded"; pluginKey: string; reason: string }
  | { status: "authorized"; plugin: AuthorizedInspectionAuthorityPlugin }
> {
  const env = options.env ?? process.env;
  const companyId = options.companyId?.trim() || null;

  if (!companyId) {
    // Unscoped/stack-wide inspection is only allowed for plugins that are neither
    // restricted by `enabledCompanies` nor disabled by any company.
    const scopeEligible = candidates.filter((plugin) =>
      isInspectionAuthorityManagedScopeUnrestricted(plugin.pluginKey, env),
    );
    if (scopeEligible.length === 0) {
      return {
        status: "excluded",
        pluginKey: candidates[0]!.pluginKey,
        reason: "Inspection authority plugin is restricted to specific companies",
      };
    }
    const disabledForAny = await loadPluginsDisabledForAnyCompany(
      db,
      scopeEligible.map((plugin) => plugin.id),
    );
    for (const plugin of scopeEligible) {
      if (disabledForAny.has(plugin.id)) continue;
      return {
        status: "authorized",
        plugin: {
          pluginId: plugin.id,
          pluginKey: plugin.pluginKey,
          manifest: plugin.manifestJson!,
          workerManager,
          processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
          managed: true,
          supportsFormatResponse: inspectionAuthorityWorkerSupportsMethod(
            workerManager,
            plugin.id,
            "formatInspectionResponse",
          ),
        },
      };
    }
    return {
      status: "excluded",
      pluginKey: scopeEligible[0]!.pluginKey,
      reason: "Inspection authority plugin is disabled for one or more companies",
    };
  }

  const scopeEligible = candidates.filter((plugin) =>
    isInspectionAuthorityManagedScopeAllowedForCompany(plugin.pluginKey, companyId, env),
  );
  if (scopeEligible.length === 0) {
    return {
      status: "excluded",
      pluginKey: candidates[0]!.pluginKey,
      reason: "Inspection authority plugin is not enabled for this company",
    };
  }

  const disabledForCompany = await loadDisabledInspectionPluginsForCompany(
    db,
    scopeEligible.map((plugin) => plugin.id),
    companyId,
  );
  for (const plugin of scopeEligible) {
    if (disabledForCompany.has(plugin.id)) continue;
    return {
      status: "authorized",
      plugin: {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        manifest: plugin.manifestJson!,
        workerManager,
        processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
        managed: true,
        supportsFormatResponse: inspectionAuthorityWorkerSupportsMethod(
          workerManager,
          plugin.id,
          "formatInspectionResponse",
        ),
      },
    };
  }

  return {
    status: "excluded",
    pluginKey: scopeEligible[0]!.pluginKey,
    reason: "Inspection authority plugin is disabled for this company",
  };
}

/**
 * Convenience helper combining candidate discovery and company-scope enforcement.
 */
export async function resolveInspectionAuthorityPlugin(
  db: Db,
  options: ResolveInspectionAuthorityOptions,
): Promise<InspectionAuthorityPluginResolution> {
  const step1 = await resolveInspectionAuthorityCandidates(db, options);
  if (step1.status !== "candidates") return step1;
  return selectInspectionAuthorityPluginForCompany(
    db,
    step1.candidates,
    step1.workerManager,
    { companyId: options.companyId, env: options.env },
  );
}

function resolveEffectiveRpcTimeoutMs(
  defaultTimeoutMs: number,
  overrideTimeoutMs?: number,
): number {
  const boundedDefault = clampInspectionAuthorityTimeoutMs(defaultTimeoutMs);
  if (overrideTimeoutMs === undefined) return boundedDefault;
  if (typeof overrideTimeoutMs !== "number" || !Number.isFinite(overrideTimeoutMs)) {
    return boundedDefault;
  }
  if (overrideTimeoutMs <= 0) return 0;
  return Math.min(boundedDefault, Math.max(1, Math.trunc(overrideTimeoutMs)));
}

async function callInspectionAuthorityWithTimeout<
  M extends HostToWorkerMethodName & InspectionAuthorityMethodName,
>(
  plugin: AuthorizedInspectionAuthorityPlugin,
  method: M,
  params: HostToWorkerMethods[M][0],
  defaultTimeoutMs: number,
  callOptions?: InspectionAuthorityRpcCallOptions,
): Promise<HostToWorkerMethods[M][1]> {
  const signal = callOptions?.signal;
  if (signal?.aborted) {
    throw new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      message: `Inspection authority RPC "${method}" aborted`,
    });
  }
  const effectiveTimeoutMs = resolveEffectiveRpcTimeoutMs(defaultTimeoutMs, callOptions?.timeoutMs);
  if (effectiveTimeoutMs <= 0) {
    throw new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      message: `Inspection authority RPC "${method}" timed out after 0ms`,
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      plugin.workerManager.call(plugin.pluginId, method, params, effectiveTimeoutMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
              message: `Inspection authority RPC "${method}" timed out after ${effectiveTimeoutMs}ms`,
            }),
          );
        }, effectiveTimeoutMs);
        if (signal) {
          onAbort = () => {
            reject(
              new JsonRpcCallError({
                code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
                message: `Inspection authority RPC "${method}" aborted`,
              }),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } catch (error) {
    const code =
      error instanceof JsonRpcCallError
        ? error.code
        : typeof (error as { code?: unknown })?.code === "number"
          ? (error as { code: number }).code
          : undefined;
    // Never log raw error messages or payloads for inspection authority RPCs.
    logger.warn(
      {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        method,
        ...(code !== undefined ? { code } : {}),
      },
      "Inspection authority plugin RPC failed",
    );
    throw new JsonRpcCallError({
      code: code ?? PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message:
        code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
          ? `Inspection authority RPC "${method}" timed out after ${effectiveTimeoutMs}ms`
          : `Inspection authority RPC "${method}" failed`,
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export function createInspectionAuthorityPluginClient(
  plugin: AuthorizedInspectionAuthorityPlugin,
  options: { timeoutMs?: number } = {},
): InspectionAuthorityPluginClient {
  const timeoutMs = clampInspectionAuthorityTimeoutMs(options.timeoutMs);

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,
    supportsFormatResponse: plugin.supportsFormatResponse,

    async authorizeRead(
      params: InspectionAuthorizeReadParams,
      callOptions?: InspectionAuthorityRpcCallOptions,
    ): Promise<InspectionAuthorizeReadResult> {
      const raw = await callInspectionAuthorityWithTimeout(
        plugin,
        "authorizeInspectionRead",
        params,
        timeoutMs,
        callOptions,
      );
      return validateAuthorizeReadResult(raw);
    },

    async authorizeLiveness(
      params: InspectionAuthorizeLivenessParams,
      callOptions?: InspectionAuthorityRpcCallOptions,
    ): Promise<InspectionAuthorizeLivenessResult> {
      const raw = await callInspectionAuthorityWithTimeout(
        plugin,
        "authorizeInspectionLiveness",
        params,
        timeoutMs,
        callOptions,
      );
      return validateAuthorizeLivenessResult(raw);
    },

    async formatResponse(
      params: InspectionFormatResponseParams,
      maxResponseBytes: number,
      callOptions?: InspectionAuthorityRpcCallOptions,
    ): Promise<ValidatedInspectionFormatResponse | null> {
      const raw = await callInspectionAuthorityWithTimeout(
        plugin,
        "formatInspectionResponse",
        params,
        timeoutMs,
        callOptions,
      );
      return validateFormatResponseResult(raw, maxResponseBytes);
    },
  };
}
