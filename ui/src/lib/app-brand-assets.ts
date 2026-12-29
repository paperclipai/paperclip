export type AppBrandManifestProvider = {
  slug: string;
  provider: string;
  localAsset: string;
  darkAsset?: string;
  aliases?: string[];
};

export type AppBrandManifest = {
  schemaVersion: number;
  providers: AppBrandManifestProvider[];
};

export type LocalAppBrandAssets = {
  light: string;
  dark?: string;
};

let manifestPromise: Promise<AppBrandManifest> | null = null;
let cachedManifest: AppBrandManifest | null = null;
const manifestIndexCache = new WeakMap<AppBrandManifest, Map<string, LocalAppBrandAssets>>();

function normalizedProviderKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildManifestIndex(manifest: AppBrandManifest): Map<string, LocalAppBrandAssets> {
  const index = new Map<string, LocalAppBrandAssets>();
  for (const provider of manifest.providers) {
    if (!isLocalAssetPath(provider.localAsset)) continue;
    const assets: LocalAppBrandAssets = {
      light: provider.localAsset,
      dark: isLocalAssetPath(provider.darkAsset) ? provider.darkAsset : provider.localAsset,
    };
    const registerKey = (raw: string) => {
      const key = normalizedProviderKey(raw);
      if (key && !index.has(key)) index.set(key, assets);
    };
    if (provider.slug && !index.has(provider.slug)) index.set(provider.slug, assets);
    registerKey(provider.provider);
    if (provider.aliases) {
      for (const alias of provider.aliases) registerKey(alias);
    }
  }
  return index;
}

function getManifestIndex(manifest: AppBrandManifest): Map<string, LocalAppBrandAssets> {
  let index = manifestIndexCache.get(manifest);
  if (!index) {
    index = buildManifestIndex(manifest);
    manifestIndexCache.set(manifest, index);
  }
  return index;
}

function isManifest(value: unknown): value is AppBrandManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AppBrandManifest>;
  return candidate.schemaVersion === 1 && Array.isArray(candidate.providers)
    && candidate.providers.every((provider) => provider && typeof provider === "object"
      && typeof provider.slug === "string" && typeof provider.provider === "string"
      && isLocalAssetPath(provider.localAsset)
      && (provider.darkAsset === undefined || isLocalAssetPath(provider.darkAsset))
      && (provider.aliases === undefined || (Array.isArray(provider.aliases)
        && provider.aliases.every((alias) => typeof alias === "string"))));
}

function isLocalAssetPath(value: unknown): value is string {
  return typeof value === "string" && /^\/brands\/apps\/[a-z0-9-]+\.(svg|png)$/.test(value);
}

async function loadManifest(): Promise<AppBrandManifest> {
  if (!manifestPromise) {
    manifestPromise = fetch("/brands/apps/manifest.json", { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`App brand manifest request failed (${response.status})`);
        const value: unknown = await response.json();
        if (!isManifest(value)) throw new Error("App brand manifest is invalid");
        cachedManifest = value;
        return value;
      })
      .catch((error) => {
        manifestPromise = null;
        throw error;
      });
  }
  return manifestPromise;
}

export function resolveLocalAppBrandAssets(
  manifest: AppBrandManifest,
  providerName: string,
): LocalAppBrandAssets | null {
  const key = normalizedProviderKey(providerName);
  if (!key) return null;
  return getManifestIndex(manifest).get(key) ?? null;
}

export function getCachedAppBrandManifest(): AppBrandManifest | null {
  return cachedManifest;
}

export async function loadAppBrandManifest(): Promise<AppBrandManifest> {
  return loadManifest();
}

export async function loadLocalAppBrandAssets(providerName: string): Promise<LocalAppBrandAssets | null> {
  return resolveLocalAppBrandAssets(await loadManifest(), providerName);
}

export function resetAppBrandManifestCacheForTests() {
  manifestPromise = null;
  cachedManifest = null;
}
