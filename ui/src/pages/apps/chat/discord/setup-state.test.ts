import { describe, expect, it } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import {
  DISCORD_BOT_PERMISSIONS,
  DISCORD_SETUP_STEP_LABELS,
  discordBotInstallUrl,
  discordServerLink,
  discordSetupState,
  validateDiscordApplicationId,
  validateDiscordBotToken,
  validateDiscordGuildId,
} from "./setup-state";

function makeEndpoint(overrides: Partial<ChatEndpoint> = {}): ChatEndpoint {
  return {
    id: "ep-1",
    companyId: "co-1",
    provider: "discord",
    status: "draft",
    assignedAgentId: "agent-1",
    assignedAgentName: "Nova",
    allowDirectMessages: true,
    requireAtMention: true,
    allowGroupChats: true,
    allowUnlinkedPeople: false,
    setup: {
      step: "provider_setup",
    },
    ...overrides,
  };
}

describe("Discord setup validation", () => {
  it("validates Discord snowflake Application IDs and flags Public Key mix-ups", () => {
    expect(validateDiscordApplicationId("")).toEqual({
      valid: false,
      error: null,
    });
    expect(validateDiscordApplicationId("123456789012345678")).toEqual({
      valid: true,
      error: null,
    });
    const pubKey = "a".repeat(64);
    const pubKeyResult = validateDiscordApplicationId(pubKey);
    expect(pubKeyResult.valid).toBe(false);
    expect(pubKeyResult.error).toContain("Public Key");
    expect(pubKeyResult.error).not.toContain(pubKey);

    expect(validateDiscordApplicationId("not-a-snowflake").valid).toBe(false);
  });

  it("validates Discord Server IDs and rejects URLs", () => {
    expect(validateDiscordGuildId("987654321098765432")).toEqual({
      valid: true,
      error: null,
    });
    const urlResult = validateDiscordGuildId(
      "https://discord.com/channels/987654321098765432/111111111111111111",
    );
    expect(urlResult.valid).toBe(false);
    expect(urlResult.error).toContain("numeric Server ID");
  });

  it("detects Public Key and OAuth2 Client Secret mix-ups in Bot token without echoing secrets", () => {
    const validToken = [
      "syntheticBotTokenPartOne12",
      "part2x",
      "syntheticBotTokenSignature12345",
    ].join(".");
    expect(validateDiscordBotToken(validToken)).toEqual({
      valid: true,
      error: null,
    });

    const ed25519PublicKey = "0123456789abcdef".repeat(4);
    const pubKeyResult = validateDiscordBotToken(ed25519PublicKey);
    expect(pubKeyResult.valid).toBe(false);
    expect(pubKeyResult.error).toContain("Public Key");
    expect(pubKeyResult.error).not.toContain(ed25519PublicKey);

    const oauthSecret = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const secretResult = validateDiscordBotToken(oauthSecret);
    expect(secretResult.valid).toBe(false);
    expect(secretResult.error).toContain("OAuth2 Client Secret");
    expect(secretResult.error).not.toContain(oauthSecret);

    const snowflakeResult = validateDiscordBotToken("123456789012345678");
    expect(snowflakeResult.valid).toBe(false);
    expect(snowflakeResult.error).toContain("numeric Discord ID");
  });

  it("generates a pinned least-privilege Discord bot install URL", () => {
    expect(discordBotInstallUrl("bad", "987654321098765432")).toBeNull();
    expect(
      discordBotInstallUrl("123456789012345678", "987654321098765432"),
    ).toBe(
      `https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=${DISCORD_BOT_PERMISSIONS}&scope=bot&guild_id=987654321098765432&disable_guild_select=true`,
    );
    expect(discordBotInstallUrl("123456789012345678")).toBe(
      `https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=${DISCORD_BOT_PERMISSIONS}&scope=bot`,
    );
  });

  it("builds safe Discord server links", () => {
    expect(discordServerLink("987654321098765432")).toBe(
      "https://discord.com/channels/987654321098765432",
    );
    expect(discordServerLink(null)).toBe("https://discord.com/channels/@me");
  });
});

describe("discordSetupState", () => {
  it("tracks 5 stable steps across fresh setup, verification, identity linking, channels, and try-it", () => {
    expect(DISCORD_SETUP_STEP_LABELS).toHaveLength(5);

    expect(
      discordSetupState({
        endpoint: null,
        repairing: false,
        identityReady: false,
        allowIdentitySkip: false,
        channelsVisited: false,
      }),
    ).toMatchObject({ availableStep: 0, defaultStep: 0 });

    expect(
      discordSetupState({
        endpoint: makeEndpoint(),
        repairing: false,
        identityReady: false,
        allowIdentitySkip: false,
        channelsVisited: false,
      }),
    ).toMatchObject({ availableStep: 1, defaultStep: 1 });

    const verifying = makeEndpoint({
      status: "verifying",
      botExternalId: "123456789012345678",
      providerAccountId: "987654321098765432",
      setup: { step: "test", testStartedAt: "2026-01-01T00:00:00.000Z" },
    });

    expect(
      discordSetupState({
        endpoint: verifying,
        repairing: false,
        identityReady: false,
        allowIdentitySkip: false,
        channelsVisited: false,
      }),
    ).toMatchObject({ availableStep: 2, defaultStep: 2 });

    expect(
      discordSetupState({
        endpoint: verifying,
        repairing: false,
        identityReady: true,
        allowIdentitySkip: false,
        channelsVisited: false,
      }),
    ).toMatchObject({ availableStep: 4, defaultStep: 3 });

    expect(
      discordSetupState({
        endpoint: verifying,
        repairing: false,
        identityReady: true,
        allowIdentitySkip: false,
        channelsVisited: true,
      }),
    ).toMatchObject({ availableStep: 4, defaultStep: 4 });

    expect(
      discordSetupState({
        endpoint: verifying,
        repairing: true,
        identityReady: true,
        allowIdentitySkip: true,
        channelsVisited: true,
      }),
    ).toMatchObject({ availableStep: 4, defaultStep: 1 });
  });
});
