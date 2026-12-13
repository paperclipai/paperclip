import { and, eq, sql } from "drizzle-orm";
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
import {
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  fakeTelegramFetch,
  type TestDb,
} from "./providers.js";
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
    const euOption = (
      pub!.payload as {
        card?: { selection?: { options: Array<{ actionId: string; label: string }> } };
      }
    ).card?.selection?.options.find((option) => option.label.includes("EU West"));
    expect(usOption).toBeDefined();
    expect(euOption).toBeDefined();
    const toggleUs = actions.find(
      (a) =>
        a.kind === "telegram_card_control" &&
        a.payload.control === "toggle" &&
        a.payload.optionToken === usOption!.actionId,
    );
    const toggleEu = actions.find(
      (a) =>
        a.kind === "telegram_card_control" &&
        a.payload.control === "toggle" &&
        a.payload.optionToken === euOption!.actionId,
    );
    expect(pub).toBeDefined();
    expect(submitAction).toBeDefined();
    expect(toggleUs).toBeDefined();
    expect(toggleEu).toBeDefined();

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
    const submitOn = async (
      callbacks: typeof ctx.callbacks,
      callbackId: string,
    ) => {
      await callbacks.onAction!(
        callbackEvent(submitAction!.providerActionId, callbackId),
      );
      const [row] = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, question.id));
      return row!;
    };
    const submit = (callbackId: string) => submitOn(ctx.callbacks, callbackId);
    return {
      pub: pub!,
      toggleUs: toggleUs!,
      toggleEu: toggleEu!,
      usToken: toggleUs!.payload.optionToken as string,
      euToken: toggleEu!.payload.optionToken as string,
      tap: (callbackId: string) =>
        callbackEvent(toggleUs!.providerActionId, callbackId),
      tapEu: (callbackId: string) =>
        callbackEvent(toggleEu!.providerActionId, callbackId),
      cardVersion: async () => (await cardRow())?.version ?? 0,
      renderRecordVersion,
      savedSelection,
      expireCallbackLease,
      submit,
      submitOn,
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

  async function attachPeerInstance(ctx: TelegramChaosDm) {
    const peer = h.createService(
      new FakeChatSdkRuntime(),
      fakeTelegramFetch() as typeof globalThis.fetch,
    );
    await peer.service.handleWebhook(
      ctx.endpoint.publicId,
      "telegram",
      new Request("http://localhost/webhook", { method: "POST", body: "{}" }),
    );
    const callbacks = peer.runtime.configurations.get(ctx.endpoint.id)!.callbacks;
    const providerRuntime = peer.runtime.get(ctx.endpoint.id)!;
    return { callbacks, providerRuntime };
  }

  async function pauseFirstEdit(ctx: TelegramChaosDm) {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    ctx.providerRuntime.editHook = async () => {
      started();
      await gate;
    };
    return {
      started: startedPromise,
      release: () => {
        ctx.providerRuntime.editHook = undefined;
        release();
      },
    };
  }

  it("does not submit an unseen choice after a failed retry during an abandoned render lease while preserving visible choices", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);

    await ctx.callbacks.onAction!(card.tap("cb-visible-us-1"));
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");

    const hung = await pauseFirstEdit(ctx);
    const abandonedDelivery = ctx.callbacks.onAction!(
      card.tapEu("cb-abandoned-eu-1"),
    );
    try {
      await hung.started;
      await card.expireCallbackLease("cb-abandoned-eu-1");

      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      try {
        await peer.callbacks.onAction!(card.tapEu("cb-abandoned-eu-1"));
      } finally {
        peer.providerRuntime.editError = null;
      }

      expect(await card.savedSelection()).toEqual([card.usToken, card.euToken]);
      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      try {
        const pendingWhileDown = await card.submitOn(
          peer.callbacks,
          "cb-abandoned-submit-down-1",
        );
        expect(pendingWhileDown.status).toBe("pending");
      } finally {
        peer.providerRuntime.editError = null;
      }

      peer.providerRuntime.edits.length = 0;
      const pendingReconcile = await card.submitOn(
        peer.callbacks,
        "cb-abandoned-submit-reconcile-1",
      );
      expect(pendingReconcile.status).toBe("pending");
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ EU West",
      );

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-abandoned-submit-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"us"');
      expect(JSON.stringify(answered.result)).toContain('"eu"');
    } finally {
      hung.release();
      await Promise.resolve(abandonedDelivery).catch(() => undefined);
    }
  });

  it("keeps an unseen choice out of Submit until a slow cross-instance render finishes, then submits it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);
    ctx.providerRuntime.edits.length = 0;

    const slow = await pauseFirstEdit(ctx);
    const firstDelivery = ctx.callbacks.onAction!(card.tap("cb-cross-live-1"));
    try {
      await slow.started;
      await card.expireCallbackLease("cb-cross-live-1");

      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      try {
        await peer.callbacks.onAction!(card.tap("cb-cross-live-1"));
        expect(await card.savedSelection()).toEqual([card.usToken]);
        ctx.providerRuntime.posts.length = 0;
        const pending = await card.submitOn(
          peer.callbacks,
          "cb-cross-early-submit-1",
        );
        expect(pending.status).toBe("pending");
        expect(
          ctx.providerRuntime.posts.some((m) =>
            m.text.includes("Could not update the card in Telegram"),
          ),
        ).toBe(true);
      } finally {
        peer.providerRuntime.editError = null;
      }

      slow.release();
      await firstDelivery;
      expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-cross-after-render-submit-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"us"');
    } finally {
      slow.release();
      await Promise.resolve(firstDelivery).catch(() => undefined);
    }
  });

  it("lets a later healthy retry recover an unrendered choice after a failed retry during an abandoned lease", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);

    const hung = await pauseFirstEdit(ctx);
    const abandonedDelivery = ctx.callbacks.onAction!(
      card.tap("cb-retry-recover-1"),
    );
    try {
      await hung.started;
      await card.expireCallbackLease("cb-retry-recover-1");

      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      try {
        await peer.callbacks.onAction!(card.tap("cb-retry-recover-1"));
        const pending = await card.submitOn(
          peer.callbacks,
          "cb-retry-recover-early-submit-1",
        );
        expect(pending.status).toBe("pending");
      } finally {
        peer.providerRuntime.editError = null;
      }

      peer.providerRuntime.edits.length = 0;
      await peer.callbacks.onAction!(card.tap("cb-retry-recover-1"));
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-retry-recover-submit-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"us"');
    } finally {
      hung.release();
      await Promise.resolve(abandonedDelivery).catch(() => undefined);
    }
  });

  it("blocks Submit and reconciles instead of dropping a visible checked option when an uncheck edit hangs", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);

    await ctx.callbacks.onAction!(card.tap("cb-uncheck-hang-us-1"));
    await ctx.callbacks.onAction!(card.tapEu("cb-uncheck-hang-eu-1"));
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ EU West");

    const hung = await pauseFirstEdit(ctx);
    const uncheckDelivery = ctx.callbacks.onAction!(
      card.tap("cb-uncheck-hang-drop-us-1"),
    );
    try {
      await hung.started;
      expect(await card.savedSelection()).toEqual([card.euToken]);

      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      ctx.providerRuntime.posts.length = 0;
      try {
        const blockedWhileDown = await card.submitOn(
          peer.callbacks,
          "cb-uncheck-hang-submit-down-1",
        );
        expect(blockedWhileDown.status).toBe("pending");
      } finally {
        peer.providerRuntime.editError = null;
      }
      expect(
        ctx.providerRuntime.posts.some((m) =>
          m.text.includes("Could not update the card in Telegram"),
        ),
      ).toBe(true);

      peer.providerRuntime.edits.length = 0;
      const blockedReconcile = await card.submitOn(
        peer.callbacks,
        "cb-uncheck-hang-submit-reconcile-1",
      );
      expect(blockedReconcile.status).toBe("pending");
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☐ US East",
      );
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ EU West",
      );

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-uncheck-hang-submit-final-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"eu"');
      expect(JSON.stringify(answered.result)).not.toContain('"us"');
    } finally {
      hung.release();
      await Promise.resolve(uncheckDelivery).catch(() => undefined);
    }
  });

  it("keeps Submit pending until reconciled when an older out-of-order edit overwrites Telegram and its corrective pass fails", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);

    let releaseFirstEdit!: () => void;
    let firstEditStarted!: () => void;
    const firstEditGate = new Promise<void>((resolve) => {
      releaseFirstEdit = resolve;
    });
    const firstEditStartedPromise = new Promise<void>((resolve) => {
      firstEditStarted = resolve;
    });
    let ctxEditCalls = 0;
    ctx.providerRuntime.editHook = async () => {
      ctxEditCalls += 1;
      if (ctxEditCalls === 1) {
        firstEditStarted();
        await firstEditGate;
        return;
      }
      throw new Error("Telegram editMessageText timed out");
    };

    const olderDelivery = ctx.callbacks.onAction!(card.tap("cb-ooo-us-1"));
    try {
      await firstEditStartedPromise;

      await peer.callbacks.onAction!(card.tapEu("cb-ooo-eu-1"));
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ EU West",
      );

      releaseFirstEdit();
      await Promise.resolve(olderDelivery).catch(() => undefined);
      expect(ctxEditCalls).toBe(2);
      expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );
      expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☐ EU West",
      );

      peer.providerRuntime.editError = new Error(
        "Telegram editMessageText timed out",
      );
      try {
        const blockedWhileDown = await card.submitOn(
          peer.callbacks,
          "cb-ooo-submit-down-1",
        );
        expect(blockedWhileDown.status).toBe("pending");
      } finally {
        peer.providerRuntime.editError = null;
      }

      peer.providerRuntime.edits.length = 0;
      const blockedReconcile = await card.submitOn(
        peer.callbacks,
        "cb-ooo-submit-reconcile-1",
      );
      expect(blockedReconcile.status).toBe("pending");
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ US East",
      );
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain(
        "☑ EU West",
      );

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-ooo-submit-final-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"us"');
      expect(JSON.stringify(answered.result)).toContain('"eu"');
    } finally {
      ctx.providerRuntime.editHook = undefined;
      releaseFirstEdit();
      await Promise.resolve(olderDelivery).catch(() => undefined);
    }
  });

  it("blocks Submit and reconciles instead of omitting a newly checked option when saving the confirmed render snapshot fails", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    const peer = await attachPeerInstance(ctx);

    await ctx.callbacks.onAction!(card.tap("cb-add-persist-us-1"));
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");

    const renderedKey = cardRenderedStorageKey(card.pub.id);
    const fnName = `fail_tg_render_${card.pub.id.replace(/[^a-z0-9]/gi, "").slice(0, 16)}`;
    const trigName = `trg_${fnName}`;
    const installPersistFault = async () => {
      await db.execute(
        sql.raw(`
          CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
          BEGIN
            IF NEW.state_key = '${renderedKey}' THEN
              RAISE EXCEPTION 'simulated confirmed render write failure';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `),
      );
      await db.execute(
        sql.raw(`
          CREATE TRIGGER ${trigName}
          BEFORE INSERT OR UPDATE ON chat_sdk_state
          FOR EACH ROW EXECUTE FUNCTION ${fnName}();
        `),
      );
    };
    const clearPersistFault = async () => {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigName} ON chat_sdk_state;`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fnName}();`));
    };

    try {
      ctx.providerRuntime.editHook = async () => {
        await installPersistFault();
      };
      ctx.providerRuntime.posts.length = 0;
      await ctx.callbacks.onAction!(card.tapEu("cb-add-persist-eu-1"));
      ctx.providerRuntime.editHook = undefined;

      expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
      expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ EU West");
      expect(await card.savedSelection()).toEqual([card.usToken, card.euToken]);
      expect(
        ctx.providerRuntime.posts.some((m) =>
          m.text.includes("Could not update the card in Telegram"),
        ),
      ).toBe(true);

      const blockedWhileStoreDown = await card.submitOn(
        peer.callbacks,
        "cb-add-persist-submit-down-1",
      );
      expect(blockedWhileStoreDown.status).toBe("pending");

      await clearPersistFault();
      peer.providerRuntime.edits.length = 0;
      const blockedReconcile = await card.submitOn(
        peer.callbacks,
        "cb-add-persist-submit-reconcile-1",
      );
      expect(blockedReconcile.status).toBe("pending");
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
      expect(peer.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ EU West");

      const answered = await card.submitOn(
        peer.callbacks,
        "cb-add-persist-submit-final-1",
      );
      expect(answered.status).toBe("answered");
      expect(JSON.stringify(answered.result)).toContain('"us"');
      expect(JSON.stringify(answered.result)).toContain('"eu"');
    } finally {
      ctx.providerRuntime.editHook = undefined;
      await clearPersistFault().catch(() => undefined);
    }
  });
});
