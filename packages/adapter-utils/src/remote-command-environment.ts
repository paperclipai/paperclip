import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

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
