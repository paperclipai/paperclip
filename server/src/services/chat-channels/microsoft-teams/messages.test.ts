import { describe, expect, it } from "vitest";
import {
  stripTeamsTitleMentions,
  teamsBotMentionNames,
  teamsInboundControls,
  teamsMessageIsSlashCommand,
  teamsMessageMeetsMentionRequirement,
  teamsMessageMentionedBot,
} from "./messages.js";

function encodeTeamsThread(conversationId: string, isDM = false) {
  return {
    id: `teams:${Buffer.from(conversationId).toString("base64url")}:${Buffer.from("https://smba.trafficmanager.net/amer/").toString("base64url")}`,
    isDM,
  };
}

describe("Microsoft Teams inbound controls and mention rules", () => {
  const endpoint = {
    botExternalId: "11111111-2222-3333-4444-555555555555",
    botUsername: "Maya in Teams",
    requireAtMention: true,
  };

  it("parses bare, slash, and <at>Bot</at> control commands across DM, group chat, and channel threads", () => {
    for (const [rawText, parsedText, expected] of [
      ["/new", "/new", "new"],
      ["new", "new", "new"],
      ["<at>Maya in Teams</at> /new", "@Maya in Teams /new", "new"],
      ["<at>Maya in Teams</at> new", "@Maya in Teams new", "new"],
      ["/close", "/close", "close"],
      ["close", "close", "close"],
      ["<at>Maya in Teams</at> /close", "@Maya in Teams /close", "close"],
      ["/status", "/status", "status"],
      ["status", "status", "status"],
      ["<at>Maya in Teams</at> /status", "@Maya in Teams /status", "status"],
      ["/stop", "/stop", "stop"],
      ["stop", "stop", "stop"],
      ["<at>Maya in Teams</at> stop", "@Maya in Teams stop", "stop"],
    ] as const) {
      const hasMention = rawText.startsWith("<at>");
      const message = {
        text: parsedText,
        isMention: hasMention,
        raw: {
          text: rawText,
          entities: hasMention
            ? [
                {
                  type: "mention",
                  text: "<at>Maya in Teams</at>",
                  mentioned: {
                    id: `28:${endpoint.botExternalId}`,
                    name: "Maya in Teams",
                  },
                },
              ]
            : [],
        },
      };
      expect(
        teamsInboundControls(endpoint, message, "direct_message").controlCommand,
      ).toBe(expected);
      expect(
        teamsInboundControls(endpoint, message, "linear_group").controlCommand,
      ).toBe(expected);
      expect(
        teamsInboundControls(endpoint, message, "native_thread").controlCommand,
      ).toBe(expected);
    }

    // Teammate mention (<at>Alice</at> status) or /connect must never match control commands
    expect(
      teamsInboundControls(
        endpoint,
        {
          text: "@Alice status",
          isMention: false,
          raw: {
            text: "<at>Alice</at> status",
            entities: [
              {
                type: "mention",
                text: "<at>Alice</at>",
                mentioned: { id: "29:alice-user", name: "Alice" },
              },
            ],
          },
        },
        "linear_group",
      ).controlCommand,
    ).toBeNull();
    expect(
      teamsInboundControls(
        endpoint,
        {
          text: "@Maya in Teams /connect",
          isMention: true,
          raw: {
            text: "<at>Maya in Teams</at> /connect",
            entities: [
              {
                type: "mention",
                text: "<at>Maya in Teams</at>",
                mentioned: {
                  id: `28:${endpoint.botExternalId}`,
                  name: "Maya in Teams",
                },
              },
            ],
          },
        },
        "direct_message",
      ).controlCommand,
    ).toBeNull();
    expect(
      teamsMessageIsSlashCommand(endpoint, {
        text: "@Maya in Teams /connect",
        isMention: true,
        raw: {
          text: "<at>Maya in Teams</at> /connect",
          entities: [
            {
              type: "mention",
              text: "<at>Maya in Teams</at>",
              mentioned: {
                id: `28:${endpoint.botExternalId}`,
                name: "Maya in Teams",
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(
      teamsMessageIsSlashCommand(endpoint, {
        text: "@Maya in Teams check /etc/hosts",
        isMention: true,
      }),
    ).toBe(false);
    expect(
      teamsInboundControls(
        endpoint,
        { text: "@Maya in Teams please don't /stop", isMention: true },
        "linear_group",
      ).controlCommand,
    ).toBeNull();
    expect(
      teamsInboundControls(
        endpoint,
        { text: "@Maya in Teams check /close", isMention: true },
        "direct_message",
      ).controlCommand,
    ).toBeNull();
  });

  it("enforces requireAtMention on group chats and channel roots while allowing 1:1 DMs and channel thread follow-up replies", () => {
    const dmThread = encodeTeamsThread("a:1on1-personal", true);
    const groupThread = encodeTeamsThread("19:team-group@thread.v2", false);
    const channelThread = encodeTeamsThread(
      "19:general@thread.tacv2;messageid=1740000000001",
      false,
    );

    // 1:1 DM allows unmentioned messages
    expect(
      teamsMessageMeetsMentionRequirement(
        endpoint,
        dmThread,
        "direct_message",
        { id: "dm-1", isMention: false, text: "hello from DM" },
      ),
    ).toBe(true);

    // Group chat filters unmentioned messages when requireAtMention is true
    expect(
      teamsMessageMeetsMentionRequirement(
        endpoint,
        groupThread,
        "subscribed_message",
        { id: "grp-1", isMention: false, text: "hey bob can you check prod?" },
      ),
    ).toBe(false);

    // Group chat allows bot @mention
    expect(
      teamsMessageMeetsMentionRequirement(endpoint, groupThread, "mention", {
        id: "grp-2",
        isMention: true,
        text: "@Maya in Teams check prod",
      }),
    ).toBe(true);

    // Channel root post requires @mention, while follow-up reply (;messageid=root, id !== root) is allowed without @mention
    expect(
      teamsMessageMeetsMentionRequirement(
        endpoint,
        channelThread,
        "unaddressed_message",
        {
          id: "1740000000001",
          isMention: false,
          text: "unmentioned channel root",
        },
      ),
    ).toBe(false);
    expect(
      teamsMessageMeetsMentionRequirement(
        endpoint,
        channelThread,
        "subscribed_message",
        {
          id: "1740000000002",
          isMention: false,
          text: "follow-up in active thread without mention",
        },
      ),
    ).toBe(true);

    // Teammate-only mention in group chat does not count as mentioning the bot
    expect(
      teamsMessageMentionedBot(endpoint, "subscribed_message", {
        isMention: false,
        text: "@Bob looks good",
        raw: {
          text: "<at>Bob</at> looks good",
          entities: [
            {
              type: "mention",
              text: "<at>Bob</at>",
              mentioned: { id: "29:bob", name: "Bob" },
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("strips multi-word bot mentions when deriving issue titles without stripping ordinary prose", () => {
    const multiWordEndpoint = {
      botExternalId: "a42feaba-9895-4e69-b528-c9208456e193",
      botDisplayName: "Paperclip Staging QA",
      botUsername: "Paperclip Staging QA",
    };

    expect(
      stripTeamsTitleMentions(multiWordEndpoint, {
        text: "@Paperclip Staging QA Hello from channel!",
        isMention: true,
        raw: {
          text: "<at>Paperclip Staging QA</at> Hello from channel!",
          entities: [
            {
              type: "mention",
              text: "<at>Paperclip Staging QA</at>",
              mentioned: {
                id: `28:${multiWordEndpoint.botExternalId}`,
                name: "Paperclip Staging QA",
              },
            },
          ],
        },
      }),
    ).toBe("Hello from channel!");

    expect(
      stripTeamsTitleMentions(multiWordEndpoint, {
        text: "@Paperclip Staging QA: investigate latency spike",
        isMention: true,
      }),
    ).toBe("investigate latency spike");

    expect(
      stripTeamsTitleMentions(multiWordEndpoint, {
        text: "<at>Paperclip Staging QA</at> Ship the release",
        isMention: true,
      }),
    ).toBe("Ship the release");

    expect(
      stripTeamsTitleMentions(multiWordEndpoint, {
        text: "@Paperclip Staging QA",
        isMention: true,
      }),
    ).toBe("");

    // Ordinary prose containing the bot's display name without @ or <at> must stay intact
    expect(
      stripTeamsTitleMentions(multiWordEndpoint, {
        text: "Update Paperclip Staging QA docs",
        isMention: false,
      }),
    ).toBe("Update Paperclip Staging QA docs");

    // Recovered Teams deliveries lose raw.entities and may use normal endpoint defaults
    // where botUsername is null and botDisplayName is the assigned agent name ("Paperclip")
    // rather than the Teams bot display name ("Paperclip Staging QA").
    const defaultEndpoint = {
      botExternalId: "a42feaba-9895-4e69-b528-c9208456e193",
      botDisplayName: "Paperclip",
      botUsername: null,
    };
    const extractedNames = teamsBotMentionNames(defaultEndpoint, {
      isMention: true,
      raw: {
        text: "<at>Paperclip Staging QA</at> Hello from channel!",
        entities: [
          {
            type: "mention",
            text: "<at>Paperclip Staging QA</at>",
            mentioned: {
              id: `28:${defaultEndpoint.botExternalId}`,
              name: "Paperclip Staging QA",
            },
          },
        ],
      },
    });
    expect(extractedNames).toEqual(["Paperclip Staging QA"]);
    expect(
      stripTeamsTitleMentions(defaultEndpoint, {
        text: "@Paperclip Staging QA Hello from channel!",
        isMention: true,
        raw: { paperclipBotMentionNames: extractedNames },
      }),
    ).toBe("Hello from channel!");
  });
});
