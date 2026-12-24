import { getConnectableAppDefinition } from "./app-definitions.js";
import type { AppDefinition } from "./types/app-definition.js";

const LEGACY_APPLICATION_KEY_SLUGS: Readonly<Record<string, string>> = {
  "microsoft-teams": "microsoft-teams-bot",
};

export function getAppDefinitionForApplicationKey(key: unknown): AppDefinition | null {
  if (typeof key !== "string") return null;
  const gallery = /^app-gallery:([a-z0-9]+(?:-[a-z0-9]+)*):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(key);
  const slug = gallery ? gallery[1].toLowerCase() : key;
  return getConnectableAppDefinition(LEGACY_APPLICATION_KEY_SLUGS[slug] ?? slug);
}
