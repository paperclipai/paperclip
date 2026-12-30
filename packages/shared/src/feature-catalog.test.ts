import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  FEATURE_TIERS,
  INSTANCE_FEATURE_CATALOG,
  INSTANCE_FEATURE_KEYS,
  buildFeatureCatalogArtifact,
  featureCatalogArtifactSchema,
  renderFeatureCatalogArtifact,
} from "./feature-catalog.js";
import { getConnectableAppDefinition } from "./app-definitions.js";
import { isConnectorFeatureEnabled } from "./connector-availability.js";
import { instanceExperimentalSettingsSchema } from "./validators/instance.js";

function schemaBooleanFlagKeys(): string[] {
  return Object.entries(instanceExperimentalSettingsSchema.shape)
    .filter(([, fieldSchema]) => {
      let current: z.ZodTypeAny = fieldSchema as z.ZodTypeAny;
      for (;;) {
        if (current instanceof z.ZodDefault) {
          current = current._def.innerType as z.ZodTypeAny;
        } else if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
          current = current.unwrap() as z.ZodTypeAny;
        } else {
          break;
        }
      }
      return current instanceof z.ZodBoolean;
    })
    .map(([key]) => key)
    .sort();
}

describe("INSTANCE_FEATURE_CATALOG", () => {
  it("keeps Notebook a managed rollout disabled for Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enablePaperclipNotebook).toMatchObject({
      tier: "managed", cloudDefault: false, selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enablePaperclipNotebook).toEqual({ tier: "managed" });
  });
  it("keeps Code Mode a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableCodeMode).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableCodeMode).toEqual({ tier: "managed" });
  });
  it("keeps Teams a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableTeams).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableTeams).toEqual({ tier: "managed" });
  });
  it("enables chat connectors by default on Cloud while keeping self-hosted opt-in", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableChatConnectors).toMatchObject({
      tier: "managed", cloudDefault: true, selfHostedDefault: false,
    });
  });
  it("keeps Microsoft Teams Bot a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableMicrosoftTeamsBot).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableMicrosoftTeamsBot).toEqual({
      tier: "managed",
    });
    const teamsBot = getConnectableAppDefinition("microsoft-teams-bot");
    expect(teamsBot?.experimentalFeatureKey).toBe("enableMicrosoftTeamsBot");
    expect(isConnectorFeatureEnabled(teamsBot, instanceExperimentalSettingsSchema.parse({}))).toBe(false);
    expect(isConnectorFeatureEnabled(teamsBot, { enableChatConnectors: true })).toBe(false);
    expect(isConnectorFeatureEnabled(teamsBot, { enableChatConnectors: false, enableMicrosoftTeamsBot: true })).toBe(true);
  });
  it("keeps Decision Prioritization a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableDecisionPrioritization).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableDecisionPrioritization).toEqual({
      tier: "managed",
    });
  });
  it("keeps Azure Foundry a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableAzureFoundry).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableAzureFoundry).toEqual({
      tier: "managed",
    });
    const foundryApp = getConnectableAppDefinition("microsoft-foundry");
    expect(foundryApp?.experimentalFeatureKey).toBe("enableAzureFoundry");
    expect(isConnectorFeatureEnabled(foundryApp, instanceExperimentalSettingsSchema.parse({}))).toBe(false);
    expect(isConnectorFeatureEnabled(foundryApp, { enableAzureFoundry: true })).toBe(true);
  });
  it("keeps AWS Bedrock & AgentCore a managed rollout disabled by default on Cloud and self-hosted instances", () => {
    expect(INSTANCE_FEATURE_CATALOG.enableAwsAgentcore).toMatchObject({
      tier: "managed",
      cloudDefault: false,
      selfHostedDefault: false,
    });
    expect(buildFeatureCatalogArtifact("2026.1020.0").features.enableAwsAgentcore).toEqual({
      tier: "managed",
    });
    const awsApp = getConnectableAppDefinition("aws-agentcore");
    expect(awsApp?.experimentalFeatureKey).toBe("enableAwsAgentcore");
    expect(isConnectorFeatureEnabled(awsApp, instanceExperimentalSettingsSchema.parse({}))).toBe(false);
    expect(isConnectorFeatureEnabled(awsApp, { enableAwsAgentcore: true })).toBe(true);
  });
  it("covers exactly the boolean flag keys of the experimental settings schema", () => {
    expect([...INSTANCE_FEATURE_KEYS]).toEqual(schemaBooleanFlagKeys());
  });

  it("keeps selfHostedDefault in sync with the schema defaults", () => {
    const schemaDefaults = instanceExperimentalSettingsSchema.parse({});
    for (const key of INSTANCE_FEATURE_KEYS) {
      expect(INSTANCE_FEATURE_CATALOG[key].selfHostedDefault, key).toBe(schemaDefaults[key]);
    }
  });

  it("has a non-empty title, description, and valid tier for every flag", () => {
    for (const key of INSTANCE_FEATURE_KEYS) {
      const entry = INSTANCE_FEATURE_CATALOG[key];
      expect(entry.title.trim().length, key).toBeGreaterThan(0);
      expect(entry.description.trim().length, key).toBeGreaterThan(0);
      expect(FEATURE_TIERS, key).toContain(entry.tier);
    }
  });
});

describe("buildFeatureCatalogArtifact", () => {
  it("emits catalogVersion plus one tier entry per flag key", () => {
    const artifact = buildFeatureCatalogArtifact("2026.720.0");
    expect(artifact.catalogVersion).toBe("2026.720.0");
    expect(Object.keys(artifact.features)).toEqual([...INSTANCE_FEATURE_KEYS]);
    for (const key of INSTANCE_FEATURE_KEYS) {
      expect(artifact.features[key]).toEqual({ tier: INSTANCE_FEATURE_CATALOG[key].tier });
    }
  });

  it("produces output that validates against featureCatalogArtifactSchema", () => {
    const artifact = buildFeatureCatalogArtifact("2026.720.0");
    expect(featureCatalogArtifactSchema.parse(artifact)).toEqual(artifact);
  });

  it("rejects an empty catalogVersion", () => {
    expect(() => buildFeatureCatalogArtifact("")).toThrow(/catalogVersion/);
    expect(() => buildFeatureCatalogArtifact("   ")).toThrow(/catalogVersion/);
  });
});

describe("featureCatalogArtifactSchema", () => {
  it("rejects unknown top-level or per-feature properties", () => {
    const valid = buildFeatureCatalogArtifact("2026.720.0");
    expect(
      featureCatalogArtifactSchema.safeParse({ ...valid, extra: true }).success,
    ).toBe(false);
    expect(
      featureCatalogArtifactSchema.safeParse({
        catalogVersion: "2026.720.0",
        features: { enableApps: { tier: "managed", extra: true } },
      }).success,
    ).toBe(false);
  });

  it("rejects unknown tiers and a missing catalogVersion", () => {
    expect(
      featureCatalogArtifactSchema.safeParse({
        catalogVersion: "2026.720.0",
        features: { enableApps: { tier: "mystery" } },
      }).success,
    ).toBe(false);
    expect(
      featureCatalogArtifactSchema.safeParse({ features: {} }).success,
    ).toBe(false);
  });
});

describe("renderFeatureCatalogArtifact", () => {
  it("is deterministic, sorted, and newline-terminated", () => {
    const rendered = renderFeatureCatalogArtifact("2026.720.0");
    expect(rendered).toBe(renderFeatureCatalogArtifact("2026.720.0"));
    expect(rendered.endsWith("\n")).toBe(true);
    const parsed = featureCatalogArtifactSchema.parse(JSON.parse(rendered));
    expect(Object.keys(parsed.features)).toEqual([...Object.keys(parsed.features)].sort());
    expect(parsed).toEqual(buildFeatureCatalogArtifact("2026.720.0"));
  });
});

describe("Google Workspace connector fallback text (G-1)", () => {
  it("no longer offers Google apps through Composio and Arcade when the connector is off", () => {
    const entry = INSTANCE_FEATURE_CATALOG.enableGoogleWorkspaceConnector;
    expect(entry.title).toBe("Google Workspace connector (Paperclip)");
    expect(entry.description).toContain("Google Workspace connector");
    // The removed fallback sentence named both aggregators; nothing may.
    expect(entry.description).not.toMatch(/composio|arcade/i);
    expect(entry.description).not.toMatch(/off, google apps are offered/i);
  });
});
