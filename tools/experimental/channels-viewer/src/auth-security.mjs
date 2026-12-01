import { timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_JSON_BODY_BYTES = 256 * 1024;
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\s/-]{0,79}$/;

export const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "localhost"
  );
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

function sameOrigin(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function extractContextSummary(raw) {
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
        hasToken: Boolean(entry.apiKey || entry.token || raw.apiKey),
        profile: raw.profile ?? null,
      };
    }
  }
  return {
    apiBase: raw.apiBase ?? raw.apiUrl ?? null,
    companyId: raw.companyId ?? raw.company ?? raw.defaultCompanyId ?? null,
    hasToken: Boolean(raw.apiKey || raw.token),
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
      if (!name) continue;
      const parsed = readJsonSafe(path.join(profilesDir, entry.name));
      const hasKey = Boolean(
        parsed?.agent_api_key || parsed?.agentApiKey || parsed?.apiKey || parsed?.token,
      );
      const existing = targetMap.get(name);
      targetMap.set(name, { name, hasKey: Boolean(existing?.hasKey || hasKey) });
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

export function discoverLocalViewerAuth({
  apiBase: explicitApiBase,
  explicitApiKey,
  company: explicitCompany,
  profile: explicitProfile,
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
    ? extractContextSummary(readJsonSafe(path.join(repoDir, ".paperclip", "context.json")))
    : null;
  const homeCtx = effectiveHome
    ? extractContextSummary(readJsonSafe(path.join(effectiveHome, ".paperclip", "context.json")))
    : null;

  const resolvedApiBase = normalizeUrlBase(
    explicitApiBase ||
      env.PAPERCLIP_API_URL ||
      repoCtx?.apiBase ||
      homeCtx?.apiBase ||
      "http://127.0.0.1:3100",
  );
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
  if (effectiveHome) scanProfilesDir(path.join(effectiveHome, ".paperclip", "profiles"), profilesMap);

  const discoveredProfiles = [...profilesMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  let authSource = "local_trusted";
  if (explicitApiKey) authSource = "explicit_key";
  else if (resolvedProfile && profilesMap.get(resolvedProfile)?.hasKey) authSource = "profile";
  else if (env.PAPERCLIP_API_KEY?.trim()) authSource = "env";
  else if (hasStoredBoardToken(resolvedApiBase, homeDir, env)) authSource = "auth.json";
  else if (homeCtx?.hasToken && (!homeCtx.apiBase || sameOrigin(homeCtx.apiBase, resolvedApiBase))) {
    authSource = "context.json";
  }

  return {
    apiBase: resolvedApiBase,
    profile: resolvedProfile,
    company: resolvedCompany,
    authSource,
    discoveredProfiles,
  };
}

export function formatIssueBody(issue) {
  const title = typeof issue?.title === "string" ? issue.title.trim() : "";
  const rawDesc = typeof issue?.description === "string" ? issue.description.trim() : "";
  if (!rawDesc) return title;
  let cleanedDesc = rawDesc;
  if (Array.isArray(issue?.blocks) && issue.blocks.length > 0) {
    cleanedDesc = cleanedDesc.replace(/```json\s+schema=[^\n]+\n[\s\S]*?```/g, "").trim();
    if (!cleanedDesc) return title;
  }
  const titlePrefix = title.replace(/…$/, "").trim();
  if (titlePrefix && cleanedDesc.startsWith(titlePrefix)) return cleanedDesc;
  return title ? `${title}\n\n${cleanedDesc}` : cleanedDesc;
}

export function stripRedundantSchemaFences(bodyText, blocks) {
  const text = typeof bodyText === "string" ? bodyText : "";
  if (!Array.isArray(blocks) || blocks.length === 0) return text;
  const stripped = text.replace(/```json\s+schema=[^\n]+\n[\s\S]*?```/g, "").trim();
  return stripped || text;
}

export function resolveSpeakerLabel(actorProfile, fallbackType, fallbackAgentId) {
  if (typeof actorProfile === "string" && actorProfile.trim()) return actorProfile.trim();
  if (fallbackType === "agent" || fallbackAgentId) return "agent";
  if (fallbackType === "system") return "system";
  return "board";
}

export function parseEventSeq(cursor) {
  if (typeof cursor !== "string") return 0;
  const m = /^evt_(\d+)$/.exec(cursor.trim());
  return m ? Number.parseInt(m[1], 10) : 0;
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isAllowedViewerHost(hostHeader, boundHost, boundPort) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  const lower = hostHeader.trim().toLowerCase();
  const allowed = new Set();
  const normalizedBound = boundHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const hostBracketed = normalizedBound.includes(":") ? `[${normalizedBound}]` : normalizedBound;
  if (boundPort) {
    allowed.add(`${hostBracketed}:${boundPort}`);
    if (isLoopbackHost(boundHost)) {
      allowed.add(`127.0.0.1:${boundPort}`);
      allowed.add(`localhost:${boundPort}`);
      allowed.add(`[::1]:${boundPort}`);
    }
  } else {
    allowed.add(hostBracketed);
    if (isLoopbackHost(boundHost)) {
      allowed.add("127.0.0.1");
      allowed.add("localhost");
      allowed.add("[::1]");
    }
  }
  return allowed.has(lower);
}

export function validateViewerRequestSecurity(
  req,
  { boundHost, getBoundPort, csrfToken, requireCsrf },
) {
  const hostHeader = req.headers.host;
  if (!isAllowedViewerHost(hostHeader, boundHost, getBoundPort())) {
    return {
      ok: false,
      status: 403,
      code: "invalid_host",
      message: "Rejected request with unexpected Host header.",
    };
  }
  if (req.headers["sec-fetch-site"] === "cross-site") {
    return {
      ok: false,
      status: 403,
      code: "cross_site_rejected",
      message: "Cross-site requests to /viewer-api are not permitted.",
    };
  }
  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    if (originHeader === "null") {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Opaque null Origin is not allowed.",
      };
    }
    try {
      const parsedOrigin = new URL(originHeader);
      if (
        (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
        parsedOrigin.host.toLowerCase() !== hostHeader.trim().toLowerCase()
      ) {
        return {
          ok: false,
          status: 403,
          code: "origin_mismatch",
          message: "Origin header does not match viewer Host.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 403,
        code: "origin_mismatch",
        message: "Malformed Origin header.",
      };
    }
  }
  if (requireCsrf) {
    if (req.headers["x-paperclip-viewer-request"] !== "1") {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Missing required X-Paperclip-Viewer-Request header.",
      };
    }
    const providedToken = req.headers["x-paperclip-viewer-token"];
    if (typeof providedToken !== "string" || !constantTimeEquals(providedToken, csrfToken)) {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Missing or invalid X-Paperclip-Viewer-Token CSRF header.",
      };
    }
  }
  return { ok: true };
}

export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      const err = new Error("Request body exceeds 256 KB limit");
      err.status = 413;
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("JSON request body must be an object");
      err.status = 400;
      err.code = "invalid_json";
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const syntaxErr = new Error("Malformed JSON request body");
    syntaxErr.status = 400;
    syntaxErr.code = "invalid_json";
    throw syntaxErr;
  }
}

export function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(payload));
}

export function serializeError(err) {
  const status =
    typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
  const code = typeof err?.code === "string" && err.code ? err.code : `http_${status}`;
  const message =
    err instanceof Error && err.message ? err.message : "Unexpected viewer server error";
  const next = Array.isArray(err?.next) ? err.next.filter((x) => typeof x === "string") : undefined;
  return {
    status,
    body: { code, message, ...(next && next.length > 0 ? { next } : {}) },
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

export async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) break;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}
