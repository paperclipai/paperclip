import { describe, expect, it, vi } from "vitest";
import {
  PaperclipSlackAdapter,
  slackCleanupNotFound,
  slackRootReplyProof,
} from "./adapter.js";
import {
  executeSlackProgressCleanup,
  parseSlackProgressCleanupPayload,
  slackProgressCleanupActionId,
} from "./progress-cleanup.js";

const validRawPayload = {
  version: 1,
  finalPublicationId: "11111111-1111-4111-8111-111111111111",
  targetPublicationId: "22222222-2222-4222-8222-222222222222",
  targetMessageId: "123.456",
  runId: "33333333-3333-4333-8333-333333333333",
  runtimeGeneration: 1,
  credentialFingerprint: "fingerprint",
};

function createMockSlackAdapter(): PaperclipSlackAdapter {
  const adapter = Object.create(
    PaperclipSlackAdapter.prototype,
  ) as PaperclipSlackAdapter;
  adapter.progressRootProof = vi.fn().mockResolvedValue("no_replies");
  adapter.deleteProgressMessage = vi.fn().mockResolvedValue("deleted");
  return adapter;
}

describe("Slack progress cleanup", () => {
  it("parses only the exact cleanup payload shape and action key", () => {
    const parsed = parseSlackProgressCleanupPayload(validRawPayload);
    expect(parsed).toEqual(validRawPayload);
    expect(
      slackProgressCleanupActionId(
        validRawPayload.finalPublicationId,
        validRawPayload.targetPublicationId,
      ),
    ).toBe(
      `slack-progress-cleanup:${validRawPayload.finalPublicationId}:${validRawPayload.targetPublicationId}`,
    );

    const invalidMutations = [
      { extra: true },
      { version: 2 },
      { targetMessageId: "not-a-ts" },
      { runtimeGeneration: -1 },
      { credentialFingerprint: "" },
      { finalPublicationId: validRawPayload.targetPublicationId },
      { runId: "not-a-uuid" },
      { runId: " 33333333-3333-4333-8333-333333333333 " },
    ];
    for (const mutation of invalidMutations) {
      expect(
        parseSlackProgressCleanupPayload({ ...validRawPayload, ...mutation }),
      ).toBeNull();
    }

    for (const key of Object.keys(validRawPayload)) {
      const missing = { ...validRawPayload } as Record<string, unknown>;
      delete missing[key];
      expect(parseSlackProgressCleanupPayload(missing)).toBeNull();
    }
  });

  it("requires complete root-only reply metadata before allowing top-level DM deletion", () => {
    expect(
      slackRootReplyProof(
        { ok: true, has_more: false, messages: [{ ts: "123.456" }] },
        "123.456",
      ),
    ).toBe("no_replies");

    const ambiguousOrReplied = [
      null,
      {},
      { ok: true, messages: [{ ts: "123.456" }] },
      { ok: true, has_more: false, messages: [{ ts: "123.456", reply_count: 1 }] },
      {
        ok: true,
        has_more: false,
        messages: [{ ts: "123.456", latest_reply: "999.000" }],
      },
      {
        ok: true,
        has_more: false,
        messages: [{ ts: "123.456", replies: [{ ts: "999.000" }] }],
      },
      {
        ok: true,
        has_more: false,
        messages: [{ ts: "123.456" }, { ts: "999.000" }],
      },
      {
        ok: true,
        has_more: false,
        messages: [{ ts: "123.456" }],
        response_metadata: { next_cursor: "next" },
      },
    ];
    for (const response of ambiguousOrReplied) {
      expect(slackRootReplyProof(response, "123.456")).toBe("retained");
    }
  });

  it("recognizes only exact Slack message_not_found errors", () => {
    expect(slackCleanupNotFound({ data: { error: "message_not_found" } })).toBe(
      true,
    );
    expect(slackCleanupNotFound({ data: { error: "channel_not_found" } })).toBe(
      false,
    );
    expect(slackCleanupNotFound(new Error("message_not_found"))).toBe(false);
  });

  it("uses bounded conversations.replies and exact chat.delete without sending messages", async () => {
    const adapter = Object.create(
      PaperclipSlackAdapter.prototype,
    ) as PaperclipSlackAdapter;
    const replies = vi
      .fn()
      .mockResolvedValue({ ok: true, has_more: false, messages: [{ ts: "123.456" }] });
    const remove = vi
      .fn()
      .mockResolvedValue({ ok: true, channel: "D123", ts: "123.456" });
    Object.assign(adapter, {
      _client: { conversations: { replies }, chat: { delete: remove } },
      withToken: async (args: unknown) => args,
    });

    expect(await adapter.progressRootProof("D123", "123.456")).toBe("no_replies");
    expect(replies).toHaveBeenCalledExactlyOnceWith({
      channel: "D123",
      ts: "123.456",
      limit: 2,
    });

    expect(await adapter.deleteProgressMessage("D123", "123.456")).toBe("deleted");
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      channel: "D123",
      ts: "123.456",
    });

    remove.mockRejectedValueOnce({ data: { error: "message_not_found" } });
    expect(await adapter.deleteProgressMessage("D123", "123.456")).toBe(
      "already_absent",
    );

    remove.mockResolvedValueOnce({ ok: true, channel: "D123", ts: "999.000" });
    expect(await adapter.deleteProgressMessage("D123", "123.456")).toBe(
      "unconfirmed",
    );

    remove.mockRejectedValueOnce(new Error("timeout"));
    expect(await adapter.deleteProgressMessage("D123", "123.456")).toBe(
      "unconfirmed",
    );

    const rateLimitError = {
      code: "slack_webapi_rate_limited_error",
      retryAfter: 1,
    };
    remove.mockRejectedValueOnce(rateLimitError);
    await expect(
      adapter.deleteProgressMessage("D123", "123.456"),
    ).rejects.toBe(rateLimitError);
  });

  it("reads root replies once for top-level DMs, rechecks authorization, and deletes", async () => {
    const adapter = createMockSlackAdapter();
    const assertCurrent = vi.fn().mockResolvedValue(true);
    const onBeforeDelete = vi.fn();

    const outcome = await executeSlackProgressCleanup({
      adapter,
      target: { channelId: "D123", isTopLevelTarget: true },
      targetMessageId: "123.456",
      assertCurrent,
      onBeforeDelete,
    });

    expect(outcome).toBe("deleted");
    expect(adapter.progressRootProof).toHaveBeenCalledExactlyOnceWith(
      "D123",
      "123.456",
    );
    expect(assertCurrent).toHaveBeenCalledTimes(1);
    expect(onBeforeDelete).toHaveBeenCalledTimes(1);
    expect(adapter.deleteProgressMessage).toHaveBeenCalledExactlyOnceWith(
      "D123",
      "123.456",
    );
  });

  it("retains if authorization or anchor state changes after reading root replies", async () => {
    const adapter = createMockSlackAdapter();
    const onBeforeDelete = vi.fn();

    const outcome = await executeSlackProgressCleanup({
      adapter,
      target: { channelId: "D123", isTopLevelTarget: true },
      targetMessageId: "123.456",
      assertCurrent: vi.fn().mockResolvedValue(false),
      onBeforeDelete,
    });

    expect(outcome).toBe("retained");
    expect(onBeforeDelete).not.toHaveBeenCalled();
    expect(adapter.deleteProgressMessage).not.toHaveBeenCalled();
  });

  it("skips conversations.replies for non-root thread targets", async () => {
    const adapter = createMockSlackAdapter();

    const outcome = await executeSlackProgressCleanup({
      adapter,
      target: { channelId: "C123", isTopLevelTarget: false },
      targetMessageId: "123.456",
      assertCurrent: async () => true,
    });

    expect(outcome).toBe("deleted");
    expect(adapter.progressRootProof).not.toHaveBeenCalled();
    expect(adapter.deleteProgressMessage).toHaveBeenCalledExactlyOnceWith(
      "C123",
      "123.456",
    );
  });

  it("retains non-DM top-level placeholders without calling Slack", async () => {
    const adapter = createMockSlackAdapter();

    const outcome = await executeSlackProgressCleanup({
      adapter,
      target: { channelId: "C123", isTopLevelTarget: true },
      targetMessageId: "123.456",
      assertCurrent: async () => true,
    });

    expect(outcome).toBe("retained");
    expect(adapter.progressRootProof).not.toHaveBeenCalled();
    expect(adapter.deleteProgressMessage).not.toHaveBeenCalled();
  });

  it.each(["retained", "already_absent"] as const)(
    "skips delete when root reply proof returns %s",
    async (proof) => {
      const adapter = createMockSlackAdapter();
      vi.mocked(adapter.progressRootProof).mockResolvedValue(proof);

      const outcome = await executeSlackProgressCleanup({
        adapter,
        target: { channelId: "D123", isTopLevelTarget: true },
        targetMessageId: "123.456",
        assertCurrent: async () => true,
      });

      expect(outcome).toBe(proof);
      expect(adapter.deleteProgressMessage).not.toHaveBeenCalled();
    },
  );
});
