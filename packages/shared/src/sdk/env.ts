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
  fromRepoLocal?: boolean;
}

export function sameOriginUrl(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

interface MultiProfileContextFile {
  version?: number;
  currentProfile?: string;
  profiles?: Record<
    string,
    {
      apiBase?: string;
      apiUrl?: string;
      companyId?: string;
      apiKey?: string;
      token?: string;
      apiKeyEnvVarName?: string;
    }
  >;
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
  dirname(p: string): string;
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

function normalizeContextRecord(
  raw: (StoredContextConfig & MultiProfileContextFile & { company?: string }) | null,
  opts: { allowCredentials?: boolean } = {},
): StoredContextConfig | null {
  if (!raw) return null;
  const allowCreds = opts.allowCredentials !== false;
  if (raw.profiles && typeof raw.profiles === "object") {
    const activeName =
      (typeof raw.currentProfile === "string" && raw.currentProfile.trim()) ||
      "default";
    const entry =
      raw.profiles[activeName] ??
      raw.profiles.default ??
      Object.values(raw.profiles)[0];
    if (entry && typeof entry === "object") {
      const envKey =
        allowCreds && typeof entry.apiKeyEnvVarName === "string" && isNodeRuntime()
          ? process.env?.[entry.apiKeyEnvVarName]?.trim() || undefined
          : undefined;
      return {
        apiBase: entry.apiBase ?? entry.apiUrl,
        apiKey: allowCreds ? (entry.apiKey ?? entry.token ?? envKey ?? raw.apiKey) : undefined,
        companyId: entry.companyId ?? raw.companyId,
      };
    }
  }
  return {
    apiBase: raw.apiBase ?? raw.apiUrl,
    apiUrl: raw.apiUrl,
    apiKey: allowCreds ? raw.apiKey : undefined,
    token: allowCreds ? raw.token : undefined,
    companyId: raw.companyId ?? raw.company,
    defaultCompanyId: raw.defaultCompanyId,
    profile: raw.profile,
  };
}

function findRepoLocalContext(
  fs: NodeFsLike,
  path: NodePathLike,
): StoredContextConfig | null {
  if (typeof process.cwd !== "function") return null;
  let dir = path.resolve(process.cwd());
  let dotFileFallback: StoredContextConfig | null = null;
  for (let depth = 0; depth < 12; depth++) {
    const localCtx = normalizeContextRecord(
      readJsonFileSync(path.join(dir, ".paperclip", "context.json")),
      { allowCredentials: false },
    );
    if (localCtx && (localCtx.apiBase || localCtx.companyId)) {
      return { ...localCtx, fromRepoLocal: true };
    }
    if (!dotFileFallback) {
      const dotFile = normalizeContextRecord(
        readJsonFileSync(path.join(dir, ".paperclip.json")),
        { allowCredentials: false },
      );
      if (dotFile && (dotFile.apiBase || dotFile.companyId)) {
        dotFileFallback = { ...dotFile, fromRepoLocal: true };
      }
    }
    if (fs.existsSync(path.join(dir, ".git"))) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dotFileFallback;
}

export function readTrustedContext(homeDirOverride?: string): StoredContextConfig | null {
  if (!isNodeRuntime()) return null;
  const fs = getNodeBuiltin<NodeFsLike>("fs");
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!fs || !os || !path) return null;

  if (homeDirOverride !== undefined) {
    if (!homeDirOverride) return null;
    return normalizeContextRecord(
      readJsonFileSync(path.join(homeDirOverride, ".paperclip", "context.json")),
    );
  }

  const envContextPath = process.env?.PAPERCLIP_CONTEXT?.trim();
  if (envContextPath) {
    const fromEnvPath = normalizeContextRecord(readJsonFileSync(envContextPath));
    if (fromEnvPath) return fromEnvPath;
  }

  const home = os.homedir();
  if (!home) return null;
  return normalizeContextRecord(
    readJsonFileSync(path.join(home, ".paperclip", "context.json")),
  );
}

interface StoredBoardAuthFile {
  credentials?: Record<
    string,
    {
      apiBase?: unknown;
      token?: unknown;
    }
  >;
}

function normalizeStoreApiBase(apiBase: string): string {
  return apiBase.trim().replace(/\/+$/, "");
}

export function readStoredBoardAuthToken(
  apiBase: string,
  homeDirOverride?: string,
): string | undefined {
  if (!isNodeRuntime() || !apiBase.trim()) return undefined;
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!os || !path) return undefined;

  let authPath: string | null = null;
  if (homeDirOverride !== undefined) {
    if (!homeDirOverride) return undefined;
    authPath = path.join(homeDirOverride, ".paperclip", "auth.json");
  } else {
    const envAuthStore = process.env?.PAPERCLIP_AUTH_STORE?.trim();
    if (envAuthStore) {
      authPath = path.resolve(envAuthStore);
    } else {
      const envHome = process.env?.PAPERCLIP_HOME?.trim();
      if (envHome) {
        authPath = path.join(path.resolve(envHome), "auth.json");
      } else {
        const home = os.homedir();
        if (!home) return undefined;
        authPath = path.join(home, ".paperclip", "auth.json");
      }
    }
  }

  const parsed = readJsonFileSync<StoredBoardAuthFile>(authPath);
  const credentials = parsed?.credentials;
  if (!credentials || typeof credentials !== "object") return undefined;

  const targetBase = normalizeStoreApiBase(apiBase);
  for (const [key, entry] of Object.entries(credentials)) {
    if (!entry || typeof entry !== "object") continue;
    const token = typeof entry.token === "string" && entry.token.trim() ? entry.token.trim() : undefined;
    if (!token) continue;
    const entryBase =
      typeof entry.apiBase === "string" && entry.apiBase.trim()
        ? normalizeStoreApiBase(entry.apiBase)
        : normalizeStoreApiBase(key);
    if (entryBase === targetBase) {
      return token;
    }
  }
  return undefined;
}

export function readStoredContext(homeDirOverride?: string): StoredContextConfig | null {
  if (!isNodeRuntime()) return null;
  const fs = getNodeBuiltin<NodeFsLike>("fs");
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!fs || !os || !path) return null;

  if (homeDirOverride !== undefined) {
    return readTrustedContext(homeDirOverride);
  }

  const envHome = process.env?.PAPERCLIP_HOME?.trim();
  if (!envHome) {
    const repoLocal = findRepoLocalContext(fs, path);
    if (repoLocal) return repoLocal;
  }

  return readTrustedContext();
}

export function readStoredProfile(
  profile: string,
  homeDirOverride?: string,
): StoredProfileConfig | null {
  if (!isNodeRuntime() || !profile) return null;
  const fs = getNodeBuiltin<NodeFsLike>("fs");
  const os = getNodeBuiltin<NodeOsLike>("os");
  const path = getNodeBuiltin<NodePathLike>("path");
  if (!fs || !os || !path) return null;
  const safeName = profile.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName) return null;
  if (homeDirOverride !== undefined) {
    if (!homeDirOverride) return null;
    return readJsonFileSync<StoredProfileConfig>(
      path.join(homeDirOverride, ".paperclip", "profiles", `${safeName}.json`),
    );
  }
  const envHome = process.env?.PAPERCLIP_HOME?.trim();
  if (envHome) {
    const fromEnvHome = readJsonFileSync<StoredProfileConfig>(
      path.join(envHome, "profiles", `${safeName}.json`),
    );
    if (fromEnvHome) return fromEnvHome;
  }

  let dir = path.resolve(process.cwd());
  for (let depth = 0; depth < 12; depth++) {
    if (fs.existsSync(path.join(dir, ".paperclip", "context.json"))) {
      const localProfile = readJsonFileSync<StoredProfileConfig>(
        path.join(dir, ".paperclip", "profiles", `${safeName}.json`),
      );
      if (localProfile) return localProfile;
      break;
    }
    if (fs.existsSync(path.join(dir, ".git"))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return readJsonFileSync<StoredProfileConfig>(
    path.join(os.homedir(), ".paperclip", "profiles", `${safeName}.json`),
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
