import type { RequestHandler } from "express";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { PLUGIN_RPC_ERROR_CODES, type TelemetryPluginEvent } from "@paperclipai/plugin-sdk";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  TelemetryClient,
  type TelemetryConfig,
  type TelemetryState,
  resolveTelemetryConfig,
  loadOrCreateState,
  trackServerStarted,
} from "@paperclipai/shared/telemetry";
import { resolvePaperclipInstanceRoot } from "./home-paths.js";
import { serverVersion } from "./version.js";
import { getCloudStackContext } from "./services/cloud-instance.js";
import {
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  ONBOARDING_FLOW_FLAG_KEY,
  isFreeInferenceOnboardingVariant,
  normalizeOnboardingVariant,
  type OnboardingVariant,
} from "@paperclipai/shared";
import {
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
  resetResolvedCloudTrialInferenceEnabledForTests,
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "./services/cloud-posthog-cohort.js";
import {
  cloudTrialInferenceCohort,
  isPostHogDirectDeliveryEnabled,
  resolveCloudPostHogConfig,
} from "./services/cloud-posthog-config.js";
import { managedPluginEnabledCompanies } from "./services/managed-plugin-worker-env.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "./services/plugin-worker-manager.js";
import {
  capturePostHogEventContext,
  createPostHogDirectTransport,
  postHogRequestContextMiddlewareForEnv,
  type PostHogDirectTransport,
  type PostHogEventContext,
  type PostHogNodeFactory,
} from "./services/posthog-direct/index.js";

export type ServerTelemetryPluginDispatchOutcome = "accepted" | "refused" | "timed_out";

export type ServerTelemetryPluginSinkResult =
  | boolean
  | ServerTelemetryPluginDispatchOutcome
  | { handled: boolean; timedOut?: boolean };

export interface ServerTelemetryPluginSink {
  (event: TelemetryPluginEvent):
    | ServerTelemetryPluginSinkResult
    | Promise<ServerTelemetryPluginSinkResult>;
  hasSubscribers?: () => boolean;
}

const PLUGIN_TELEMETRY_RPC_TIMEOUT_MS = 5_000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TelemetryPluginWorkerEligibilityPredicate = (
  worker: PluginWorkerHandle,
  companyId: string | null,
  event: TelemetryPluginEvent,
) => boolean | Promise<boolean>;

export type CreatePluginWorkerTelemetrySinkOptions = {
  timeoutMs?: number;
} & (
  | {
      /**
       * Database handle used to enforce per-company plugin enablement
       * (`pluginCompanySettings.enabled !== false`) and company scoping
       * (`pluginConfig` or operator-managed auto-installed plugins).
       */
      db: Db;
      /**
       * Operator-managed / auto-installed plugin keys (resolved from
       * `PAPERCLIP_MANAGED_CONFIG` `plugins.autoInstall`). Accepts a static
       * array or a lazy getter.
       */
      managedPluginKeys?: readonly string[] | (() => readonly string[]);
      /**
       * Optional override for resolving per-plugin managed `enabledCompanies`
       * restrictions. Defaults to `managedPluginEnabledCompanies`.
       */
      getManagedEnabledCompanies?: (pluginKey: string) => readonly string[];
      isPluginAllowed?: never;
    }
  | {
      /**
       * Explicit per-worker authorization predicate for tests exercising sink
       * dispatch without a database. Must return `true` to permit delivery.
       */
      isPluginAllowed: TelemetryPluginWorkerEligibilityPredicate;
      db?: never;
      managedPluginKeys?: never;
      getManagedEnabledCompanies?: never;
    }
);

let client: TelemetryClient | null = null;
let directTransport: PostHogDirectTransport | null = null;
let pluginSink: ServerTelemetryPluginSink | null = null;
let telemetryOptedOut = false;
let initializationFailed = false;
const exposedTrialActors = new Set<string>();
const pendingTrialActors = new Set<string>();
const inFlightTelemetryDispatches = new Set<Promise<unknown>>();

function trackInFlightDispatch(promise: Promise<unknown>): void {
  const tracked: Promise<void> = promise
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      inFlightTelemetryDispatches.delete(tracked);
    });
  inFlightTelemetryDispatches.add(tracked);
}

async function drainInFlightTelemetryDispatches(): Promise<void> {
  // Re-check after each batch because a pending plugin handoff that resolves
  // to "refused" enqueues its directTransport fallback inside its `.then()`.
  for (let pass = 0; pass < 8 && inFlightTelemetryDispatches.size > 0; pass += 1) {
    await Promise.allSettled(Array.from(inFlightTelemetryDispatches));
  }
}

function isTelemetryDisallowed(): boolean {
  if (telemetryOptedOut) return true;
  if (client) return false;
  return !resolveTelemetryConfig().enabled;
}

/**
 * Registers or clears the server-side telemetry plugin sink. When a sink
 * resolves to `true` for an event, Core treats the event as claimed by an active
 * plugin and skips direct PostHog delivery to avoid double-counting.
 */
export function setServerTelemetryPluginSink(sink: ServerTelemetryPluginSink | null): void {
  pluginSink = sink;
}

function getEligibleTelemetryWorkers(
  workerManager: Pick<PluginWorkerManager, "listRunningWorkers">,
) {
  const running = workerManager.listRunningWorkers?.() ?? [];
  return running.filter(
    (worker) =>
      worker.status === "running"
      && Boolean(worker.manifest?.capabilities?.includes("telemetry.events.subscribe"))
      && worker.supportedMethods.includes("emitTelemetryEvent"),
  );
}

function isPluginTelemetryTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === PLUGIN_RPC_ERROR_CODES.TIMEOUT || code === "ETIMEDOUT" || code === "TIMEOUT") {
    return true;
  }
  return error instanceof Error && /\btimed out\b/i.test(error.message);
}

function normalizePluginSinkResult(
  result: ServerTelemetryPluginSinkResult,
): ServerTelemetryPluginDispatchOutcome {
  if (result === true || result === "accepted") return "accepted";
  if (result === "timed_out") return "timed_out";
  if (result === false || result === "refused") return "refused";
  if (result && typeof result === "object" && "handled" in result) {
    if (result.handled === true) return "accepted";
    if (result.timedOut === true) return "timed_out";
    return "refused";
  }
  return "refused";
}

type TelemetryEventCompanyScope =
  | { kind: "instance" }
  | { kind: "company"; companyId: string }
  | { kind: "invalid" };

function parseOptionalCompanyScopeValue(
  present: boolean,
  raw: unknown,
): { kind: "absent" } | { kind: "company"; companyId: string } | { kind: "invalid" } {
  if (!present || raw === undefined || raw === null || raw === "") {
    return { kind: "absent" };
  }
  if (typeof raw !== "string") {
    return { kind: "invalid" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid" };
  }
  return { kind: "company", companyId: trimmed };
}

function extractTelemetryEventCompanyScope(
  event: TelemetryPluginEvent,
): TelemetryEventCompanyScope {
  const topLevel = parseOptionalCompanyScopeValue(
    Object.hasOwn(event, "companyId"),
    event.companyId,
  );
  if (topLevel.kind === "invalid") return { kind: "invalid" };

  const properties = event.properties;
  const fromProps = parseOptionalCompanyScopeValue(
    Boolean(properties && Object.hasOwn(properties, "company_id")),
    properties?.company_id,
  );
  if (fromProps.kind === "invalid") return { kind: "invalid" };

  if (
    topLevel.kind === "company"
    && fromProps.kind === "company"
    && topLevel.companyId !== fromProps.companyId
  ) {
    return { kind: "invalid" };
  }
  if (topLevel.kind === "company") return topLevel;
  if (fromProps.kind === "company") return fromProps;
  return { kind: "instance" };
}

async function resolveDbAuthorizedTelemetryWorkers(
  candidates: readonly PluginWorkerHandle[],
  scope: Exclude<TelemetryEventCompanyScope, { kind: "invalid" }>,
  options: {
    db: Db;
    managedPluginKeys?: readonly string[] | (() => readonly string[]);
    getManagedEnabledCompanies?: (pluginKey: string) => readonly string[];
  },
): Promise<PluginWorkerHandle[]> {
  if (scope.kind === "company" && !UUID_PATTERN.test(scope.companyId)) {
    return [];
  }
  const uuidCandidates = candidates.filter((worker) => UUID_PATTERN.test(worker.pluginId));
  if (uuidCandidates.length === 0) return [];

  const candidateIds = Array.from(new Set(uuidCandidates.map((worker) => worker.pluginId)));

  try {
    const rawManagedKeys =
      typeof options.managedPluginKeys === "function"
        ? options.managedPluginKeys()
        : (options.managedPluginKeys ?? []);
    const managedKeySet = new Set(rawManagedKeys);
    const getManagedEnabledCompanies =
      options.getManagedEnabledCompanies ?? managedPluginEnabledCompanies;

    if (scope.kind === "instance") {
      // Instance-wide (company-less) telemetry is restricted strictly to ready,
      // operator-managed plugins without a narrower enabledCompanies grant.
      // Third-party plugins fail closed.
      const rows = await options.db
        .select({
          id: plugins.id,
          pluginKey: plugins.pluginKey,
          manifestJson: plugins.manifestJson,
        })
        .from(plugins)
        .where(and(inArray(plugins.id, candidateIds), eq(plugins.status, "ready")));

      const allowedIds = new Set<string>();
      for (const row of rows) {
        if (!row.manifestJson?.capabilities?.includes("telemetry.events.subscribe")) continue;
        if (!managedKeySet.has(row.pluginKey)) continue;
        if (getManagedEnabledCompanies(row.pluginKey).length > 0) continue;
        allowedIds.add(row.id);
      }
      return uuidCandidates.filter((worker) => allowedIds.has(worker.pluginId));
    }

    // Company-scoped telemetry:
    // 1. Plugin must be ready and declare `telemetry.events.subscribe`.
    // 2. Explicit `pluginCompanySettings.enabled === false` ALWAYS excludes the
    //    plugin for this company (even if configured or operator-managed).
    // 3. Plugin must be either configured for this company (`pluginConfig` row)
    //    OR operator-managed for this company (instance-wide managed plugin, or
    //    listed in `plugins.enabledCompanies` for this company).
    const rows = await options.db
      .select({
        id: plugins.id,
        pluginKey: plugins.pluginKey,
        manifestJson: plugins.manifestJson,
        companyEnabled: pluginCompanySettings.enabled,
        configId: pluginConfig.id,
      })
      .from(plugins)
      .leftJoin(
        pluginCompanySettings,
        and(
          eq(pluginCompanySettings.pluginId, plugins.id),
          eq(pluginCompanySettings.companyId, scope.companyId),
        ),
      )
      .leftJoin(
        pluginConfig,
        and(
          eq(pluginConfig.pluginId, plugins.id),
          eq(pluginConfig.companyId, scope.companyId),
        ),
      )
      .where(and(inArray(plugins.id, candidateIds), eq(plugins.status, "ready")));

    const allowedIds = new Set<string>();
    for (const row of rows) {
      if (!row.manifestJson?.capabilities?.includes("telemetry.events.subscribe")) continue;
      if (row.companyEnabled === false) continue;

      const isConfigured = row.configId !== null;
      const isManaged = managedKeySet.has(row.pluginKey);
      const managedCompanies = isManaged ? getManagedEnabledCompanies(row.pluginKey) : [];
      const isManagedForCompany =
        isManaged && (managedCompanies.length === 0 || managedCompanies.includes(scope.companyId));

      if (isConfigured || isManagedForCompany) {
        allowedIds.add(row.id);
      }
    }
    return uuidCandidates.filter((worker) => allowedIds.has(worker.pluginId));
  } catch {
    // Fail closed on DB or managed-config lookup errors: never leak cross-company
    // telemetry and never throw into product flows.
    return [];
  }
}

/**
 * Builds a telemetry sink backed by running plugin workers that declare the
 * `telemetry.events.subscribe` capability, advertise the `emitTelemetryEvent`
 * RPC method, and pass per-company / instance authorization.
 *
 * Enforces a fail-closed company boundary:
 * - Company-scoped events (`properties.company_id` present) are never delivered
 *   to a plugin disabled for that company (`pluginCompanySettings.enabled = false`),
 *   and require either a `pluginConfig` row for `(pluginId, companyId)` or an
 *   operator-managed auto-installed plugin authorized for that company.
 * - Instance-wide events (no `company_id`) are delivered only to operator-managed
 *   auto-installed plugins without a narrower `enabledCompanies` restriction.
 *
 * Distinguishes accepted delivery (`"accepted"`), ambiguous post-dispatch RPC
 * timeout (`"timed_out"`, where the worker may still complete in-flight and Core
 * must not double-send), and definite refusal/unavailable failure (`"refused"`,
 * where Core falls back to direct delivery or signals the browser fallback).
 * Never throws or blocks the caller synchronously.
 */
export function createPluginWorkerTelemetrySink(
  workerManager: Pick<PluginWorkerManager, "listRunningWorkers" | "call">,
  options: CreatePluginWorkerTelemetrySinkOptions,
): ServerTelemetryPluginSink {
  const timeoutMs = options?.timeoutMs ?? PLUGIN_TELEMETRY_RPC_TIMEOUT_MS;
  const hasAuthorizer = Boolean(
    options && ("db" in options && options.db ? true : typeof options.isPluginAllowed === "function"),
  );

  const authorizeWorkers = async (
    candidates: readonly PluginWorkerHandle[],
    scope: Exclude<TelemetryEventCompanyScope, { kind: "invalid" }>,
    event: TelemetryPluginEvent,
  ): Promise<PluginWorkerHandle[]> => {
    if (!hasAuthorizer || candidates.length === 0) return [];
    if ("db" in options && options.db) {
      return resolveDbAuthorizedTelemetryWorkers(candidates, scope, options);
    }
    const predicate = options.isPluginAllowed;
    if (typeof predicate !== "function") return [];
    const companyId = scope.kind === "company" ? scope.companyId : null;
    const decisions = await Promise.all(
      candidates.map(async (worker) => {
        try {
          return (await predicate(worker, companyId, event)) === true;
        } catch {
          return false;
        }
      }),
    );
    return candidates.filter((_, index) => decisions[index]);
  };

  const sink: ServerTelemetryPluginSink = (
    event: TelemetryPluginEvent,
  ): ServerTelemetryPluginDispatchOutcome | Promise<ServerTelemetryPluginDispatchOutcome> => {
    if (!hasAuthorizer) return "refused";
    const candidates = getEligibleTelemetryWorkers(workerManager);
    if (candidates.length === 0) return "refused";
    const scope = extractTelemetryEventCompanyScope(event);
    if (scope.kind === "invalid") return "refused";
    // Bind the authorized companyId at the top level of the RPC payload so
    // PluginWorkerManager.deriveInvocationScope grants company invocation scope
    // to company-scoped callbacks and leaves instance-wide callbacks unscoped.
    let scopedEvent: TelemetryPluginEvent;
    if (scope.kind === "company") {
      scopedEvent = event.companyId === scope.companyId
        ? event
        : { ...event, companyId: scope.companyId };
    } else if (Object.hasOwn(event, "companyId")) {
      const { companyId: _stripCompanyId, ...rest } = event;
      scopedEvent = rest;
    } else {
      scopedEvent = event;
    }
    return authorizeWorkers(candidates, scope, scopedEvent).then((eligible) => {
      if (eligible.length === 0) return "refused";
      return Promise.allSettled(
        eligible.map((worker) =>
          workerManager.call(worker.pluginId, "emitTelemetryEvent", scopedEvent, timeoutMs),
        ),
      ).then((results): ServerTelemetryPluginDispatchOutcome => {
        if (
          results.some(
            (result) =>
              result.status === "fulfilled"
              && (result.value as { handled?: unknown } | null | undefined)?.handled !== false,
          )
        ) {
          return "accepted";
        }
        if (
          results.some(
            (result) =>
              result.status === "rejected" && isPluginTelemetryTimeoutError(result.reason),
          )
        ) {
          return "timed_out";
        }
        return "refused";
      });
    });
  };
  sink.hasSubscribers = () =>
    hasAuthorizer && getEligibleTelemetryWorkers(workerManager).length > 0;
  return sink;
}

function ensureInsertId(
  properties?: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof properties?.$insert_id === "string" && properties.$insert_id.length > 0) {
    return properties;
  }
  return {
    ...(properties ?? {}),
    $insert_id: randomUUID(),
  };
}

function hasExplicitNullCompanyOverride(
  contextOverride?: {
    companyId?: string | null;
  },
): boolean {
  return (
    contextOverride !== undefined
    && "companyId" in contextOverride
    && contextOverride.companyId === null
  );
}

function captureMergedEventContext(
  contextOverride?: {
    userId?: string | null;
    companyId?: string | null;
    sessionId?: string | null;
    windowId?: string | null;
  },
): PostHogEventContext | undefined {
  const reqCtx = capturePostHogEventContext();
  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const merged: PostHogEventContext = {
    ...(reqCtx ?? {}),
    ...(contextOverride?.userId ? { userId: contextOverride.userId } : {}),
    ...(contextOverride?.companyId ? { companyId: contextOverride.companyId } : {}),
    ...(contextOverride?.sessionId ? { sessionId: contextOverride.sessionId } : {}),
    ...(contextOverride?.windowId ? { windowId: contextOverride.windowId } : {}),
  };
  if (explicitNullCompany) {
    delete merged.companyId;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function sanitizeTelemetryPluginProperties(
  raw?: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {};
  if (!raw) return result;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "boolean" || value === null) {
      result[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      result[key] = value;
    }
  }
  return result;
}

function buildTelemetryPluginEvent(
  event: string,
  properties?: Record<string, unknown>,
  mergedContext?: PostHogEventContext,
  occurredAt?: string,
  explicitNullCompany = false,
): TelemetryPluginEvent {
  const stack = getCloudStackContext(process.env);
  const distinctId =
    mergedContext?.userId ?? (stack?.stackId ? `workspace:${stack.stackId}` : "workspace:unknown");
  const normalizedProperties: Record<string, string | number | boolean | null> = {
    ...sanitizeTelemetryPluginProperties(properties),
    ...(mergedContext?.companyId ? { company_id: mergedContext.companyId } : {}),
    ...(mergedContext?.userId ? { user_id: mergedContext.userId } : {}),
    ...(mergedContext?.taskId ? { task_id: mergedContext.taskId } : {}),
    ...(mergedContext?.runId ? { run_id: mergedContext.runId } : {}),
    ...(mergedContext?.sessionId ? { $session_id: mergedContext.sessionId } : {}),
    ...(mergedContext?.windowId ? { $window_id: mergedContext.windowId } : {}),
  };
  if (explicitNullCompany) {
    delete normalizedProperties.company_id;
  }
  return {
    event,
    distinctId,
    ...(mergedContext?.companyId ? { companyId: mergedContext.companyId } : {}),
    ...(Object.keys(normalizedProperties).length > 0 ? { properties: normalizedProperties } : {}),
    ...(stack?.stackId ? { groups: { workspace: stack.stackId } } : {}),
    occurredAt: occurredAt ?? new Date().toISOString(),
  };
}

function dispatchTelemetryEventToPlugins(
  event: TelemetryPluginEvent,
  sink: ServerTelemetryPluginSink,
): ServerTelemetryPluginDispatchOutcome | Promise<ServerTelemetryPluginDispatchOutcome> {
  if (isTelemetryDisallowed()) return "refused";
  try {
    const result = sink(event);
    if (result && typeof (result as Promise<ServerTelemetryPluginSinkResult>).then === "function") {
      return (result as Promise<ServerTelemetryPluginSinkResult>).then(
        (resolved) => normalizePluginSinkResult(resolved),
        (error) => (isPluginTelemetryTimeoutError(error) ? "timed_out" : "refused"),
      );
    }
    return normalizePluginSinkResult(result as ServerTelemetryPluginSinkResult);
  } catch (error) {
    return isPluginTelemetryTimeoutError(error) ? "timed_out" : "refused";
  }
}

export type InitTelemetryOptions = {
  env?: Record<string, string | undefined>;
  /** Test seam for the posthog-node client. */
  postHogFactory?: PostHogNodeFactory;
};

/**
 * Picks the one sender for this process. Self-hosted installs (and Cloud
 * stacks without a PostHog token, or with PAPERCLIP_POSTHOG_DIRECT=0) keep the
 * collector. A Cloud stack with a token sends every batch straight to PostHog.
 */
function resolveDirectTransport(
  options: InitTelemetryOptions,
  telemetry: TelemetryConfig,
  getState: () => TelemetryState,
): PostHogDirectTransport | null {
  const env = options.env ?? process.env;
  const config = resolveCloudPostHogConfig(env);
  // Every direct event must carry an environment; without one keep the collector.
  if (!isPostHogDirectDeliveryEnabled(config)) return null;
  const transport = createPostHogDirectTransport(config, { factory: options.postHogFactory });
  const stack = getCloudStackContext(env);
  const { installId } = getState();
  void transport
    .announceWorkspace({
      stackSlug: stack?.stackSlug ?? null,
      primaryHost: stack?.primaryHost ?? null,
      app: telemetry.app ?? "paperclip",
      schemaVersion: telemetry.schemaVersion ?? "1",
      version: serverVersion,
      installId,
      installHash: createHash("sha256").update(installId).digest("hex"),
    })
    .catch(() => {
      console.warn("[telemetry] Could not announce the workspace to PostHog.");
    });
  return transport;
}

export function initTelemetry(
  fileConfig?: { enabled?: boolean },
  options: InitTelemetryOptions = {},
): TelemetryClient | null {
  if (client || initializationFailed) return client;

  const config = resolveTelemetryConfig(fileConfig);
  if (!config.enabled) {
    telemetryOptedOut = true;
    return null;
  }
  telemetryOptedOut = false;

  let pendingClient: TelemetryClient | null = null;
  try {
    const stateDir = path.join(resolvePaperclipInstanceRoot(), "telemetry");
    let state: TelemetryState | null = null;
    const getState = () => (state ??= loadOrCreateState(stateDir, serverVersion));
    const transport = resolveDirectTransport(options, config, getState);
    pendingClient = new TelemetryClient(
      config,
      getState,
      serverVersion,
      Math.random,
      transport ?? undefined,
    );
    trackServerStarted(pendingClient, { os_platform: process.platform });
    pendingClient.startPeriodicFlush(60_000);
    client = pendingClient;
    directTransport = transport;
    return client;
  } catch {
    pendingClient?.stop();
    initializationFailed = true;
    console.warn("[telemetry] Initialization failed; telemetry is disabled for this process.");
    return null;
  }
}

export function getTelemetryClient(): TelemetryClient | null {
  return client;
}

/** Whether this process sends telemetry straight to PostHog (Cloud only). */
export function isPostHogDirectTelemetryActive(): boolean {
  return directTransport !== null;
}

/** Whether an active server-side telemetry plugin subscriber is registered and telemetry is enabled. */
export function hasActiveServerTelemetryPlugin(): boolean {
  if (isTelemetryDisallowed() || !pluginSink) return false;
  return typeof pluginSink.hasSubscribers === "function" ? pluginSink.hasSubscribers() : true;
}

/** Whether server-side onboarding/product telemetry has any active delivery sink (plugin or direct PostHog). */
export function isServerTelemetryActive(): boolean {
  return isPostHogDirectTelemetryActive() || hasActiveServerTelemetryPlugin();
}

/**
 * Selects the Express request-context middleware for server telemetry.
 *
 * Mounts unconditionally when direct PostHog delivery is enabled, and mounts a
 * dynamically gated wrapper when direct delivery is off (e.g.
 * `PAPERCLIP_POSTHOG_DIRECT=0`) so plugin-only telemetry still captures request
 * `userId`, `companyId`, and browser `sessionId` while inactive/opted-out and
 * self-hosted installs without telemetry plugins remain zero-overhead no-ops.
 */
export function resolveTelemetryRequestContextMiddleware(
  env: Record<string, string | undefined> = process.env,
): RequestHandler | null {
  return postHogRequestContextMiddlewareForEnv(env, {
    isPluginActive: hasActiveServerTelemetryPlugin,
  });
}

export function emitServerTelemetryPluginEvent(
  event: string,
  properties?: Record<string, unknown>,
  contextOverride?: {
    userId?: string | null;
    companyId?: string | null;
    sessionId?: string | null;
    windowId?: string | null;
  },
  options?: {
    occurredAt?: string;
  },
): Promise<ServerTelemetryPluginDispatchOutcome> {
  if (isTelemetryDisallowed()) return Promise.resolve("refused");
  const sink = pluginSink;
  if (!sink) return Promise.resolve("refused");

  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const capturedContext = captureMergedEventContext(contextOverride);
  const eventProperties = ensureInsertId(properties);
  const pluginEvent = buildTelemetryPluginEvent(
    event,
    eventProperties,
    capturedContext,
    options?.occurredAt,
    explicitNullCompany,
  );
  const dispatched = dispatchTelemetryEventToPlugins(pluginEvent, sink);
  if (typeof dispatched === "string") {
    return Promise.resolve(dispatched);
  }
  trackInFlightDispatch(dispatched);
  return dispatched;
}

/**
 * Emits a Cloud-only direct PostHog event (never sent through the self-hosted
 * collector). Resolves to `true` when delivered to a server-side sender (either
 * an active telemetry plugin or direct PostHog transport) and `false` when no
 * sender accepted it. Never rejects or throws to callers.
 */
export function trackCloudPostHogEvent(
  event: string,
  properties?: Record<string, unknown>,
  contextOverride?: {
    userId?: string | null;
    companyId?: string | null;
    sessionId?: string | null;
    windowId?: string | null;
  },
  options?: {
    occurredAt?: string;
  },
): Promise<boolean> {
  if (isTelemetryDisallowed()) return Promise.resolve(false);
  const transport = directTransport;
  const sink = pluginSink;
  if (!transport && !sink) return Promise.resolve(false);

  // Capture request-scoped identity synchronously before awaiting any plugin
  // RPC so delayed fallback keeps the originating user/company/session even if
  // the HTTP response finishes first.
  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const capturedContext = captureMergedEventContext(contextOverride);
  const directContextOverride = explicitNullCompany
    ? { ...(capturedContext ?? {}), companyId: null }
    : capturedContext;
  // Generate one shared PostHog `$insert_id` before plugin dispatch so plugin
  // and direct-fallback delivery always carry the same deduplication key.
  const eventProperties = ensureInsertId(properties);

  const sendDirect = (): boolean => {
    if (!transport) return false;
    const capturePromise = transport
      .captureCloudEvent({
        event,
        ...(options?.occurredAt ? { occurredAt: options.occurredAt } : {}),
        properties: eventProperties,
        contextOverride: directContextOverride,
      })
      .catch(() => {
        // Best-effort analytics must never break product flows.
      });
    trackInFlightDispatch(capturePromise);
    return true;
  };
  if (sink) {
    const pluginEvent = buildTelemetryPluginEvent(
      event,
      eventProperties,
      capturedContext,
      options?.occurredAt,
      explicitNullCompany,
    );
    const dispatched = dispatchTelemetryEventToPlugins(pluginEvent, sink);
    if (typeof dispatched === "string") {
      if (dispatched === "accepted" || dispatched === "timed_out") {
        return Promise.resolve(true);
      }
      return Promise.resolve(sendDirect());
    }
    const handoff = dispatched.then((outcome) => {
      if (outcome === "accepted" || outcome === "timed_out") return true;
      return sendDirect();
    });
    trackInFlightDispatch(handoff);
    return handoff;
  }
  return Promise.resolve(sendDirect());
}

/**
 * Emits PostHog's `$feature_flag_called` exposure event once per actor per
 * process when a Cloud user enters onboarding (both treatment and control),
 * establishing an exact denominator for A/B experiment funnels.
 */
export function trackCloudTrialExposure(input: {
  surface: "onboarding_wizard" | "onboarding_seed";
  userId?: string | null;
  companyId?: string | null;
  enabledOverride?: boolean;
  onboardingVariantOverride?: OnboardingVariant;
}): void {
  if (isTelemetryDisallowed()) return;
  const transport = directTransport;
  const sink = pluginSink;
  if (!transport && !sink) return;
  const contextOverride = {
    userId: input.userId,
    companyId: input.companyId,
  };
  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const capturedContext = captureMergedEventContext(contextOverride);
  const directContextOverride = explicitNullCompany
    ? { ...(capturedContext ?? {}), companyId: null }
    : capturedContext;
  const dedupeKey = `${capturedContext?.userId ?? "workspace"}:${capturedContext?.companyId ?? ""}`;
  if (exposedTrialActors.has(dedupeKey) || pendingTrialActors.has(dedupeKey)) return;
  const onboardingVariant = input.onboardingVariantOverride
    ? normalizeOnboardingVariant(input.onboardingVariantOverride)
    : typeof input.enabledOverride === "boolean"
      ? (input.enabledOverride ? FREE_INFERENCE_ONBOARDING_VARIANT : DEFAULT_ONBOARDING_VARIANT)
      : transport
        ? transport.onboardingVariant
        : (getResolvedOnboardingVariant() ?? DEFAULT_ONBOARDING_VARIANT);
  const enabled =
    typeof input.enabledOverride === "boolean"
      ? input.enabledOverride
      : input.onboardingVariantOverride
        ? isFreeInferenceOnboardingVariant(onboardingVariant)
        : transport
          ? transport.cloudTrialInferenceEnabled
          : (getResolvedCloudTrialInferenceEnabled() ?? false);
  setResolvedCloudTrialInferenceEnabled(enabled);
  setResolvedOnboardingVariant(onboardingVariant);
  transport?.setCloudTrialInferenceEnabled(enabled);
  transport?.setOnboardingVariant(onboardingVariant);
  const cohort = cloudTrialInferenceCohort(enabled);
  const exposureProperties = ensureInsertId({
    $feature_flag: ONBOARDING_FLOW_FLAG_KEY,
    $feature_flag_response: onboardingVariant,
    surface: input.surface,
  });
  const sendDirect = () => {
    if (!transport) return;
    exposedTrialActors.add(dedupeKey);
    const capturePromise = transport
      .captureCloudEvent({
        event: "$feature_flag_called",
        properties: exposureProperties,
        contextOverride: directContextOverride,
        setOncePersonProperties: {
          initial_onboarding_variant: onboardingVariant,
          cloud_trial_inference_cohort: cohort,
        },
      })
      .catch(() => {
        // Best-effort analytics must never break product flows.
      });
    trackInFlightDispatch(capturePromise);
  };
  if (sink) {
    const pluginEvent = buildTelemetryPluginEvent(
      "$feature_flag_called",
      {
        ...exposureProperties,
        onboarding_variant: onboardingVariant,
        cloud_trial_inference_cohort: cohort,
      },
      capturedContext,
      undefined,
      explicitNullCompany,
    );
    const dispatched = dispatchTelemetryEventToPlugins(pluginEvent, sink);
    if (typeof dispatched === "string") {
      if (dispatched === "accepted" || dispatched === "timed_out") {
        exposedTrialActors.add(dedupeKey);
        return;
      }
      sendDirect();
      return;
    }
    pendingTrialActors.add(dedupeKey);
    const handoff = dispatched.then((outcome) => {
      pendingTrialActors.delete(dedupeKey);
      if (outcome === "accepted" || outcome === "timed_out") {
        exposedTrialActors.add(dedupeKey);
      } else {
        sendDirect();
      }
    });
    trackInFlightDispatch(handoff);
    return;
  }
  sendDirect();
}

/** Stops timers, drains in-flight plugin/direct dispatches, sends queued events, then closes PostHog and clears the plugin sink. */
export async function shutdownTelemetry(): Promise<void> {
  const current = client;
  current?.stop();
  try {
    await drainInFlightTelemetryDispatches();
    if (current) {
      await current.flush();
    }
    await drainInFlightTelemetryDispatches();
  } finally {
    await directTransport?.shutdown();
    pluginSink = null;
  }
}

/** Test-only: forget the process-wide client. */
export function resetTelemetryForTests(): void {
  client?.stop();
  client = null;
  directTransport = null;
  pluginSink = null;
  telemetryOptedOut = false;
  initializationFailed = false;
  exposedTrialActors.clear();
  pendingTrialActors.clear();
  inFlightTelemetryDispatches.clear();
  resetResolvedCloudTrialInferenceEnabledForTests();
}
