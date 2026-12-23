import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import {
  REFRESH_SESSION_REPLAY_EVENT,
  notifyPluginSessionReplayRefresh,
} from "./plugin-replay-bridge";

export { REFRESH_SESSION_REPLAY_EVENT };

export const PRODUCT_ANALYTICS_CLIENT_EVENT = "paperclip:product-analytics-client";

export type FeatureFlagValue = boolean | string;

export interface ExternalProductAnalyticsClient {
  capture?(event: string, properties?: Record<string, unknown>, options?: { timestamp?: Date }): unknown;
  reset?(): void;
  has_opted_out_capturing?(): boolean;
  getFeatureFlag?(key: string, options?: { send_event?: boolean }): FeatureFlagValue | undefined;
  getFeatureFlagPayload?(key: string): unknown;
  onFeatureFlags?(
    callback: (flags: string[], variants: Record<string, FeatureFlagValue>) => void,
  ): (() => void) | void;
  managesReplayWorkContent?: boolean;
}

export type ExternalProductAnalyticsRegistration = {
  client: ExternalProductAnalyticsClient;
  userId?: string | null;
  consentRequired?: boolean;
  managesReplayWorkContent?: boolean;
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

let externalState: ExternalState | null = null;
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
    }
  }
}

export function hasCapturedProductEvent(onceKey: string) {
  if (capturedThisPage.has(onceKey)) return true;
  try { return window.localStorage.getItem(onceKey) === "1"; } catch { return false; }
}

function scopedCaptureAllowed() {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (nav.globalPrivacyControl || nav.doNotTrack === "1") return false;
  const consentRequired = externalState?.consentRequired ?? false;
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
  if (externalState) {
    sendProductEvent(externalState.client, queued);
    return;
  }
  if (scope && preStartQueued.some(entry => entry.scope?.onceKey === scope.onceKey)) return;
  if (preStartQueued.length < MAX_QUEUED_PRODUCT_EVENTS) preStartQueued.push(queued);
}

function detachExternalProductAnalyticsClient(): void {
  if (!externalState) return;
  externalState.unsubscribeFeatureFlags?.();
  externalState = null;
  notifyExternalClientListeners();
  identifiedUserId = null;
  featureFlagIdentityVersion += 1;
  notifyFeatureFlagListeners();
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
  identifiedUserId = next.userId;
  featureFlagIdentityVersion += 1;
  notifyFeatureFlagListeners();
  const unsubscribe = next.client.onFeatureFlags?.(() => {
    if (externalState !== next) return;
    next.flagsLoaded = true;
    next.flagsIdentityVersion = featureFlagIdentityVersion;
    notifyFeatureFlagListeners();
  });
  next.unsubscribeFeatureFlags = typeof unsubscribe === "function" ? unsubscribe : null;
  if (preStartQueued.length > 0) {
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

export function refreshSessionReplay(): void {
  notifyPluginSessionReplayRefresh();
}

export function resetProductAnalyticsIdentity(): void {
  preStartQueued = [];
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

function featureFlagsReadyClient(): ExternalProductAnalyticsClient | null {
  if (!externalState || !externalState.flagsLoaded) return null;
  if (externalState.client.has_opted_out_capturing?.()) return null;
  return externalState.client;
}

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
  return Boolean(externalState?.client);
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
  if (!externalState || !featureFlagsReadyClient()) return -1;
  return externalState.flagsIdentityVersion === featureFlagIdentityVersion
    ? externalState.flagsIdentityVersion
    : -1;
}

export function subscribeFeatureFlags(listener: () => void): () => void {
  featureFlagListeners.add(listener);
  return () => {
    featureFlagListeners.delete(listener);
  };
}

export function resetProductAnalyticsForTest(): void {
  capturedThisPage.clear();
  externalState?.unsubscribeFeatureFlags?.();
  externalState = null;
  identifiedUserId = null;
  preStartQueued = [];
  featureFlagIdentityVersion = 0;
  notifyExternalClientListeners();
  notifyFeatureFlagListeners();
}
