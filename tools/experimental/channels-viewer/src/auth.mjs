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

function extractContextSummary(raw, { allowCredentials = true } = {}) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.profiles && typeof raw.profiles === "object") {
    const activeName =
      (typeof raw.currentProfile === "string" && raw.currentProfile.trim()) || "default";
    const entry =
      raw.profiles[activeName] ?? raw.profiles.default ?? Object.values(raw.profiles)[0];
    if (entry && typeof entry === "object") {
      return {
        apiBase: entry.apiBase ?? entry.apiUrl ?? null,
        companyId: entry.companyId ?? raw.companyId ?? null,
        hasToken: allowCredentials ? Boolean(entry.apiKey || entry.token || raw.apiKey) : false,
        profile: raw.profile ?? null,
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

function findRepoContextDir(startDir) {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(path.join(dir, ".paperclip", "context.json"))) return dir;
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function scanProfilesDir(profilesDir, targetMap) {
  try {
    if (!existsSync(profilesDir)) return;
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const name = entry.name.slice(0, -5).trim();
      // Skip profile filenames that paperclipai/sdk's safeName sanitizer could never load.
      if (!name || !SDK_SAFE_PROFILE_STEM_RE.test(name)) continue;
      const parsed = readJsonSafe(path.join(profilesDir, entry.name));
      const hasKey = Boolean(
        parsed?.agent_api_key || parsed?.agentApiKey || parsed?.apiKey || parsed?.token,
      );
      const profileApiBase =
        typeof parsed?.apiBase === "string" && parsed.apiBase.trim()
          ? normalizeUrlBase(parsed.apiBase)
          : null;
      const existing = targetMap.get(name);
      targetMap.set(name, {
        name,
        hasKey: Boolean(existing?.hasKey || hasKey),
        apiBase: existing?.apiBase ?? profileApiBase,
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
  if (homeDir) {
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
    authSource =
      selectedProfileEntry?.hasKey &&
      selectedProfileEntry.apiBase &&
      sameOrigin(selectedProfileEntry.apiBase, snapshot.apiBase)
        ? "profile"
        : "local_trusted";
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
    hasUntrustedAmbientCredentials,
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
  const effectiveHome = homeDir || os.homedir();
  const repoDir = homeDir
    ? cwd
      ? findRepoContextDir(cwd)
      : null
    : findRepoContextDir(cwd || process.cwd());
  const repoCtx = repoDir
    ? extractContextSummary(readJsonSafe(path.join(repoDir, ".paperclip", "context.json")), {
        allowCredentials: false,
      })
    : null;
  const homeCtx = effectiveHome
    ? extractContextSummary(readJsonSafe(path.join(effectiveHome, ".paperclip", "context.json")))
    : null;

  const trimmedExplicitBase = explicitApiBase ? normalizeUrlBase(explicitApiBase) : "";
  const trimmedEnvBase = env.PAPERCLIP_API_URL ? normalizeUrlBase(env.PAPERCLIP_API_URL) : "";
  const trustedExplicitOrEnvBase = trimmedExplicitBase || trimmedEnvBase || undefined;

  const resolvedApiBase = pinnedApiBase
    ? normalizeUrlBase(pinnedApiBase)
    : normalizeUrlBase(
        trustedExplicitOrEnvBase ||
          repoCtx?.apiBase ||
          homeCtx?.apiBase ||
          "http://127.0.0.1:3100",
      );

  const apiBaseFromRepoLocal =
    pinnedApiBaseFromRepoLocal !== undefined
      ? Boolean(pinnedApiBaseFromRepoLocal)
      : !trustedExplicitOrEnvBase &&
        Boolean(repoCtx?.apiBase) &&
        !sameOrigin(resolvedApiBase, homeCtx?.apiBase);

  const resolvedProfile =
    explicitProfile !== undefined
      ? explicitProfile
      : env.PAPERCLIP_PROFILE?.trim() || repoCtx?.profile || homeCtx?.profile || null;
  const resolvedCompany =
    explicitCompany ||
    env.PAPERCLIP_COMPANY_ID?.trim() ||
    repoCtx?.companyId ||
    homeCtx?.companyId ||
    null;

  const profilesMap = new Map();
  if (env.PAPERCLIP_HOME?.trim() && !homeDir) {
    scanProfilesDir(path.join(path.resolve(env.PAPERCLIP_HOME.trim()), "profiles"), profilesMap);
  }
  if (repoDir) scanProfilesDir(path.join(repoDir, ".paperclip", "profiles"), profilesMap);
  if (effectiveHome) {
    scanProfilesDir(path.join(effectiveHome, ".paperclip", "profiles"), profilesMap);
  }

  const discoveredProfiles = [...profilesMap.values()]
    .map(({ name, hasKey }) => ({ name, hasKey }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const snapshot = {
    apiBase: resolvedApiBase,
    apiBaseFromRepoLocal,
    hasExplicitApiKey: Boolean(explicitApiKey),
    hasEnvApiKey: Boolean(env.PAPERCLIP_API_KEY?.trim()),
    hasHomeContextToken: Boolean(homeCtx?.hasToken),
    hasTrustedHomeContextToken: Boolean(
      homeCtx?.hasToken && (!homeCtx.apiBase || sameOrigin(homeCtx.apiBase, resolvedApiBase)),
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
