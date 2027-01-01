import { describe, expect, it } from "vitest";
import {
  MICROSOFT_TEAMS_APP_RSC_PERMISSIONS,
  buildMicrosoftTeamsAppManifest,
  bumpMicrosoftTeamsAppVersion,
  compareMicrosoftTeamsAppVersions,
  createChatEndpointSchema,
  defaultMicrosoftTeamsAppConfiguration,
  microsoftTeamsAppConfigurationSchema,
  parseMicrosoftTeamsPublicHttpsEndpoint,
} from "../index.js";

describe("Microsoft Teams app manifest builder and schemas", () => {
  const clientId = "11111111-2222-4333-8444-555555555555";

  it("derives bounded default app metadata disclosing RSC channel metadata and message scope", () => {
    const config = defaultMicrosoftTeamsAppConfiguration(
      "Extraordinarily Long Release Coordinator Agent Name",
    );
    expect(config.shortName.length).toBeLessThanOrEqual(30);
    expect(config.fullName.length).toBeLessThanOrEqual(100);
    expect(config.shortDescription.length).toBeLessThanOrEqual(80);
    expect(config.fullDescription.length).toBeLessThanOrEqual(4000);
    expect(config.fullDescription).toContain("resource-specific permissions");
    expect(config.fullDescription).toContain("channel metadata");
    expect(config.version).toBe("1.0.0");
    expect(bumpMicrosoftTeamsAppVersion(config.version)).toBe("1.0.1");
    expect(compareMicrosoftTeamsAppVersions("1.0.2", "1.0.1")).toBeGreaterThan(0);
    expect(microsoftTeamsAppConfigurationSchema.parse(config)).toEqual(config);
  });

  it("validates public HTTPS endpoints uniformly across server and UI", () => {
    expect(
      parseMicrosoftTeamsPublicHttpsEndpoint(
        "https://paperclip.customer.example/api/chat-webhooks/abc/microsoft-teams",
      ),
    ).toEqual({
      origin: "https://paperclip.customer.example",
      host: "paperclip.customer.example",
    });
    expect(
      parseMicrosoftTeamsPublicHttpsEndpoint("https://localhost:3100/api"),
    ).toBeNull();
    expect(
      parseMicrosoftTeamsPublicHttpsEndpoint("https://192.168.1.50/api"),
    ).toBeNull();
    expect(
      parseMicrosoftTeamsPublicHttpsEndpoint("https://devbox.local/api"),
    ).toBeNull();
  });

  it("builds a complete Teams v1.25 manifest with supportsChannelFeatures, RSC permissions, and commands", () => {
    const manifest = buildMicrosoftTeamsAppManifest({
      clientId: clientId.toUpperCase(),
      agentName: "Release Coordinator",
      messagingEndpoint:
        "https://paperclip.customer.example/api/webhooks/chat/microsoft-teams/ep_123",
    });

    expect(manifest.$schema).toBe(
      "https://developer.microsoft.com/en-us/json-schemas/teams/v1.25/MicrosoftTeams.schema.json",
    );
    expect(manifest.manifestVersion).toBe("1.25");
    expect(manifest.supportsChannelFeatures).toBe("tier1");
    expect(manifest.id).toBe(clientId);
    expect(manifest.icons).toEqual({
      color: "color.png",
      outline: "outline.png",
    });
    expect(manifest.developer.websiteUrl).toBe(
      "https://paperclip.customer.example",
    );
    expect(manifest.validDomains).toEqual(["paperclip.customer.example"]);
    expect(manifest.webApplicationInfo).toEqual({
      id: clientId,
      resource: "https://paperclip.ing",
    });
    expect(manifest.authorization.permissions.resourceSpecific).toEqual([
      { name: "ChannelMessage.Read.Group", type: "Application" },
      { name: "ChatMessage.Read.Chat", type: "Application" },
      { name: "ChannelSettings.Read.Group", type: "Application" },
    ]);
    expect(MICROSOFT_TEAMS_APP_RSC_PERMISSIONS).toHaveLength(3);
    expect(manifest.bots).toHaveLength(1);
    expect(manifest.bots[0]?.botId).toBe(clientId);
    expect(manifest.bots[0]?.scopes).toEqual(["personal", "team", "groupChat"]);
    expect(manifest.bots[0]?.supportsFiles).toBe(true);
    expect(manifest.bots[0]?.commandLists[0]?.commands.map((c) => c.title)).toEqual([
      "/connect",
      "/status",
      "/new",
      "/close",
    ]);
  });

  it("excludes loopback or non-HTTPS messaging endpoints from validDomains", () => {
    const manifest = buildMicrosoftTeamsAppManifest({
      clientId,
      agentName: "Ops Bot",
      messagingEndpoint:
        "http://localhost:3100/api/webhooks/chat/microsoft-teams/ep_local",
    });
    expect(manifest.validDomains).toEqual([]);
    expect(manifest.developer.websiteUrl).toBe("https://paperclip.ing");
  });

  it("rejects non-UUID client IDs unless placeholder mode is explicitly enabled", () => {
    expect(() =>
      buildMicrosoftTeamsAppManifest({
        clientId: "not-a-uuid",
        agentName: "Ops Bot",
      }),
    ).toThrow(/canonical Entra Application/);

    const preview = buildMicrosoftTeamsAppManifest({
      clientId: "",
      agentName: "Ops Bot",
      allowPlaceholderClientId: true,
    });
    expect(preview.id).toBe("<application-client-id>");
  });

  it("enforces Teams field length bounds and provider-specific endpoint creation", () => {
    expect(
      microsoftTeamsAppConfigurationSchema.safeParse({
        shortName: "x".repeat(31),
        fullName: "Valid Full Name",
        shortDescription: "Valid short description",
        fullDescription: "Valid full description",
      }).success,
    ).toBe(false);

    expect(
      microsoftTeamsAppConfigurationSchema.safeParse({
        shortName: "Valid Short",
        fullName: "Valid Full Name",
        shortDescription: "x".repeat(81),
        fullDescription: "Valid full description",
      }).success,
    ).toBe(false);

    const teamsApp = defaultMicrosoftTeamsAppConfiguration("Ops Bot");
    expect(
      createChatEndpointSchema.safeParse({
        provider: "slack",
        assignedAgentId: clientId,
        teamsApp,
      }).success,
    ).toBe(false);

    expect(
      createChatEndpointSchema.safeParse({
        provider: "microsoft-teams",
        assignedAgentId: clientId,
        teamsApp,
      }).success,
    ).toBe(true);
  });
});
