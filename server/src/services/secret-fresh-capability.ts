import { resolvePaperclipInstanceId } from "../home-paths.js";
import { readRuntimeToolsClaims, signRuntimeToolsClaims } from "../runtime-tools-token.js";

interface SecretFreshCapabilityClaims {
  company_id: string;
  agent_id: string;
  run_id: string;
  secret_id: string;
  config_path: string;
  scope: "secret_fresh";
  iat: number;
  exp: number;
  instance_id: string;
}

export const SECRET_FRESH_ROUTE_PATH = "/runtime-tools/secrets/fresh";
const SECRET_FRESH_URL_SUFFIX = "_FRESH_URL";
const SECRET_FRESH_TOKEN_SUFFIX = "_FRESH_TOKEN";
const TTL_SECONDS = 48 * 60 * 60;

function createSecretFreshCapability(input: {
  companyId: string;
  agentId: string;
  runId: string;
  secretId: string;
  configPath: string;
}): string | null {
  const now = Math.floor(Date.now() / 1000);
  const claims: SecretFreshCapabilityClaims = {
    company_id: input.companyId,
    agent_id: input.agentId,
    run_id: input.runId,
    secret_id: input.secretId,
    config_path: input.configPath,
    scope: "secret_fresh",
    iat: now,
    exp: now + TTL_SECONDS,
    instance_id: resolvePaperclipInstanceId(),
  };
  return signRuntimeToolsClaims(claims);
}

export function verifySecretFreshCapability(token: string): SecretFreshCapabilityClaims | null {
  const claims = readRuntimeToolsClaims(token);
  if (
    !claims
    || claims.scope !== "secret_fresh"
    || typeof claims.agent_id !== "string"
    || typeof claims.run_id !== "string"
    || typeof claims.secret_id !== "string"
    || typeof claims.config_path !== "string"
  ) return null;
  return claims as unknown as SecretFreshCapabilityClaims;
}

export function secretFreshEnvironmentBindings(env: Record<string, string>) {
  return Object.entries(env).flatMap(([tokenKey, capability]) => {
    if (!tokenKey.endsWith(SECRET_FRESH_TOKEN_SUFFIX) || !verifySecretFreshCapability(capability)) return [];
    const envKey = tokenKey.slice(0, -SECRET_FRESH_TOKEN_SUFFIX.length);
    const urlKey = `${envKey}${SECRET_FRESH_URL_SUFFIX}`;
    return typeof env[urlKey] === "string" ? [{ envKey, urlKey, tokenKey, capability }] : [];
  });
}

export function oauthSecretFreshEnvironment(input: {
  companyId: string;
  agentId: string;
  runId: string;
  secretId: string;
  envKey: string;
}): { url: [string, string]; token: [string, string] } | null {
  const apiUrl = process.env.PAPERCLIP_API_URL?.trim().replace(/\/+$/, "").replace(/\/api$/, "");
  if (!apiUrl) return null;
  const token = createSecretFreshCapability({
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    secretId: input.secretId,
    configPath: `env.${input.envKey}`,
  });
  if (!token) return null;
  return {
    url: [`${input.envKey}${SECRET_FRESH_URL_SUFFIX}`, `${apiUrl}${SECRET_FRESH_ROUTE_PATH}`],
    token: [`${input.envKey}${SECRET_FRESH_TOKEN_SUFFIX}`, token],
  };
}
