import { SlackAdapter, type SlackEvent } from "@chat-adapter/slack";
import { ConsoleLogger, type ChatInstance } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaperclipSlackAdapter } from "./adapter.js";
import { slackMessageMeetsMentionRequirement } from "./messages.js";
import {
  extractSlackForwardedMessages,
  formatSlackForwardedMessage,
} from "../../connectors/slack-forwarded-messages.js";

afterEach(() => vi.useRealTimers());

describe("Slack inbound link latency", () => {
  it("accepts URL text and files without the SDK's two-second unfurl wait", async () => {
    vi.useFakeTimers();
    const state = { get: vi.fn(async () => null) };
    const chat = { getState: () => state } as unknown as ChatInstance;
    class Baseline extends SlackAdapter {
      parse(event: SlackEvent) { this.chat = chat; return this.parseSlackMessage(event, "slack:C123:1740000001.1"); }
    }
    class Candidate extends PaperclipSlackAdapter {
      parse(event: SlackEvent) { this.chat = chat; return this.parseSlackMessage(event, "slack:C123:1740000001.1"); }
    }
    const event = { type: "app_mention", channel: "C123", ts: "1740000001.1", username: "Test sender",
      text: "Review <https://example.com/review|this link>",
      files: [{ id: "F123", name: "notes.txt", mimetype: "text/plain", url_private: "https://files.slack.com/notes.txt" }],
    } as SlackEvent;
    const config = { botToken: "xoxb-synthetic", signingSecret: "synthetic", userName: "test-bot", logger: new ConsoleLogger("silent") };
    const received = await new Candidate(config).parse(event);
    expect(received.text).toBe("Review this link");
    expect(received.links).toMatchObject([{ url: "https://example.com/review" }]);
    expect(received.attachments).toMatchObject([{ name: "notes.txt", fetchData: expect.any(Function) }]);
    expect(state.get).not.toHaveBeenCalled();

    let baselineComplete = false;
    const baseline = new Baseline(config).parse(event).then((message) => { baselineComplete = true; return message; });
    await vi.advanceTimersByTimeAsync(1_950);
    expect(baselineComplete).toBe(false);
    expect(state.get).toHaveBeenCalledWith("slack:unfurls:1740000001.1");
    await vi.runAllTimersAsync();
    const original = await baseline;
    expect(received.text).toBe(original.text);
    expect(received.formatted).toEqual(original.formatted);
    expect(received.links).toEqual(original.links);
  });
});

describe("Slack forwarded message parsing", () => {
  const config = {
    botToken: "xoxb-synthetic",
    signingSecret: "synthetic",
    userName: "maya",
    logger: new ConsoleLogger("silent"),
  };

  function makeAdapter(slackClientMocks?: {
    filesInfo?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    conversationsInfo?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    conversationsMembers?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    usersInfo?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  }) {
    const state = {
      get: vi.fn(async () => null),
      getList: vi.fn(async () => []),
      appendToList: vi.fn(async () => undefined),
    };
    const chat = { getState: () => state } as unknown as ChatInstance;
    class Candidate extends PaperclipSlackAdapter {
      constructor() {
        super(config);
        const client = this._client as unknown as {
          files: { info: ReturnType<typeof vi.fn> };
          conversations: { info: ReturnType<typeof vi.fn>; members: ReturnType<typeof vi.fn> };
          users: { info: ReturnType<typeof vi.fn> };
        };
        client.files.info = vi.fn(
          slackClientMocks?.filesInfo ??
            (async (args: Record<string, unknown>) => ({
              ok: true,
              file: {
                id: args.file,
                name:
                  args.file === "F0REPORT5"
                    ? "backup-report.txt"
                    : args.file === "F0NESTED2"
                      ? "stacktrace.txt"
                      : "backup-log.txt",
                mimetype: "text/plain",
                size: args.file === "F0REPORT5" ? 1024 : args.file === "F0NESTED2" ? 512 : 42,
                url_private:
                  args.file === "F0REPORT5"
                    ? "https://files.slack.com/files-pri/T0TEST123-F0REPORT5/backup-report.txt"
                    : args.file === "F0ONLYFILE"
                      ? "https://files.slack.com/files-pri/T0TEST123-F0ONLYFILE/backup-log.txt"
                      : undefined,
                url_private_download:
                  args.file === "F0NESTED2"
                    ? "https://files.slack.com/files-pri/T0TEST123-F0NESTED2/download/stacktrace.txt"
                    : undefined,
                shares: {
                  public: {
                    C0BUGS123: [{ ts: "1796875712.324919" }],
                  },
                },
              },
            })),
        );
        client.conversations.info = vi.fn(
          slackClientMocks?.conversationsInfo ??
            (async (args: Record<string, unknown>) => ({
              ok: true,
              channel: {
                id: args.channel,
                is_member: true,
                is_private: String(args.channel).startsWith("G"),
              },
            })),
        );
        client.conversations.members = vi.fn(
          slackClientMocks?.conversationsMembers ??
            (async () => ({ ok: true, members: ["U0OPERATOR"], response_metadata: {} })),
        );
        client.users.info = vi.fn(
          slackClientMocks?.usersInfo ??
            (async (args: Record<string, unknown>) => ({
              ok: true,
              user: { id: args.user, team_id: "T0TEST123" },
            })),
        );
      }
      parse(event: SlackEvent, threadId = "slack:C0BUGS123:1796875712.324919") {
        this.chat = chat;
        return this.parseSlackMessage(event, threadId);
      }
      parseSync(event: SlackEvent, threadId = "slack:C0BUGS123:1796875712.324919") {
        this.chat = chat;
        return this.parseSlackMessageSync(event, threadId);
      }
    }
    return new Candidate();
  }

  it("preserves forwarded message context, source metadata, and attached files from Slack share attachments", async () => {
    const adapter = makeAdapter();
    const event = {
      type: "app_mention",
      channel: "C0BUGS123",
      team_id: "T0TEST123",
      ts: "1796875712.324919",
      username: "operator",
      text: "<@U0BOT123> take a look",
      attachments: [
        {
          is_share: true,
          is_msg_unfurl: true,
          is_reply_unfurl: true,
          author_id: "U0REPORTER1",
          author_name: "reporter",
          channel_id: "G0SUPPORT1",
          channel_name: "customer-support",
          ts: "1796875000.123456",
          from_url:
            "https://example.slack.com/archives/G0SUPPORT1/p1796875000123456?thread_ts=1796874000.000100&cid=G0SUPPORT1",
          text: "Hi, this is top priority for us right now.",
          files: [
            {
              id: "F0REPORT5",
              name: "backup-report.txt",
              mimetype: "text/plain",
              size: 1024,
              url_private:
                "https://files.slack.com/files-pri/T0TEST123-F0REPORT5/backup-report.txt",
            },
          ],
        },
      ],
    } as unknown as SlackEvent;

    const received = await adapter.parse(event);
    expect(received.text).toContain("take a look");
    expect(received.text).toContain("reporter");
    expect(received.text).toContain("customer-support");
    expect(received.text).toContain("G0SUPPORT1");
    expect(received.text).toContain("1796874000.000100");
    expect(received.text).toContain("1796875000.123456");
    expect(received.text).toContain("Hi, this is top priority for us right now.");
    expect(received.text).toContain("backup-report.txt");
    expect(received.attachments).toMatchObject([
      {
        type: "file",
        name: "backup-report.txt",
        mimeType: "text/plain",
        size: 1024,
        fetchMetadata: {
          url: "https://files.slack.com/files-pri/T0TEST123-F0REPORT5/backup-report.txt",
          teamId: "T0TEST123",
        },
        fetchData: expect.any(Function),
      },
    ]);
    expect(received.raw).toBe(event);

    const syncReceived = adapter.parseSync(event);
    expect(syncReceived.text).toContain("Hi, this is top priority for us right now.");
    expect(syncReceived.attachments).toEqual([]);
  });

  it("extracts Block Kit message_blocks text and nested files with url_private_download fallback and deduplicates top-level files", async () => {
    const adapter = makeAdapter();
    const sharedFile = {
      id: "F0DUP1",
      name: "shared.log",
      mimetype: "text/plain",
      size: 64,
      url_private: "https://files.slack.com/files-pri/T0TEST123-F0DUP1/shared.log",
    };
    const event = {
      type: "message",
      channel: "C0BUGS123",
      team_id: "T0TEST123",
      ts: "1796875713.000100",
      username: "operator",
      text: "",
      files: [sharedFile],
      attachments: [
        {
          is_share: true,
          author_name: "alice",
          from_url: "https://example.slack.com/archives/C0SOURCE1/p1796875001000200",
          message_blocks: [
            {
              team: "T0TEST123",
              channel: "C0SOURCE1",
              ts: "1796875001.000200",
              message: {
                blocks: [
                  {
                    type: "rich_text",
                    elements: [
                      {
                        type: "rich_text_section",
                        elements: [{ type: "text", text: "Backup job failed on shard 3" }],
                      },
                    ],
                  },
                ],
                files: [
                  sharedFile,
                  {
                    id: "F0NESTED2",
                    title: "stacktrace.txt",
                    mimetype: "text/plain",
                    size: 512,
                    url_private_download:
                      "https://files.slack.com/files-pri/T0TEST123-F0NESTED2/download/stacktrace.txt",
                  },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as SlackEvent;

    const received = await adapter.parse(event);
    expect(received.text).toContain("alice");
    expect(received.text).toContain("C0SOURCE1");
    expect(received.text).toContain("Backup job failed on shard 3");
    expect(received.text).toContain("stacktrace.txt");
    expect(received.attachments).toHaveLength(2);
    expect(received.attachments.map((a) => a.name)).toEqual(["shared.log", "stacktrace.txt"]);
    expect(received.attachments[1]?.fetchMetadata?.url).toBe(
      "https://files.slack.com/files-pri/T0TEST123-F0NESTED2/download/stacktrace.txt",
    );
  });

  it("does not treat ordinary external link unfurls as forwarded Slack messages", async () => {
    const adapter = makeAdapter();
    const event = {
      type: "message",
      channel: "C0BUGS123",
      ts: "1796875714.000100",
      username: "operator",
      text: "See <https://example.com/report|the report>",
      attachments: [
        {
          from_url: "https://example.com/report",
          title: "External preview title",
          text: "External unfurl description that should stay out of message text",
        },
      ],
    } as unknown as SlackEvent;

    const received = await adapter.parse(event);
    expect(received.text).toBe("See the report");
    expect(received.text).not.toContain("External unfurl description");
    expect(received.attachments).toEqual([]);
  });

  it("handles file-only forwarded messages and does not let quoted bot mentions satisfy requireAtMention", async () => {
    const adapter = makeAdapter();
    const fileOnlyEvent = {
      type: "message",
      channel: "C0BUGS123",
      team_id: "T0TEST123",
      ts: "1796875715.000100",
      username: "operator",
      text: "FYI team",
      attachments: [
        {
          is_share: true,
          author_name: "reporter",
          channel_id: "G0SUPPORT1",
          channel_name: "customer-support",
          ts: "1796875000.123456",
          text: "",
          files: [
            {
              id: "F0ONLYFILE",
              name: "backup-log.txt",
              mimetype: "text/plain",
              size: 42,
              url_private: "https://files.slack.com/files-pri/T0TEST123-F0ONLYFILE/backup-log.txt",
            },
          ],
        },
      ],
    } as unknown as SlackEvent;

    const fileOnly = await adapter.parse(fileOnlyEvent);
    expect(fileOnly.text).toContain("FYI team");
    expect(fileOnly.text).toContain("reporter");
    expect(fileOnly.text).toContain("backup-log.txt");
    expect(fileOnly.attachments).toMatchObject([
      { name: "backup-log.txt", mimeType: "text/plain", fetchData: expect.any(Function) },
    ]);

    const quotedMentionEvent = {
      type: "message",
      channel: "C0BUGS123",
      ts: "1796875716.000100",
      username: "operator",
      text: "FYI team",
      attachments: [
        {
          is_share: true,
          author_name: "reporter",
          text: "Hey <@U0BOT123> check this out",
        },
      ],
    } as unknown as SlackEvent;
    const quoted = await adapter.parse(quotedMentionEvent);
    expect(
      slackMessageMeetsMentionRequirement(
        { requireAtMention: true, botExternalId: "U0BOT123", botUsername: "maya" },
        { id: "slack:C0BUGS123:1796875716.000100", isDM: false },
        "mention",
        { id: quoted.id, isMention: true, raw: quoted.raw },
      ),
    ).toBe(false);

    const directMentionEvent = {
      ...quotedMentionEvent,
      text: "<@U0BOT123> take a look",
    } as unknown as SlackEvent;
    const direct = await adapter.parse(directMentionEvent);
    expect(
      slackMessageMeetsMentionRequirement(
        { requireAtMention: true, botExternalId: "U0BOT123", botUsername: "maya" },
        { id: "slack:C0BUGS123:1796875716.000100", isDM: false },
        "mention",
        { id: direct.id, isMention: true, raw: direct.raw },
      ),
    ).toBe(true);
  });

  it("marks truncated forwarded text, caps total forwarded text, handles out-of-range Block Kit dates, and does not spill >20 forwarded attachments", () => {
    const hugeText = "A".repeat(25_000);
    const extracted = extractSlackForwardedMessages({
      attachments: [
        {
          is_share: true,
          author_name: "reporter",
          text: hugeText,
        },
        {
          is_share: true,
          author_name: "reporter2",
          text: "B".repeat(25_000),
        },
        {
          is_share: true,
          author_name: "reporter3",
          text: "C".repeat(5_000),
        },
        {
          is_share: true,
          author_name: "date-sender",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "text", text: "Scheduled: " },
                    { type: "date", timestamp: 1e15 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(extracted.forwardedMessages).toHaveLength(4);
    expect(extracted.forwardedMessages[0]?.text).toHaveLength(20_000);
    expect(extracted.forwardedMessages[0]?.truncated).toBe(true);
    expect(formatSlackForwardedMessage(extracted.forwardedMessages[0]!)).toContain(
      "truncated",
    );
    const totalLength = extracted.forwardedMessages.reduce(
      (sum, item) => sum + item.text.length,
      0,
    );
    expect(totalLength).toBeLessThanOrEqual(40_000);
    expect(extracted.forwardedMessages[2]?.truncated).toBe(true);
    expect(extracted.forwardedMessages[3]?.text).toBe("");

    const twentyFive = extractSlackForwardedMessages({
      attachments: Array.from({ length: 25 }, (_, i) => ({
        is_share: true,
        text: `msg-${i}`,
      })),
    });
    expect(twentyFive.forwardedMessages).toHaveLength(20);
    expect(twentyFive.nonForwardedRawAttachments).toEqual([]);
  });

  it("rejects non-Slack forwarded file URLs and private-channel forwarded files the sender cannot access", async () => {
    const adapter = makeAdapter({
      filesInfo: async (args) => {
        if (args.file === "F0SECRET") {
          return {
            ok: true,
            file: {
              id: "F0SECRET",
              name: "secret.txt",
              mimetype: "text/plain",
              size: 16,
              url_private: "https://files.slack.com/files-pri/T0TEST123-F0SECRET/secret.txt",
              shares: { private: { G0PRIVATE: [{ ts: "1796875000.123456" }] } },
            },
          };
        }
        if (args.file === "F0EVIL") {
          return {
            ok: true,
            file: {
              id: "F0EVIL",
              name: "evil.txt",
              mimetype: "text/plain",
              size: 16,
              url_private: "https://attacker.example.com/evil.txt",
              shares: { public: { C0BUGS123: [{ ts: "1796875712.324919" }] } },
            },
          };
        }
        return { ok: false, error: "file_not_found" };
      },
      conversationsMembers: async () => ({
        ok: true,
        members: ["U0OTHER"],
        response_metadata: {},
      }),
    });

    const event = {
      type: "app_mention",
      channel: "C0BUGS123",
      team_id: "T0TEST123",
      user: "U0ATTACKER",
      username: "attacker",
      ts: "1796875720.000100",
      text: "<@U0BOT123> read these",
      attachments: [
        {
          is_share: true,
          author_name: "someone",
          text: "Forwarded files",
          files: [
            {
              id: "F0SECRET",
              name: "secret.txt",
              mimetype: "text/plain",
              url_private: "https://files.slack.com/files-pri/T0TEST123-F0SECRET/secret.txt",
            },
            {
              id: "F0EVIL",
              name: "evil.txt",
              mimetype: "text/plain",
              url_private: "https://attacker.example.com/evil.txt",
            },
            {
              name: "no-id.txt",
              mimetype: "text/plain",
              url_private: "https://files.slack.com/files-pri/T0TEST123-F0NOID/no-id.txt",
            },
          ],
        },
      ],
    } as unknown as SlackEvent;

    const received = await adapter.parse(event);
    expect(received.attachments).toEqual([]);

    // In a DM where the sender IS a member of G0PRIVATE, the verified file is ingested.
    const dmAdapter = makeAdapter({
      filesInfo: async () => ({
        ok: true,
        file: {
          id: "F0SECRET",
          name: "secret.txt",
          mimetype: "text/plain",
          size: 16,
          url_private: "https://files.slack.com/files-pri/T0TEST123-F0SECRET/secret.txt",
          shares: { private: { G0PRIVATE: [{ ts: "1796875000.123456" }] } },
        },
      }),
      conversationsMembers: async () => ({
        ok: true,
        members: ["U0MEMBER"],
        response_metadata: {},
      }),
    });
    const dmEvent = {
      ...event,
      type: "message",
      channel: "D0DM123",
      channel_type: "im",
      user: "U0MEMBER",
      text: "check this",
    } as unknown as SlackEvent;
    const dmReceived = await dmAdapter.parse(dmEvent, "slack:D0DM123:1796875720.000100");
    expect(dmReceived.attachments).toMatchObject([
      {
        name: "secret.txt",
        fetchMetadata: {
          url: "https://files.slack.com/files-pri/T0TEST123-F0SECRET/secret.txt",
        },
      },
    ]);
  });
});
