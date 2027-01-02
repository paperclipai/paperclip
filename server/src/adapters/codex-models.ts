import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AdapterModel } from "./types.js";
import { models as codexFallbackModels } from "@paperclipai/adapter-codex-local";
import { readConfigFile } from "../config-file.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

const OPENAI_MODELS_ENDPOINT = "https://api.openai.com/v1/models";
const OPENAI_MODELS_TIMEOUT_MS = 5000;
const OPENAI_MODELS_CACHE_TTL_MS = 60_000;
const CODEX_MODELS_CACHE_FILE = "models_cache.json";
const CODEX_MODELS_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CODEX_MODELS_CACHE_MAX_ENTRIES = 500;
const CODEX_MODELS_CACHE_MAX_CANDIDATES = 256;
const CODEX_MODELS_CACHE_MAX_READS = 8;
const CODEX_MODELS_CACHE_READ_BUDGET_BYTES = 16 * 1024 * 1024;
const CODEX_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODEX_MODEL_LABEL_MAX_LENGTH = 120;
const COMPANY_ID_RE = /^[A-Za-z0-9_-]+$/;
const CODEX_RUNTIME_HOME_DIR_NAMES = ["skill-runtimes", "connector-runtimes"];

type CodexModelsCatalog = { fetchedAt: number; models: AdapterModel[] };

let cached: { keyFingerprint: string; expiresAt: number; models: AdapterModel[] } | null = null;
const codexCatalogCache = new Map<string, { expiresAt: number; models: AdapterModel[] }>();
const pendingCodexCatalogLookups = new Map<string, Promise<AdapterModel[]>>();

function fingerprint(apiKey: string): string {
  return `${apiKey.length}:${apiKey.slice(-6)}`;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || id });
  }
  return deduped;
}

function mergedWithFallback(models: AdapterModel[]): AdapterModel[] {
  return dedupeModels([
    ...models,
    ...codexFallbackModels,
  ]).sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true, sensitivity: "base" }));
}

async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .slice(0, CODEX_MODELS_CACHE_MAX_CANDIDATES)
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

async function companyCodexHomeDirs(companyDir: string): Promise<string[]> {
  const companyHome = path.join(companyDir, "codex-home");
  const homes = [companyHome];
  for (const agentDir of await childDirs(path.join(companyDir, "agents"))) {
    homes.push(path.join(agentDir, "codex-home"));
  }
  for (const name of CODEX_RUNTIME_HOME_DIR_NAMES) {
    for (const agentDir of await childDirs(path.join(companyHome, name))) {
      for (const runtimeHome of await childDirs(agentDir)) {
        if (homes.length >= CODEX_MODELS_CACHE_MAX_CANDIDATES) return homes;
        homes.push(runtimeHome);
      }
    }
  }
  return homes.slice(0, CODEX_MODELS_CACHE_MAX_CANDIDATES);
}

async function regularFileMtime(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.promises.lstat(filePath);
    return stat.isFile() && stat.size <= CODEX_MODELS_CACHE_MAX_BYTES ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; mtimeMs: number; bytes: number } | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > Math.min(CODEX_MODELS_CACHE_MAX_BYTES, maxBytes)) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { text: buffer.subarray(0, offset).toString("utf8"), mtimeMs: stat.mtimeMs, bytes: offset };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function isInside(child: string, parent: string): Promise<boolean> {
  try {
    const [realChild, realParent] = await Promise.all([fs.promises.realpath(child), fs.promises.realpath(parent)]);
    return realChild.startsWith(realParent + path.sep);
  } catch {
    return false;
  }
}

function parseCodexModelsCache(file: { text: string; mtimeMs: number }): CodexModelsCatalog | null {
  try {
    const parsed: unknown = JSON.parse(file.text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { models: entries, fetched_at: fetchedAtRaw } = parsed as { models?: unknown; fetched_at?: unknown };
    if (!Array.isArray(entries)) return null;

    const models: AdapterModel[] = [];
    for (const entry of entries.slice(0, CODEX_MODELS_CACHE_MAX_ENTRIES)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { slug, display_name: displayName, visibility } = entry as {
        slug?: unknown;
        display_name?: unknown;
        visibility?: unknown;
      };
      if (visibility !== "list") continue;
      if (typeof slug !== "string" || !CODEX_MODEL_SLUG_RE.test(slug.trim())) continue;
      const label =
        typeof displayName === "string" && displayName.trim().length > 0
          ? displayName.trim().slice(0, CODEX_MODEL_LABEL_MAX_LENGTH)
          : slug.trim();
      models.push({ id: slug.trim(), label });
    }
    const catalog = dedupeModels(models);
    if (catalog.length === 0) return null;
    const fetchedAt = typeof fetchedAtRaw === "string" ? Date.parse(fetchedAtRaw) : Number.NaN;
    return {
      fetchedAt: Math.min(Number.isFinite(fetchedAt) ? fetchedAt : file.mtimeMs, Date.now()),
      models: catalog,
    };
  } catch {
    return null;
  }
}

/**
 * Read the Codex CLI's own model catalog, `models_cache.json`, from
 * `$CODEX_HOME` (default `~/.codex`) and, when a company is given, from the
 * Codex homes Paperclip manages for that company. The most recently fetched
 * catalog wins. The CLI refreshes this file from the ChatGPT backend during
 * normal use, so it is authoritative for exactly the ChatGPT-authenticated
 * installs that the OpenAI API-key path cannot serve. Entries the CLI does not
 * list in its picker (`visibility` other than "list", e.g. internal slugs)
 * stay out of the catalog.
 *
 * Returns an empty list when no file is found or none lists anything usable
 * — the caller merges the static fallback either way.
 */
async function scanCodexModelsCaches(codexHome: string, companyId: string | null): Promise<AdapterModel[]> {
  const candidates: { cachePath: string; confineTo?: string }[] = [
    { cachePath: path.join(codexHome, CODEX_MODELS_CACHE_FILE) },
  ];
  if (companyId) {
    let companyDir: string | null = null;
    try {
      companyDir = path.join(resolvePaperclipInstanceRoot(), "companies", companyId);
    } catch {
      companyDir = null;
    }
    if (companyDir) {
      for (const home of await companyCodexHomeDirs(companyDir)) {
        candidates.push({ cachePath: path.join(home, CODEX_MODELS_CACHE_FILE), confineTo: companyDir });
      }
    }
  }
  const files: { cachePath: string; confineTo?: string; mtimeMs: number }[] = [];
  for (const candidate of candidates) {
    const mtimeMs = await regularFileMtime(candidate.cachePath);
    if (mtimeMs !== null) files.push({ ...candidate, mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let newest: CodexModelsCatalog | null = null;
  let budget = CODEX_MODELS_CACHE_READ_BUDGET_BYTES;
  for (const candidate of files.slice(0, CODEX_MODELS_CACHE_MAX_READS)) {
    if (candidate.confineTo && !(await isInside(candidate.cachePath, candidate.confineTo))) continue;
    const file = await readBoundedRegularFile(candidate.cachePath, budget);
    if (!file) continue;
    budget -= file.bytes;
    const catalog = parseCodexModelsCache(file);
    if (catalog && (!newest || catalog.fetchedAt > newest.fetchedAt)) newest = catalog;
    if (budget <= 0) break;
  }
  return newest?.models ?? [];
}

/**
 * Read the Codex CLI's own model catalog, `models_cache.json`, from
 * `$CODEX_HOME` (default `~/.codex`) and, when a company is given, from the
 * Codex homes Paperclip manages for that company. The most recently fetched
 * catalog wins. The CLI refreshes this file from the ChatGPT backend during
 * normal use, so it is authoritative for exactly the ChatGPT-authenticated
 * installs that the OpenAI API-key path cannot serve. Entries the CLI does not
 * list in its picker (`visibility` other than "list", e.g. internal slugs)
 * stay out of the catalog.
 *
 * Returns an empty list when no file is found or none lists anything usable
 * — the caller merges the static fallback either way.
 */
async function readCodexModelsCache(options?: { forceRefresh?: boolean; companyId?: string | null }): Promise<AdapterModel[]> {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const companyId = options?.companyId && COMPANY_ID_RE.test(options.companyId) ? options.companyId : null;
  const cacheKey = `${codexHome}\0${companyId ?? ""}`;
  const hit = codexCatalogCache.get(cacheKey);
  if (!options?.forceRefresh && hit && hit.expiresAt > Date.now()) return hit.models;

  const pending = pendingCodexCatalogLookups.get(cacheKey);
  if (pending) return pending;
  const lookup = scanCodexModelsCaches(codexHome, companyId)
    .then((models) => {
      codexCatalogCache.set(cacheKey, { expiresAt: Date.now() + OPENAI_MODELS_CACHE_TTL_MS, models });
      return models;
    })
    .finally(() => pendingCodexCatalogLookups.delete(cacheKey));
  pendingCodexCatalogLookups.set(cacheKey, lookup);
  return lookup;
}

function resolveOpenAiApiKey(): string | null {
  const envKey = process.env.OPENAI_API_KEY?.trim();
  if (envKey) return envKey;

  const config = readConfigFile();
  if (config?.llm?.provider !== "openai") return null;
  const configKey = config.llm.apiKey?.trim();
  return configKey && configKey.length > 0 ? configKey : null;
}

async function fetchOpenAiModels(apiKey: string): Promise<AdapterModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPENAI_MODELS_TIMEOUT_MS);
  try {
    const response = await fetch(OPENAI_MODELS_ENDPOINT, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) return [];

    const payload = (await response.json()) as { data?: unknown };
    const data = Array.isArray(payload.data) ? payload.data : [];
    const models: AdapterModel[] = [];
    for (const item of data) {
      if (typeof item !== "object" || item === null) continue;
      const id = (item as { id?: unknown }).id;
      if (typeof id !== "string" || id.trim().length === 0) continue;
      models.push({ id, label: id });
    }
    return dedupeModels(models);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

export async function listCodexCliModels(
  options?: { forceRefresh?: boolean; companyId?: string | null },
): Promise<AdapterModel[]> {
  return dedupeModels([
    ...(await readCodexModelsCache(options)),
    ...codexFallbackModels,
  ]);
}

async function loadCodexModels(options?: { forceRefresh?: boolean }): Promise<AdapterModel[]> {
  const forceRefresh = options?.forceRefresh === true;
  const apiKey = resolveOpenAiApiKey();
  if (!apiKey) {
    // ChatGPT-authenticated installs have no API key. Their catalog lives in
    // the Codex CLI's own models_cache.json, merged over the static fallback
    // so no id that shipped in a release disappears. Keep the fallback's
    // original order (no sort) so a missing cache degrades to exactly the
    // pre-change result.
    return await listCodexCliModels({ forceRefresh });
  }
  const fallback = dedupeModels(codexFallbackModels);

  const now = Date.now();
  const keyFingerprint = fingerprint(apiKey);
  if (!forceRefresh && cached && cached.keyFingerprint === keyFingerprint && cached.expiresAt > now) {
    return cached.models;
  }

  const fetched = await fetchOpenAiModels(apiKey);
  if (fetched.length > 0) {
    const merged = mergedWithFallback(fetched);
    cached = {
      keyFingerprint,
      expiresAt: now + OPENAI_MODELS_CACHE_TTL_MS,
      models: merged,
    };
    return merged;
  }

  if (cached && cached.keyFingerprint === keyFingerprint && cached.models.length > 0) {
    return cached.models;
  }

  return fallback;
}

export async function listCodexModels(): Promise<AdapterModel[]> {
  return loadCodexModels();
}

export async function refreshCodexModels(): Promise<AdapterModel[]> {
  return loadCodexModels({ forceRefresh: true });
}

export function resetCodexModelsCacheForTests() {
  cached = null;
  codexCatalogCache.clear();
  pendingCodexCatalogLookups.clear();
}
