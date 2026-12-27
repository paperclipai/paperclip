import { describe, expect, it } from "vitest";
import {
  getAppDefinitionForApplicationKey,
  getCatalogAppStoreDefinition,
  getCatalogConnectableAppDefinition,
  normalizeCatalogAppSlug,
} from "./connector-identity.js";

describe("saved connector identity", () => {
  it("normalizes legacy microsoft-teams catalog slugs through one shared lookup", () => {
    expect(normalizeCatalogAppSlug("microsoft-teams")).toBe("microsoft-teams-bot");
    expect(normalizeCatalogAppSlug("microsoft-teams-bot")).toBe("microsoft-teams-bot");
    expect(normalizeCatalogAppSlug("slack")).toBe("slack");
    expect(normalizeCatalogAppSlug(null)).toBeNull();
    expect(normalizeCatalogAppSlug(undefined)).toBeUndefined();
    expect(getCatalogAppStoreDefinition("microsoft-teams")?.slug).toBe("microsoft-teams-bot");
    expect(getCatalogConnectableAppDefinition("microsoft-teams")?.slug).toBe("microsoft-teams-bot");
  });

  it("resolves known catalog keys and company-scoped gallery keys, including legacy microsoft-teams keys", () => {
    expect(getAppDefinitionForApplicationKey("fireflies")?.slug).toBe("fireflies");
    expect(getAppDefinitionForApplicationKey("app-gallery:fireflies:44444444-4444-4444-8444-444444444444")?.slug).toBe("fireflies");
    expect(getAppDefinitionForApplicationKey("microsoft-teams-bot")?.slug).toBe("microsoft-teams-bot");
    expect(getAppDefinitionForApplicationKey("microsoft-teams")).toMatchObject({
      slug: "microsoft-teams-bot",
      experimentalFeatureKey: "enableMicrosoftTeamsBot",
    });
    expect(getAppDefinitionForApplicationKey("app-gallery:microsoft-teams:44444444-4444-4444-8444-444444444444")).toMatchObject({
      slug: "microsoft-teams-bot",
      experimentalFeatureKey: "enableMicrosoftTeamsBot",
    });
    expect(getAppDefinitionForApplicationKey("chat:microsoft-teams:44444444-4444-4444-8444-444444444444")).toMatchObject({
      slug: "microsoft-teams-bot",
      experimentalFeatureKey: "enableMicrosoftTeamsBot",
    });
  });

  it.each([null, undefined, {}, "custom-mcp", "app-gallery:unknown:44444444-4444-4444-8444-444444444444", "app-gallery:fireflies:anything", "app-gallery:fireflies:44444444-4444-4444-8444-444444444444:extra", "fireflies.example.test"])("does not infer a catalog identity from %j", value => {
    expect(getAppDefinitionForApplicationKey(value)).toBeNull();
  });
});
