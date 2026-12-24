import type { RequestHandler } from "express";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { PLUGIN_RPC_ERROR_CODES, type TelemetryPluginEvent } from "@paperclipai/plugin-sdk";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  TelemetryClient,
  type TelemetryState,
  type TelemetryTransport,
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
  cloudTrialInferenceCohort,
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
  resetResolvedCloudTrialInferenceEnabledForTests,
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "./services/cloud-onboarding-state.js";
import { managedPluginEnabledCompanies } from "./services/managed-plugin-worker-env.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "./services/plugin-worker-manager.js";
import {
  captureTelemetryEventContext,
  createGatedTelemetryRequestContextMiddleware,
  type TelemetryEventContext,
} from "./telemetry-request-context.js";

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

const NOOP_COLLECTOR_TRANSPORT: TelemetryTransport = {
  hashesPrivateRefs: true,
  send: async () => ({ kind: "ok" }),
};

/**
 * Returns true when the deployment disables the default open-source collector
 * transport while keeping `telemetry.events.subscribe` plugin delivery active.
 * `PAPERCLIP_TELEMETRY_DISABLED=1` still disables both paths.
 */
function isTelemetryCollectorDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PAPERCLIP_TELEMETRY_COLLECTOR_DISABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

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
let exposedClient: TelemetryClient | null = null;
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
 * Registers or clears the server-side telemetry plugin sink.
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
 * timeout (`"timed_out"`, where the worker may still complete in-flight), and
 * definite refusal/unavailable failure (`"refused"`, where callers such as
 * `/api/onboarding/telemetry` can signal browser fallback).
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
): TelemetryEventContext | undefined {
  const reqCtx = captureTelemetryEventContext();
  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const merged: TelemetryEventContext = {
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
  mergedContext?: TelemetryEventContext,
  occurredAt?: string,
  explicitNullCompany = false,
): TelemetryPluginEvent {
  const stack = getCloudStackContext(process.env);
  const distinctId =
    mergedContext?.userId ?? (stack?.stackId ? `workspace:${stack.stackId}` : "workspace:unknown");
  const normalizedProperties: Record<string, string | number | boolean | null> = {
    ...(serverVersion ? { version: serverVersion } : {}),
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

const PLUGIN_UNHASHED_PRIVATE_REF_EVENTS = new Set([
  "agent.task_run",
  "agent.task_completed",
]);

/**
 * Vendor-neutral forwarding wrapper around `TelemetryClient` so shared product
 * events (`task.created`, `task.completed`, `agent.task_run`, etc.) emitted
 * via `getTelemetryClient()` also fan out to active `telemetry.events.subscribe`
 * plugin subscribers with captured request/company/user/task/run context, while
 * leaving the open-source collector envelope strictly hashed and every
 * `TelemetryClient` method (including `hashPrivateRef`, `flush`, `stop`, and
 * `privateRefsHashed`) intact.
 */
function createPluginForwardingTelemetryClient(
  baseClient: TelemetryClient,
  options?: { collectorDisabled?: boolean },
): TelemetryClient {
  const collectorDisabled = options?.collectorDisabled === true;
  const track: TelemetryClient["track"] = (eventName, ...args) => {
    const registered = baseClient.isRegisteredEventName(eventName);
    const pluginActive = hasActiveServerTelemetryPlugin();
    const rawDimensions = args[0] as Record<string, unknown> | undefined;

    if (!collectorDisabled) {
      // When a telemetry plugin is active, `privateRefsHashed` is `false` so
      // `agent.task_run` / `agent.task_completed` pass raw `task_id` into
      // `track()`. Re-hash `task_id` on the collector copy so the open-source
      // collector never receives raw task identifiers, while the plugin event
      // receives the unhashed `task_id`. Private source refs (`company.imported`)
      // always call `hashPrivateRef()` directly and stay hashed on both paths.
      let collectorDimensions = rawDimensions;
      if (
        pluginActive
        && PLUGIN_UNHASHED_PRIVATE_REF_EVENTS.has(eventName)
        && typeof rawDimensions?.task_id === "string"
        && rawDimensions.task_id.length > 0
      ) {
        collectorDimensions = {
          ...rawDimensions,
          task_id: baseClient.hashPrivateRef(rawDimensions.task_id),
        };
      }

      if (args.length > 0) {
        (baseClient.track as (...trackArgs: unknown[]) => void)(
          eventName,
          collectorDimensions,
          ...args.slice(1),
        );
      } else {
        (baseClient.track as (...trackArgs: unknown[]) => void)(eventName);
      }
    }

    if (registered && pluginActive) {
      void emitServerTelemetryPluginEvent(eventName, rawDimensions).catch(() => undefined);
    }
  };
  const trackDynamic: TelemetryClient["trackDynamic"] = (eventName, dimensions) => {
    if (!collectorDisabled) {
      baseClient.trackDynamic(eventName, dimensions);
    }
    // Skip `plugin.*` events emitted by plugin workers via `ctx.telemetry.track`
    // so a plugin that both emits and subscribes cannot trigger a feedback loop.
    if (!eventName.startsWith("plugin.") && hasActiveServerTelemetryPlugin()) {
      void emitServerTelemetryPluginEvent(eventName, dimensions).catch(() => undefined);
    }
  };
  return new Proxy(baseClient, {
    get(target, prop) {
      if (prop === "track" && !Object.hasOwn(target, "track")) return track;
      if (prop === "trackDynamic" && !Object.hasOwn(target, "trackDynamic")) return trackDynamic;
      if (prop === "privateRefsHashed" && !Object.hasOwn(target, "privateRefsHashed")) {
        return target.privateRefsHashed && !hasActiveServerTelemetryPlugin();
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function initTelemetry(
  fileConfig?: { enabled?: boolean },
): TelemetryClient | null {
  if (exposedClient || initializationFailed) return exposedClient;

  const config = resolveTelemetryConfig(fileConfig);
  if (!config.enabled) {
    telemetryOptedOut = true;
    return null;
  }
  telemetryOptedOut = false;

  let pendingClient: TelemetryClient | null = null;
  try {
    const collectorDisabled = isTelemetryCollectorDisabled();
    const stateDir = path.join(resolvePaperclipInstanceRoot(), "telemetry");
    let state: TelemetryState | null = null;
    const getState = () => (state ??= loadOrCreateState(stateDir, serverVersion));
    pendingClient = new TelemetryClient(
      config,
      getState,
      serverVersion,
      Math.random,
      collectorDisabled ? NOOP_COLLECTOR_TRANSPORT : undefined,
    );
    if (!collectorDisabled) {
      trackServerStarted(pendingClient, { os_platform: process.platform });
      pendingClient.startPeriodicFlush(60_000);
    }
    client = pendingClient;
    exposedClient = createPluginForwardingTelemetryClient(pendingClient, { collectorDisabled });
    return exposedClient;
  } catch {
    pendingClient?.stop();
    initializationFailed = true;
    console.warn("[telemetry] Initialization failed; telemetry is disabled for this process.");
    return null;
  }
}

export function getTelemetryClient(): TelemetryClient | null {
  return exposedClient;
}

/** Whether an active server-side telemetry plugin subscriber is registered and telemetry is enabled. */
export function hasActiveServerTelemetryPlugin(): boolean {
  if (isTelemetryDisallowed() || !pluginSink) return false;
  return typeof pluginSink.hasSubscribers === "function" ? pluginSink.hasSubscribers() : true;
}

/** Whether server-side onboarding/product telemetry has an active plugin delivery sink. */
export function isServerTelemetryActive(): boolean {
  return hasActiveServerTelemetryPlugin();
}

/**
 * Returns the Express request-context middleware for server telemetry.
 *
 * Mounts a zero-overhead dynamically gated wrapper that opens the
 * AsyncLocalStorage context only while a server telemetry plugin subscriber is
 * active and telemetry is not opted out. Installs without an active telemetry
 * plugin skip context capture and ignore browser tracing headers.
 */
export function resolveTelemetryRequestContextMiddleware(): RequestHandler {
  return createGatedTelemetryRequestContextMiddleware(hasActiveServerTelemetryPlugin);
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
 * Emits a server-side product/onboarding telemetry event to active telemetry
 * plugin subscribers (never sent through the open-source collector). Resolves
 * to `true` when delivered to an active telemetry plugin subscriber (or timed
 * out after dispatch) and `false` when no subscriber accepted it. Never rejects
 * or throws to callers.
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
  return emitServerTelemetryPluginEvent(event, properties, contextOverride, options).then(
    (outcome) => outcome === "accepted" || outcome === "timed_out",
  );
}

/**
 * Emits a `$feature_flag_called` exposure event once per actor per process via
 * active telemetry plugin subscribers when a Cloud user enters onboarding (both
 * treatment and control), establishing an exact denominator for experiment
 * funnels.
 */
export function trackCloudTrialExposure(input: {
  surface: "onboarding_wizard" | "onboarding_seed";
  userId?: string | null;
  companyId?: string | null;
  enabledOverride?: boolean;
  onboardingVariantOverride?: OnboardingVariant;
}): void {
  if (isTelemetryDisallowed()) return;
  const sink = pluginSink;
  if (!sink) return;
  const contextOverride = {
    userId: input.userId,
    companyId: input.companyId,
  };
  const explicitNullCompany = hasExplicitNullCompanyOverride(contextOverride);
  const capturedContext = captureMergedEventContext(contextOverride);
  const dedupeKey = `${capturedContext?.userId ?? "workspace"}:${capturedContext?.companyId ?? ""}`;
  if (exposedTrialActors.has(dedupeKey) || pendingTrialActors.has(dedupeKey)) return;
  const onboardingVariant = input.onboardingVariantOverride
    ? normalizeOnboardingVariant(input.onboardingVariantOverride)
    : typeof input.enabledOverride === "boolean"
      ? (input.enabledOverride ? FREE_INFERENCE_ONBOARDING_VARIANT : DEFAULT_ONBOARDING_VARIANT)
      : (getResolvedOnboardingVariant() ?? DEFAULT_ONBOARDING_VARIANT);
  const enabled =
    typeof input.enabledOverride === "boolean"
      ? input.enabledOverride
      : input.onboardingVariantOverride
        ? isFreeInferenceOnboardingVariant(onboardingVariant)
        : (getResolvedCloudTrialInferenceEnabled() ?? false);
  setResolvedCloudTrialInferenceEnabled(enabled);
  setResolvedOnboardingVariant(onboardingVariant);
  const cohort = cloudTrialInferenceCohort(enabled);
  const exposureProperties = ensureInsertId({
    $feature_flag: ONBOARDING_FLOW_FLAG_KEY,
    $feature_flag_response: onboardingVariant,
    surface: input.surface,
  });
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
    }
    return;
  }
  pendingTrialActors.add(dedupeKey);
  const handoff = dispatched.then((outcome) => {
    pendingTrialActors.delete(dedupeKey);
    if (outcome === "accepted" || outcome === "timed_out") {
      exposedTrialActors.add(dedupeKey);
    }
  });
  trackInFlightDispatch(handoff);
}

/** Stops timers, drains in-flight plugin dispatches, flushes queued collector events, then clears the plugin sink. */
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
    pluginSink = null;
  }
}

/** Test-only: forget the process-wide client. */
export function resetTelemetryForTests(): void {
  client?.stop();
  client = null;
  exposedClient = null;
  pluginSink = null;
  telemetryOptedOut = false;
  initializationFailed = false;
  exposedTrialActors.clear();
  pendingTrialActors.clear();
  inFlightTelemetryDispatches.clear();
  resetResolvedCloudTrialInferenceEnabledForTests();
}
