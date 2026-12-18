import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\s/-]{0,79}$/;
// Must match packages/shared/src/sdk/env.ts readStoredProfile() safe filename stem.
const SDK_SAFE_PROFILE_STEM_RE = /^[A-Za-z0-9._-]+$/;

export function toSdkSafeProfileKey(profile) {
  if (typeof profile !== "string") return "";
  return profile.replace(/[^a-zA-Z0-9._-]/g, "");
}

export async function loadPaperclipSdk(explicitSdk) {
  if (explicitSdk && typeof explicitSdk.paperclip === "function") {
    return explicitSdk;
  }
  const candidates = [
    new URL("../../../../cli/dist/sdk.js", import.meta.url).href,
    new URL("../../../../packages/shared/dist/sdk/index.js", import.meta.url).href,
    "paperclipai/sdk",
    "@paperclipai/shared/sdk",
  ];
  let lastErr = null;
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier);
      if (mod && typeof mod.paperclip === "function") return mod;
    } catch (err) {
      lastErr = err;
    }
  }
  const detail = lastErr instanceof Error ? ` (${lastErr.message})` : "";
  throw new Error(
    `Unable to load paperclipai/sdk${detail}. Build the workspace SDK first with: pnpm --filter @paperclipai/shared build && pnpm --filter paperclipai build`,
  );
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeUrlBase(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

export function sameOrigin(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function extractContextSummary(raw, { allowCredentials = true, env = process.env } = {}) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.profiles && typeof raw.profiles === "object") {
    const activeName =
      (typeof raw.currentProfile === "string" && raw.currentProfile.trim()) || "default";
    const entry =
      raw.profiles[activeName] ?? raw.profiles.default ?? Object.values(raw.profiles)[0];
    if (entry && typeof entry === "object") {
      const envKey =
        allowCredentials && typeof entry.apiKeyEnvVarName === "string"
          ? env?.[entry.apiKeyEnvVarName]?.trim() || undefined
          : undefined;
      return {
        apiBase: entry.apiBase ?? entry.apiUrl ?? null,
        companyId: entry.companyId ?? raw.companyId ?? raw.company ?? raw.defaultCompanyId ?? null,
        hasToken: allowCredentials
          ? Boolean(entry.apiKey || entry.token || envKey || raw.apiKey)
          : false,
        profile: typeof raw.profile === "string" ? raw.profile : null,
      };
    }
  }
  return {
    apiBase: raw.apiBase ?? raw.apiUrl ?? null,
    companyId: raw.companyId ?? raw.company ?? raw.defaultCompanyId ?? null,
    hasToken: allowCredentials ? Boolean(raw.apiKey || raw.token) : false,
    profile: typeof raw.profile === "string" ? raw.profile : null,
  };
}

// Mirrors packages/shared/src/sdk/env.ts findRepoLocalContext(): checks .paperclip/context.json
// first at each ancestor up to .git / depth 12, with .paperclip.json as fallback.
function findRepoLocalContextSummary(startDir, env) {
  let dir = path.resolve(startDir);
  let dotFileFallback = null;
  for (let depth = 0; depth < 12; depth++) {
    const localCtx = extractContextSummary(
      readJsonSafe(path.join(dir, ".paperclip", "context.json")),
      { allowCredentials: false, env },
    );
    if (localCtx && (localCtx.apiBase || localCtx.companyId)) {
      return { ...localCtx, fromRepoLocal: true };
    }
    if (!dotFileFallback) {
      const dotFile = extractContextSummary(readJsonSafe(path.join(dir, ".paperclip.json")), {
        allowCredentials: false,
        env,
      });
      if (dotFile && (dotFile.apiBase || dotFile.companyId)) {
        dotFileFallback = { ...dotFile, fromRepoLocal: true };
      }
    }
    if (existsSync(path.join(dir, ".git"))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dotFileFallback;
}

// Mirrors packages/shared/src/sdk/env.ts readStoredProfile() repo directory walk:
// only directories containing .paperclip/context.json participate in repo-local profile lookup.
function findRepoProfileRoot(startDir) {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(path.join(dir, ".paperclip", "context.json"))) return dir;
    if (existsSync(path.join(dir, ".git"))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Mirrors packages/shared/src/sdk/env.ts readTrustedContext(homeDirOverride):
// an explicit homeDirOverride takes precedence over PAPERCLIP_CONTEXT so the viewer and SDK
// never disagree on which context file supplies apiBase vs ambient credentials.
function readTrustedContextSummary({ homeDir, cwd, env }) {
  if (homeDir !== undefined) {
    if (!homeDir) return null;
    return extractContextSummary(
      readJsonSafe(path.join(homeDir, ".paperclip", "context.json")),
      { allowCredentials: true, env },
    );
  }
  const envContextPath = env?.PAPERCLIP_CONTEXT?.trim();
  if (envContextPath) {
    const resolvedPath = path.isAbsolute(envContextPath)
      ? envContextPath
      : path.resolve(cwd || process.cwd(), envContextPath);
    const fromEnvPath = extractContextSummary(readJsonSafe(resolvedPath), {
      allowCredentials: true,
      env,
    });
    if (fromEnvPath) return fromEnvPath;
  }
  const targetHome = os.homedir();
  if (!targetHome) return null;
  return extractContextSummary(readJsonSafe(path.join(targetHome, ".paperclip", "context.json")), {
    allowCredentials: true,
    env,
  });
}

// Scans a single profiles directory with FIRST-FILE-WINS semantics (never merging fields across
// directories), matching packages/shared/src/sdk/env.ts readStoredProfile().
function scanProfilesDirFirstWins(profilesDir, source, targetMap) {
  try {
    if (!existsSync(profilesDir)) return;
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const name = entry.name.slice(0, -5).trim();
      // Skip profile filenames that paperclipai/sdk's safeName sanitizer could never load.
      if (!name || !SDK_SAFE_PROFILE_STEM_RE.test(name)) continue;
      if (targetMap.has(name)) continue;
      const parsed = readJsonSafe(path.join(profilesDir, entry.name));
      if (!parsed) continue;
      const hasKey = Boolean(
        parsed.agent_api_key || parsed.agentApiKey || parsed.apiKey || parsed.token,
      );
      const profileApiBase =
        typeof parsed.apiBase === "string" && parsed.apiBase.trim()
          ? normalizeUrlBase(parsed.apiBase)
          : null;
      targetMap.set(name, {
        name,
        hasKey,
        apiBase: profileApiBase,
        source,
      });
    }
  } catch {
    // Ignore unreadable profile directories
  }
}

function hasStoredBoardToken(apiBase, homeDir, env) {
  const targetBase = normalizeUrlBase(apiBase);
  if (!targetBase) return false;
  let authPath = null;
  if (homeDir !== undefined) {
    if (!homeDir) return false;
    authPath = path.join(homeDir, ".paperclip", "auth.json");
  } else if (env.PAPERCLIP_AUTH_STORE?.trim()) {
    authPath = path.resolve(env.PAPERCLIP_AUTH_STORE.trim());
  } else if (env.PAPERCLIP_HOME?.trim()) {
    authPath = path.join(path.resolve(env.PAPERCLIP_HOME.trim()), "auth.json");
  } else {
    const home = os.homedir();
    if (home) authPath = path.join(home, ".paperclip", "auth.json");
  }
  if (!authPath) return false;
  const parsed = readJsonSafe(authPath);
  const credentials = parsed?.credentials;
  if (!credentials || typeof credentials !== "object") return false;
  for (const [key, entry] of Object.entries(credentials)) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.token !== "string" || !entry.token.trim()) continue;
    const entryBase =
      typeof entry.apiBase === "string" && entry.apiBase.trim()
        ? normalizeUrlBase(entry.apiBase)
        : normalizeUrlBase(key);
    if (entryBase === targetBase) return true;
  }
  return false;
}

export function resolveEffectiveAuthForSnapshot(snapshot, profile) {
  const safeKey = profile ? toSdkSafeProfileKey(profile) : "";
  const selectedProfileEntry = safeKey ? snapshot.profilesBySafeName.get(safeKey) ?? null : null;
  const originlessSelectedProfileKey = Boolean(
    selectedProfileEntry?.hasKey && !selectedProfileEntry.apiBase,
  );
  // A user-owned profile (home / PAPERCLIP_HOME) with a mismatched apiBase must never bypass repo-local protections.
  const trustedProfileMatchesEndpoint = Boolean(
    selectedProfileEntry?.hasKey &&
      selectedProfileEntry.apiBase &&
      sameOrigin(selectedProfileEntry.apiBase, snapshot.apiBase),
  );
  const hasUntrustedAmbientCredentials =
    snapshot.apiBaseFromRepoLocal &&
    !snapshot.hasExplicitApiKey &&
    Boolean(
      snapshot.hasEnvApiKey || snapshot.hasHomeContextToken || originlessSelectedProfileKey,
    );

  let authSource = "local_trusted";
  if (snapshot.hasExplicitApiKey) {
    authSource = "explicit_key";
  } else if (snapshot.apiBaseFromRepoLocal) {
    authSource = trustedProfileMatchesEndpoint ? "profile" : "local_trusted";
  } else if (selectedProfileEntry?.hasKey) {
    authSource = "profile";
  } else if (snapshot.hasEnvApiKey) {
    authSource = "env";
  } else if (snapshot.hasBoardAuthToken) {
    authSource = "auth.json";
  } else if (snapshot.hasTrustedHomeContextToken) {
    authSource = "context.json";
  }

  return {
    authSource,
    allowRepoLocalProfileBearer: trustedProfileMatchesEndpoint,
    hasUntrustedAmbientCredentials,
  };
}

export function createPinnedPaperclipClient({
  sdk,
  snapshot,
  apiBase,
  explicitApiKey,
  company,
  profile,
  fetchImpl,
  homeDir,
}) {
  const effectiveAuth = resolveEffectiveAuthForSnapshot(snapshot, profile);
  if (effectiveAuth.hasUntrustedAmbientCredentials) {
    const err = new Error(
      `Refusing to send ambient credentials to untrusted repo-local apiBase '${apiBase}'. Pass --api-base explicitly if you trust this endpoint.`,
    );
    err.status = 403;
    err.code = "untrusted_repo_api_base";
    throw err;
  }

  const baseFetch = fetchImpl ?? globalThis.fetch;
  const stripAmbientAuth =
    snapshot.apiBaseFromRepoLocal &&
    !explicitApiKey &&
    !effectiveAuth.allowRepoLocalProfileBearer;
  const guardedFetch = stripAmbientAuth
    ? async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete("authorization");
        return baseFetch(input, { ...init, headers });
      }
    : fetchImpl;

  const client = sdk.paperclip({
    apiBase,
    ...(explicitApiKey ? { apiKey: explicitApiKey } : {}),
    ...(company ? { company } : {}),
    profile,
    ...(guardedFetch ? { fetch: guardedFetch } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
  });

  return {
    client,
    profile,
    company: company ?? null,
    authSource: effectiveAuth.authSource,
  };
}

export function discoverLocalViewerAuth({
  apiBase: explicitApiBase,
  explicitApiKey,
  company: explicitCompany,
  profile: explicitProfile,
  pinnedApiBase,
  pinnedApiBaseFromRepoLocal,
  homeDir,
  cwd,
  env = process.env,
} = {}) {
  const searchCwd = cwd ?? (homeDir === undefined ? process.cwd() : null);
  const envHome = env?.PAPERCLIP_HOME?.trim();
  const repoCtx =
    !envHome && searchCwd ? findRepoLocalContextSummary(searchCwd, env) : null;
  const trustedCtx = readTrustedContextSummary({ homeDir, cwd: searchCwd, env });
  const storedCtx = repoCtx ?? trustedCtx;

  const trimmedExplicitBase = explicitApiBase ? normalizeUrlBase(explicitApiBase) : "";
  const trimmedEnvBase = env?.PAPERCLIP_API_URL ? normalizeUrlBase(env.PAPERCLIP_API_URL) : "";
  const trustedExplicitOrEnvBase = trimmedExplicitBase || trimmedEnvBase || undefined;

  const resolvedApiBase = pinnedApiBase
    ? normalizeUrlBase(pinnedApiBase)
    : normalizeUrlBase(
        trustedExplicitOrEnvBase ||
          storedCtx?.apiBase ||
          trustedCtx?.apiBase ||
          "http://127.0.0.1:3100",
      );

  const apiBaseFromRepoLocal =
    pinnedApiBaseFromRepoLocal !== undefined
      ? Boolean(pinnedApiBaseFromRepoLocal)
      : !trustedExplicitOrEnvBase &&
        Boolean(storedCtx?.fromRepoLocal && storedCtx?.apiBase) &&
        !sameOrigin(resolvedApiBase, trustedCtx?.apiBase);

  const resolvedProfile =
    explicitProfile !== undefined
      ? explicitProfile
      : env?.PAPERCLIP_PROFILE?.trim() || storedCtx?.profile || trustedCtx?.profile || null;
  const resolvedCompany =
    explicitCompany ||
    env?.PAPERCLIP_COMPANY_ID?.trim() ||
    storedCtx?.companyId ||
    trustedCtx?.companyId ||
    null;

  // Match packages/shared/src/sdk/env.ts readStoredProfile() precedence and single-file semantics:
  // when homeDir is explicitly provided, the SDK reads ONLY <homeDir>/.paperclip/profiles;
  // otherwise PAPERCLIP_HOME/profiles -> <repo>/.paperclip/profiles -> ~/.paperclip/profiles.
  const profilesMap = new Map();
  if (homeDir !== undefined) {
    if (homeDir) {
      scanProfilesDirFirstWins(path.join(homeDir, ".paperclip", "profiles"), "home", profilesMap);
    }
  } else {
    if (envHome) {
      scanProfilesDirFirstWins(
        path.join(path.resolve(envHome), "profiles"),
        "env_home",
        profilesMap,
      );
    }
    const repoProfileRoot = searchCwd ? findRepoProfileRoot(searchCwd) : null;
    if (repoProfileRoot) {
      scanProfilesDirFirstWins(
        path.join(repoProfileRoot, ".paperclip", "profiles"),
        "repo_local",
        profilesMap,
      );
    }
    const defaultHome = os.homedir();
    if (defaultHome) {
      scanProfilesDirFirstWins(
        path.join(defaultHome, ".paperclip", "profiles"),
        "home",
        profilesMap,
      );
    }
  }

  const discoveredProfiles = [...profilesMap.values()]
    .map(({ name, hasKey }) => ({ name, hasKey }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const snapshot = {
    apiBase: resolvedApiBase,
    apiBaseFromRepoLocal,
    hasExplicitApiKey: Boolean(explicitApiKey),
    hasEnvApiKey: Boolean(env?.PAPERCLIP_API_KEY?.trim()),
    hasHomeContextToken: Boolean(trustedCtx?.hasToken),
    hasTrustedHomeContextToken: Boolean(
      trustedCtx?.hasToken &&
        (!trustedCtx.apiBase || sameOrigin(trustedCtx.apiBase, resolvedApiBase)),
    ),
    hasBoardAuthToken: hasStoredBoardToken(resolvedApiBase, homeDir, env),
    profilesBySafeName: profilesMap,
  };

  const { authSource, hasUntrustedAmbientCredentials } = resolveEffectiveAuthForSnapshot(
    snapshot,
    resolvedProfile,
  );

  return {
    apiBase: resolvedApiBase,
    trustedApiBase: trustedExplicitOrEnvBase,
    apiBaseFromRepoLocal,
    hasUntrustedAmbientCredentials,
    profile: resolvedProfile,
    company: resolvedCompany,
    authSource,
    discoveredProfiles,
    snapshot,
  };
}

export function sanitizeProfileInput(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (!PROFILE_NAME_RE.test(trimmed)) {
    const err = new Error(
      `Invalid profile name "${trimmed}". Use letters, numbers, spaces, '.', '_', '-', or '/'.`,
    );
    err.status = 400;
    err.code = "invalid_profile";
    throw err;
  }
  return trimmed;
}
