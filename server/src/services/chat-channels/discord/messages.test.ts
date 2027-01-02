import { describe, expect, it } from "vitest";
import {
  discordInboundControls,
  discordIsNativeThread,
  discordMessageIsSlashCommand,
  discordMessageMeetsMentionRequirement,
  discordMessageMentionedBot,
  discordNativeThreadControlResponse,
  stripDiscordTitleMentions,
  stripLeadingDiscordBotMentions,
} from "./messages.js";

const endpoint = {
  botExternalId: "123456789012345678",
  botUsername: "maya",
  requireAtMention: true,
};

function makeMessage(overrides: {
  id?: string;
  text?: string;
  isMention?: boolean;
  raw?: unknown;
  attachments?: Array<{ name?: string }>;
} = {}) {
  return {
    id: overrides.id ?? "1",
    text: overrides.text ?? "",
    isMention: overrides.isMention ?? false,
    raw: overrides.raw ?? {},
    attachments: overrides.attachments ?? [],
  };
}

describe("Discord message mention, slash, and control parsing", () => {
  it("recognizes Discord native threads vs guild roots and DMs", () => {
    expect(discordIsNativeThread("discord:111:222:333")).toBe(true);
    expect(discordIsNativeThread("discord:111:222")).toBe(false);
    expect(discordIsNativeThread("discord:@me:222")).toBe(false);
  });

  it("detects explicit bot mentions from raw mentions, user tags, and @username", () => {
    expect(
      discordMessageMentionedBot(
        endpoint,
        "mention",
        makeMessage({
          text: "<@123456789012345678> check deploy",
          isMention: true,
          raw: { mentions: [{ id: "123456789012345678", username: "maya" }] },
        }),
      ),
    ).toBe(true);
    expect(
      discordMessageMentionedBot(
        endpoint,
        "mention",
        makeMessage({
          text: "<@!123456789012345678> check deploy",
          isMention: true,
        }),
      ),
    ).toBe(true);
    expect(
      discordMessageMentionedBot(
        endpoint,
        "mention",
        makeMessage({
          text: "@maya check deploy",
          isMention: true,
        }),
      ),
    ).toBe(true);
    expect(
      discordMessageMentionedBot(
        endpoint,
        "unaddressed_message",
        makeMessage({
          text: "<@999999999999999999> check deploy",
          isMention: false,
          raw: { mentions: [{ id: "999999999999999999", username: "other" }] },
        }),
      ),
    ).toBe(false);
    expect(
      discordMessageMentionedBot(
        endpoint,
        "mention",
        makeMessage({
          text: "unmentioned message in channel",
          isMention: false,
          raw: { mentions: [] },
        }),
      ),
    ).toBe(false);
  });

  it("enforces requireAtMention on guild roots while allowing DMs and subscribed native threads", () => {
    const unmentioned = makeMessage({ text: "hello everyone", raw: { mentions: [] } });
    const mentioned = makeMessage({
      text: "<@123456789012345678> hello",
      isMention: true,
      raw: { mentions: [{ id: "123456789012345678" }] },
    });

    // 1:1 DM always allowed even when requireAtMention is true
    expect(
      discordMessageMeetsMentionRequirement(
        endpoint,
        { id: "discord:@me:222", isDM: true },
        "direct_message",
        unmentioned,
      ),
    ).toBe(true);

    // Subscribed native thread follow-up allowed even when requireAtMention is true
    expect(
      discordMessageMeetsMentionRequirement(
        endpoint,
        { id: "discord:111:222:333", isDM: false },
        "subscribed_message",
        unmentioned,
      ),
    ).toBe(true);

    // Unmentioned guild channel root is blocked when requireAtMention is true
    expect(
      discordMessageMeetsMentionRequirement(
        endpoint,
        { id: "discord:111:222", isDM: false },
        "unaddressed_message",
        unmentioned,
      ),
    ).toBe(false);

    // Mentioned guild channel root is allowed when requireAtMention is true
    expect(
      discordMessageMeetsMentionRequirement(
        endpoint,
        { id: "discord:111:222", isDM: false },
        "mention",
        mentioned,
      ),
    ).toBe(true);

    // Unmentioned guild channel root is allowed when requireAtMention is false
    expect(
      discordMessageMeetsMentionRequirement(
        { ...endpoint, requireAtMention: false },
        { id: "discord:111:222", isDM: false },
        "unaddressed_message",
        unmentioned,
      ),
    ).toBe(true);
  });

  it("strips leading Discord bot mentions and detects slash commands", () => {
    expect(
      stripLeadingDiscordBotMentions(
        endpoint,
        makeMessage({ text: "<@123456789012345678> /stop" }),
      ),
    ).toBe("/stop");
    expect(
      stripLeadingDiscordBotMentions(
        endpoint,
        makeMessage({ text: "<@!123456789012345678> stop" }),
      ),
    ).toBe("stop");
    expect(
      stripLeadingDiscordBotMentions(
        endpoint,
        makeMessage({ text: "@maya /status" }),
      ),
    ).toBe("/status");
    expect(
      stripLeadingDiscordBotMentions(
        endpoint,
        makeMessage({ text: "<@999999999999999999> /stop" }),
      ),
    ).toBeNull();

    expect(discordMessageIsSlashCommand(endpoint, makeMessage({ text: "/stop" }))).toBe(true);
    expect(
      discordMessageIsSlashCommand(endpoint, makeMessage({ text: "<@123456789012345678> /deploy" })),
    ).toBe(true);
    expect(
      discordMessageIsSlashCommand(endpoint, makeMessage({ text: "stop" })),
    ).toBe(false);
    expect(
      discordMessageIsSlashCommand(
        endpoint,
        makeMessage({ text: "/stop", attachments: [{ name: "file.txt" }] }),
      ),
    ).toBe(false);
  });

  it("parses Discord inbound control commands in DMs and native threads with or without bot mentions", () => {
    expect(
      discordInboundControls(endpoint, makeMessage({ text: "/stop" }), "direct_message"),
    ).toEqual({
      controlCommand: "stop",
      bypassesControlChronology: true,
      isNativeThread: false,
    });
    expect(
      discordInboundControls(endpoint, makeMessage({ text: "stop" }), "native_thread"),
    ).toEqual({
      controlCommand: "stop",
      bypassesControlChronology: true,
      isNativeThread: true,
    });
    expect(
      discordInboundControls(
        endpoint,
        makeMessage({ text: "<@!123456789012345678> /stop" }),
        "native_thread",
      ),
    ).toEqual({
      controlCommand: "stop",
      bypassesControlChronology: true,
      isNativeThread: true,
    });
    expect(
      discordInboundControls(
        endpoint,
        makeMessage({ text: "<@123456789012345678> status" }),
        "native_thread",
      ),
    ).toEqual({
      controlCommand: "status",
      bypassesControlChronology: true,
      isNativeThread: true,
    });
    expect(
      discordInboundControls(
        endpoint,
        makeMessage({ text: "<@123456789012345678> /new" }),
        "native_thread",
      ),
    ).toEqual({
      controlCommand: "new",
      bypassesControlChronology: true,
      isNativeThread: true,
    });
    // Attachments suppress control command parsing
    expect(
      discordInboundControls(
        endpoint,
        makeMessage({ text: "/stop", attachments: [{ name: "log.txt" }] }),
        "direct_message",
      ),
    ).toEqual({
      controlCommand: null,
      bypassesControlChronology: false,
      isNativeThread: false,
    });
    // Mentioning a different user does not trigger a bot control command
    expect(
      discordInboundControls(
        endpoint,
        makeMessage({ text: "<@999999999999999999> stop" }),
        "native_thread",
      ),
    ).toEqual({
      controlCommand: null,
      bypassesControlChronology: false,
      isNativeThread: true,
    });
  });

  it("formats native thread guidance copy for /new and /close", () => {
    expect(discordNativeThreadControlResponse("new", "PAP-1: Task", true, true)).toContain(
      "Open a new Discord thread by mentioning this agent in a new channel message",
    );
    expect(discordNativeThreadControlResponse("close", "PAP-1: Task", true, true)).toContain(
      "closed",
    );
    expect(discordNativeThreadControlResponse("close", "No task", false, false)).toContain(
      "No task is active",
    );
  });
});

describe("stripDiscordTitleMentions", () => {
  it.each([
    ["<@123456789012345678> Check status", " Check status"],
    ["<@!123456789012345678> Check status", " Check status"],
    ["<@&123456789012345678> Check status", " Check status"],
    ["<@&1> <@!2> <@3> Check status", "   Check status"],
    ["<@&123456789012345678>", ""],
  ])("removes mention tokens from %j", (input, expected) => {
    expect(stripDiscordTitleMentions(input)).toBe(expected);
  });

  it("keeps text that only looks like a mention", () => {
    expect(stripDiscordTitleMentions("email a@b.c <@> <#123> <@&> <@U012ABCDEF>")).toBe("email a@b.c <@> <#123> <@&> <@U012ABCDEF>");
  });
});
