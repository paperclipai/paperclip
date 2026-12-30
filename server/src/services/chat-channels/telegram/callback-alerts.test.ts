import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  captureTelegramCallbackProvenance,
  isTelegramPrivateNoticeText,
  sendTelegramCallbackNotice,
  TELEGRAM_CARD_BUSY_NOTICE,
  TELEGRAM_CARD_EDIT_FAILED_NOTICE,
  TELEGRAM_CUSTOM_ANSWER_PROMPT_FAILED_NOTICE,
  type TelegramCallbackReceipt,
} from "../../chat-telegram-ephemeral.js";
import {
  CHAT_NO_TASKS_SELECTED_NOTICE,
  CHAT_SELECTION_REQUIRED_NOTICE,
  chatCheckboxSelectionCountNotice,
} from "../interactions/notices.js";
import { createTelegramInteractions } from "./interactions.js";

const BOT_TOKEN = "123456:valid_token";
const endpoint = {
  id: "endpoint-1",
  companyId: "company-1",
  provider: "telegram",
  botExternalId: "123456",
} as const;

function callbackUpdate(chat: { id: number; type: string }, topicId?: number) {
  return {
    update_id: 4242,
    callback_query: {
      id: "cb-alert-1",
      data: "pcq:toggle",
      from: { id: 789, is_bot: false },
      message: {
        message_id: 55,
        date: 1_780_000_000,
        ...(topicId === undefined ? {} : { message_thread_id: topicId }),
        chat,
        from: { id: 123456, is_bot: true },
      },
    },
  };
}

function telegramOk(chatId: number, topicId?: number) {
  return new Response(
    JSON.stringify({
      ok: true,
      result: {
        message_id: 0,
        ephemeral_message_id: 77,
        ...(topicId === undefined ? {} : { message_thread_id: topicId }),
        chat: { id: chatId, type: "supergroup" },
        from: { id: 123456, is_bot: true },
        receiver_user: { id: 789 },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function harness(fetchStatus: (chatId: number, topicId?: number) => Response) {
  const sentBodies: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sentBodies.push(body);
    return fetchStatus(
      Number(body.chat_id),
      typeof body.message_thread_id === "number" ? body.message_thread_id : undefined,
    );
  }) as unknown as typeof globalThis.fetch;
  const threadPost = vi.fn(async () => ({ id: "public" }));
  const runtime = {
    thread: vi.fn(() => ({ post: threadPost })),
    sendTelegramCallbackNotice: vi.fn(
      (receipt: TelegramCallbackReceipt, text: string) =>
        sendTelegramCallbackNotice({ receipt, text, botToken: BOT_TOKEN }, fetchImpl),
    ),
  };
  const interactions = createTelegramInteractions({} as Db, {
    persistence: {} as never,
    runtimeFor: async () => runtime as never,
  } as never);
  return { interactions, runtime, threadPost, sentBodies };
}

function callbackEvent(
  update: ReturnType<typeof callbackUpdate>,
  threadId: string,
  withProof = true,
) {
  const captured = captureTelegramCallbackProvenance(
    {
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      botUserId: endpoint.botExternalId,
    },
    update,
    Date.now(),
  );
  expect(captured).not.toBeNull();
  return {
    provider: "telegram",
    ...(withProof ? { telegramCallback: captured!.proof } : {}),
    event: {
      threadId,
      messageId: `${update.callback_query.message.chat.id}:55`,
      user: { userId: "789" },
      thread: { post: vi.fn(async () => ({ id: "public-live" })) },
    },
  } as never;
}

describe("Telegram callback alerts", () => {
  it.each([
    ["forum topic", { id: -1001234, type: "supergroup" }, 7, "telegram:-1001234:7"],
    ["group", { id: -4005, type: "group" }, undefined, "telegram:-4005"],
  ])(
    "sends per-user alerts privately in a %s instead of posting to the shared thread",
    async (_label, chat, topicId, threadId) => {
      const { interactions, runtime, threadPost, sentBodies } = harness(telegramOk);
      const event = callbackEvent(callbackUpdate(chat, topicId), threadId);

      await interactions.sendTelegramCallbackAlert(
        endpoint as never,
        event,
        TELEGRAM_CARD_BUSY_NOTICE,
      );

      expect(runtime.sendTelegramCallbackNotice).toHaveBeenCalledTimes(1);
      const [receipt] = runtime.sendTelegramCallbackNotice.mock.calls[0]!;
      expect(receipt).toMatchObject({
        chatId: String(chat.id),
        chatType: chat.type,
        messageThreadId: topicId ?? null,
        receiverUserId: "789",
        callbackId: "cb-alert-1",
      });
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).toMatchObject({
        chat_id: String(chat.id),
        text: TELEGRAM_CARD_BUSY_NOTICE,
        ephemeral_message_parameters: {
          receiver_user_id: 789,
          callback_query_id: "cb-alert-1",
        },
      });
      if (topicId === undefined) {
        expect(sentBodies[0]).not.toHaveProperty("message_thread_id");
      } else {
        expect(sentBodies[0]).toMatchObject({ message_thread_id: topicId });
      }
      expect(threadPost).not.toHaveBeenCalled();
      expect(runtime.thread).not.toHaveBeenCalled();
      expect(
        (event as { event: { thread: { post: ReturnType<typeof vi.fn> } } }).event
          .thread.post,
      ).not.toHaveBeenCalled();
    },
  );

  it("never posts an alert to a shared group or topic when the callback has no receipt", async () => {
    const { interactions, runtime, threadPost, sentBodies } = harness(telegramOk);
    const event = callbackEvent(
      callbackUpdate({ id: -1001234, type: "supergroup" }, 7),
      "telegram:-1001234:7",
      false,
    );

    await interactions.sendTelegramCallbackAlert(
      endpoint as never,
      event,
      TELEGRAM_CARD_EDIT_FAILED_NOTICE,
    );

    expect(runtime.sendTelegramCallbackNotice).not.toHaveBeenCalled();
    expect(sentBodies).toHaveLength(0);
    expect(threadPost).not.toHaveBeenCalled();
    expect(
      (event as { event: { thread: { post: ReturnType<typeof vi.fn> } } }).event
        .thread.post,
    ).not.toHaveBeenCalled();
  });

  it("falls back to the one-to-one chat only in a private chat without a receipt", async () => {
    const { interactions, runtime } = harness(telegramOk);
    const event = callbackEvent(
      callbackUpdate({ id: 789, type: "private" }),
      "telegram:789",
      false,
    );

    await interactions.sendTelegramCallbackAlert(
      endpoint as never,
      event,
      TELEGRAM_CARD_EDIT_FAILED_NOTICE,
    );

    expect(runtime.sendTelegramCallbackNotice).not.toHaveBeenCalled();
    expect(
      (event as { event: { thread: { post: ReturnType<typeof vi.fn> } } }).event
        .thread.post,
    ).toHaveBeenCalledWith(TELEGRAM_CARD_EDIT_FAILED_NOTICE);
  });

  it("swallows a rejected private notice without falling back to a public post", async () => {
    const { interactions, threadPost } = harness(
      () => new Response("{}", { status: 500 }),
    );
    const event = callbackEvent(
      callbackUpdate({ id: -1001234, type: "supergroup" }, 7),
      "telegram:-1001234:7",
    );

    await expect(
      interactions.sendTelegramCallbackAlert(
        endpoint as never,
        event,
        TELEGRAM_CARD_BUSY_NOTICE,
      ),
    ).resolves.toBeUndefined();
    expect(threadPost).not.toHaveBeenCalled();
  });

  it("allows only the fixed alert texts through the private callback notice", async () => {
    for (const text of [
      TELEGRAM_CARD_BUSY_NOTICE,
      TELEGRAM_CARD_EDIT_FAILED_NOTICE,
      TELEGRAM_CUSTOM_ANSWER_PROMPT_FAILED_NOTICE,
      CHAT_SELECTION_REQUIRED_NOTICE,
      CHAT_NO_TASKS_SELECTED_NOTICE,
      chatCheckboxSelectionCountNotice(2, 2),
      chatCheckboxSelectionCountNotice(1, 3),
    ]) {
      expect(isTelegramPrivateNoticeText(text)).toBe(true);
    }
    for (const text of [
      "",
      "Agent reply: secret plan",
      `${TELEGRAM_CARD_BUSY_NOTICE} `,
      "That selection was not saved. Select exactly two checks, then save.",
    ]) {
      expect(isTelegramPrivateNoticeText(text)).toBe(false);
    }

    const { interactions, sentBodies } = harness(telegramOk);
    const event = callbackEvent(
      callbackUpdate({ id: -1001234, type: "supergroup" }, 7),
      "telegram:-1001234:7",
    );
    await interactions.sendTelegramCallbackAlert(
      endpoint as never,
      event,
      "Agent reply: secret plan",
    );
    expect(sentBodies).toHaveLength(0);
  });
});
