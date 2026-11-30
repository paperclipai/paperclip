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
import type { AnalyticsConsent } from "./consent";
import {
  ANALYTICS_MASK_TEXT_SELECTOR,
  ANALYTICS_NO_CAPTURE_CLASS,
  maskReplayAttribute,
  redactAnalyticsUrl,
} from "./privacy";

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

function superProperties(config: BrowserAnalyticsConfig) {
  return {
    deployment_source: "cloud",
    environment: config.environment,
    ...(typeof config.cloudTrialInferenceEnabled === "boolean"
      ? {
          cloud_trial_inference_enabled: config.cloudTrialInferenceEnabled,
          "$feature/cloud-trial-inference": config.cloudTrialInferenceEnabled ? "treatment" : "control",
        }
      : {}),
  };
}

type State = {
  config: BrowserAnalyticsConfig;
  client: ProductAnalyticsClient | null;
  cancelSchedule: (() => void) | null;
  pendingClient: ProductAnalyticsClient | null;
  loading: boolean;
  consent: AnalyticsConsent;
  queued: QueuedProductEvent[];
};

type QueuedProductEvent = {
  event: string;
  properties: Record<string, string>;
  timestamp: Date;
};

const MAX_QUEUED_PRODUCT_EVENTS = 50;

let state: State | null = null;
let wantedUser: ProductAnalyticsUser | null = null;
let identifiedUserId: string | null = null;

function createAnalyticsState(config: BrowserAnalyticsConfig, consent: AnalyticsConsent): State {
  return {
    config,
    client: null,
    pendingClient: null,
    cancelSchedule: null,
    loading: false,
    consent,
    queued: [],
  };
}

function applyIdentity(client: ProductAnalyticsClient, config: BrowserAnalyticsConfig) {
  const user = wantedUser;
  if (user) {
    if (identifiedUserId === user.id) return;
    const personProperties: Record<string, string> = {};
    if (user.email) personProperties.email = user.email;
    if (user.name) personProperties.name = user.name;
    if (typeof config.cloudTrialInferenceEnabled === "boolean") {
      client.identify(user.id, personProperties, {
        cloud_trial_inference_cohort: config.cloudTrialInferenceEnabled ? "treatment" : "control",
      });
    } else {
      client.identify(user.id, personProperties);
    }
    client.group(WORKSPACE_GROUP_TYPE, config.stackId);
    identifiedUserId = user.id;
    return;
  }
  if (identifiedUserId !== null) {
    // `reset` also clears super properties; keep the deployment ones.
    client.reset();
    client.register(superProperties(config));
    identifiedUserId = null;
  }
}

function sendProductEvent(client: ProductAnalyticsClient, queued: QueuedProductEvent) {
  client.capture?.(queued.event, queued.properties, { timestamp: queued.timestamp });
}

export function captureProductAnalyticsEvent(event: string, properties: Record<string, string> = {}): void {
  const current = state;
  if (!current || current.consent === "denied") return;
  const queued = { event, properties: { ...properties }, timestamp: new Date() };
  if (current.client && current.consent === "granted") {
    sendProductEvent(current.client, queued);
    return;
  }
  if (current.queued.length < MAX_QUEUED_PRODUCT_EVENTS) current.queued.push(queued);
}

function optOut(client: ProductAnalyticsClient) {
  client.opt_out_capturing?.();
  client.stopSessionRecording?.();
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
  if (client.has_opted_out_capturing?.()) optIn(client, config);
  client.register(superProperties(config));
  current.client = client;
  applyIdentity(client, config);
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
  if (state?.consent === "granted") return;
  const current = state ?? createAnalyticsState(config, "granted");
  state = current;
  current.consent = "granted";
  if (current.client) {
    optIn(current.client, current.config);
    applyIdentity(current.client, current.config);
    flushQueuedProductEvents(current, current.client);
    return;
  }
  if (current.pendingClient) {
    const client = current.pendingClient;
    current.pendingClient = null;
    initialize(current, client);
    return;
  }
  if (current.loading) return;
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
        if (current.consent !== "granted") current.pendingClient = client;
        else initialize(current, client);
      })
      .catch(() => {
        // Analytics must never break the board. A failed script load leaves it
        // off for this page session.
        if (state === current) current.loading = false;
      });
  });
}

/** Set (or clear, on sign-out) the signed-in user. Safe to call before posthog-js loads. */
export function setProductAnalyticsUser(user: ProductAnalyticsUser | null): void {
  if (wantedUser && wantedUser.id !== user?.id && state) state.queued = [];
  wantedUser = user;
  if (state?.client && state.consent === "granted") applyIdentity(state.client, state.config);
}

/**
 * Forget the signed-in person now. Sign-out calls this before it leaves the
 * page (Cloud sign-out navigates away while the session query is still
 * populated), so the next person in this browser never inherits the identity.
 */
export function resetProductAnalyticsIdentity(): void {
  setProductAnalyticsUser(null);
}

/**
 * Cancel a load that has not started yet. posthog-js cannot be unloaded once
 * it runs, so a running client keeps running; sign-out resets its identity
 * through `setProductAnalyticsUser(null)`.
 */
export function cancelPendingProductAnalytics(): void {
  if (!state || state.client || state.pendingClient || state.loading) return;
  state.cancelSchedule?.();
  state = null;
}

function stopProductAnalytics(consent: "ask" | "denied"): void {
  if (!state) return;
  state.cancelSchedule?.();
  state.cancelSchedule = null;
  const wasGranted = state.consent === "granted";
  state.consent = consent;
  if (consent === "denied") state.queued = [];
  if (state.client && wasGranted) optOut(state.client);
}

export function syncProductAnalytics(
  config: BrowserAnalyticsConfig,
  consent: AnalyticsConsent,
  options: ProductAnalyticsOptions & { immediate?: boolean },
): () => void {
  if (consent !== "granted") {
    // Hold only this page's bounded product-event queue while the choice is
    // pending. Loading PostHog and sending events still require consent.
    if (!state && consent === "ask") state = createAnalyticsState(config, consent);
    stopProductAnalytics(consent);
    return () => undefined;
  }
  const schedule: ProductAnalyticsOptions["schedule"] = options.immediate
    ? (start) => {
        start();
        return () => undefined;
      }
    : options.schedule;
  startProductAnalytics(config, { ...options, schedule });
  return cancelPendingProductAnalytics;
}

export function resetProductAnalyticsForTest(): void {
  state?.cancelSchedule?.();
  state = null;
  wantedUser = null;
  identifiedUserId = null;
}
