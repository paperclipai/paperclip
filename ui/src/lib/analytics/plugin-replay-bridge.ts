// Shared, typed bridge between Core session-replay visibility and an external
// analytics plugin that manages PostHog outside `session.browserAnalytics`.
//
// Core observes:
// 1. `<html data-ph-plugin-replay-work-content-enabled="1">` (or `"true"`) when
//    an external plugin has enabled session replay and wants Core to evaluate
//    per-company work-content eligibility;
// 2. An optional `ReplayConnectionClassifier` callback registered by the plugin
//    to supply deployment-specific connection classification rules;
// 3. Session-replay refresh notifications via registered listeners and the
//    cross-bundle `paperclip:refresh-session-replay` window `CustomEvent`.

import type { ToolConnection } from "@paperclipai/shared";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE =
  "data-ph-plugin-replay-work-content-enabled";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE = "1";

export const REFRESH_SESSION_REPLAY_EVENT = "paperclip:refresh-session-replay";

export type ReplayConnectionInput =
  Pick<ToolConnection, "name" | "config" | "transportConfig">
  & { metadata?: Record<string, unknown> | null };

export type ReplayConnectionClassifier = (connection: ReplayConnectionInput) => boolean;

let pluginConnectionClassifier: ReplayConnectionClassifier | null = null;
let pluginConnectionClassifierVersion = 0;
const pluginClassifierListeners = new Set<() => void>();
const replayRefreshListeners = new Set<() => void>();

export function setReplayConnectionClassifier(classifier: ReplayConnectionClassifier | null): void {
  pluginConnectionClassifier = classifier;
  pluginConnectionClassifierVersion += 1;
  for (const listener of pluginClassifierListeners) listener();
}

export function classifyConnectionWithPlugin(connection: ReplayConnectionInput): boolean {
  return pluginConnectionClassifier?.(connection) === true;
}

export function subscribePluginConnectionClassifier(onStoreChange: () => void): () => void {
  pluginClassifierListeners.add(onStoreChange);
  return () => {
    pluginClassifierListeners.delete(onStoreChange);
  };
}

export function readPluginConnectionClassifierVersion(): number {
  return pluginConnectionClassifierVersion;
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
  replayRefreshListeners.add(listener);
  return () => {
    replayRefreshListeners.delete(listener);
  };
}

export function notifyPluginSessionReplayRefresh(): void {
  for (const listener of replayRefreshListeners) listener();
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent(REFRESH_SESSION_REPLAY_EVENT));
  }
}
