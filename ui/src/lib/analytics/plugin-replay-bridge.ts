// Shared, typed bridge between Core session-replay visibility and an external
// analytics plugin that manages PostHog outside `session.browserAnalytics`.
//
// Runtime reachability across isolated bundles:
// - Host startup (`initPluginBridge` in `ui/src/plugins/bridge-init.ts`) exposes
//   `setReplayConnectionClassifier`, `setPluginReplayWorkContentEnabled`, and
//   `subscribePluginSessionReplayRefresh` on `globalThis.__paperclipPluginBridge__.sdkUi`,
//   and the plugin loader (`ui/src/plugins/slots.tsx`) re-exports them through
//   the `@paperclipai/plugin-sdk/ui` (`sdk-ui`) module shim.
// - Live state is also stored on `globalThis.__paperclipReplayBridge__`, so even
//   a standalone or multi-bundle script shares the same singleton state with Core.
//
// Ordering contract for external producers:
// 1. Register any custom `ReplayConnectionClassifier` (or set the declarative
//    `data-ph-plugin-replay-gateway-slugs` attribute on `<html>`) BEFORE calling
//    `setPluginReplayWorkContentEnabled(true)` / setting
//    `data-ph-plugin-replay-work-content-enabled="1"`, so the initial replay
//    eligibility evaluation and snapshot never race a late classifier.
// 2. Listener callbacks are isolated in `try/catch`, and a throwing classifier
//    fails closed (`true`) so an external plugin fault can never unmask replay
//    content or disrupt Core UI effects.

import { connectionSourceSlug, type ToolConnection } from "@paperclipai/shared";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE =
  "data-ph-plugin-replay-work-content-enabled";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE = "1";

export const PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE =
  "data-ph-plugin-replay-gateway-slugs";

export const REFRESH_SESSION_REPLAY_EVENT = "paperclip:refresh-session-replay";

export type ReplayConnectionInput =
  Pick<ToolConnection, "name" | "config" | "transportConfig">
  & { metadata?: Record<string, unknown> | null };

export type ReplayConnectionClassifier = (connection: ReplayConnectionInput) => boolean;

export interface PaperclipReplayBridgeGlobal {
  classifier: ReplayConnectionClassifier | null;
  version: number;
  classifierListeners: Set<() => void>;
  replayRefreshListeners: Set<() => void>;
  setReplayConnectionClassifier: (classifier: ReplayConnectionClassifier | null) => void;
  setPluginReplayWorkContentEnabled: (enabled: boolean) => void;
  subscribePluginSessionReplayRefresh: (listener: () => void) => () => void;
}

declare global {
  // eslint-disable-next-line no-var
  var __paperclipReplayBridge__: PaperclipReplayBridgeGlobal | undefined;
}

function getReplayBridgeState(): PaperclipReplayBridgeGlobal {
  const existing = globalThis.__paperclipReplayBridge__;
  if (existing) return existing;
  const created: PaperclipReplayBridgeGlobal = {
    classifier: null,
    version: 0,
    classifierListeners: new Set<() => void>(),
    replayRefreshListeners: new Set<() => void>(),
    setReplayConnectionClassifier,
    setPluginReplayWorkContentEnabled,
    subscribePluginSessionReplayRefresh,
  };
  globalThis.__paperclipReplayBridge__ = created;
  return created;
}

export function setReplayConnectionClassifier(classifier: ReplayConnectionClassifier | null): void {
  const bridge = getReplayBridgeState();
  bridge.classifier = classifier;
  bridge.version += 1;
  for (const listener of [...bridge.classifierListeners]) {
    try {
      listener();
    } catch {
      // Isolate faulty external plugin listeners from Core state updates.
    }
  }
}

export function setPluginReplayWorkContentEnabled(enabled: boolean): void {
  if (typeof document === "undefined") return;
  if (enabled) {
    document.documentElement.setAttribute(
      PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
      PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE,
    );
  } else {
    document.documentElement.removeAttribute(PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE);
  }
}

function readDeclarativePluginGatewaySlugs(): ReadonlySet<string> | null {
  if (typeof document === "undefined") return null;
  const raw = document.documentElement.getAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE);
  if (!raw) return null;
  const slugs = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return slugs.length > 0 ? new Set(slugs) : null;
}

export function classifyConnectionWithPlugin(connection: ReplayConnectionInput): boolean {
  const declarativeSlugs = readDeclarativePluginGatewaySlugs();
  if (declarativeSlugs) {
    const slug = (connectionSourceSlug(connection) || "").toLowerCase();
    if (slug && declarativeSlugs.has(slug)) return true;
  }
  const classifier = getReplayBridgeState().classifier;
  if (!classifier) return false;
  try {
    return classifier(connection) === true;
  } catch {
    // Fail closed if an external classifier throws.
    return true;
  }
}

export function subscribePluginConnectionClassifier(onStoreChange: () => void): () => void {
  const bridge = getReplayBridgeState();
  if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(onStoreChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE],
    });
    bridge.classifierListeners.add(onStoreChange);
    return () => {
      observer.disconnect();
      bridge.classifierListeners.delete(onStoreChange);
    };
  }
  bridge.classifierListeners.add(onStoreChange);
  return () => {
    bridge.classifierListeners.delete(onStoreChange);
  };
}

export function readPluginConnectionClassifierVersion(): string {
  const bridge = getReplayBridgeState();
  const attr = typeof document !== "undefined"
    ? document.documentElement.getAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE) ?? ""
    : "";
  return `${bridge.version}:${attr}`;
}

export function subscribePluginReplayWorkContentEnabled(onStoreChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(onStoreChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE],
  });
  return () => observer.disconnect();
}

export function readPluginReplayWorkContentEnabled(): boolean {
  if (typeof document === "undefined") return false;
  const raw = document.documentElement
    .getAttribute(PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE)
    ?.trim()
    .toLowerCase();
  return raw === PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE || raw === "true";
}

export function readServerPluginReplayWorkContentEnabled(): boolean {
  return false;
}

export function subscribePluginSessionReplayRefresh(listener: () => void): () => void {
  const bridge = getReplayBridgeState();
  bridge.replayRefreshListeners.add(listener);
  return () => {
    bridge.replayRefreshListeners.delete(listener);
  };
}

export function notifyPluginSessionReplayRefresh(): void {
  const bridge = getReplayBridgeState();
  for (const listener of [...bridge.replayRefreshListeners]) {
    try {
      listener();
    } catch {
      // Isolate faulty external plugin listeners so Core replay refresh still runs.
    }
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(REFRESH_SESSION_REPLAY_EVENT));
    } catch {
      // Isolate faulty window event listeners from Core layout effects.
    }
  }
}

// Eagerly register the global bridge handle whenever Core loads this module.
getReplayBridgeState();
