import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolvePaperclipConfigPathForInstance } from "../packages/shared/src/home-paths.ts";

const DEPLOYMENT_ENV_KEYS = ["PAPERCLIP_DEPLOYMENT_MODE", "PAPERCLIP_DEPLOYMENT_EXPOSURE"] as const;

export interface ConfiguredDevDeployment {
  configPath: string;
  mode: "local_trusted" | "authenticated" | null;
  exposure: "private" | "public" | null;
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

export function readConfiguredDevDeployment(configPath: string): ConfiguredDevDeployment {
  let server: unknown;
  try {
    server = (JSON.parse(readFileSync(configPath, "utf8")) as { server?: unknown } | null)?.server;
  } catch {
    return { configPath, mode: null, exposure: null };
  }
  const record = server && typeof server === "object" ? (server as Record<string, unknown>) : {};
  const mode = record.deploymentMode === "authenticated" || record.deploymentMode === "local_trusted"
    ? record.deploymentMode
    : null;
  const exposure = record.exposure === "public" || record.exposure === "private" ? record.exposure : null;
  return { configPath, mode, exposure };
}

export function describeConfiguredDevMode(
  deployment: ConfiguredDevDeployment,
  localTrustedLabel = "local_trusted (default)",
): string {
  if (deployment.mode !== "authenticated") return localTrustedLabel;
  return `authenticated/${deployment.exposure ?? "private"} (from ${deployment.configPath})`;
}

export function ignoredDeploymentEnvKeys(before: NodeJS.ProcessEnv, after: NodeJS.ProcessEnv): string[] {
  return DEPLOYMENT_ENV_KEYS.filter((key) => Boolean(before[key]?.trim()) && after[key] !== before[key]);
}

export function formatIgnoredDeploymentEnvWarning(keys: string[], configPath: string): string | null {
  if (keys.length === 0) return null;
  return (
    `[paperclip] warning: the dev runner ignores ${keys.join(" and ")}. ` +
    `It sets the mode from --bind, or from server.deploymentMode and server.exposure in ${configPath}.`
  );
}
