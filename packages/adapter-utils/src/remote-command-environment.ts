import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { serverEnvironmentForRuns } from "./host-process-policy.js";

export const SERVER_ENVIRONMENT_MARKER_KEY = "SERVER_PROCESS_ENVIRONMENT_ID";

export type RemoteCommandKind = "sandbox command" | "ssh command" | "agent launch";
export type RemoteCommandEnvironmentReport = { adapter: string; call: RemoteCommandKind };

const adapterScope = new AsyncLocalStorage<string>();
const reported = new Set<string>();
let marker: string | null = null;
let report = (entry: RemoteCommandEnvironmentReport): void => {
  console.warn("Removed inherited settings from a remote command", entry);
};

export function markServerEnvironment(): void {
  marker = randomUUID();
  process.env[SERVER_ENVIRONMENT_MARKER_KEY] = marker;
}

export function setRemoteCommandEnvironmentReporter(next: typeof report): void {
  report = next;
}

export function withRemoteCommandAdapter<T>(adapter: string, run: () => T): T {
  return adapterScope.run(adapter, run);
}

export function withoutServerEnvironmentMarker<T extends NodeJS.ProcessEnv>(env: T): T {
  const result = { ...env };
  delete result[SERVER_ENVIRONMENT_MARKER_KEY];
  return result;
}

export function ownRemoteCommandEnvironment<T extends NodeJS.ProcessEnv>(env: T, call: RemoteCommandKind): T;
export function ownRemoteCommandEnvironment<T extends NodeJS.ProcessEnv>(env: T | undefined, call: RemoteCommandKind): T | undefined;
export function ownRemoteCommandEnvironment<T extends NodeJS.ProcessEnv>(env: T | undefined, call: RemoteCommandKind): T | undefined {
  if (!env || marker === null || env[SERVER_ENVIRONMENT_MARKER_KEY] !== marker) return env;
  const entry = { adapter: adapterScope.getStore() ?? "unknown", call };
  if (process.env.NODE_ENV === "test" || process.env.VITEST) {
    throw new Error(`The ${entry.call} for ${entry.adapter} was given a copy of the server's environment. Pass the run's own environment instead.`);
  }
  const key = `${entry.adapter}:${entry.call}`;
  if (!reported.has(key)) {
    reported.add(key);
    report(entry);
  }
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => process.env[name] !== value)) as T;
}

export const REMOTE_SETUP_SERVER_SETTINGS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NPM_CONFIG_REGISTRY", "npm_config_registry",
] as const;

export async function remoteSetupEnvironment(ownEnv: Record<string, string>): Promise<Record<string, string>> {
  const serverEnv = await serverEnvironmentForRuns();
  const ownNames = new Set(Object.keys(ownEnv).map((name) => name.toUpperCase()));
  const result = { ...ownEnv };
  for (const name of REMOTE_SETUP_SERVER_SETTINGS) {
    const value = serverEnv[name];
    if (!value || ownNames.has(name.toUpperCase())) continue;
    if (name.toUpperCase() === "NPM_CONFIG_REGISTRY" && !isRegistryWithoutLogin(value)) continue;
    result[name] = value;
  }
  return result;
}

function isRegistryWithoutLogin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password;
}
