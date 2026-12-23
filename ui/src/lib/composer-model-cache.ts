import type { AdapterModel } from "@/api/agents";
import { BROWSER_DATA_OWNER_KEY, SIGNED_OUT_OWNER } from "./account-browser-data";

/**
 * Account-scoped browser cache for composer model pickers (new task composer
 * and task composer). Not listed in `DEVICE_STORAGE_KEY_PREFIXES`, so
 * `account-browser-data.ts` automatically clears it on sign-out and account
 * switches.
 */
export const COMPOSER_MODEL_CACHE_PREFIX = "paperclip:composer-models:v1:";
const MAX_SCOPES_PER_COMPANY = 32;

interface CachedModelEntry {
  models: AdapterModel[];
  updatedAt: number;
}

type CompanyModelCache = Record<string, CachedModelEntry>;

export interface ComposerModelCacheScopeParams {
  adapterType: string;
  environmentId: string | null;
  provider?: string;
  poolId?: string;
  nativeCatalog?: unknown;
  acpxAgent?: string;
}

export function composerModelCacheScope(params: ComposerModelCacheScopeParams): string {
  return JSON.stringify([
    params.adapterType,
    params.environmentId ?? null,
    params.provider ?? null,
    params.poolId ?? null,
    params.nativeCatalog ?? null,
    params.acpxAgent ?? null,
  ]);
}

function storageKey(companyId: string): string {
  return `${COMPOSER_MODEL_CACHE_PREFIX}${companyId}`;
}

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function normalizeModels(value: unknown): AdapterModel[] {
  if (!Array.isArray(value)) return [];
  const result: AdapterModel[] = [];
  for (const item of value) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "string" &&
      (item as { id: string }).id.length > 0 &&
      typeof (item as { label?: unknown }).label === "string"
    ) {
      result.push({
        id: (item as { id: string }).id,
        label: (item as { label: string }).label,
      });
    }
  }
  return result;
}

function readCompanyCache(storage: Storage, companyId: string): CompanyModelCache {
  try {
    const raw = storage.getItem(storageKey(companyId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as CompanyModelCache;
  } catch {
    return {};
  }
}

export function readCachedComposerModels(
  companyId: string,
  scope: string,
): AdapterModel[] | undefined {
  const storage = browserStorage();
  if (!storage || !companyId || !scope) return undefined;
  const cache = readCompanyCache(storage, companyId);
  const entry = cache[scope];
  if (!entry || typeof entry !== "object") return undefined;
  const models = normalizeModels(entry.models);
  return models.length > 0 ? models : undefined;
}

export function captureComposerModelCacheOwner(): string | null {
  const storage = browserStorage();
  if (!storage) return null;
  try {
    return storage.getItem(BROWSER_DATA_OWNER_KEY);
  } catch {
    return null;
  }
}

export function writeCachedComposerModels(
  companyId: string,
  scope: string,
  models: readonly AdapterModel[],
  expectedOwner?: string | null,
): void {
  const storage = browserStorage();
  if (!storage || !companyId || !scope) return;
  try {
    const currentOwner = storage.getItem(BROWSER_DATA_OWNER_KEY);
    if (currentOwner === SIGNED_OUT_OWNER) return;
    if (expectedOwner !== undefined && currentOwner !== expectedOwner) return;
    const cache = readCompanyCache(storage, companyId);
    const normalized = normalizeModels(models);
    if (normalized.length === 0) {
      if (!(scope in cache)) return;
      delete cache[scope];
      if (Object.keys(cache).length === 0) {
        storage.removeItem(storageKey(companyId));
      } else {
        storage.setItem(storageKey(companyId), JSON.stringify(cache));
      }
      return;
    }

    cache[scope] = { models: normalized, updatedAt: Date.now() };
    const entries = Object.entries(cache);
    if (entries.length > MAX_SCOPES_PER_COMPANY) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_SCOPES_PER_COMPANY));
      storage.setItem(storageKey(companyId), JSON.stringify(trimmed));
      return;
    }
    storage.setItem(storageKey(companyId), JSON.stringify(cache));
  } catch {
    // Storage quota or private browsing errors must not disrupt the composer.
  }
}

export function clearCachedComposerModels(companyId?: string): void {
  const storage = browserStorage();
  if (!storage) return;
  try {
    if (companyId !== undefined) {
      storage.removeItem(storageKey(companyId));
      return;
    }
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
      (key): key is string => key !== null && key.startsWith(COMPOSER_MODEL_CACHE_PREFIX),
    );
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Ignore storage unavailability.
  }
}
