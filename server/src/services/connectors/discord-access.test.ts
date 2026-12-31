import { describe, expect, it } from "vitest";
import {
  computeDiscordChannelPermissions,
  DISCORD_PERMISSION_BITS,
  extractDiscordChannelId,
  isRestrictedDiscordGuildChannel,
} from "./discord-access.js";
import { isAllowedDiscordCdnUrl } from "./discord-client.js";

const GUILD_ID = "100000000000000001";
const ROLE_ENGINEERS = "200000000000000001";
const ROLE_RESTRICTED = "200000000000000002";
const OWNER_ID = "300000000000000001";
const USER_ID = "300000000000000002";

const VIEW = DISCORD_PERMISSION_BITS.VIEW_CHANNEL;
const HISTORY = DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY;
const SEND = DISCORD_PERMISSION_BITS.SEND_MESSAGES;
const ADMIN = DISCORD_PERMISSION_BITS.ADMINISTRATOR;

describe("Discord permission evaluation", () => {
  const baseRoles = [
    { id: GUILD_ID, permissions: String(VIEW | HISTORY | SEND) },
    { id: ROLE_ENGINEERS, permissions: String(VIEW | HISTORY | SEND) },
    { id: ROLE_RESTRICTED, permissions: "0" },
  ];

  it("grants full permissions to guild owner and ADMINISTRATOR role", () => {
    const ownerPerms = computeDiscordChannelPermissions({
      guild: { id: GUILD_ID, owner_id: OWNER_ID },
      roles: [{ id: GUILD_ID, permissions: "0" }],
      member: { roles: [], userId: OWNER_ID },
      channel: {
        permission_overwrites: [
          { id: GUILD_ID, type: 0, allow: "0", deny: String(VIEW | HISTORY) },
        ],
      },
    });
    expect(ownerPerms).toBe(~0n);

    const adminPerms = computeDiscordChannelPermissions({
      guild: { id: GUILD_ID, owner_id: OWNER_ID },
      roles: [
        { id: GUILD_ID, permissions: "0" },
        { id: ROLE_ENGINEERS, permissions: String(ADMIN) },
      ],
      member: { roles: [ROLE_ENGINEERS], userId: USER_ID },
      channel: {
        permission_overwrites: [
          { id: GUILD_ID, type: 0, allow: "0", deny: String(VIEW | HISTORY) },
        ],
      },
    });
    expect(adminPerms).toBe(~0n);
  });

  it("applies @everyone deny -> role allow -> member deny overwrite precedence", () => {
    const channel = {
      permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: "0", deny: String(VIEW) },
        { id: ROLE_ENGINEERS, type: 0, allow: String(VIEW | HISTORY), deny: "0" },
        { id: USER_ID, type: 1, allow: "0", deny: String(HISTORY) },
      ],
    };

    // Unprivileged user without ROLE_ENGINEERS cannot view
    const guestPerms = computeDiscordChannelPermissions({
      guild: { id: GUILD_ID, owner_id: OWNER_ID },
      roles: baseRoles,
      member: { roles: [], userId: "300000000000000099" },
      channel,
    });
    expect((guestPerms & VIEW) === 0n).toBe(true);

    // Engineer with member-specific deny on HISTORY has VIEW but not HISTORY
    const deniedHistoryPerms = computeDiscordChannelPermissions({
      guild: { id: GUILD_ID, owner_id: OWNER_ID },
      roles: baseRoles,
      member: { roles: [ROLE_ENGINEERS], userId: USER_ID },
      channel,
    });
    expect((deniedHistoryPerms & VIEW) === VIEW).toBe(true);
    expect((deniedHistoryPerms & HISTORY) === 0n).toBe(true);
  });

  it("detects restricted guild channels where @everyone lacks VIEW_CHANNEL", () => {
    expect(
      isRestrictedDiscordGuildChannel({
        guildId: GUILD_ID,
        roles: baseRoles,
        channel: { permission_overwrites: [] },
      }),
    ).toBe(false);

    expect(
      isRestrictedDiscordGuildChannel({
        guildId: GUILD_ID,
        roles: baseRoles,
        channel: {
          permission_overwrites: [
            { id: GUILD_ID, type: 0, allow: "0", deny: String(VIEW) },
            { id: ROLE_ENGINEERS, type: 0, allow: String(VIEW), deny: "0" },
          ],
        },
      }),
    ).toBe(true);
  });

  it("extracts canonical channel/thread IDs from Discord conversation identifiers", () => {
    expect(
      extractDiscordChannelId(
        "discord:100000000000000001:400000000000000001:500000000000000001",
      ),
    ).toBe("500000000000000001");
    expect(extractDiscordChannelId("discord:@me:600000000000000001")).toBe(
      "600000000000000001",
    );
    expect(extractDiscordChannelId(null, "400000000000000001")).toBe(
      "400000000000000001",
    );
  });

  it("only allows verified HTTPS Discord CDN hosts for inline file reads", () => {
    expect(
      isAllowedDiscordCdnUrl(
        "https://cdn.discordapp.com/attachments/123/456/notes.txt",
      ),
    ).toBe(true);
    expect(
      isAllowedDiscordCdnUrl(
        "https://media.discordapp.net/attachments/123/456/notes.txt",
      ),
    ).toBe(true);
    expect(
      isAllowedDiscordCdnUrl(
        "http://cdn.discordapp.com/attachments/123/456/notes.txt",
      ),
    ).toBe(false);
    expect(
      isAllowedDiscordCdnUrl("https://evil.example.com/attachments/notes.txt"),
    ).toBe(false);
    expect(
      isAllowedDiscordCdnUrl(
        "https://user:pass@cdn.discordapp.com/attachments/123/456/notes.txt",
      ),
    ).toBe(false);
  });
});
