import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ciScriptsDir = path.dirname(fileURLToPath(import.meta.url));
export const PR_WORKFLOW_NAME = "PR";

const RELATIVE_SPECIFIER_RE =
  /(?:from\s+|(?:^|[\s;])import\s+|(?:import|require|vi\.(?:do)?mock)\s*\(\s*)(['"])(\.[^'"]+)\1/gm;

const JS_EXT_SWAP = new Map([
  [".js", [".ts", ".tsx", ".js", ".jsx"]],
  [".jsx", [".tsx", ".jsx", ".ts", ".js"]],
  [".mjs", [".mts", ".mjs", ".ts", ".js"]],
  [".cjs", [".cts", ".cjs", ".ts", ".js"]],
]);

const EXTENSIONLESS_CANDIDATES = [
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  "/index.ts", "/index.tsx", "/index.mts", "/index.js", "/index.mjs",
];

function normalizeRepoPath(filePath) {
  return filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function parseChangedFilesFromEnv(env = process.env) {
  const raw = env.PAPERCLIP_CI_CHANGED_FILES_JSON?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry) => typeof entry === "string" && entry.trim() !== "")
      .map(normalizeRepoPath);
  } catch {
    return [];
  }
}

function isRegularFile(absPath, fileCheckCache) {
  if (fileCheckCache.has(absPath)) return fileCheckCache.get(absPath);
  let ok = false;
  try {
    ok = statSync(absPath).isFile();
  } catch {
    ok = false;
  }
  fileCheckCache.set(absPath, ok);
  return ok;
}

function resolveRelativeImport(repoRoot, fromRepoPath, specifier, fileCheckCache) {
  const fromDir = path.dirname(path.resolve(repoRoot, fromRepoPath));
  const rawTarget = path.resolve(fromDir, specifier);
  const resolvedRoot = path.resolve(repoRoot);
  if (rawTarget !== resolvedRoot && !rawTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  const ext = path.extname(rawTarget);
  const candidates = [];
  if (JS_EXT_SWAP.has(ext)) {
    const stem = rawTarget.slice(0, -ext.length);
    for (const replacement of JS_EXT_SWAP.get(ext)) {
      candidates.push(`${stem}${replacement}`);
    }
  } else if (ext) {
    candidates.push(rawTarget);
  } else {
    candidates.push(rawTarget);
    for (const suffix of EXTENSIONLESS_CANDIDATES) {
      candidates.push(`${rawTarget}${suffix}`);
    }
  }
  for (const candidate of candidates) {
    if (isRegularFile(candidate, fileCheckCache)) {
      return normalizeRepoPath(path.relative(resolvedRoot, candidate));
    }
  }
  return null;
}

const NIGHTLY_GRAPH_HUB_FILES = new Set([
  "server/src/app.ts",
  "server/src/index.ts",
  "server/src/services/index.ts",
  "server/src/routes/index.ts",
]);

export const DEFAULT_NIGHTLY_AFFECTED_MAX_DEPTH = 2;

function localImportsOf(repoRoot, repoPath, edgesCache, fileCheckCache) {
  if (edgesCache.has(repoPath)) return edgesCache.get(repoPath);
  const edges = [];
  if (NIGHTLY_GRAPH_HUB_FILES.has(repoPath)) {
    edgesCache.set(repoPath, edges);
    return edges;
  }
  const absPath = path.resolve(repoRoot, repoPath);
  if (isRegularFile(absPath, fileCheckCache)) {
    let source = "";
    try {
      source = readFileSync(absPath, "utf8");
    } catch {
      source = "";
    }
    RELATIVE_SPECIFIER_RE.lastIndex = 0;
    let match;
    while ((match = RELATIVE_SPECIFIER_RE.exec(source)) !== null) {
      const resolved = resolveRelativeImport(repoRoot, repoPath, match[2], fileCheckCache);
      if (resolved) edges.push(resolved);
    }
  }
  edgesCache.set(repoPath, edges);
  return edges;
}

/**
 * Returns the subset of `nightlySuites` directly affected by `changedFiles`:
 * either the suite itself changed, or its static relative import graph reaches
 * a changed file within `maxDepth` hops (stopping at barrel/app hubs so edits
 * to a single service only re-enable suites for that subsystem rather than
 * pulling every `createApp()` suite back into PR CI).
 */
export function affectedNightlySuites({
  repoRoot = process.cwd(),
  nightlySuites = new Set(),
  changedFiles = [],
  maxDepth = DEFAULT_NIGHTLY_AFFECTED_MAX_DEPTH,
} = {}) {
  const changedSet = new Set(changedFiles.map(normalizeRepoPath).filter(Boolean));
  if (changedSet.size === 0 || nightlySuites.size === 0) return new Set();

  const normalizedSuites = [...nightlySuites].map(normalizeRepoPath);
  const edgesCache = new Map();
  const fileCheckCache = new Map();
  const affected = new Set();

  for (const suite of normalizedSuites) {
    if (changedSet.has(suite)) {
      affected.add(suite);
      continue;
    }
    const visited = new Set([suite]);
    const queue = [[suite, 0]];
    for (let i = 0; i < queue.length; i += 1) {
      const [file, depth] = queue[i];
      if (depth >= maxDepth) continue;
      let hit = false;
      for (const dep of localImportsOf(repoRoot, file, edgesCache, fileCheckCache)) {
        if (changedSet.has(dep)) {
          affected.add(suite);
          hit = true;
          break;
        }
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push([dep, depth + 1]);
        }
      }
      if (hit) break;
    }
  }
  return affected;
}

export function resolveNightlyOnlySuitesPath({
  repoRoot = process.cwd(),
  env = process.env,
} = {}) {
  const override = env.PAPERCLIP_CI_NIGHTLY_SUITES_FILE?.trim();
  if (override) {
    return path.resolve(repoRoot, override);
  }
  return path.join(ciScriptsDir, "nightly-only-suites.json");
}

export function loadNightlyOnlySuites(manifestPath) {
  if (!existsSync(manifestPath)) {
    return new Set();
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Failed to parse nightly-only suites manifest ${manifestPath}: ${error.message}`);
  }
  const entries = Array.isArray(parsed) ? parsed : parsed?.suites;
  if (!Array.isArray(entries)) {
    throw new Error(`Nightly-only suites manifest ${manifestPath} must contain a "suites" array.`);
  }
  const suites = new Set();
  for (const entry of entries) {
    const suitePath = typeof entry === "string" ? entry : entry?.path;
    if (typeof suitePath !== "string" || suitePath.trim() === "") {
      throw new Error(`Invalid entry in nightly-only suites manifest ${manifestPath}.`);
    }
    suites.add(suitePath.trim().split(path.sep).join("/"));
  }
  return suites;
}

export function isNightlyExclusionEnabled(env = process.env) {
  const fullOverride = env.PAPERCLIP_CI_FULL?.trim().toLowerCase();
  if (fullOverride === "1" || fullOverride === "true") {
    return false;
  }
  const excludeOverride = env.PAPERCLIP_CI_EXCLUDE_NIGHTLY?.trim().toLowerCase();
  if (excludeOverride === "0" || excludeOverride === "false") {
    return false;
  }
  if (excludeOverride === "1" || excludeOverride === "true") {
    return true;
  }
  return env.GITHUB_WORKFLOW === PR_WORKFLOW_NAME;
}

export function activeNightlySuitesForEnv({
  repoRoot = process.cwd(),
  env = process.env,
  changedFiles = parseChangedFilesFromEnv(env),
} = {}) {
  if (!isNightlyExclusionEnabled(env)) {
    return new Set();
  }
  const allSuites = loadNightlyOnlySuites(resolveNightlyOnlySuitesPath({ repoRoot, env }));
  const affected = affectedNightlySuites({ repoRoot, nightlySuites: allSuites, changedFiles });
  if (affected.size === 0) return allSuites;
  return new Set([...allSuites].filter((suite) => !affected.has(suite)));
}
