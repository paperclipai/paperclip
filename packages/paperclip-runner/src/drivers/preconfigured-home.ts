import { lstatSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const PRECONFIGURED_HOME_ENV = "PAPERCLIP_RUNNER_HOME_MODE";
export const PRECONFIGURED_HOME_KEYS = [
  "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
] as const;
export const PRECONFIGURED_IDENTITY_KEYS = ["USER", "LOGNAME"] as const;

const PRECONFIGURED_USERNAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._@$+\\-]{0,254}$/;

function isValidPreconfiguredUsername(value: string): boolean {
  return !/[\0\r\n]/.test(value) && PRECONFIGURED_USERNAME_PATTERN.test(value);
}

function safeOsUsername(): string | undefined {
  try {
    const username = userInfo().username;
    return isValidPreconfiguredUsername(username) ? username : undefined;
  } catch {
    return undefined;
  }
}

export function usesPreconfiguredHome(environment: NodeJS.ProcessEnv | undefined): boolean {
  return environment?.[PRECONFIGURED_HOME_ENV] === "preconfigured";
}

/** A prepared harness home changes storage lifetime, never the execution's permission policy. */
export function preparedHarnessHome(environment: NodeJS.ProcessEnv | undefined, agent: string): string | null {
  const directory = environment?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME;
  if (directory === undefined) return null;
  if (agent !== "claude" || !isAbsolute(directory) || /[\0\r\n]/.test(directory)
    || resolve(directory) !== directory
    || !lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
    throw new Error("prepared_harness_home_invalid");
  }
  return directory;
}

/** Resolve on the execution machine; never create or change a user's directory. */
export function preconfiguredHomeEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const home = source.HOME ?? userInfo().homedir;
  const result: Record<string, string> = { HOME: home };
  for (const key of PRECONFIGURED_HOME_KEYS) {
    const value = key === "CLAUDE_CONFIG_DIR" && source.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME !== undefined
      ? source.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME : source[key];
    if (value !== undefined) result[key] = value;
  }
  for (const value of Object.values(result)) {
    if (!isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error("preconfigured_home_invalid");
  }
  if (!statSync(home).isDirectory()) throw new Error("preconfigured_home_unavailable");
  result.HOME = realpathSync(home);
  return result;
}

export function preconfiguredIdentityEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  options: { fallbackToHostUser?: boolean } = {},
): Record<string, string> {
  for (const key of PRECONFIGURED_IDENTITY_KEYS) {
    const explicit = source[key];
    if (explicit !== undefined && !isValidPreconfiguredUsername(explicit)) {
      throw new Error("preconfigured_home_invalid");
    }
  }
  const fallback = options.fallbackToHostUser === false ? undefined : safeOsUsername();
  const user = source.USER ?? source.LOGNAME ?? fallback;
  const logname = source.LOGNAME ?? source.USER ?? fallback;
  const result: Record<string, string> = {};
  if (user !== undefined) result.USER = user;
  if (logname !== undefined) result.LOGNAME = logname;
  return result;
}

export function preconfiguredLaunchEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  options: { runnerFilesystemRoot?: string; acpxAgent?: string } = {},
): Record<string, string> {
  const homes = options.runnerFilesystemRoot
    ? Object.fromEntries(
        PRECONFIGURED_HOME_KEYS.flatMap(key => source[key] === undefined ? [] : [[key, source[key]!]]),
      )
    : preconfiguredHomeEnvironment(source);
  if (!homes.HOME) throw new Error("preconfigured_home_unavailable");
  // Remote execution resolves the execution account on the remote machine; never copy controller USER/LOGNAME.
  const userIdentity = options.runnerFilesystemRoot
    ? {}
    : preconfiguredIdentityEnvironment(source);
  return {
    ...homes,
    ...userIdentity,
    [PRECONFIGURED_HOME_ENV]: "preconfigured",
    ...(options.acpxAgent === "claude" ? { ACPX_CLAUDE_INCLUDE_USER_SETTINGS: "1" } : {}),
  };
}

export function normalizeTransportHomeEnvironment(options: {
  provider?: string;
  acpxAgent?: string;
  homeMode?: string;
  runnerFilesystemRoot?: string;
  environment?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv | undefined {
  const provider = options.provider ?? "codex";
  const acpxAgent = options.acpxAgent ?? "codex";
  if (options.homeMode === "preconfigured") {
    if (provider !== "codex" && !(provider === "acpx" && ["claude", "codex"].includes(acpxAgent))) {
      throw new Error("preconfigured_home_unsupported_provider");
    }
    const source = { ...(options.environment ?? process.env) };
    if (options.runnerFilesystemRoot) {
      for (const key of PRECONFIGURED_IDENTITY_KEYS) delete source[key];
    }
    return {
      ...source,
      ...preconfiguredLaunchEnvironment(source, {
        runnerFilesystemRoot: options.runnerFilesystemRoot,
        acpxAgent: provider === "acpx" ? options.acpxAgent : undefined,
      }),
    };
  }
  let environment = options.environment;
  if (environment?.[PRECONFIGURED_HOME_ENV] !== undefined) {
    environment = { ...environment };
    delete environment[PRECONFIGURED_HOME_ENV];
  }
  if (provider === "acpx" && acpxAgent === "claude" && environment?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME !== undefined) {
    const next = { ...environment };
    if (options.runnerFilesystemRoot) {
      for (const key of PRECONFIGURED_IDENTITY_KEYS) delete next[key];
      return next;
    }
    return {
      ...next,
      ...preconfiguredIdentityEnvironment(next),
    };
  }
  return environment;
}

export function preconfiguredCodexHome(source: NodeJS.ProcessEnv = process.env): string {
  return source.CODEX_HOME ?? join(source.HOME ?? userInfo().homedir, ".codex");
}
