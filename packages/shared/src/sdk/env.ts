export interface StoredProfileConfig {
  apiKey?: string;
  agent_api_key?: string;
  agentApiKey?: string;
  token?: string;
  apiBase?: string;
  companyId?: string;
}

export interface StoredContextConfig {
  apiBase?: string;
  apiUrl?: string;
  apiKey?: string;
  token?: string;
  companyId?: string;
  defaultCompanyId?: string;
  profile?: string;
}

export interface NodeRuntimeEnv {
  apiBase?: string;
  apiKey?: string;
  company?: string;
  profile?: string;
}

interface NodeFsLike {
  readFileSync(path: string, encoding: "utf8"): string;
}

interface NodeOsLike {
  homedir(): string;
}

interface NodePathLike {
  join(...parts: string[]): string;
}

export function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    process.versions !== null &&
    typeof process.versions.node === "string"
  );
}

function getNodeBuiltin<T>(name: string): T | null {
  if (!isNodeRuntime()) return null;
  const proc = process as unknown as {
    getBuiltinModule?: (id: string) => unknown;
  };
  if (typeof proc.getBuiltinModule !== "function") return null;
  try {
    return (
      (proc.getBuiltinModule(`node:${name}`) as T | undefined) ??
      (proc.getBuiltinModule(name) as T | undefined) ??
      null
    );
  } catch {
    return null;
  }
}

function readJsonFileSync<T>(filePath: string): T | null {
  const fs = getNodeBuiltin<NodeFsLike>("fs");
  if (!fs) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function readStoredContext(homeDirOverride?: string): StoredContextConfig | null {
  if (!isNodeRuntime()) return null;
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!os || !path) return null;
  const home = homeDirOverride ?? os.homedir();
  if (!home) return null;
  return readJsonFileSync<StoredContextConfig>(
    path.join(home, ".paperclip", "context.json"),
  );
}

export function readStoredProfile(
  profile: string,
  homeDirOverride?: string,
): StoredProfileConfig | null {
  if (!isNodeRuntime() || !profile) return null;
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!os || !path) return null;
  const home = homeDirOverride ?? os.homedir();
  if (!home) return null;
  const safeName = profile.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName) return null;
  return readJsonFileSync<StoredProfileConfig>(
    path.join(home, ".paperclip", "profiles", `${safeName}.json`),
  );
}

export function extractProfileApiKey(
  cfg: StoredProfileConfig | null,
): string | undefined {
  if (!cfg) return undefined;
  return cfg.agent_api_key ?? cfg.agentApiKey ?? cfg.apiKey ?? cfg.token;
}

export function readNodeEnv(): NodeRuntimeEnv {
  if (!isNodeRuntime()) return {};
  const env = process.env ?? {};
  return {
    apiBase: env.PAPERCLIP_API_URL || undefined,
    apiKey: env.PAPERCLIP_API_KEY || undefined,
    company: env.PAPERCLIP_COMPANY_ID || undefined,
    profile: env.PAPERCLIP_PROFILE || undefined,
  };
}
