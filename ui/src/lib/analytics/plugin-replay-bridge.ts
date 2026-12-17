// Shared, declarative DOM bridge between Core session-replay visibility and an
// external analytics plugin that manages PostHog outside `session.browserAnalytics`.
//
// Cross-bundle contract (uses standard browser DOM APIs so an external plugin
// in any separate bundle can participate without `@paperclipai/plugin-sdk/ui`
// imports or shared module state):
// 1. Optional extra connection policy attributes on `<html>` (set BEFORE
//    enabling work-content checks so the initial snapshot never races):
//    - `data-ph-plugin-replay-gateway-slugs`: comma-separated connection slugs
//    - `data-ph-plugin-replay-gateway-hosts`: comma-separated server host suffixes
// 2. Work-content eligibility opt-in attribute on `<html>`:
//    - `data-ph-plugin-replay-work-content-enabled="1"` (or `"true"`)
// 3. Replay snapshot refresh notification dispatched on `window`:
//    - `CustomEvent("paperclip:refresh-session-replay")`

import { connectionSourceSlug, type ToolConnection } from "@paperclipai/shared";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE =
  "data-ph-plugin-replay-work-content-enabled";

export const PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE = "1";

export const PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE =
  "data-ph-plugin-replay-gateway-slugs";

export const PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE =
  "data-ph-plugin-replay-gateway-hosts";

export const REFRESH_SESSION_REPLAY_EVENT = "paperclip:refresh-session-replay";

const OBSERVED_PLUGIN_ATTRIBUTES = [
  PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE,
  PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE,
  PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE,
];

export type ReplayConnectionInput =
  Pick<ToolConnection, "name" | "config" | "transportConfig">
  & {
    transport?: string | null;
    metadata?: Record<string, unknown> | null;
  };

export interface PluginReplayPolicy {
  readonly blockedSlugs: ReadonlySet<string>;
  readonly blockedHosts: readonly string[];
}

const EMPTY_PLUGIN_REPLAY_POLICY: PluginReplayPolicy = {
  blockedSlugs: new Set<string>(),
  blockedHosts: [],
};

let cachedPolicySnapshot: string | null = null;
let cachedPolicy: PluginReplayPolicy = EMPTY_PLUGIN_REPLAY_POLICY;

function parseCsvItems(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/^\.+/, ""))
    .filter(Boolean);
}

export function readPluginReplayPolicy(): PluginReplayPolicy {
  if (typeof document === "undefined") return EMPTY_PLUGIN_REPLAY_POLICY;
  const snapshot = readPluginReplayPolicySnapshot();
  if (snapshot === cachedPolicySnapshot) return cachedPolicy;
  const root = document.documentElement;
  const slugs = parseCsvItems(root.getAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE));
  const hosts = parseCsvItems(root.getAttribute(PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE));
  cachedPolicySnapshot = snapshot;
  cachedPolicy = slugs.length === 0 && hosts.length === 0
    ? EMPTY_PLUGIN_REPLAY_POLICY
    : {
        blockedSlugs: new Set(slugs),
        blockedHosts: hosts,
      };
  return cachedPolicy;
}

function matchesPluginGatewayHost(urlValue: unknown, gatewayHosts: readonly string[]): boolean {
  if (typeof urlValue !== "string" || !urlValue || gatewayHosts.length === 0) return false;
  let host: string;
  try {
    host = new URL(urlValue).hostname.toLowerCase();
  } catch {
    return false;
  }
  return gatewayHosts.some((gatewayHost) => host === gatewayHost || host.endsWith(`.${gatewayHost}`));
}

export function classifyConnectionWithPlugin(
  connection: ReplayConnectionInput,
  policy: PluginReplayPolicy = readPluginReplayPolicy(),
): boolean {
  if (policy.blockedSlugs.size > 0) {
    const slug = (connectionSourceSlug(connection) || "").toLowerCase();
    if (slug && policy.blockedSlugs.has(slug)) return true;
  }
  if (policy.blockedHosts.length > 0) {
    const transport = connection.transportConfig ?? {};
    if (
      matchesPluginGatewayHost(transport.url, policy.blockedHosts)
      || matchesPluginGatewayHost(transport.serverUrl, policy.blockedHosts)
    ) {
      return true;
    }
  }
  return false;
}

export function subscribePluginReplayPolicy(onStoreChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(onStoreChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: OBSERVED_PLUGIN_ATTRIBUTES,
  });
  return () => observer.disconnect();
}

export function readPluginReplayPolicySnapshot(): string {
  if (typeof document === "undefined") return "";
  const root = document.documentElement;
  return [
    root.getAttribute(PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE) ?? "",
    root.getAttribute(PLUGIN_REPLAY_GATEWAY_SLUGS_ATTRIBUTE) ?? "",
    root.getAttribute(PLUGIN_REPLAY_GATEWAY_HOSTS_ATTRIBUTE) ?? "",
  ].join("|");
}

export function readServerPluginReplayPolicySnapshot(): string {
  return "";
}

export function readPluginReplayWorkContentEnabled(): boolean {
  if (typeof document === "undefined") return false;
  const raw = document.documentElement
    .getAttribute(PLUGIN_REPLAY_WORK_CONTENT_ENABLED_ATTRIBUTE)
    ?.trim()
    .toLowerCase();
  return raw === PLUGIN_REPLAY_WORK_CONTENT_ENABLED_VALUE || raw === "true";
}

export function notifyPluginSessionReplayRefresh(): void {
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(REFRESH_SESSION_REPLAY_EVENT));
    } catch {
      // Isolate faulty external window event listeners from Core layout effects.
    }
  }
}
