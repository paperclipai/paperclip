import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  resolvePaperclipConfigPathForInstance,
  resolvePaperclipEnvPathForConfig,
} from "../packages/shared/src/home-paths.ts";

const DEPLOYMENT_ENV_KEYS = ["PAPERCLIP_DEPLOYMENT_MODE", "PAPERCLIP_DEPLOYMENT_EXPOSURE"] as const;
type DeploymentEnvKey = (typeof DEPLOYMENT_ENV_KEYS)[number];
type DeploymentMode = "local_trusted" | "authenticated";
type DeploymentExposure = "private" | "public";

export interface ConfiguredDevDeployment {
  configPath: string;
  envPath: string;
  envFileValues: Partial<Record<DeploymentEnvKey, string>>;
  mode: DeploymentMode | null;
  exposure: DeploymentExposure | null;
  modeSource: string | null;
  exposureSource: string | null;
}

export function resolveDevRunnerConfigPath(env: NodeJS.ProcessEnv, cwd: string): string {
  const explicit = env.PAPERCLIP_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ".paperclip", "config.json");
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) break;
  }
  return resolvePaperclipConfigPathForInstance({
    homeDir: env.PAPERCLIP_HOME,
    instanceId: env.PAPERCLIP_INSTANCE_ID,
  });
}

function asMode(value: unknown): DeploymentMode | null {
  return value === "authenticated" || value === "local_trusted" ? value : null;
}

function asExposure(value: unknown): DeploymentExposure | null {
  return value === "public" || value === "private" ? value : null;
}

function readConfigServer(configPath: string): Record<string, unknown> {
  try {
    const server = (JSON.parse(readFileSync(configPath, "utf8")) as { server?: unknown } | null)?.server;
    return server && typeof server === "object" ? (server as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const parseDotenv = (
  createRequire(path.resolve(import.meta.dirname, "../server/package.json"))("dotenv") as {
    parse: (src: string) => Record<string, string>;
  }
).parse;

function readDeploymentEnvFile(envPath: string): Partial<Record<DeploymentEnvKey, string>> {
  let parsed: Record<string, string>;
  try {
    parsed = parseDotenv(readFileSync(envPath, "utf8"));
  } catch {
    return {};
  }
  const values: Partial<Record<DeploymentEnvKey, string>> = {};
  for (const key of DEPLOYMENT_ENV_KEYS) {
    if (parsed[key] !== undefined) values[key] = parsed[key];
  }
  return values;
}

export function resolveServerCwdEnvPath(env: NodeJS.ProcessEnv, repoRoot: string): string | null {
  return env.PAPERCLIP_DISABLE_CWD_ENV_FILE === "true" ? null : path.join(repoRoot, "server", ".env");
}

function isSameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

export function readConfiguredDevDeployment(
  configPath: string,
  serverCwdEnvPath: string | null = null,
): ConfiguredDevDeployment {
  const server = readConfigServer(configPath);
  const envPath = resolvePaperclipEnvPathForConfig(configPath);
  const envFiles = [envPath];
  if (serverCwdEnvPath && !isSameFile(serverCwdEnvPath, envPath)) envFiles.push(serverCwdEnvPath);
  const envFileValues: Partial<Record<DeploymentEnvKey, string>> = {};
  const envFileSources: Partial<Record<DeploymentEnvKey, string>> = {};
  for (const file of envFiles) {
    const values = readDeploymentEnvFile(file);
    for (const key of DEPLOYMENT_ENV_KEYS) {
      if (values[key] === undefined || envFileValues[key] !== undefined) continue;
      envFileValues[key] = values[key];
      envFileSources[key] = file;
    }
  }
  const envMode = asMode(envFileValues.PAPERCLIP_DEPLOYMENT_MODE);
  const configMode = asMode(server.deploymentMode);
  const envExposure = asExposure(envFileValues.PAPERCLIP_DEPLOYMENT_EXPOSURE);
  const configExposure = asExposure(server.exposure);
  return {
    configPath,
    envPath,
    envFileValues,
    mode: envMode ?? configMode,
    exposure: envExposure ?? configExposure,
    modeSource: envMode ? envFileSources.PAPERCLIP_DEPLOYMENT_MODE! : configMode ? configPath : null,
    exposureSource: envExposure ? envFileSources.PAPERCLIP_DEPLOYMENT_EXPOSURE! : configExposure ? configPath : null,
  };
}

export function describeConfiguredDevMode(
  deployment: ConfiguredDevDeployment,
  localTrustedLabel = "local_trusted (default)",
): string {
  if (deployment.mode !== "authenticated") {
    return deployment.mode === "local_trusted" && deployment.modeSource && deployment.modeSource !== deployment.configPath
      ? `local_trusted (from ${deployment.modeSource})`
      : localTrustedLabel;
  }
  const sources = [deployment.modeSource, deployment.exposureSource].filter(
    (source, index, all): source is string => Boolean(source) && all.indexOf(source) === index,
  );
  return `authenticated/${deployment.exposure ?? "private"} (from ${sources.join(" and ")})`;
}

export function pickDeploymentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const key of DEPLOYMENT_ENV_KEYS) {
    if (env[key] !== undefined) picked[key] = env[key];
  }
  return picked;
}

export function ignoredDeploymentEnvKeys(
  before: NodeJS.ProcessEnv,
  after: NodeJS.ProcessEnv,
  deployment?: ConfiguredDevDeployment,
): string[] {
  return DEPLOYMENT_ENV_KEYS.filter((key) => {
    const value = before[key];
    if (!value?.trim() || after[key] === value) return false;
    return !(after[key] === undefined && deployment?.envFileValues[key] === value.trim());
  });
}

export function formatIgnoredDeploymentEnvWarning(keys: string[], configPath: string): string | null {
  if (keys.length === 0) return null;
  return (
    `[paperclip] warning: the dev runner ignores ${keys.join(" and ")}. ` +
    `It sets the mode from --bind, or from server.deploymentMode and server.exposure in ${configPath} and the .env files the server loads.`
  );
}
