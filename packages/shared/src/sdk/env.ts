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
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
}

interface NodeOsLike {
  homedir(): string;
}

interface NodePathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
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

function findAncestorContextFile(
  fs: NodeFsLike,
  path: NodePathLike,
): string | null {
  if (typeof process.cwd !== "function") return null;
  let current = path.resolve(process.cwd());
  while (true) {
    const candidate = path.resolve(current, ".paperclip", "context.json");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveContextFilePath(homeDirOverride?: string): string | null {
  if (!isNodeRuntime()) return null;
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  const fs = getNodeBuiltin<NodeFsLike>("fs");
  if (!os || !path || !fs) return null;
  if (!homeDirOverride) {
    const envContext = process.env?.PAPERCLIP_CONTEXT?.trim();
    if (envContext) return path.resolve(envContext);
    const localContext = findAncestorContextFile(fs, path);
    if (localContext) return localContext;
  }
  const home = homeDirOverride ?? os.homedir();
  if (!home) return null;
  return path.join(home, ".paperclip", "context.json");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function readStoredContext(homeDirOverride?: string): StoredContextConfig | null {
  const filePath = resolveContextFilePath(homeDirOverride);
  if (!filePath) return null;
  const raw = readJsonFileSync<Record<string, unknown>>(filePath);
  if (!raw) return null;

  // Support both CLI v2 `{ currentProfile, profiles }` and legacy flat context objects
  const profiles =
    typeof raw.profiles === "object" && raw.profiles !== null && !Array.isArray(raw.profiles)
      ? (raw.profiles as Record<string, Record<string, unknown> | undefined>)
      : null;
  const currentProfile = nonEmptyString(raw.currentProfile) ?? nonEmptyString(raw.profile);
  const selected =
    profiles && currentProfile
      ? profiles[currentProfile] ?? profiles.default
      : profiles
        ? profiles.default
        : null;

  const profileEnvVar = nonEmptyString(selected?.apiKeyEnvVarName);
  const envVarToken =
    profileEnvVar && typeof process !== "undefined"
      ? nonEmptyString(process.env?.[profileEnvVar])
      : undefined;

  return {
    apiBase: nonEmptyString(selected?.apiBase) ?? nonEmptyString(raw.apiBase),
    apiUrl: nonEmptyString(raw.apiUrl),
    apiKey:
      nonEmptyString(raw.apiKey) ??
      envVarToken,
    token: nonEmptyString(raw.token),
    companyId: nonEmptyString(selected?.companyId) ?? nonEmptyString(raw.companyId),
    defaultCompanyId: nonEmptyString(raw.defaultCompanyId),
    profile: nonEmptyString(raw.profile) ?? nonEmptyString(selected?.agentName),
  };
}

export function readStoredProfile(
  profile: string,
  homeDirOverride?: string,
): StoredProfileConfig | null {
  if (!isNodeRuntime() || !profile) return null;
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!os || !path) return null;
  const home =
    homeDirOverride ??
    nonEmptyString(process.env?.PAPERCLIP_HOME) ??
    os.homedir();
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
