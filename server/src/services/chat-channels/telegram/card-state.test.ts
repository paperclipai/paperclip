import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatSdkStatePersistence,
  ChatSdkStateRecord,
} from "../../chat-sdk-state.js";
import {
  cardRenderedStorageKey,
  createTelegramCardState,
  TELEGRAM_CARD_RENDER_ATTEMPT_TTL_MS,
  TelegramCardRenderPersistError,
} from "./card-state.js";
import type { TelegramCardState } from "./interaction-cards.js";

function createMemoryPersistence(
  options: {
    failRenderedReads?: () => boolean;
    failRenderedWrites?: () => "throw" | "cas_conflict" | false;
  } = {},
): ChatSdkStatePersistence {
  const store = new Map<string, ChatSdkStateRecord>();
  const keyOf = (companyId: string, endpointId: string, key: string) =>
    `${companyId}:${endpointId}:${key}`;
  return {
    async read(scope, key) {
      if (key.startsWith("telegram-card-rendered:") && options.failRenderedReads?.()) {
        throw new Error("state store unavailable");
      }
      return store.get(keyOf(scope.companyId, scope.endpointId, key)) ?? null;
    },
    async compareAndSet(input) {
      if (input.key.startsWith("telegram-card-rendered:")) {
        const mode = options.failRenderedWrites?.();
        if (mode === "throw") {
          throw new Error("state store write failed");
        }
        if (mode === "cas_conflict") {
          return false;
        }
      }
      const fullKey = keyOf(input.companyId, input.endpointId, input.key);
      const current = store.get(fullKey) ?? null;
      if (input.expectedVersion === null) {
        if (current !== null) return false;
      } else if (!current || current.version !== input.expectedVersion) {
        return false;
      }
      store.set(fullKey, {
        value: input.value,
        expiresAt: input.expiresAt,
        version: (current?.version ?? 0) + 1,
      });
      return true;
    },
    async deleteIfVersion(input) {
      const fullKey = keyOf(input.companyId, input.endpointId, input.key);
      const current = store.get(fullKey) ?? null;
      if (!current || current.version !== input.expectedVersion) return false;
      store.delete(fullKey);
      return true;
    },
  };
}

const payload = {
  text: "Pick options",
  card: {
    body: "Pick options",
    selection: {
      multiple: true,
      options: [
        { actionId: "tok_a", label: "Alpha" },
        { actionId: "tok_b", label: "Beta" },
      ],
      submitActionId: "tok_submit",
      submitLabel: "Submit",
    },
    actions: [],
  },
} as const;

function toggle(token: string) {
  return (state: TelegramCardState): TelegramCardState => {
    const selected = new Set(state.selectedActionIds ?? []);
    if (selected.has(token)) selected.delete(token);
    else selected.add(token);
    return { ...state, selectedActionIds: [...selected] };
  };
}

function gatedThread() {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const rendered: string[] = [];
  return {
    rendered,
    release,
    started: startedPromise,
    thread: {
      id: "telegram:-100123:7",
      adapter: {
        async editMessage(
          _threadId: string,
          _messageId: string,
          body: { card: unknown },
        ) {
          started();
          await gate;
          rendered.push(JSON.stringify(body.card));
        },
      },
    } as never,
  };
}

const failingThread = {
  id: "telegram:-100123:7",
  adapter: {
    async editMessage() {
      throw new Error("Telegram editMessageText timed out");
    },
  },
} as never;

const okThread = {
  id: "telegram:-100123:7",
  adapter: {
    async editMessage() {
      return undefined;
    },
  },
} as never;

describe("Telegram card state under overlapping callback delivery", () => {
  function instance(persistence: ChatSdkStatePersistence) {
    const cardState = createTelegramCardState(persistence);
    const scope = { companyId: "c1", endpointId: "e1" };
    return {
      cardState,
      apply: (publicationId: string, callbackId: string, token = "tok_a") =>
        cardState.applyCardCallbackCas({
          ...scope,
          publicationId,
          callbackId,
          initialState: () => ({ page: 0, selectedActionIds: [] }),
          apply: toggle(token),
          revert: toggle(token),
        }),
      render: (
        publicationId: string,
        update: Awaited<ReturnType<typeof cardState.applyCardCallbackCas>>,
        runtimeThread: never,
      ) =>
        cardState.syncCardMessage({
          ...scope,
          publicationId,
          payload: payload as never,
          runtimeThread,
          messageId: "-100123:55",
          initialState: update.nextState,
          initialVersion: update.writtenVersion,
          onRenderFailure: () =>
            cardState.rollbackCardCallback({ ...scope, publicationId, update }),
        }),
      selected: async (publicationId: string) =>
        (await cardState.loadCardState("c1", "e1", publicationId)).state
          ?.selectedActionIds ?? [],
      renderedSelection: (publicationId: string) =>
        cardState.loadRenderedSelection("c1", "e1", publicationId),
      wasRendered: (publicationId: string, entry: string) =>
        cardState.isCardCallbackRendered("c1", "e1", publicationId, entry),
    };
  }

  it("keeps a choice another instance is rendering when a redelivery's edit fails first", async () => {
    const persistence = createMemoryPersistence();
    const first = instance(persistence);
    const second = instance(persistence);

    const applied = await first.apply("pub-race", "cb-1");
    expect(applied.alreadyApplied).toBe(false);
    const slowEdit = gatedThread();
    const firstRender = first.render("pub-race", applied, slowEdit.thread);
    await slowEdit.started;

    const redelivery = await second.apply("pub-race", "cb-1");
    expect(redelivery.alreadyApplied).toBe(true);
    await expect(
      second.render("pub-race", redelivery, failingThread),
    ).rejects.toThrow("timed out");

    slowEdit.release();
    await firstRender;

    expect(slowEdit.rendered.at(-1)).toContain("☑ Alpha");
    expect(await first.selected("pub-race")).toEqual(["tok_a"]);
  });

  it("does not rewrite card state when a redelivery finds its callback already applied", async () => {
    const persistence = createMemoryPersistence();
    const card = instance(persistence);

    const applied = await card.apply("pub-once", "cb-1");
    const redelivery = await card.apply("pub-once", "cb-1");
    expect(redelivery.alreadyApplied).toBe(true);
    expect(redelivery.writtenVersion).toBe(applied.writtenVersion);
    expect(redelivery.nextState.selectedActionIds).toEqual(["tok_a"]);

    const secondTap = await card.apply("pub-once", "cb-2");
    expect(secondTap.alreadyApplied).toBe(false);
    expect(await card.selected("pub-once")).toEqual([]);
  });

  it("keeps a rendered choice when a later redelivery's edit fails, so separate Submit still applies it", async () => {
    const persistence = createMemoryPersistence();
    const card = instance(persistence);

    const applied = await card.apply("pub-seen", "cb-1");
    await card.render("pub-seen", applied, okThread);

    const redelivery = await card.apply("pub-seen", "cb-1");
    expect(redelivery.alreadyApplied).toBe(true);
    await expect(
      card.render("pub-seen", redelivery, failingThread),
    ).rejects.toThrow("timed out");
    expect(await card.selected("pub-seen")).toEqual(["tok_a"]);
  });

  it("keeps a redelivered choice when the render record cannot be read", async () => {
    let failReads = false;
    const persistence = createMemoryPersistence({ failRenderedReads: () => failReads });
    const card = instance(persistence);

    await card.apply("pub-unknown", "cb-1");
    const redelivery = await card.apply("pub-unknown", "cb-1");
    failReads = true;
    expect(
      await card.cardState.rollbackCardCallback({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "pub-unknown",
        update: redelivery,
      }),
    ).toBe(false);
    expect(await card.selected("pub-unknown")).toEqual(["tok_a"]);
  });

  it("reverts a redelivered choice when the original delivery never started rendering", async () => {
    const persistence = createMemoryPersistence();
    const card = instance(persistence);

    await card.apply("pub-lost", "cb-1");
    const redelivery = await card.apply("pub-lost", "cb-1");
    expect(redelivery.alreadyApplied).toBe(true);
    await expect(
      card.render("pub-lost", redelivery, failingThread),
    ).rejects.toThrow("timed out");
    expect(await card.selected("pub-lost")).toEqual([]);

    const retry = await card.apply("pub-lost", "cb-1");
    expect(retry.alreadyApplied).toBe(false);
    expect(await card.selected("pub-lost")).toEqual(["tok_a"]);
  });

  it("reverts once when both overlapping renders fail, so the unseen choice is not submittable", async () => {
    const persistence = createMemoryPersistence();
    const first = instance(persistence);
    const second = instance(persistence);

    const applied = await first.apply("pub-both", "cb-1");
    let failFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      failFirst = resolve;
    });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const slowFailing = {
      id: "telegram:-100123:7",
      adapter: {
        async editMessage() {
          firstStarted();
          await firstGate;
          throw new Error("Telegram editMessageText timed out");
        },
      },
    } as never;
    const firstRender = first.render("pub-both", applied, slowFailing);
    await started;

    const redelivery = await second.apply("pub-both", "cb-1");
    await expect(
      second.render("pub-both", redelivery, failingThread),
    ).rejects.toThrow("timed out");
    expect(await second.selected("pub-both")).toEqual(["tok_a"]);

    failFirst();
    await expect(firstRender).rejects.toThrow("timed out");
    expect(await first.selected("pub-both")).toEqual([]);

    const retry = await first.apply("pub-both", "cb-1");
    expect(retry.alreadyApplied).toBe(false);
    expect(await first.selected("pub-both")).toEqual(["tok_a"]);
  });

  it("rolls back a fresh delivery whose edit fails when no render showed it, so the callback can apply again", async () => {
    const persistence = createMemoryPersistence();
    const card = instance(persistence);

    const applied = await card.apply("pub-unseen", "cb-1");
    await expect(
      card.render("pub-unseen", applied, failingThread),
    ).rejects.toThrow("timed out");
    expect(await card.selected("pub-unseen")).toEqual([]);

    const retry = await card.apply("pub-unseen", "cb-1");
    expect(retry.alreadyApplied).toBe(false);
    expect(retry.appliedEntry).not.toBe(applied.appliedEntry);
    expect(await card.selected("pub-unseen")).toEqual(["tok_a"]);
  });

  it("keeps a fresh delivery's choice when its edit fails after another render showed it", async () => {
    const persistence = createMemoryPersistence();
    const first = instance(persistence);
    const second = instance(persistence);

    const applied = await first.apply("pub-shown", "cb-1");
    const redelivery = await second.apply("pub-shown", "cb-1");
    await second.render("pub-shown", redelivery, okThread);

    await expect(
      first.render("pub-shown", applied, failingThread),
    ).rejects.toThrow("timed out");
    expect(await first.selected("pub-shown")).toEqual(["tok_a"]);
  });

  it("keeps a later selection when an earlier delivery's edit fails", async () => {
    const persistence = createMemoryPersistence();
    const first = instance(persistence);
    const second = instance(persistence);

    const earlier = await first.apply("pub-later", "cb-1", "tok_a");
    const later = await second.apply("pub-later", "cb-2", "tok_b");
    expect(later.nextState.selectedActionIds).toEqual(["tok_a", "tok_b"]);

    await expect(
      first.render("pub-later", earlier, failingThread),
    ).rejects.toThrow("timed out");
    expect(await first.selected("pub-later")).toEqual(["tok_a", "tok_b"]);
  });

  describe("with an abandoned render attempt", () => {
    const telegramEditWorstCaseMs = 3 * 45_000;

    afterEach(() => {
      vi.useRealTimers();
    });

    async function crashMidRender(publicationId: string) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
      const persistence = createMemoryPersistence();
      const crashed = instance(persistence);
      const survivor = instance(persistence);
      const applied = await crashed.apply(publicationId, "cb-1");
      const hungEdit = gatedThread();
      void crashed.render(publicationId, applied, hungEdit.thread);
      await hungEdit.started;
      return { survivor };
    }

    it("rolls back an unseen choice once the attempt outlives the live render window", async () => {
      const { survivor } = await crashMidRender("pub-abandoned");
      vi.setSystemTime(
        Date.now() + TELEGRAM_CARD_RENDER_ATTEMPT_TTL_MS + 1_000,
      );

      const redelivery = await survivor.apply("pub-abandoned", "cb-1");
      expect(redelivery.alreadyApplied).toBe(true);
      await expect(
        survivor.render("pub-abandoned", redelivery, failingThread),
      ).rejects.toThrow("timed out");
      expect(await survivor.selected("pub-abandoned")).toEqual([]);

      const retry = await survivor.apply("pub-abandoned", "cb-1");
      expect(retry.alreadyApplied).toBe(false);
      expect(await survivor.selected("pub-abandoned")).toEqual(["tok_a"]);
    });

    it("keeps the choice while another instance's edit can still be within Telegram's worst-case edit time", async () => {
      expect(TELEGRAM_CARD_RENDER_ATTEMPT_TTL_MS).toBeGreaterThan(
        telegramEditWorstCaseMs,
      );
      const { survivor } = await crashMidRender("pub-live");
      vi.setSystemTime(Date.now() + telegramEditWorstCaseMs);

      const redelivery = await survivor.apply("pub-live", "cb-1");
      await expect(
        survivor.render("pub-live", redelivery, failingThread),
      ).rejects.toThrow("timed out");
      expect(await survivor.selected("pub-live")).toEqual(["tok_a"]);
      expect(await survivor.renderedSelection("pub-live")).toBeNull();
      expect(
        await survivor.wasRendered("pub-live", redelivery.appliedEntry!),
      ).toBe(false);
    });

    it("preserves prior confirmed selections and empty rendered selections across abandoned attempts", async () => {
      const persistence = createMemoryPersistence();
      const first = instance(persistence);
      const second = instance(persistence);

      const tapA = await first.apply("pub-confirmed", "cb-a", "tok_a");
      await first.render("pub-confirmed", tapA, okThread);
      expect(await first.renderedSelection("pub-confirmed")).toEqual(["tok_a"]);
      expect(await first.wasRendered("pub-confirmed", tapA.appliedEntry!)).toBe(
        true,
      );

      const tapB = await first.apply("pub-confirmed", "cb-b", "tok_b");
      const hungEdit = gatedThread();
      const slowRender = first.render("pub-confirmed", tapB, hungEdit.thread);
      await hungEdit.started;

      const redeliveryB = await second.apply("pub-confirmed", "cb-b", "tok_b");
      await expect(
        second.render("pub-confirmed", redeliveryB, failingThread),
      ).rejects.toThrow("timed out");
      expect(await second.selected("pub-confirmed")).toEqual(["tok_a", "tok_b"]);
      expect(await second.renderedSelection("pub-confirmed")).toEqual([
        "tok_a",
      ]);
      expect(
        await second.wasRendered("pub-confirmed", redeliveryB.appliedEntry!),
      ).toBe(false);

      hungEdit.release();
      await slowRender;
      expect(await second.renderedSelection("pub-confirmed")).toEqual([
        "tok_a",
        "tok_b",
      ]);
      expect(
        await second.wasRendered("pub-confirmed", redeliveryB.appliedEntry!),
      ).toBe(true);

      const uncheckA = await first.apply("pub-empty", "cb-e1", "tok_a");
      await first.render("pub-empty", uncheckA, okThread);
      const uncheckA2 = await first.apply("pub-empty", "cb-e2", "tok_a");
      await first.render("pub-empty", uncheckA2, okThread);
      expect(await first.renderedSelection("pub-empty")).toEqual([]);
    });

    it("fails loudly and never submits an unchecked option when saving the confirmed snapshot fails", async () => {
      let writeMode: "throw" | "cas_conflict" | false = false;
      const persistence = createMemoryPersistence({
        failRenderedWrites: () => writeMode,
      });
      const card = instance(persistence);

      const checkA = await card.apply("pub-uncheck-persist", "cb-1", "tok_a");
      await card.render("pub-uncheck-persist", checkA, okThread);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-uncheck-persist",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a"] });

      const uncheckA = await card.apply("pub-uncheck-persist", "cb-2", "tok_a");
      writeMode = "cas_conflict";
      await expect(
        card.render("pub-uncheck-persist", uncheckA, okThread),
      ).rejects.toBeInstanceOf(TelegramCardRenderPersistError);

      expect(await card.selected("pub-uncheck-persist")).toEqual([]);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-uncheck-persist",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: uncheckA.nextState,
        targetVersion: uncheckA.writtenVersion,
      });

      writeMode = "throw";
      const retryUncheck = await card.apply(
        "pub-uncheck-persist",
        "cb-2",
        "tok_a",
      );
      await expect(
        card.render("pub-uncheck-persist", retryUncheck, okThread),
      ).rejects.toBeInstanceOf(TelegramCardRenderPersistError);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-uncheck-persist",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: retryUncheck.nextState,
        targetVersion: retryUncheck.writtenVersion,
      });

      writeMode = false;
      await card.render("pub-uncheck-persist", retryUncheck, okThread);
      expect(await card.renderedSelection("pub-uncheck-persist")).toEqual([]);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-uncheck-persist",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: [] });
    });

    it("blocks Submit instead of omitting a newly checked option when saving the confirmed snapshot fails", async () => {
      let writeMode: "throw" | "cas_conflict" | false = false;
      const persistence = createMemoryPersistence({
        failRenderedWrites: () => writeMode,
      });
      const card = instance(persistence);

      const checkFirst = await card.apply("pub-add-first-persist", "cb-af-1", "tok_a");
      writeMode = "cas_conflict";
      await expect(
        card.render("pub-add-first-persist", checkFirst, okThread),
      ).rejects.toBeInstanceOf(TelegramCardRenderPersistError);
      expect(await card.selected("pub-add-first-persist")).toEqual(["tok_a"]);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-add-first-persist",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: checkFirst.nextState,
        targetVersion: checkFirst.writtenVersion,
      });

      writeMode = false;
      const checkA = await card.apply("pub-add-persist", "cb-a-1", "tok_a");
      await card.render("pub-add-persist", checkA, okThread);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-add-persist",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a"] });

      const checkB = await card.apply("pub-add-persist", "cb-a-2", "tok_b");
      writeMode = "cas_conflict";
      await expect(
        card.render("pub-add-persist", checkB, okThread),
      ).rejects.toBeInstanceOf(TelegramCardRenderPersistError);

      expect(await card.selected("pub-add-persist")).toEqual(["tok_a", "tok_b"]);
      expect(await card.renderedSelection("pub-add-persist")).toEqual(["tok_a"]);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-add-persist",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: checkB.nextState,
        targetVersion: checkB.writtenVersion,
      });

      writeMode = "throw";
      const retryCheckB = await card.apply("pub-add-persist", "cb-a-2", "tok_b");
      await expect(
        card.render("pub-add-persist", retryCheckB, okThread),
      ).rejects.toBeInstanceOf(TelegramCardRenderPersistError);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-add-persist",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: retryCheckB.nextState,
        targetVersion: retryCheckB.writtenVersion,
      });

      writeMode = false;
      await card.render("pub-add-persist", retryCheckB, okThread);
      expect(await card.renderedSelection("pub-add-persist")).toEqual([
        "tok_a",
        "tok_b",
      ]);
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-add-persist",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a", "tok_b"] });
    });

    it("blocks Submit instead of dropping a visible check when an uncheck edit hangs", async () => {
      const persistence = createMemoryPersistence();
      const first = instance(persistence);
      const second = instance(persistence);

      const tapA = await first.apply("pub-hang-uncheck", "cb-hu-1", "tok_a");
      await first.render("pub-hang-uncheck", tapA, okThread);
      const tapB = await first.apply("pub-hang-uncheck", "cb-hu-2", "tok_b");
      await first.render("pub-hang-uncheck", tapB, okThread);
      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-hang-uncheck",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a", "tok_b"] });

      const uncheckA = await first.apply("pub-hang-uncheck", "cb-hu-3", "tok_a");
      const hungEdit = gatedThread();
      const pendingRender = first.render(
        "pub-hang-uncheck",
        uncheckA,
        hungEdit.thread,
      );
      await hungEdit.started;

      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-hang-uncheck",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: uncheckA.nextState,
        targetVersion: uncheckA.writtenVersion,
      });

      hungEdit.release();
      await pendingRender;
      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-hang-uncheck",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_b"] });
    });

    it("keeps a newer confirmed selection when an older hung render finishes later and reconciles", async () => {
      const persistence = createMemoryPersistence();
      const first = instance(persistence);
      const second = instance(persistence);

      const v1 = await first.apply("pub-order", "cb-1", "tok_a");
      let releaseV1FirstEdit!: () => void;
      let v1Started!: () => void;
      const v1Gate = new Promise<void>((resolve) => {
        releaseV1FirstEdit = resolve;
      });
      const v1StartedPromise = new Promise<void>((resolve) => {
        v1Started = resolve;
      });
      const renderedCards: string[] = [];
      let v1EditCount = 0;
      const slowV1Thread = {
        id: "telegram:-100123:7",
        adapter: {
          async editMessage(
            _threadId: string,
            _messageId: string,
            body: { card: unknown },
          ) {
            v1EditCount += 1;
            if (v1EditCount === 1) {
              v1Started();
              await v1Gate;
            }
            renderedCards.push(JSON.stringify(body.card));
          },
        },
      } as never;

      const firstRender = first.render("pub-order", v1, slowV1Thread);
      await v1StartedPromise;

      const v2 = await second.apply("pub-order", "cb-2", "tok_b");
      await second.render("pub-order", v2, okThread);
      expect(await second.renderedSelection("pub-order")).toEqual([
        "tok_a",
        "tok_b",
      ]);

      releaseV1FirstEdit();
      await firstRender;

      expect(await first.renderedSelection("pub-order")).toEqual([
        "tok_a",
        "tok_b",
      ]);
      expect(
        await first.cardState.loadConfirmedSelection("c1", "e1", "pub-order", []),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a", "tok_b"] });
      expect(renderedCards.at(-1)).toContain("☑ Alpha");
      expect(renderedCards.at(-1)).toContain("☑ Beta");
    });

    it("keeps Submit pending when an older hung render finishes after a newer edit and the corrective pass fails", async () => {
      const persistence = createMemoryPersistence();
      const first = instance(persistence);
      const second = instance(persistence);

      const v1 = await first.apply("pub-order-fail", "cb-of-1", "tok_a");
      let releaseV1FirstEdit!: () => void;
      let v1Started!: () => void;
      const v1Gate = new Promise<void>((resolve) => {
        releaseV1FirstEdit = resolve;
      });
      const v1StartedPromise = new Promise<void>((resolve) => {
        v1Started = resolve;
      });
      const renderedCards: string[] = [];
      let v1EditCount = 0;
      const slowThenFailThread = {
        id: "telegram:-100123:7",
        adapter: {
          async editMessage(
            _threadId: string,
            _messageId: string,
            body: { card: unknown },
          ) {
            v1EditCount += 1;
            if (v1EditCount === 1) {
              v1Started();
              await v1Gate;
              renderedCards.push(JSON.stringify(body.card));
              return;
            }
            throw new Error("Telegram editMessageText timed out");
          },
        },
      } as never;

      const firstRender = first.render("pub-order-fail", v1, slowThenFailThread);
      await v1StartedPromise;

      const v2 = await second.apply("pub-order-fail", "cb-of-2", "tok_b");
      await second.render("pub-order-fail", v2, okThread);

      releaseV1FirstEdit();
      await expect(firstRender).rejects.toThrow("timed out");
      expect(renderedCards.at(-1)).toContain("☑ Alpha");
      expect(renderedCards.at(-1)).toContain("☐ Beta");

      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-order-fail",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: v2.nextState,
        targetVersion: v2.writtenVersion,
      });

      await expect(
        second.render("pub-order-fail", v2, failingThread),
      ).rejects.toThrow("timed out");
      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-order-fail",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: v2.nextState,
        targetVersion: v2.writtenVersion,
      });

      await second.render("pub-order-fail", v2, okThread);
      expect(
        await second.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-order-fail",
          [],
        ),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a", "tok_b"] });
    });

    it("does not let an earlier overlapping edit clear reconcileRequired after a failed corrective pass", async () => {
      const persistence = createMemoryPersistence();
      const first = instance(persistence);
      const second = instance(persistence);

      const v1 = await first.apply("pub-epoch", "cb-ep-1", "tok_a");
      let releaseV1!: () => void;
      let v1Started!: () => void;
      const v1Gate = new Promise<void>((resolve) => {
        releaseV1 = resolve;
      });
      const v1StartedPromise = new Promise<void>((resolve) => {
        v1Started = resolve;
      });
      let v1EditCount = 0;
      const v1Thread = {
        id: "telegram:-100123:7",
        adapter: {
          async editMessage() {
            v1EditCount += 1;
            if (v1EditCount === 1) {
              v1Started();
              await v1Gate;
              return;
            }
            throw new Error("Telegram editMessageText timed out");
          },
        },
      } as never;

      const v1Render = first.render("pub-epoch", v1, v1Thread);
      await v1StartedPromise;

      const v2 = await second.apply("pub-epoch", "cb-ep-2", "tok_b");
      const v2Edit = gatedThread();
      const v2Render = second.render("pub-epoch", v2, v2Edit.thread);
      await v2Edit.started;

      releaseV1();
      await expect(v1Render).rejects.toThrow("timed out");

      v2Edit.release();
      await v2Render;

      expect(
        await second.cardState.loadConfirmedSelection("c1", "e1", "pub-epoch", []),
      ).toEqual({
        status: "pending_reconcile",
        targetState: v2.nextState,
        targetVersion: v2.writtenVersion,
      });

      await second.render("pub-epoch", v2, okThread);
      expect(
        await second.cardState.loadConfirmedSelection("c1", "e1", "pub-epoch", []),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a", "tok_b"] });
    });

    it("preserves fully rendered legacy cards that lack a selection snapshot while rejecting unrendered legacy callbacks", async () => {
      const persistence = createMemoryPersistence();
      const card = instance(persistence);

      const tapA = await card.apply("pub-legacy", "cb-leg-1", "tok_a");
      await persistence.compareAndSet({
        companyId: "c1",
        endpointId: "e1",
        key: cardRenderedStorageKey("pub-legacy"),
        expectedVersion: null,
        value: { entries: [tapA.appliedEntry!], attempts: [] },
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(
        await card.cardState.loadConfirmedSelection("c1", "e1", "pub-legacy", []),
      ).toEqual({ status: "ready", selectedActionIds: ["tok_a"] });

      const tapB = await card.apply("pub-legacy", "cb-leg-2", "tok_b");
      expect(
        await card.cardState.loadConfirmedSelection("c1", "e1", "pub-legacy", []),
      ).toEqual({
        status: "pending_reconcile",
        targetState: tapB.nextState,
        targetVersion: tapB.writtenVersion,
      });

      const uncheckA = await card.apply("pub-legacy-uncheck", "cb-lu-1", "tok_a");
      await persistence.compareAndSet({
        companyId: "c1",
        endpointId: "e1",
        key: cardRenderedStorageKey("pub-legacy-uncheck"),
        expectedVersion: null,
        value: { entries: [uncheckA.appliedEntry!], attempts: [] },
        expiresAt: new Date(Date.now() + 60_000),
      });
      const uncheckB = await card.apply("pub-legacy-uncheck", "cb-lu-2", "tok_a");
      expect(
        await card.cardState.loadConfirmedSelection(
          "c1",
          "e1",
          "pub-legacy-uncheck",
          [],
        ),
      ).toEqual({
        status: "pending_reconcile",
        targetState: uncheckB.nextState,
        targetVersion: uncheckB.writtenVersion,
      });
    });
  });
});
