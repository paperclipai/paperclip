// Browser product analytics (PostHog) for hosted Paperclip Cloud.
//
// This is the only module that talks to posthog-js. It runs only when the
// signed-in session carries a `browserAnalytics` config, which the server
// sends only for a cloud-managed instance with a PostHog project token and
// `PAPERCLIP_POSTHOG_BROWSER_ENABLED=1`. Without a config nothing here runs
// and posthog-js is never fetched.
//
// posthog-js is not an npm dependency of the board. It loads as PostHog's
// browser script (`/static/array.js`) through the same-origin proxy, like the
// extensions it loads itself (recorder, web vitals). So it is in no bundle
// chunk, and self-hosted installs, which have no proxy, can never load it.
// See `ProductAnalyticsGate.tsx` and `server/src/services/cloud-posthog-browser.ts`.
//
// To keep cold loads fast, posthog-js loads only after the page settles
// (first paint, page reads finished, browser idle), or at a deadline.
//
// Identity: after sign-in the user's ID becomes the PostHog person, with email
// and name set as person properties only (never event properties), and the
// browser joins the `workspace` group for this stack. Sign-out resets both.
//
// Product events that the server already sends (`PAPERCLIP_EVENTS`) must never
// be captured here; `product-analytics-events.test.ts` enforces that.

import type { BrowserAnalyticsConfig } from "@paperclipai/shared";
import {
  ANALYTICS_MASK_TEXT_SELECTOR,
  ANALYTICS_NO_CAPTURE_CLASS,
  maskReplayAttribute,
  maskReplayText,
  redactAnalyticsUrl,
} from "./privacy";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import {
  REFRESH_SESSION_REPLAY_EVENT,
  notifyPluginSessionReplayRefresh,
} from "./plugin-replay-bridge";

export { REFRESH_SESSION_REPLAY_EVENT };

export const PRODUCT_ANALYTICS_CLIENT_EVENT = "paperclip:product-analytics-client";

export type FeatureFlagValue = boolean | string;

/** The posthog-js calls this module makes. */
export interface ProductAnalyticsClient {
  init(token: string, config: PostHogInitOptions): unknown;
  register(properties: Record<string, unknown>): void;
  identify(
    distinctId: string,
    personProperties?: Record<string, unknown>,
    personPropertiesSetOnce?: Record<string, unknown>,
  ): void;
  group(groupType: string, groupKey: string): void;
  reset(): void;
  capture?(event: string, properties?: Record<string, unknown>, options?: { timestamp?: Date }): unknown;
  opt_out_capturing?(): void;
  opt_in_capturing?(): void;
  has_opted_out_capturing?(): boolean;
  startSessionRecording?(): void;
  stopSessionRecording?(): void;
  getFeatureFlag?(key: string, options?: { send_event?: boolean }): FeatureFlagValue | undefined;
  getFeatureFlagPayload?(key: string): unknown;
  onFeatureFlags?(
    callback: (flags: string[], variants: Record<string, FeatureFlagValue>) => void,
  ): (() => void) | void;
}

/** An event as posthog-js hands it to `before_send`. */
export type CapturedEvent = {
  event: string;
  properties: Record<string, unknown>;
  timestamp?: Date;
  [key: string]: unknown;
};

/** The posthog-js `init` options this module sets (posthog-js `PostHogConfig`). */
export type PostHogInitOptions = {
  api_host: string;
  ui_host?: string;
  persistence: "localStorage";
  cross_subdomain_cookie: boolean;
  secure_cookie: boolean;
  person_profiles: "identified_only";
  capture_pageview: "history_change";
  capture_pageleave: boolean;
  autocapture: boolean;
  mask_all_text: boolean;
  mask_all_element_attributes: boolean;
  capture_performance: { web_vitals: boolean };
  enable_heatmaps: boolean;
  disable_session_recording: boolean;
  session_recording: {
    maskAllInputs: boolean;
    maskTextSelector: string;
    maskTextFn: (text: string, element?: HTMLElement | null) => string;
    maskAttributeFn: (name: string, value: string, element?: Element | null) => string;
    blockClass: string;
  };
  tracing_headers: string[];
  mask_personal_data_properties: boolean;
  before_send: (event: CapturedEvent | null) => CapturedEvent | null;
  disable_surveys: boolean;
  disable_product_tours: boolean;
  disable_web_experiments: boolean;
  disable_conversations: boolean;
};

export type ProductAnalyticsUser = {
  id: string;
  email: string | null;
  name: string | null;
};

export type ExternalProductAnalyticsClient = Pick<
  ProductAnalyticsClient,
  | "capture"
  | "reset"
  | "has_opted_out_capturing"
  | "getFeatureFlag"
  | "getFeatureFlagPayload"
  | "onFeatureFlags"
> & {
  managesReplayWorkContent?: boolean;
};

export type ExternalProductAnalyticsRegistration = {
  client: ExternalProductAnalyticsClient;
  userId?: string | null;
  consentRequired?: boolean;
  managesReplayWorkContent?: boolean;
};

export type ProductAnalyticsOptions = {
  /** Overridable for tests. Defaults to loading PostHog's script through the proxy. */
  load?: (config: BrowserAnalyticsConfig) => Promise<ProductAnalyticsClient>;
  /** Calls `start` when posthog-js may load; returns a cancel function. */
  schedule: (start: () => void) => () => void;
};

/** Load posthog-js no later than this after the session arrives. */
export const PRODUCT_ANALYTICS_LOAD_DEADLINE_MS = 15_000;

const WORKSPACE_GROUP_TYPE = "workspace";

/** PostHog's browser build, served by the assets host through the proxy. */
export const POSTHOG_SCRIPT_PATH = "/static/array.js";

type WindowWithPostHog = Window & { posthog?: Partial<ProductAnalyticsClient> };

function loadPostHog(config: BrowserAnalyticsConfig): Promise<ProductAnalyticsClient> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${config.apiHost}${POSTHOG_SCRIPT_PATH}`;
    script.async = true;
    script.onload = () => {
      const client = (window as WindowWithPostHog).posthog;
      if (client && typeof client.init === "function") resolve(client as ProductAnalyticsClient);
      else reject(new Error("posthog_script_did_not_load"));
    };
    script.onerror = () => reject(new Error("posthog_script_did_not_load"));
    document.head.appendChild(script);
  });
}

const GZIP_MAGIC = "\x1f\x8b";

/** Redacts URL secrets in every string, including replay meta events (their `href`). */
function redactStrings(value: unknown): unknown {
  if (typeof value === "string") {
    // Compressed replay data is binary in a string; its attributes were
    // already masked by `maskReplayAttribute` before compression.
    return value.startsWith(GZIP_MAGIC) ? value : redactAnalyticsUrl(value);
  }
  if (Array.isArray(value)) return value.map(redactStrings);
  // Plain objects only: a `Date` (the event timestamp) and other class
  // instances pass through unchanged.
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactStrings(entry)]));
  }
  return value;
}

/**
 * Last step before an event leaves the browser.
 * - Drops the page title: posthog-js copies `document.title` into page views,
 *   and Paperclip titles name the task and the organization.
 * - Redacts secrets in URLs (`$current_url`, `$referrer`, replay meta `href`,
 *   ...): one-time claim and invite tokens and secret query values.
 */
export function scrubCapturedEvent(event: CapturedEvent | null): CapturedEvent | null {
  if (!event) return event;
  const scrubbed = redactStrings(event) as CapturedEvent;
  if (scrubbed.properties) {
    delete scrubbed.properties.title;
    delete scrubbed.properties.$title;
  }
  return scrubbed;
}

export function buildPostHogInitOptions(
  config: BrowserAnalyticsConfig,
  apiHostname: string,
): PostHogInitOptions {
  return {
    api_host: config.apiHost,
    ...(config.uiHost ? { ui_host: config.uiHost } : {}),
    // Browser storage only: never set non-HttpOnly JavaScript cookies. Cookie
    // flags stay explicitly hardened as defense in depth if a future SDK path
    // ever consults cookie options.
    persistence: "localStorage",
    cross_subdomain_cookie: false,
    secure_cookie: true,
    person_profiles: "identified_only",
    capture_pageview: "history_change",
    capture_pageleave: true,
    // Clicks and their element tree only: never element text or attribute
    // values, so no customer content reaches autocapture events.
    autocapture: true,
    mask_all_text: true,
    mask_all_element_attributes: true,
    capture_performance: { web_vitals: true },
    enable_heatmaps: true,
    disable_session_recording: !config.replayEnabled,
    session_recording: {
      // Text shows; only marked customer content and secrets mask (privacy.ts).
      maskAllInputs: true,
      maskTextSelector: ANALYTICS_MASK_TEXT_SELECTOR,
      // Shows work content only when the company holds no Google or Slack data.
      maskTextFn: maskReplayText,
      // Attributes too (title, aria-label, alt, src, ...): deny by default.
      maskAttributeFn: maskReplayAttribute,
      blockClass: ANALYTICS_NO_CAPTURE_CLASS,
    },
    // Links browser sessions to server events (X-POSTHOG-SESSION-ID and
    // friends). Our own origin only; no third-party request gets them.
    tracing_headers: [apiHostname],
    // Advertising click IDs in URLs are personal data.
    mask_personal_data_properties: true,
    before_send: scrubCapturedEvent,
    // Features we do not use. Off, so posthog-js only calls the endpoints the
    // server proxy allows (server/src/routes/posthog-proxy.ts).
    disable_surveys: true,
    disable_product_tours: true,
    disable_web_experiments: true,
    disable_conversations: true,
  };
}

type BrowserAnalyticsConfigCompat = BrowserAnalyticsConfig & {
  onboardingVariant?: string;
};

function resolvedOnboardingVariant(config: BrowserAnalyticsConfigCompat): string | undefined {
  const raw = config.onboardingVariant?.trim();
  return raw || undefined;
}

function superProperties(config: BrowserAnalyticsConfigCompat) {
  const onboardingVariant = resolvedOnboardingVariant(config);
  return {
    deployment_source: "cloud",
    environment: config.environment,
    ...(typeof config.cloudTrialInferenceEnabled === "boolean"
      ? {
          cloud_trial_inference_enabled: config.cloudTrialInferenceEnabled,
          "$feature/cloud-trial-inference": config.cloudTrialInferenceEnabled ? "treatment" : "control",
        }
      : {}),
    ...(onboardingVariant
      ? {
          onboarding_variant: onboardingVariant,
          "$feature/onboarding-flow": onboardingVariant,
        }
      : {}),
  };
}

type State = {
  config: BrowserAnalyticsConfig;
  client: ProductAnalyticsClient | null;
  cancelSchedule: (() => void) | null;
  loading: boolean;
  optedOutAtLoad: boolean;
  queued: QueuedProductEvent[];
  flagsLoaded: boolean;
  /** Matches `featureFlagIdentityVersion` once `onFeatureFlags` fires for the current identity. */
  flagsIdentityVersion: number;
  unsubscribeFeatureFlags: (() => void) | null;
};

type CaptureScope = { userId: string; onceKey: string };
const capturedThisPage = new Set<string>();

type QueuedProductEvent = {
  scope?: CaptureScope;
  event: string;
  properties: Record<string, string>;
  timestamp: Date;
};

const MAX_QUEUED_PRODUCT_EVENTS = 50;

type ExternalState = {
  client: ExternalProductAnalyticsClient;
  userId: string | null;
  consentRequired: boolean;
  managesReplayWorkContent: boolean;
  flagsLoaded: boolean;
  flagsIdentityVersion: number;
  unsubscribeFeatureFlags: (() => void) | null;
};

let state: State | null = null;
let externalState: ExternalState | null = null;
let wantedUser: ProductAnalyticsUser | null = null;
let identifiedUserId: string | null = null;
let preStartQueued: QueuedProductEvent[] = [];
const featureFlagListeners = new Set<() => void>();
const externalClientListeners = new Set<() => void>();
let featureFlagsVersion = 0;
let featureFlagIdentityVersion = 0;

function notifyExternalClientListeners(): void {
  for (const listener of [...externalClientListeners]) {
    try {
      listener();
    } catch {
      // Analytics listeners must never break rendering.
    }
  }
}

function notifyFeatureFlagListeners(): void {
  featureFlagsVersion += 1;
  for (const listener of [...featureFlagListeners]) {
    try {
      listener();
    } catch {
      // Analytics listeners must never break rendering.
    }
  }
}

function createAnalyticsState(config: BrowserAnalyticsConfig): State {
  return {
    config,
    client: null,
    cancelSchedule: null,
    loading: false,
    optedOutAtLoad: false,
    queued: [],
    flagsLoaded: false,
    flagsIdentityVersion: -1,
    unsubscribeFeatureFlags: null,
  };
}

function applyIdentity(client: ProductAnalyticsClient, config: BrowserAnalyticsConfigCompat) {
  const user = wantedUser;
  if (user) {
    if (identifiedUserId === user.id) return;
    const personProperties: Record<string, string> = {};
    if (user.email) personProperties.email = user.email;
    if (user.name) personProperties.name = user.name;
    const personPropertiesSetOnce: Record<string, string> = {};
    if (typeof config.cloudTrialInferenceEnabled === "boolean") {
      personPropertiesSetOnce.cloud_trial_inference_cohort = config.cloudTrialInferenceEnabled ? "treatment" : "control";
    }
    const onboardingVariant = resolvedOnboardingVariant(config);
    if (onboardingVariant) {
      personPropertiesSetOnce.initial_onboarding_variant = onboardingVariant;
    }
    if (Object.keys(personPropertiesSetOnce).length > 0) {
      client.identify(user.id, personProperties, personPropertiesSetOnce);
    } else {
      client.identify(user.id, personProperties);
    }
    client.group(WORKSPACE_GROUP_TYPE, config.stackId);
    identifiedUserId = user.id;
    featureFlagIdentityVersion += 1;
    notifyFeatureFlagListeners();
    return;
  }
  if (identifiedUserId !== null) {
    // `reset` also clears super properties; keep the deployment ones.
    client.reset();
    client.register(superProperties(config));
    identifiedUserId = null;
    if (state) state.flagsLoaded = false;
    featureFlagIdentityVersion += 1;
    notifyFeatureFlagListeners();
  }
}

export function hasCapturedProductEvent(onceKey: string) {
  if (capturedThisPage.has(onceKey)) return true;
  try { return window.localStorage.getItem(onceKey) === "1"; } catch { return false; }
}

function scopedCaptureAllowed() {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (state?.optedOutAtLoad || nav.globalPrivacyControl || nav.doNotTrack === "1") return false;
  const consentRequired = state?.config.consentRequired ?? externalState?.consentRequired ?? false;
  try {
    const choice = window.localStorage.getItem(DEVICE_STORAGE_KEYS.analyticsConsent);
    return choice !== "denied" && (!consentRequired || choice === "granted");
  } catch {
    return false;
  }
}

function sendProductEvent(client: ExternalProductAnalyticsClient, queued: QueuedProductEvent) {
  const scope = queued.scope;
  if (scope) {
    if (scope.userId !== identifiedUserId || !scopedCaptureAllowed() || client.has_opted_out_capturing?.() || !client.capture) return;
    if (hasCapturedProductEvent(scope.onceKey)) return;
  }
  client.capture?.(queued.event, queued.properties, { timestamp: queued.timestamp });
  if (scope) {
    capturedThisPage.add(scope.onceKey);
    try { window.localStorage.setItem(scope.onceKey, "1"); } catch { return; }
  }
}

export function captureProductAnalyticsEvent(event: string, properties: Record<string, string> = {}, scope?: CaptureScope): void {
  if (scope && (!scopedCaptureAllowed() || hasCapturedProductEvent(scope.onceKey))) return;
  const queued = { scope, event, properties: { ...properties }, timestamp: new Date() };
  const current = state;
  if (!current) {
    if (externalState) {
      sendProductEvent(externalState.client, queued);
      return;
    }
    if (preStartQueued.length < MAX_QUEUED_PRODUCT_EVENTS) preStartQueued.push(queued);
    return;
  }
  if (current.client) {
    sendProductEvent(current.client, queued);
    return;
  }
  if (scope && current.queued.some(entry => entry.scope?.onceKey === scope.onceKey)) return;
  if (current.queued.length < MAX_QUEUED_PRODUCT_EVENTS) current.queued.push(queued);
}

function detachExternalProductAnalyticsClient(): void {
  if (!externalState) return;
  externalState.unsubscribeFeatureFlags?.();
  externalState = null;
  notifyExternalClientListeners();
  if (!state) {
    identifiedUserId = null;
    featureFlagIdentityVersion += 1;
    notifyFeatureFlagListeners();
  }
}

export function registerExternalProductAnalyticsClient(
  registration: ExternalProductAnalyticsRegistration | null,
): void {
  if (!registration) {
    detachExternalProductAnalyticsClient();
    return;
  }
  externalState?.unsubscribeFeatureFlags?.();
  const next: ExternalState = {
    client: registration.client,
    userId: registration.userId ?? null,
    consentRequired: registration.consentRequired === true,
    managesReplayWorkContent:
      registration.managesReplayWorkContent === true
      || registration.client.managesReplayWorkContent === true,
    flagsLoaded: false,
    flagsIdentityVersion: -1,
    unsubscribeFeatureFlags: null,
  };
  externalState = next;
  notifyExternalClientListeners();
  if (!state) {
    identifiedUserId = next.userId;
    featureFlagIdentityVersion += 1;
    notifyFeatureFlagListeners();
  }
  const unsubscribe = next.client.onFeatureFlags?.(() => {
    if (externalState !== next) return;
    next.flagsLoaded = true;
    next.flagsIdentityVersion = featureFlagIdentityVersion;
    notifyFeatureFlagListeners();
  });
  next.unsubscribeFeatureFlags = typeof unsubscribe === "function" ? unsubscribe : null;
  if (!state && preStartQueued.length > 0) {
    const queued = preStartQueued;
    preStartQueued = [];
    for (const event of queued) sendProductEvent(next.client, event);
  }
}

function handleExternalProductAnalyticsClientEvent(rawEvent: Event): void {
  const detail = (rawEvent as CustomEvent<ExternalProductAnalyticsRegistration | null | undefined>).detail;
  if (detail === null) {
    registerExternalProductAnalyticsClient(null);
    return;
  }
  if (!detail || typeof detail !== "object" || !detail.client || typeof detail.client !== "object") {
    return;
  }
  registerExternalProductAnalyticsClient(detail);
}

if (typeof window !== "undefined") {
  window.addEventListener(PRODUCT_ANALYTICS_CLIENT_EVENT, handleExternalProductAnalyticsClientEvent);
}

function optIn(client: ProductAnalyticsClient, config: BrowserAnalyticsConfig) {
  client.opt_in_capturing?.();
  if (config.replayEnabled) client.startSessionRecording?.();
}

function flushQueuedProductEvents(current: State, client: ProductAnalyticsClient) {
  const queued = current.queued;
  current.queued = [];
  for (const event of queued) sendProductEvent(client, event);
}

function initialize(current: State, client: ProductAnalyticsClient) {
  const { config } = current;
  client.init(config.token, buildPostHogInitOptions(config, window.location.hostname));
  current.optedOutAtLoad = client.has_opted_out_capturing?.() === true;
  if (current.optedOutAtLoad) optIn(client, config);
  client.register(superProperties(config));
  current.client = client;
  notifyFeatureFlagListeners();
  applyIdentity(client, config);
  const unsubscribe = client.onFeatureFlags?.(() => {
    if (state !== current) return;
    current.flagsLoaded = true;
    current.flagsIdentityVersion = featureFlagIdentityVersion;
    notifyFeatureFlagListeners();
  });
  current.unsubscribeFeatureFlags = typeof unsubscribe === "function" ? unsubscribe : null;
  flushQueuedProductEvents(current, client);
}

/**
 * Start browser analytics for this page session. Idempotent: posthog-js is a
 * page-wide singleton, so later calls (session refetches) keep the first
 * config.
 */
export function startProductAnalytics(
  config: BrowserAnalyticsConfig,
  options: ProductAnalyticsOptions,
): void {
  if (state) return;
  const current = createAnalyticsState(config);
  if (preStartQueued.length > 0) {
    current.queued.push(...preStartQueued.slice(0, MAX_QUEUED_PRODUCT_EVENTS));
    preStartQueued = [];
  }
  state = current;
  const load = options.load ?? loadPostHog;
  current.cancelSchedule = options.schedule(() => {
    // The scheduler may call back more than once (settled page, deadline).
    const cancel = current.cancelSchedule;
    current.cancelSchedule = null;
    cancel?.();
    if (state !== current || current.loading) return;
    current.loading = true;
    load(current.config)
      .then((client) => {
        if (state !== current) return;
        initialize(current, client);
      })
      .catch(() => {
        // Analytics must never break the board. A failed script load leaves it
        // off for this page session.
        if (state === current) current.loading = false;
      });
  });
}

/**
 * Record the page again from a fresh snapshot. rrweb decides masking when it
 * records a node, so text recorded masked stays masked until it re-renders.
 * `ReplayWorkContentVisibility` calls this when work content becomes visible.
 * It does nothing when replay is off or not loaded yet.
 */
export function refreshSessionReplay(): void {
  notifyPluginSessionReplayRefresh();
  const current = state;
  if (!current?.client || !current.config.replayEnabled) return;
  current.client.stopSessionRecording?.();
  current.client.startSessionRecording?.();
}

/** Set (or clear, on sign-out) the signed-in user. Safe to call before posthog-js loads. */
export function setProductAnalyticsUser(user: ProductAnalyticsUser | null): void {
  if (wantedUser && wantedUser.id !== user?.id) {
    preStartQueued = [];
    if (state) state.queued = [];
  }
  wantedUser = user;
  if (state?.client) applyIdentity(state.client, state.config);
}

/**
 * Forget the signed-in person now. Sign-out calls this before it leaves the
 * page (Cloud sign-out navigates away while the session query is still
 * populated), so the next person in this browser never inherits the identity.
 */
export function resetProductAnalyticsIdentity(): void {
  setProductAnalyticsUser(null);
  if (externalState) {
    try {
      externalState.client.reset?.();
    } catch {}
    externalState.userId = null;
    externalState.flagsLoaded = false;
    identifiedUserId = null;
    featureFlagIdentityVersion += 1;
    notifyFeatureFlagListeners();
  }
}

/**
 * Cancel a load that has not started yet. posthog-js cannot be unloaded once
 * it runs, so a running client keeps running; sign-out resets its identity
 * through `setProductAnalyticsUser(null)`.
 */
export function cancelPendingProductAnalytics(): void {
  if (!state || state.client || state.loading) return;
  state.cancelSchedule?.();
  state = null;
}

function activeFeatureFlagsState(): { client: ExternalProductAnalyticsClient; flagsLoaded: boolean; flagsIdentityVersion: number } | null {
  if (state?.client) return { client: state.client, flagsLoaded: state.flagsLoaded, flagsIdentityVersion: state.flagsIdentityVersion };
  if (externalState?.client) return externalState;
  return null;
}

function featureFlagsReadyClient(): ExternalProductAnalyticsClient | null {
  const active = activeFeatureFlagsState();
  if (!active || !active.flagsLoaded) return null;
  if (active.client.has_opted_out_capturing?.()) return null;
  return active.client;
}

/**
 * Returns the current PostHog feature flag value once posthog-js has loaded
 * flags on Cloud, or `undefined` on self-hosted installs, while loading, or
 * when opted out. Pass `sendEvent: false` for pure reads (such as inside
 * render) so `$feature_flag_called` is only emitted on real exposure.
 */
export function getFeatureFlag(
  key: string,
  options: { sendEvent?: boolean } = {},
): FeatureFlagValue | undefined {
  try {
    const client = featureFlagsReadyClient();
    if (!client?.getFeatureFlag) return undefined;
    const value = client.getFeatureFlag(
      key,
      options.sendEvent === false ? { send_event: false } : undefined,
    );
    return typeof value === "boolean" || typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the optional JSON payload attached to a PostHog feature flag, or `undefined`. */
export function getFeatureFlagPayload(key: string): unknown {
  try {
    const client = featureFlagsReadyClient();
    if (!client?.getFeatureFlagPayload) return undefined;
    return client.getFeatureFlagPayload(key);
  } catch {
    return undefined;
  }
}

export function areFeatureFlagsLoaded(): boolean {
  return featureFlagsReadyClient() !== null;
}

export function hasProductAnalyticsClient(): boolean {
  return Boolean(state?.client || externalState?.client);
}

export function externalProductAnalyticsManagesReplayWorkContent(): boolean {
  return externalState?.managesReplayWorkContent === true;
}

export function subscribeExternalProductAnalyticsClient(listener: () => void): () => void {
  externalClientListeners.add(listener);
  return () => {
    externalClientListeners.delete(listener);
  };
}

export function getFeatureFlagsVersion(): number {
  return featureFlagsVersion;
}

export function getFeatureFlagIdentityVersion(): number {
  const active = activeFeatureFlagsState();
  if (!active || !featureFlagsReadyClient()) return -1;
  return active.flagsIdentityVersion === featureFlagIdentityVersion
    ? active.flagsIdentityVersion
    : -1;
}

/** Subscribe to PostHog feature flag load and identity updates. */
export function subscribeFeatureFlags(listener: () => void): () => void {
  featureFlagListeners.add(listener);
  return () => {
    featureFlagListeners.delete(listener);
  };
}

export function resetProductAnalyticsForTest(): void {
  capturedThisPage.clear();
  state?.unsubscribeFeatureFlags?.();
  state?.cancelSchedule?.();
  state = null;
  externalState?.unsubscribeFeatureFlags?.();
  externalState = null;
  wantedUser = null;
  identifiedUserId = null;
  preStartQueued = [];
  featureFlagIdentityVersion = 0;
  notifyExternalClientListeners();
  notifyFeatureFlagListeners();
}
