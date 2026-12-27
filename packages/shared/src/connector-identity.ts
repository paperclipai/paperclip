import {
  getAppStoreDefinition,
  getConnectableAppDefinition,
} from "./app-definitions.js";
import type { AppDefinition } from "./types/app-definition.js";

const LEGACY_CATALOG_APP_SLUGS: Readonly<Record<string, string>> = {
  "microsoft-teams": "microsoft-teams-bot",
};

export function normalizeCatalogAppSlug<T extends string | null | undefined>(slug: T): T {
  if (typeof slug !== "string") return slug;
  return (LEGACY_CATALOG_APP_SLUGS[slug] ?? slug) as T;
}

export function getCatalogAppStoreDefinition(slug: string | null | undefined): AppDefinition | null {
  return typeof slug === "string" ? getAppStoreDefinition(normalizeCatalogAppSlug(slug)) : null;
}

export function getCatalogConnectableAppDefinition(slug: string | null | undefined): AppDefinition | null {
  return typeof slug === "string" ? getConnectableAppDefinition(normalizeCatalogAppSlug(slug)) : null;
}

export function getAppDefinitionForApplicationKey(key: unknown): AppDefinition | null {
  if (typeof key !== "string") return null;
  const scoped = /^(?:app-gallery|chat):([a-z0-9]+(?:-[a-z0-9]+)*):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(key);
  const slug = scoped ? scoped[1].toLowerCase() : key;
  return getCatalogConnectableAppDefinition(slug);
}
