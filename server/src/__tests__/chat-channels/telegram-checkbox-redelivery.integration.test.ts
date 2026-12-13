import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  chatActions,
  chatPublications,
  chatSdkState,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  enqueueIssueInteractionChatPublications,
  telegramChatSdkCallbackData,
} from "../../services/chat-interaction-publications.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { callbackDedupeKey } from "../../services/chat-channels/telegram/callback-dedupe.js";
import {
  cardRenderedStorageKey,
  cardStateStorageKey,
} from "../../services/chat-channels/telegram/card-state.js";
import { createChatChannelHarness } from "./harness.js";
import { describeEmbeddedPostgres, type TestDb } from "./providers.js";
import {
  createTelegramChaosHarness,
  type TelegramChaosDm,
} from "./telegram-chaos-harness.js";

describeEmbeddedPostgres("chat channels: telegram checkbox redelivery", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  const { seedActiveTelegramDm } = createTelegramChaosHarness(h);

  async function seedRegionsCard(
    ctx: TelegramChaosDm,
  ) {
    const interactions = issueThreadInteractionService(db);
    const question = await interactions.create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        title: "Select regions",
        summary: "Pick deployment regions",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "regions",
                prompt: "Deployment regions",
                answerMode: "multi_select",
                required: true,
                options: [
                  { id: "us", label: "US East" },
                  { id: "eu", label: "EU West" },
                ],
              },
            ],
          },
        },
        continuationPolicy: "wake_assignee",
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await enqueueIssueInteractionChatPublications(db, question);
    await ctx.service.processPendingPublications();
    const [pub] = await db
      .select()
      .from(chatPublications)
      .where(
        eq(
          chatPublications.idempotencyKey,
          `interaction:${question.id}:${ctx.endpoint.id}`,
        ),
      );
    const actions = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.status, "issued"),
        ),
      );
    const submitAction = actions.find((a) => a.kind === "question_answer");
    const usOption = (
      pub!.payload as {
        card?: { selection?: { options: Array<{ actionId: string; label: string }> } };
      }
    ).card?.selection?.options.find((option) => option.label.includes("US East"));
    expect(usOption).toBeDefined();
    const toggleUs = actions.find(
      (a) =>
        a.kind === "telegram_card_control" &&
        a.payload.control === "toggle" &&
        a.payload.optionToken === usOption!.actionId,
    );
    expect(pub).toBeDefined();
    expect(submitAction).toBeDefined();
    expect(toggleUs).toBeDefined();

    const callbackEvent = (actionId: string, callbackId: string) => ({
      endpointId: ctx.endpoint.id,
      provider: "telegram" as const,
      event: {
        actionId,
        threadId: ctx.thread.thread.id,
        messageId: pub!.providerMessageId!,
        thread: ctx.thread.thread,
        user: {
          userId: ctx.chatId,
          userName: "chaos_user",
          fullName: "Chaos User",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          id: callbackId,
          data: telegramChatSdkCallbackData(actionId),
        },
      } as never,
    });
    const cardRow = async () => {
      const [row] = await db
        .select()
        .from(chatSdkState)
        .where(
          and(
            eq(chatSdkState.endpointId, ctx.endpoint.id),
            eq(chatSdkState.stateKey, cardStateStorageKey(pub!.id)),
          ),
        );
      return row;
    };
    const renderRecordVersion = async () => {
      const [row] = await db
        .select()
        .from(chatSdkState)
        .where(
          and(
            eq(chatSdkState.endpointId, ctx.endpoint.id),
            eq(chatSdkState.stateKey, cardRenderedStorageKey(pub!.id)),
          ),
        );
      return row?.version ?? 0;
    };
    const savedSelection = async () =>
      ((await cardRow())?.value as { selectedActionIds?: string[] } | undefined)
        ?.selectedActionIds ?? [];
    const expireCallbackLease = (callbackId: string) =>
      db
        .update(chatSdkState)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(
          and(
            eq(chatSdkState.endpointId, ctx.endpoint.id),
            eq(chatSdkState.stateKey, callbackDedupeKey(callbackId)),
          ),
        );
    const submit = async (callbackId: string) => {
      await ctx.callbacks.onAction!(
        callbackEvent(submitAction!.providerActionId, callbackId),
      );
      const [row] = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, question.id));
      return row!;
    };
    return {
      pub: pub!,
      toggleUs: toggleUs!,
      usToken: toggleUs!.payload.optionToken as string,
      tap: (callbackId: string) =>
        callbackEvent(toggleUs!.providerActionId, callbackId),
      cardVersion: async () => (await cardRow())?.version ?? 0,
      renderRecordVersion,
      savedSelection,
      expireCallbackLease,
      submit,
    };
  }

  async function overlapRedelivery(
    ctx: TelegramChaosDm,
    card: Awaited<ReturnType<typeof seedRegionsCard>>,
    callbackId: string,
    outcome: { firstEdit: "ok" | "fail"; redeliveryEdit: "ok" | "fail" },
  ) {
    let releaseFirstEdit!: () => void;
    let firstEditStarted!: () => void;
    const firstEditGate = new Promise<void>((resolve) => {
      releaseFirstEdit = resolve;
    });
    const firstEditStartedPromise = new Promise<void>((resolve) => {
      firstEditStarted = resolve;
    });
    let editHookCalls = 0;
    ctx.providerRuntime.editHook = async () => {
      editHookCalls += 1;
      if (editHookCalls === 1) {
        firstEditStarted();
        await firstEditGate;
        if (outcome.firstEdit === "fail") {
          throw new Error("Telegram editMessageText timed out");
        }
        return;
      }
      if (outcome.redeliveryEdit === "fail") {
        throw new Error("Telegram editMessageText timed out");
      }
    };
    try {
      const tap = card.tap(callbackId);
      const firstDelivery = ctx.callbacks.onAction!(tap);
      await firstEditStartedPromise;
      expect(await card.cardVersion()).toBeGreaterThan(0);
      const renderVersionBeforeRedelivery = await card.renderRecordVersion();

      await card.expireCallbackLease(callbackId);
      const redelivery = ctx.callbacks.onAction!(tap);
      for (
        let i = 0;
        i < 200 &&
        (await card.renderRecordVersion()) <= renderVersionBeforeRedelivery;
        i += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      releaseFirstEdit();
      await Promise.all([firstDelivery, redelivery]);
    } finally {
      ctx.providerRuntime.editHook = undefined;
    }
  }

  it("changes a checkbox once when Telegram redelivers a tap after the dedupe lease expires during a slow edit", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-slow-toggle-1", {
      firstEdit: "ok",
      redeliveryEdit: "ok",
    });

    expect(await card.savedSelection()).toEqual([card.usToken]);
    const lastEdit = ctx.providerRuntime.edits.at(-1)?.text ?? "";
    expect(lastEdit).toContain("☑ US East");
    expect(lastEdit).not.toContain("☑ EU West");

    await ctx.callbacks.onAction!(card.tap("cb-slow-toggle-1"));

    const answered = await card.submit("cb-slow-toggle-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
    expect(JSON.stringify(answered.result)).not.toContain('"eu"');
  });

  it("keeps a rendered choice when a redelivered tap's card edit fails, so Submit still applies it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);

    ctx.providerRuntime.edits.length = 0;
    await ctx.callbacks.onAction!(card.tap("cb-rendered-then-fail-1"));
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
    expect(await card.savedSelection()).toEqual([card.usToken]);

    await card.expireCallbackLease("cb-rendered-then-fail-1");
    ctx.providerRuntime.posts.length = 0;
    ctx.providerRuntime.editError = new Error("Telegram editMessageText timed out");
    try {
      await ctx.callbacks.onAction!(card.tap("cb-rendered-then-fail-1"));
    } finally {
      ctx.providerRuntime.editError = null;
    }
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Could not update the card in Telegram"),
      ),
    ).toBe(true);

    expect(await card.savedSelection()).toEqual([card.usToken]);
    const answered = await card.submit("cb-rendered-then-fail-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
  });

  it("does not make a choice submittable when both overlapping deliveries fail to render it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-both-fail-1", {
      firstEdit: "fail",
      redeliveryEdit: "fail",
    });

    expect(ctx.providerRuntime.edits).toHaveLength(0);
    expect(await card.savedSelection()).toEqual([]);
    ctx.providerRuntime.posts.length = 0;
    const pending = await card.submit("cb-both-fail-submit-1");
    expect(pending.status).toBe("pending");
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Choose at least one option"),
      ),
    ).toBe(true);

    await ctx.callbacks.onAction!(card.tap("cb-both-fail-1"));
    expect(await card.savedSelection()).toEqual([card.usToken]);
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
  });

  it("keeps the choice when the first render fails but the overlapping redelivery renders it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-first-fail-1", {
      firstEdit: "fail",
      redeliveryEdit: "ok",
    });

    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
    expect(await card.savedSelection()).toEqual([card.usToken]);
    const answered = await card.submit("cb-first-fail-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
  });
});
