import fs from "node:fs/promises";
import path from "node:path";
import { hasNonEmptyEnvValue } from "@paperclipai/adapter-utils/paperclip-run-context";
import { resolveCopilotHome } from "./home.js";

type EnvLike = Record<string, string | undefined>;

const GITHUB_TOKEN_ENV_KEYS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;

export function detectCopilotEnvAuth(env: EnvLike): string | null {
  const tokenKey = GITHUB_TOKEN_ENV_KEYS.find((key) => hasNonEmptyEnvValue(env, key));
  if (tokenKey) return `${tokenKey} environment variable`;
  if (hasNonEmptyEnvValue(env, "COPILOT_PROVIDER_BASE_URL")) {
    return "COPILOT_PROVIDER_BASE_URL (bring-your-own-key provider)";
  }
  return null;
}

function isLogin(value: unknown): boolean {
  const login = (value as { login?: unknown } | null | undefined)?.login;
  return typeof login === "string" && login.trim().length > 0;
}

async function detectCopilotStoredLogin(env: EnvLike): Promise<string | null> {
  const configPath = path.join(resolveCopilotHome(env), "config.json");
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const body = raw
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    const config = JSON.parse(body) as { loggedInUsers?: unknown; lastLoggedInUser?: unknown } | null;
    const users = Array.isArray(config?.loggedInUsers) ? config.loggedInUsers : [];
    return isLogin(config?.lastLoggedInUser) || users.some(isLogin) ? `${configPath} (copilot login)` : null;
  } catch {
    return null;
  }
}

export async function detectLocalCopilotAuth(env: EnvLike): Promise<string | null> {
  const hostEnv = { ...process.env, ...env };
  return detectCopilotEnvAuth(hostEnv) ?? (await detectCopilotStoredLogin(hostEnv));
}
