import type { TelemetryPluginEvent } from "@paperclipai/plugin-sdk";
import { createHash } from "node:crypto";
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
import type { PluginWorkerManager } from "./services/plugin-worker-manager.js";
import {
  capturePostHogEventContext,
  createPostHogDirectTransport,
  type PostHogDirectTransport,
  type PostHogEventContext,
  type PostHogNodeFactory,
} from "./services/posthog-direct/index.js";

export interface ServerTelemetryPluginSink {
  (event: TelemetryPluginEvent): boolean | Promise<boolean>;
  hasSubscribers?: () => boolean;
}

const PLUGIN_TELEMETRY_RPC_TIMEOUT_MS = 5_000;

let client: TelemetryClient | null = null;
let directTransport: PostHogDirectTransport | null = null;
let pluginSink: ServerTelemetryPluginSink | null = null;
let telemetryOptedOut = false;
let initializationFailed = false;
const exposedTrialActors = new Set<string>();
const pendingTrialActors = new Set<string>();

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

/**
 * Builds a fire-and-forget telemetry sink backed by running plugin workers
 * that declare the `telemetry.events.subscribe` capability and advertise the
 * `emitTelemetryEvent` RPC method. Resolves to `true` only when at least one
 * worker accepts the RPC call, so rejected/closed/sleeping workers fall back
 * cleanly to direct delivery. Never throws or blocks the caller.
 */
export function createPluginWorkerTelemetrySink(
  workerManager: Pick<PluginWorkerManager, "listRunningWorkers" | "call">,
  options?: { timeoutMs?: number },
): ServerTelemetryPluginSink {
  const timeoutMs = options?.timeoutMs ?? PLUGIN_TELEMETRY_RPC_TIMEOUT_MS;
  const sink: ServerTelemetryPluginSink = (event: TelemetryPluginEvent): boolean | Promise<boolean> => {
    const eligible = getEligibleTelemetryWorkers(workerManager);
    if (eligible.length === 0) return false;
    return Promise.allSettled(
      eligible.map((worker) =>
        workerManager.call(worker.pluginId, "emitTelemetryEvent", event, timeoutMs),
      ),
    ).then((results) => results.some((result) => result.status === "fulfilled"));
  };
  sink.hasSubscribers = () => getEligibleTelemetryWorkers(workerManager).length > 0;
  return sink;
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
  contextOverride?: {
    userId?: string | null;
    companyId?: string | null;
    sessionId?: string | null;
    windowId?: string | null;
  },
  occurredAt?: string,
): TelemetryPluginEvent {
  const reqCtx = capturePostHogEventContext();
  const mergedContext: PostHogEventContext = {
    ...(reqCtx ?? {}),
    ...(contextOverride?.userId ? { userId: contextOverride.userId } : {}),
    ...(contextOverride?.companyId ? { companyId: contextOverride.companyId } : {}),
    ...(contextOverride?.sessionId ? { sessionId: contextOverride.sessionId } : {}),
    ...(contextOverride?.windowId ? { windowId: contextOverride.windowId } : {}),
  };
  const stack = getCloudStackContext(process.env);
  const distinctId =
    mergedContext.userId ?? (stack?.stackId ? `workspace:${stack.stackId}` : "workspace:unknown");
  const normalizedProperties: Record<string, string | number | boolean | null> = {
    ...(mergedContext.companyId ? { company_id: mergedContext.companyId } : {}),
    ...(mergedContext.userId ? { user_id: mergedContext.userId } : {}),
    ...(mergedContext.taskId ? { task_id: mergedContext.taskId } : {}),
    ...(mergedContext.runId ? { run_id: mergedContext.runId } : {}),
    ...sanitizeTelemetryPluginProperties(properties),
    ...(mergedContext.sessionId ? { $session_id: mergedContext.sessionId } : {}),
    ...(mergedContext.windowId ? { $window_id: mergedContext.windowId } : {}),
  };
  return {
    event,
    distinctId,
    ...(Object.keys(normalizedProperties).length > 0 ? { properties: normalizedProperties } : {}),
    ...(stack?.stackId ? { groups: { workspace: stack.stackId } } : {}),
    occurredAt: occurredAt ?? new Date().toISOString(),
  };
}

function dispatchTelemetryEventToPlugins(
  event: TelemetryPluginEvent,
): boolean | Promise<boolean> {
  if (isTelemetryDisallowed()) return false;
  const sink = pluginSink;
  if (!sink) return false;
  try {
    const result = sink(event);
    if (result && typeof (result as Promise<boolean>).then === "function") {
      return (result as Promise<boolean>).then(
        (accepted) => accepted === true,
        () => false,
      );
    }
    return result === true;
  } catch {
    return false;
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
 * Emits a Cloud-only direct PostHog event (never sent through the self-hosted
 * collector). Fire-and-forget; never throws to callers.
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
): void {
  if (isTelemetryDisallowed()) return;
  const transport = directTransport;
  const sendDirect = () => {
    if (!transport) return;
    const normalizedContext: Partial<PostHogEventContext> | undefined = contextOverride
      ? {
          ...(contextOverride.userId ? { userId: contextOverride.userId } : {}),
          ...(contextOverride.companyId ? { companyId: contextOverride.companyId } : {}),
          ...(contextOverride.sessionId ? { sessionId: contextOverride.sessionId } : {}),
          ...(contextOverride.windowId ? { windowId: contextOverride.windowId } : {}),
        }
      : undefined;
    void transport
      .captureCloudEvent({
        event,
        ...(options?.occurredAt ? { occurredAt: options.occurredAt } : {}),
        properties,
        contextOverride: normalizedContext,
      })
      .catch(() => {
        // Best-effort analytics must never break product flows.
      });
  };
  if (pluginSink) {
    const pluginEvent = buildTelemetryPluginEvent(
      event,
      properties,
      contextOverride,
      options?.occurredAt,
    );
    const dispatched = dispatchTelemetryEventToPlugins(pluginEvent);
    if (dispatched === true) return;
    if (dispatched && typeof dispatched.then === "function") {
      void dispatched.then((accepted) => {
        if (!accepted) sendDirect();
      });
      return;
    }
  }
  sendDirect();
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
  if (!transport && !pluginSink) return;
  const dedupeKey = `${input.userId ?? "workspace"}:${input.companyId ?? ""}`;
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
  const exposureProperties = {
    $feature_flag: ONBOARDING_FLOW_FLAG_KEY,
    $feature_flag_response: onboardingVariant,
    surface: input.surface,
  };
  const sendDirect = () => {
    if (!transport) return;
    exposedTrialActors.add(dedupeKey);
    void transport
      .captureCloudEvent({
        event: "$feature_flag_called",
        properties: exposureProperties,
        contextOverride: {
          ...(input.userId ? { userId: input.userId } : {}),
          ...(input.companyId ? { companyId: input.companyId } : {}),
        },
        setOncePersonProperties: {
          initial_onboarding_variant: onboardingVariant,
          cloud_trial_inference_cohort: cohort,
        },
      })
      .catch(() => {
        // Best-effort analytics must never break product flows.
      });
  };
  if (pluginSink) {
    const pluginEvent = buildTelemetryPluginEvent(
      "$feature_flag_called",
      {
        ...exposureProperties,
        onboarding_variant: onboardingVariant,
        cloud_trial_inference_cohort: cohort,
      },
      {
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.companyId ? { companyId: input.companyId } : {}),
      },
    );
    const dispatched = dispatchTelemetryEventToPlugins(pluginEvent);
    if (dispatched === true) {
      exposedTrialActors.add(dedupeKey);
      return;
    }
    if (dispatched && typeof dispatched.then === "function") {
      pendingTrialActors.add(dedupeKey);
      void dispatched.then((accepted) => {
        pendingTrialActors.delete(dedupeKey);
        if (accepted) {
          exposedTrialActors.add(dedupeKey);
        } else {
          sendDirect();
        }
      });
      return;
    }
  }
  sendDirect();
}

/** Stops timers, sends queued events, then closes the PostHog client if any. */
export async function shutdownTelemetry(): Promise<void> {
  const current = client;
  if (!current) return;
  current.stop();
  try {
    await current.flush();
  } finally {
    await directTransport?.shutdown();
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
  resetResolvedCloudTrialInferenceEnabledForTests();
}
