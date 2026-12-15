import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { EndpointRow } from "../runtime-types.js";
import { createSlackForwardedAttachmentBatch } from "./forwarded-attachments.js";

describe("createSlackForwardedAttachmentBatch", () => {
  it("resolves governance authorization, sender principal, credentials, and Slack lookups once per batch and defers boundary writes until commit", async () => {
    const insertedBoundaries: unknown[] = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: "principal-1", externalId: "U1" }],
          }),
        }),
      }),
      insert: () => ({
        values: (value: unknown) => {
          insertedBoundaries.push(value);
          return { onConflictDoNothing: async () => [] };
        },
      }),
    } as unknown as Db;

    const endpoint = {
      id: "endpoint-1",
      companyId: "company-1",
      provider: "slack",
      providerAccountId: "T1",
    } as EndpointRow;

    const authorizeBatch = vi.fn(async () => ({
      conversation: {
        id: "conv-1",
        externalConversationId: "slack:D0DM1",
        isDirectMessage: true,
      },
      principalId: "principal-1",
    })) as unknown as Parameters<typeof createSlackForwardedAttachmentBatch>[0]["authorizeBatch"];

    const resolveCredentials = vi.fn(async () => ({
      botToken: "xoxb-batch-token",
    })) as unknown as Parameters<typeof createSlackForwardedAttachmentBatch>[0]["resolveCredentials"];

    const slackCalls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://files.slack.com/")) {
        return new Response("file-bytes", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      const method = url.split("/").at(-1) ?? "";
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      slackCalls.push(`${method}:${args.file ?? args.channel ?? args.user ?? ""}`);
      if (method === "files.info") {
        return Response.json({
          ok: true,
          file: {
            id: args.file,
            name: `${args.file}.txt`,
            mimetype: "text/plain",
            size: 10,
            url_private_download: `https://files.slack.com/files-pri/T1-${args.file}/download/${args.file}.txt`,
            shares: { private: { G0PRIV: [{ ts: "1700.1" }] } },
          },
        });
      }
      if (method === "conversations.info") {
        return Response.json({
          ok: true,
          channel: { id: "G0PRIV", is_member: true, is_private: true },
        });
      }
      if (method === "users.info") {
        return Response.json({
          ok: true,
          user: { id: "U1", team_id: "T1" },
        });
      }
      if (method === "conversations.members") {
        return Response.json({
          ok: true,
          members: ["U1"],
          response_metadata: { next_cursor: "" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    const batch = createSlackForwardedAttachmentBatch({
      db: fakeDb,
      endpoint,
      issueId: "issue-1",
      resolveCredentials,
      fetchImpl,
      authorizeBatch,
    });

    const first = await batch.prepareAttachment({
      type: "file",
      name: "first.txt",
      mimeType: "text/plain",
      fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0ONE" },
    });
    const second = await batch.prepareAttachment({
      type: "file",
      name: "second.txt",
      mimeType: "text/plain",
      fetchMetadata: { kind: "slack_forwarded_file", fileId: "F0TWO" },
    });

    // One governance transaction and one credential lookup across both files.
    expect(authorizeBatch).toHaveBeenCalledTimes(1);
    expect(resolveCredentials).toHaveBeenCalledTimes(1);
    // Shared Slack read lookups (conversations.info, users.info, conversations.members) are cached across files.
    expect(slackCalls.filter((entry) => entry.startsWith("files.info:"))).toEqual([
      "files.info:F0ONE",
      "files.info:F0TWO",
    ]);
    expect(slackCalls.filter((entry) => entry.startsWith("conversations.info:"))).toHaveLength(1);
    expect(slackCalls.filter((entry) => entry.startsWith("users.info:"))).toHaveLength(1);
    expect(slackCalls.filter((entry) => entry.startsWith("conversations.members:"))).toHaveLength(1);

    // Neither file has been retained yet, so no boundary row has been written.
    expect(insertedBoundaries).toEqual([]);
    const bytes = await first.attachment.fetchData!();
    expect(bytes.toString("utf8")).toBe("file-bytes");
    await first.commitBoundary(fakeDb);
    expect(insertedBoundaries).toMatchObject([
      {
        kind: "slack_private_source",
        payload: { channelId: "G0PRIV", requesterId: "U1", allowedDmChannel: "D0DM1" },
      },
    ]);
    expect(second.attachment.name).toBe("F0TWO.txt");
  });
});
