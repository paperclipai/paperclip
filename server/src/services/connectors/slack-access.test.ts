import { describe, expect, it, vi } from "vitest";
import {
  authorizeSlackChannel,
  authorizeSlackWrite,
  listAuthorizedSlackChannels,
  recordSlackReadBoundary,
  slackPublicationAllowed,
} from "./slack-access.js";
import {
  authorizeSlackDocument,
  isSlackTransientLookupError,
  prepareSlackForwardedAttachment,
  verifySlackForwardedFileAccess,
} from "./slack-document.js";
import { slackClient } from "./slack-client.js";
import type { SlackTaskAuthority } from "./slack-authority.js";
import type { Db } from "@paperclipai/db";
import { SLACK_TOOLS } from "@paperclipai/shared";
import { tooManyRequests, unprocessable } from "../../errors.js";
const authority = {
  endpoint: {
    id: "endpoint",
    companyId: "company",
    providerAccountId: "T1",
    botExternalId: "UBOT",
    allowDirectMessages: true,
  },
  conversation: {
    id: "conversation",
    issueId: "task",
    externalConversationId: "C1",
    isDirectMessage: false,
  },
  slackUserId: "U1",
  principalId: "principal",
  userId: "user",
} as SlackTaskAuthority;
function apiFor(
  channel: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return vi.fn(
    async (
      method: string,
      _args?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      method === "users.info"
        ? { user: { id: "U1", team_id: "T1", ...extra } }
        : method === "conversations.info"
          ? { channel: { id: "C1", is_member: true, ...channel } }
          : { members: ["U1"], response_metadata: {} },
  );
}
const fakeDb = (rows: unknown[]) =>
  ({
    select: () => ({ from: () => ({ where: async () => rows }) }),
  }) as unknown as Db;
describe("Slack access and publication boundaries", () => {
  it("treats missing channels as access denials without hiding provider failures", async () => {
    for (const code of ["slack_channel_not_found", "slack_not_in_channel"]) {
      const api = apiFor({});
      api.mockRejectedValue(unprocessable("Slack rejected the lookup", { code }));
      await expect(authorizeSlackChannel(authority, api, "C1")).rejects.toMatchObject({ status: 403 });
    }
    for (const error of [tooManyRequests("Rate limited"), unprocessable("Missing scope", { code: "slack_missing_scope" })]) {
      const api = apiFor({});
      api.mockRejectedValue(error);
      await expect(authorizeSlackChannel(authority, api, "C1")).rejects.toBe(error);
    }
  });
  it("reads a public shared channel without checking the enabled response destination", async () => {
    expect((await authorizeSlackChannel(authority, apiFor({}), "C1")).id).toBe(
      "C1",
    );
    await expect(
      authorizeSlackWrite(fakeDb([]), authority, apiFor({}), "C1"),
    ).rejects.toThrow("Responses are disabled");
  });
  it("rejects missing bot membership, removed users and other people's DMs", async () => {
    await expect(
      authorizeSlackChannel(authority, apiFor({ is_member: false }), "C1"),
    ).rejects.toThrow("Invite this bot");
    await expect(
      authorizeSlackChannel(authority, apiFor({}, { deleted: true }), "C1"),
    ).rejects.toThrow("active workspace member");
    await expect(
      authorizeSlackChannel(
        authority,
        apiFor({ is_im: true, user: "UOTHER" }),
        "C1",
      ),
    ).rejects.toThrow("Other people's bot DMs");
  });
  it("paginates private membership and does not accept incomplete verification", async () => {
    const api = apiFor({ is_private: true });
    api.mockImplementation(async (method, args) => {
      if (method === "conversations.info")
        return { channel: { id: "C1", is_private: true, is_member: true } };
      if (method === "users.info") return { user: { id: "U1", team_id: "T1" } };
      return args?.cursor
        ? { members: ["U1"] }
        : { members: ["UOTHER"], response_metadata: { next_cursor: "next" } };
    });
    await expect(
      authorizeSlackChannel(authority, api, "C1"),
    ).resolves.toMatchObject({ id: "C1" });
    expect(api).toHaveBeenCalledWith(
      "conversations.members",
      expect.objectContaining({ cursor: "next" }),
    );
    api.mockImplementation(async (method) =>
      method === "conversations.info"
        ? { channel: { id: "C1", is_member: true, is_private: true } }
        : method === "users.info"
          ? { user: { id: "U1", team_id: "T1" } }
          : { members: ["UOTHER"] },
    );
    await expect(authorizeSlackChannel(authority, api, "C1")).rejects.toThrow(
      "must belong",
    );
  });
  it("rejects cross-private research in a public origin before recording or returning source data", async () => {
    await expect(
      recordSlackReadBoundary(fakeDb([]), authority, {
        id: "G2",
        is_private: true,
      }),
    ).rejects.toThrow("in a DM");
  });
  it("private-source restrictions cover automatic messages and uploads alike", async () => {
    const db = fakeDb([
      {
        payload: { channelId: "G2", requesterId: "U1", allowedDmChannel: "D1" },
      },
    ]);
    expect(
      await slackPublicationAllowed(
        db,
        "company",
        "endpoint",
        "task",
        "C1",
        null,
      ),
    ).toBe(false);
    expect(
      await slackPublicationAllowed(
        db,
        "company",
        "endpoint",
        "task",
        "G2",
        null,
      ),
    ).toBe(true);
    expect(
      await slackPublicationAllowed(
        db,
        "company",
        "endpoint",
        "task",
        "D1",
        null,
      ),
    ).toBe(true);
    expect(
      await slackPublicationAllowed(
        db,
        "company",
        "endpoint",
        "task",
        "D2",
        "UOTHER",
      ),
    ).toBe(false);
  });
});
describe("Slack contracts and transport", () => {
  it("does not accept injected identity, token or arbitrary API methods", async () => {
    const history = SLACK_TOOLS.find((t) => t.name === "slack_history")!;
    expect(
      history.schema.safeParse({
        channel: "C123",
        token: "secret",
        userId: "other",
      }).success,
    ).toBe(false);
    const fetcher = vi.fn();
    await expect(
      slackClient("bot-secret", fetcher)("admin.users.remove"),
    ).rejects.toThrow("Unsupported");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("encodes Slack arguments like the official SDK, with nested values as JSON fields", async () => {
    const fetcher = vi.fn().mockImplementation(async () => Response.json({ ok: true }));
    await slackClient("bot-secret", fetcher)("conversations.list", {
      types: "public_channel,private_channel,mpim,im", limit: 50, exclude_archived: true, cursor: undefined,
    });
    expect(fetcher.mock.calls[0][1].headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(fetcher.mock.calls[0][1].body))).toEqual({
      types: "public_channel,private_channel,mpim,im", limit: "50", exclude_archived: "true",
    });
    await slackClient("bot-secret", fetcher)("files.completeUploadExternal", { files: [{ id: "F123", title: "Test & review" }] });
    expect(JSON.parse(new URLSearchParams(fetcher.mock.calls[1][1].body).get("files")!)).toEqual([{ id: "F123", title: "Test & review" }]);
  });
  it("reports missing scopes without exposing raw provider errors or credentials", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error: "missing_scope",
          needed: "pins:read",
          secret: "bot-secret",
        }),
      ),
    );
    await expect(
      slackClient("bot-secret", fetcher)("pins.list", { channel: "C1" }),
    ).rejects.toThrow("Reinstall the app with pins:read");
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      redirect: "error",
      headers: { authorization: "Bearer bot-secret" },
    });
  });
  it("honors rate-limit delay and does not retry a mutation automatically", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response("", { status: 429, headers: { "retry-after": "42" } }),
      );
    await expect(
      slackClient("secret", fetcher)("chat.postMessage", {
        channel: "C1",
        text: "hello",
      }),
    ).rejects.toMatchObject({
      status: 429,
      details: { retryAfterSeconds: 42 },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("authorizes reading files linked from forwarded message attachments while rejecting unlinked files and keeping write authorization strict", async () => {
    const forwardedMessage = {
      ts: "1796875712.324919",
      user: "U1",
      text: "<@UBOT> take a look",
      attachments: [
        {
          is_share: true,
          is_msg_unfurl: true,
          author_name: "reporter",
          channel_id: "G0SUPPORT1",
          channel_name: "customer-support",
          ts: "1796875000.123456",
          text: "Hi, this is top priority for us right now.",
          files: [
            {
              id: "F0REPORT5",
              name: "backup-report.txt",
              mimetype: "text/plain",
              size: 1024,
            },
          ],
        },
      ],
    };
    const api = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "conversations.history") return { messages: [forwardedMessage] };
      if (method === "users.info") return { user: { id: "U1", team_id: "T1" } };
      if (method === "conversations.info") {
        return {
          channel: {
            id: args?.channel,
            is_member: true,
            is_private: args?.channel === "G0SUPPORT1" || args?.channel === "G0PRIVDENY",
          },
        };
      }
      if (method === "conversations.members") {
        return {
          members: args?.channel === "G0SUPPORT1" ? ["U1"] : ["UOTHER"],
        };
      }
      if (method === "files.info") {
        if (args?.file === "F0REPORT5") {
          return {
            file: {
              id: "F0REPORT5",
              name: "backup-report.txt",
              mimetype: "text/plain",
              size: 1024,
              shares: { public: { C0PUBLICSRC: [{ ts: "1796875000.123456" }] } },
            },
          };
        }
        return {
          file: {
            id: args?.file,
            name: "secret.txt",
            mimetype: "text/plain",
            size: 512,
            shares: { private: { G0PRIVDENY: [{ ts: "1796875000.123456" }] } },
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const file = await authorizeSlackDocument(
      fakeDb([]),
      authority,
      api,
      { channel: "C1", ts: "1796875712.324919", file: "F0REPORT5" },
      false,
    );
    expect(file.id).toBe("F0REPORT5");

    await expect(
      authorizeSlackDocument(
        fakeDb([]),
        authority,
        api,
        { channel: "C1", ts: "1796875712.324919", file: "F0UNLINKED" },
        false,
      ),
    ).rejects.toThrow("Document must be linked from the authorized message");

    await expect(
      authorizeSlackDocument(
        fakeDb([]),
        authority,
        api,
        { channel: "C1", ts: "1796875712.324919", file: "F0REPORT5" },
        true,
      ),
    ).rejects.toThrow("Document must be linked from the authorized message");

    // A forwarded file shared only in a private channel the linked user does not belong to must be rejected.
    const privateForwardedMessage = {
      ...forwardedMessage,
      attachments: [
        {
          ...forwardedMessage.attachments[0],
          files: [{ id: "F0SECRET_DENIED", name: "secret.txt", mimetype: "text/plain" }],
        },
      ],
    };
    api.mockImplementationOnce(async () => ({ messages: [privateForwardedMessage] }));
    await expect(
      authorizeSlackDocument(
        fakeDb([]),
        authority,
        api,
        { channel: "C1", ts: "1796875712.324919", file: "F0SECRET_DENIED" },
        false,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // A forwarded file shared only in a private channel the user DOES belong to must enforce the cross-channel DM boundary.
    const privateMemberMessage = {
      ...forwardedMessage,
      attachments: [
        {
          ...forwardedMessage.attachments[0],
          files: [{ id: "F0PRIVATE_MEMBER", name: "private.txt", mimetype: "text/plain" }],
        },
      ],
    };
    const memberApi = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "conversations.history") return { messages: [privateMemberMessage] };
      if (method === "users.info") return { user: { id: "U1", team_id: "T1" } };
      if (method === "conversations.info") {
        return { channel: { id: args?.channel, is_member: true, is_private: true } };
      }
      if (method === "conversations.members") return { members: ["U1"] };
      if (method === "files.info") {
        return {
          file: {
            id: "F0PRIVATE_MEMBER",
            name: "private.txt",
            mimetype: "text/plain",
            size: 128,
            shares: { private: { G0SUPPORT1: [{ ts: "1796875000.123456" }] } },
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    // Public origin channel C1 -> rejected by cross-channel private boundary
    await expect(
      authorizeSlackDocument(
        fakeDb([]),
        authority,
        memberApi,
        { channel: "C1", ts: "1796875712.324919", file: "F0PRIVATE_MEMBER" },
        false,
      ),
    ).rejects.toThrow("in a DM");

    // DM origin -> allowed and records slack_private_source boundary
    const insertedBoundaries: unknown[] = [];
    const dmDb = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({
        values: (value: unknown) => {
          insertedBoundaries.push(value);
          return { onConflictDoNothing: async () => [] };
        },
      }),
    } as unknown as Db;
    const dmAuthority = {
      ...authority,
      conversation: {
        ...authority.conversation!,
        externalConversationId: "slack:D0DM1",
        isDirectMessage: true,
      },
    } as SlackTaskAuthority;
    const allowedPrivate = await authorizeSlackDocument(
      dmDb,
      dmAuthority,
      memberApi,
      { channel: "D0DM1", ts: "1796875712.324919", file: "F0PRIVATE_MEMBER" },
      false,
    );
    expect(allowedPrivate.id).toBe("F0PRIVATE_MEMBER");
    expect(insertedBoundaries).toMatchObject([
      {
        kind: "slack_private_source",
        payload: { channelId: "G0SUPPORT1", requesterId: "U1", allowedDmChannel: "D0DM1" },
      },
    ]);
  });

  it("verifies forwarded files with destination short-circuit, closed denials, and retryable transient errors", async () => {
    const destApi = vi.fn(async (method: string): Promise<Record<string, unknown>> => {
      if (method === "files.info") {
        return {
          file: {
            id: "F0DEST",
            name: "dest.txt",
            mimetype: "text/plain",
            shares: { public: { C1: [{ ts: "1796875712.324919" }] } },
          },
        };
      }
      throw new Error(`Unexpected extra lookup: ${method}`);
    });
    const destFile = await verifySlackForwardedFileAccess(
      fakeDb([]),
      authority,
      destApi,
      { fileId: "F0DEST", destinationChannel: "C1" },
    );
    expect(destFile.id).toBe("F0DEST");
    expect(destApi).toHaveBeenCalledTimes(1);

    const deniedApi = vi.fn(async (): Promise<Record<string, unknown>> => {
      throw unprocessable("Slack could not perform this operation: not_visible", {
        code: "slack_not_visible",
      });
    });
    await expect(
      verifySlackForwardedFileAccess(fakeDb([]), authority, deniedApi, {
        fileId: "F0HIDDEN",
        destinationChannel: "C1",
      }),
    ).rejects.toMatchObject({ status: 403 });

    const outageError = unprocessable("Slack request failed", {
      code: "slack_http_error",
      status: 503,
    });
    const rateLimitError = tooManyRequests("Slack rate limit reached", {
      code: "slack_rate_limited",
    });
    const outageApi = vi.fn(async (): Promise<Record<string, unknown>> => {
      throw outageError;
    });
    await expect(
      verifySlackForwardedFileAccess(fakeDb([]), authority, outageApi, {
        fileId: "F0OUTAGE",
        destinationChannel: "C1",
      }),
    ).rejects.toBe(outageError);
    expect(isSlackTransientLookupError(outageError)).toBe(true);
    expect(isSlackTransientLookupError(rateLimitError)).toBe(true);
    expect(
      isSlackTransientLookupError(
        unprocessable("Slack could not perform this operation: not_visible", {
          code: "slack_not_visible",
        }),
      ),
    ).toBe(false);
  });

  it("rejects HTML login pages and mismatched text responses during forwarded file download and defers boundary writes until retention", async () => {
    const insertedBoundaries: unknown[] = [];
    const dmDb = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({
        values: (value: unknown) => {
          insertedBoundaries.push(value);
          return { onConflictDoNothing: async () => [] };
        },
      }),
    } as unknown as Db;
    const dmAuthority = {
      ...authority,
      conversation: {
        ...authority.conversation!,
        externalConversationId: "slack:D0DM1",
        isDirectMessage: true,
      },
    } as SlackTaskAuthority;
    const api = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "files.info") {
        const fileId = String(args?.file);
        const mime =
          fileId === "F0IMG"
            ? "image/png"
            : fileId === "F0VALIDHTML"
              ? "text/html"
              : fileId === "F0NOMIME"
                ? undefined
                : "text/plain";
        const name =
          fileId === "F0IMG"
            ? "chart.png"
            : fileId === "F0VALIDHTML"
              ? "report.html"
              : "notes.txt";
        return {
          file: {
            id: fileId,
            name,
            ...(mime ? { mimetype: mime } : {}),
            size: 64,
            url_private_download: `https://files.slack.com/files-pri/T1-${fileId}/download/file`,
            shares: { private: { G0SUPPORT1: [{ ts: "1796875000.123456" }] } },
          },
        };
      }
      if (method === "conversations.info") {
        return { channel: { id: args?.channel, is_member: true, is_private: true } };
      }
      if (method === "users.info") {
        return { user: { id: "U1", team_id: "T1" } };
      }
      if (method === "conversations.members") {
        return { members: ["U1"] };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const htmlFetch = vi.fn(
      async () =>
        new Response("<html><body>Sign in to Slack</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ) as unknown as typeof fetch;

    const preparedHtml = await prepareSlackForwardedAttachment({
      db: dmDb,
      attachment: {
        type: "file",
        name: "notes.txt",
        mimeType: "text/plain",
        fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0HTML" },
      },
      resolveContext: async () => ({
        authority: dmAuthority,
        api,
        botToken: "xoxb-test",
        destinationChannel: "D0DM1",
      }),
      fetchImpl: htmlFetch,
    });
    // Boundary must not be recorded before the attachment is retained.
    expect(insertedBoundaries).toEqual([]);
    await expect(preparedHtml.attachment.fetchData!()).rejects.toMatchObject({
      status: 403,
    });
    expect(insertedBoundaries).toEqual([]);

    // Non-text binary file returning a text/plain error page must also fail closed.
    const textErrorForImageFetch = vi.fn(
      async () =>
        new Response("Access denied", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    ) as unknown as typeof fetch;
    const preparedImage = await prepareSlackForwardedAttachment({
      db: dmDb,
      attachment: {
        type: "image",
        name: "chart.png",
        mimeType: "image/png",
        fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0IMG" },
      },
      resolveContext: async () => ({
        authority: dmAuthority,
        api,
        botToken: "xoxb-test",
        destinationChannel: "D0DM1",
      }),
      fetchImpl: textErrorForImageFetch,
    });
    await expect(preparedImage.attachment.fetchData!()).rejects.toMatchObject({
      status: 403,
    });

    // Missing verified MIME type returning text/html must also fail closed.
    const preparedNoMime = await prepareSlackForwardedAttachment({
      db: dmDb,
      attachment: {
        type: "file",
        name: "notes.txt",
        fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0NOMIME" },
      },
      resolveContext: async () => ({
        authority: dmAuthority,
        api,
        botToken: "xoxb-test",
        destinationChannel: "D0DM1",
      }),
      fetchImpl: htmlFetch,
    });
    await expect(preparedNoMime.attachment.fetchData!()).rejects.toMatchObject({
      status: 403,
    });

    // A valid forwarded HTML file whose files.info verifies text/html must download cleanly.
    const validHtmlBody = "<!doctype html><html><body><h1>Backup Report</h1></body></html>";
    const validHtmlFetch = vi.fn(
      async () =>
        new Response(validHtmlBody, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ) as unknown as typeof fetch;
    const preparedValidHtml = await prepareSlackForwardedAttachment({
      db: dmDb,
      attachment: {
        type: "file",
        name: "report.html",
        mimeType: "text/html",
        fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0VALIDHTML" },
      },
      resolveContext: async () => ({
        authority: dmAuthority,
        api,
        botToken: "xoxb-test",
        destinationChannel: "D0DM1",
      }),
      fetchImpl: validHtmlFetch,
    });
    const downloadedHtml = await preparedValidHtml.attachment.fetchData!();
    expect(downloadedHtml.toString("utf8")).toBe(validHtmlBody);
    expect(insertedBoundaries).toEqual([]);

    // Once retained, commitBoundary records slack_private_source in the provided transaction/db.
    await preparedValidHtml.commitBoundary(dmDb);
    expect(insertedBoundaries).toMatchObject([
      {
        kind: "slack_private_source",
        payload: { channelId: "G0SUPPORT1", requesterId: "U1", allowedDmChannel: "D0DM1" },
      },
    ]);
  });

  it("authorizes slack_channels concurrently with bounded concurrency, preserves order, omits 403s, and batches read boundaries", async () => {
    const insertedBatches: unknown[] = [];
    const dmDb = {
      insert: () => ({
        values: (value: unknown) => {
          insertedBatches.push(value);
          return { onConflictDoNothing: async () => [] };
        },
      }),
    } as unknown as Db;
    const dmAuthority = {
      ...authority,
      issueId: "task-1",
      conversation: {
        ...authority.conversation!,
        externalConversationId: "slack:D0DM1",
        isDirectMessage: true,
      },
    } as SlackTaskAuthority;

    type Deferred = { promise: Promise<void>; resolve: () => void };
    const defer = (): Deferred => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const gates = new Map<string, Deferred>();
    const rawChannels = [
      { id: "C1", is_member: true },
      { id: "C_NOT_MEMBER", is_member: false },
      { id: "G2", is_member: true },
      { id: "C3_DENIED", is_member: true },
      { id: "D4", is_im: true },
      { id: "C5", is_member: true },
      { id: "G6", is_member: true },
    ];
    for (const ch of rawChannels) gates.set(ch.id, defer());

    let inFlight = 0;
    let peakInFlight = 0;
    const started: string[] = [];

    const api = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "users.info") {
        return { user: { id: "U1", team_id: "T1" } };
      }
      if (method === "conversations.members") {
        return { members: ["U1"] };
      }
      if (method === "conversations.info") {
        const id = String(args?.channel);
        started.push(id);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await gates.get(id)!.promise;
        } finally {
          inFlight -= 1;
        }
        if (id === "C3_DENIED") {
          throw unprocessable("Slack rejected the lookup", { code: "slack_channel_not_found" });
        }
        if (id === "G2" || id === "G6") {
          return { channel: { id, name: `priv-${id}`, is_member: true, is_private: true, is_im: false } };
        }
        if (id === "D4") {
          return { channel: { id, name: "dm-u1", is_im: true, is_private: false, user: "U1" } };
        }
        return { channel: { id, name: `pub-${id}`, is_member: true, is_private: false, is_im: false } };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const listPromise = listAuthorizedSlackChannels(dmDb, dmAuthority, api, rawChannels, 3);
    // Let the first bounded wave of 3 workers enter conversations.info.
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["C1", "G2", "C3_DENIED"]);
    expect(peakInFlight).toBe(3);

    // Resolve out of order (C3_DENIED and G2 before C1) to prove input order is preserved.
    gates.get("C3_DENIED")!.resolve();
    gates.get("G2")!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    gates.get("G6")!.resolve();
    gates.get("C5")!.resolve();
    gates.get("D4")!.resolve();
    gates.get("C1")!.resolve();

    const channels = await listPromise;
    expect(peakInFlight).toBe(3);
    expect(started).not.toContain("C_NOT_MEMBER");
    expect(channels).toEqual([
      { id: "C1", name: "pub-C1", private: false, direct: false },
      { id: "G2", name: "priv-G2", private: true, direct: false },
      { id: "D4", name: "dm-u1", private: false, direct: true },
      { id: "C5", name: "pub-C5", private: false, direct: false },
      { id: "G6", name: "priv-G6", private: true, direct: false },
    ]);
    // All 3 private/IM boundaries recorded in a single batched DB insert, none for public channels.
    expect(insertedBatches).toHaveLength(1);
    expect(insertedBatches[0]).toMatchObject([
      { kind: "slack_private_source", payload: { channelId: "G2", requesterId: "U1", allowedDmChannel: "D0DM1" } },
      { kind: "slack_private_source", payload: { channelId: "D4", requesterId: "U1", allowedDmChannel: "D0DM1" } },
      { kind: "slack_private_source", payload: { channelId: "G6", requesterId: "U1", allowedDmChannel: "D0DM1" } },
    ]);
  });

  it("omits cross-channel private rooms in non-DM contexts and propagates non-403 errors without recording boundaries", async () => {
    const insertedBatches: unknown[] = [];
    const fakeInsertDb = {
      insert: () => ({
        values: (value: unknown) => {
          insertedBatches.push(value);
          return { onConflictDoNothing: async () => [] };
        },
      }),
    } as unknown as Db;

    // Non-DM context anchored at C1: G2 (other private) is omitted, C1 is kept.
    const nonDmApi = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "users.info") return { user: { id: "U1", team_id: "T1" } };
      if (method === "conversations.members") return { members: ["U1"] };
      const id = String(args?.channel);
      if (id === "G2") return { channel: { id: "G2", name: "secret", is_member: true, is_private: true, is_im: false } };
      return { channel: { id: "C1", name: "general", is_member: true, is_private: false, is_im: false } };
    });
    const nonDmChannels = await listAuthorizedSlackChannels(
      fakeInsertDb,
      { ...authority, issueId: "task-2" },
      nonDmApi,
      [{ id: "C1", is_member: true }, { id: "G2", is_member: true }],
      4,
    );
    expect(nonDmChannels).toEqual([{ id: "C1", name: "general", private: false, direct: false }]);
    expect(insertedBatches).toEqual([]);

    // Non-403 provider failure (e.g. 429 rate limit) propagates and skips DB boundary writes.
    const rateLimitError = tooManyRequests("Rate limited");
    const failingApi = vi.fn(async (method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === "users.info") return { user: { id: "U1", team_id: "T1" } };
      if (method === "conversations.members") return { members: ["U1"] };
      if (args?.channel === "C2_RATE_LIMIT") throw rateLimitError;
      return { channel: { id: String(args?.channel), name: "priv", is_member: true, is_private: true, is_im: false } };
    });
    await expect(
      listAuthorizedSlackChannels(
        fakeInsertDb,
        {
          ...authority,
          issueId: "task-3",
          conversation: { ...authority.conversation!, externalConversationId: "slack:D0DM1", isDirectMessage: true },
        },
        failingApi,
        [{ id: "G1", is_member: true }, { id: "C2_RATE_LIMIT", is_member: true }, { id: "G3", is_member: true }],
        2,
      ),
    ).rejects.toBe(rateLimitError);
    expect(insertedBatches).toEqual([]);
  });

  it("surfaces distinct error codes for channel access, external Slack Connect, archived, and disabled-response rejections", async () => {
    const missingApi = apiFor({});
    missingApi.mockRejectedValueOnce(unprocessable("Channel not found", { code: "slack_channel_not_found" }));
    await expect(authorizeSlackChannel(authority, missingApi, "C1")).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_channel_not_accessible" },
    });

    await expect(
      authorizeSlackChannel(authority, apiFor({ is_member: false }), "C1"),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_bot_not_in_channel" },
    });

    await expect(
      authorizeSlackWrite(fakeDb([]), authority, apiFor({ is_archived: true }), "C1"),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_channel_archived" },
    });

    await expect(
      authorizeSlackWrite(fakeDb([]), authority, apiFor({ is_ext_shared: true }), "C1"),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_external_channel_not_allowed" },
    });

    await expect(
      authorizeSlackWrite(fakeDb([]), authority, apiFor({}), "C1"),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_channel_responses_disabled" },
    });
  });
});
