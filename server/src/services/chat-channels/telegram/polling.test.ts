import { describe, expect, it, vi } from "vitest";
import {
  createPaperclipChatSdkState,
  type ChatSdkStatePersistence,
  type ChatSdkStateRecord,
} from "../../chat-sdk-state.js";
import { matchesExpectedRuntimeContext } from "../../chat-channels.js";
import {
  isLeasedChatEndpoint,
  leasedChatProvider,
  receiverLeaseKey,
} from "../runtime/receiver-policy.js";
import {
  createTelegramPolledUpdateHandler,
  handleTelegramPollingFatalError,
  TELEGRAM_ALLOWED_UPDATES,
  TELEGRAM_POLLING_OFFSET_KEY,
  TelegramPollingLoop,
} from "./polling.js";

function createMemoryPersistence(): ChatSdkStatePersistence {
  const store = new Map<string, ChatSdkStateRecord>();
  const keyOf = (companyId: string, endpointId: string, key: string) =>
    `${companyId}:${endpointId}:${key}`;
  return {
    async read(scope, key) {
      return store.get(keyOf(scope.companyId, scope.endpointId, key)) ?? null;
    },
    async compareAndSet(input) {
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

async function readStoredOffset(
  persistence: ChatSdkStatePersistence,
  companyId: string,
  endpointId: string,
): Promise<number | null> {
  const state = createPaperclipChatSdkState({
    companyId,
    endpointId,
    persistence,
  });
  await state.connect();
  return state.get<number>(TELEGRAM_POLLING_OFFSET_KEY);
}

describe("TelegramPollingLoop", () => {
  it("advances durable offset only after update acceptance and sends allowed_updates", async () => {
    const persistence = createMemoryPersistence();
    const receivedBodies: Array<Record<string, unknown>> = [];
    const seenIds: number[] = [];
    let pollCount = 0;

    let loop!: TelegramPollingLoop;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      receivedBodies.push(JSON.parse(String(init?.body ?? "{}")));
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 101, message: { text: "first" } },
              { update_id: 102, message: { text: "second" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Second poll verifies offset was advanced to 103, then stops cleanly.
      void loop.stop();
      return new Response(JSON.stringify({ ok: true, result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    loop = new TelegramPollingLoop({
      botToken: "123456:test-token",
      companyId: "company-1",
      endpointId: "endpoint-1",
      persistence,
      fetchImpl,
      pollTimeoutSeconds: 1,
      assertOwned: async () => true,
      onUpdate: async (update) => {
        seenIds.push(update.update_id);
        return true;
      },
    });

    loop.start();
    await vi.waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(2));
    await loop.stop();

    expect(seenIds).toEqual([101, 102]);
    expect(receivedBodies[0]).toMatchObject({
      allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
    });
    expect(receivedBodies[0]).not.toHaveProperty("offset");
    expect(receivedBodies[1]).toMatchObject({ offset: 103 });
    expect(
      await readStoredOffset(persistence, "company-1", "endpoint-1"),
    ).toBe(103);
  });

  it("does not advance offset when onUpdate fails and stops when ownership is lost", async () => {
    const persistence = createMemoryPersistence();
    let owned = true;
    let attempts = 0;

    const fetchImpl = vi.fn(async () => {
      attempts += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          result: [{ update_id: 500, message: { text: "retry me" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const loop = new TelegramPollingLoop({
      botToken: "123456:test-token",
      companyId: "company-1",
      endpointId: "endpoint-1",
      persistence,
      fetchImpl,
      pollTimeoutSeconds: 1,
      assertOwned: async () => owned,
      onUpdate: async () => {
        owned = false;
        return false;
      },
    });

    loop.start();
    await vi.waitFor(() => expect(attempts).toBe(1));
    await loop.stop();

    expect(
      await readStoredOffset(persistence, "company-1", "endpoint-1"),
    ).toBeNull();
  });

  it("keeps the offset for N-1 permanent rejections, skips on the Nth, and does not count thrown transient errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const persistence = createMemoryPersistence();
    const persistedOffset = () =>
      readStoredOffset(persistence, "c-poison", "e-poison");

    const poisonOutcomes: Array<"reject" | "throw"> = [
      "reject",
      "throw",
      "reject",
      "reject",
      "throw",
      "reject",
      "reject",
    ];
    const permanentRejectionLimit = poisonOutcomes.filter(
      (outcome) => outcome === "reject",
    ).length;
    const offsetAtPoisonDelivery: Array<number | null> = [];
    const requestOffsets: Array<number | undefined> = [];
    let poisonDeliveries = 0;
    let offsetWhenNextUpdateArrived: number | null | undefined;
    let loop!: TelegramPollingLoop;

    const ok = (result: unknown[]) =>
      new Response(JSON.stringify({ ok: true, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { offset?: number };
      requestOffsets.push(body.offset);
      if (body.offset === undefined) {
        return ok([{ update_id: 900, message: { text: "poison" } }]);
      }
      if (body.offset === 901) {
        return ok([{ update_id: 901, message: { text: "next" } }]);
      }
      void loop.stop();
      return ok([]);
    }) as unknown as typeof globalThis.fetch;

    try {
      loop = new TelegramPollingLoop({
        botToken: "123456:test-token",
        companyId: "c-poison",
        endpointId: "e-poison",
        persistence,
        fetchImpl,
        pollTimeoutSeconds: 1,
        assertOwned: async () => true,
        onUpdate: async (update) => {
          if (update.update_id === 900) {
            offsetAtPoisonDelivery.push(await persistedOffset());
            const outcome = poisonOutcomes[poisonDeliveries];
            poisonDeliveries += 1;
            if (outcome === "throw") {
              throw new Error("Telegram ingress returned 503");
            }
            return false;
          }
          offsetWhenNextUpdateArrived = await persistedOffset();
          return true;
        },
      });
      loop.start();

      let backoffsAdvanced = 0;
      while (!requestOffsets.includes(902)) {
        expect(backoffsAdvanced).toBeLessThan(20);
        await vi.waitFor(() =>
          expect(
            requestOffsets.includes(902) || vi.getTimerCount() > 0,
          ).toBe(true),
        );
        if (requestOffsets.includes(902)) break;
        const requestsWhileParked = requestOffsets.length;
        await vi.advanceTimersByTimeAsync(500);
        expect(requestOffsets.length).toBe(requestsWhileParked);
        await vi.advanceTimersToNextTimerAsync();
        backoffsAdvanced += 1;
      }
      await loop.stop();

      expect(permanentRejectionLimit).toBe(5);
      expect(poisonDeliveries).toBe(poisonOutcomes.length);
      expect(offsetAtPoisonDelivery).toEqual(poisonOutcomes.map(() => null));
      expect(requestOffsets.slice(0, poisonOutcomes.length)).toEqual(
        poisonOutcomes.map(() => undefined),
      );
      expect(requestOffsets[poisonOutcomes.length]).toBe(901);
      expect(offsetWhenNextUpdateArrived).toBe(901);
      expect(await persistedOffset()).toBe(902);
      expect(backoffsAdvanced).toBe(poisonOutcomes.length - 1);
    } finally {
      await loop?.stop();
      vi.useRealTimers();
    }
  });

  it("stops cleanly on fatal 401 unauthorized response", async () => {
    const persistence = createMemoryPersistence();
    const onFatalError = vi.fn();

    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({ ok: false, description: "Unauthorized" }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const loop = new TelegramPollingLoop({
      botToken: "123456:bad-token",
      companyId: "company-1",
      endpointId: "endpoint-1",
      persistence,
      fetchImpl,
      pollTimeoutSeconds: 1,
      assertOwned: async () => true,
      onUpdate: async () => true,
      onFatalError,
    });

    loop.start();
    await vi.waitFor(() => expect(onFatalError).toHaveBeenCalledWith(401, "Unauthorized"));
    await loop.stop();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("wraps polled updates with Telegram secret header and lifecycle dispatch", async () => {
    const handleWebhook = vi.fn(async (request: Request) => {
      expect(request.headers.get("x-telegram-bot-api-secret-token")).toBe(
        "secret-123",
      );
      return new Response("ok", { status: 200 });
    });
    const applyProviderLifecycleEffects = vi.fn(async () => undefined);
    const recordLifecycleDelivery = vi.fn(async () => undefined);

    const handler = createTelegramPolledUpdateHandler({
      endpoint: {
        id: "ep-1",
        publicId: "pub-1",
        botExternalId: "999",
      } as never,
      webhookSecret: "secret-123",
      assertOwned: async () => true,
      getCurrentRuntime: () => ({
        handleWebhook,
        acceptsProviderScope: () => true,
      }),
      applyProviderLifecycleEffects,
      recordLifecycleDelivery,
    });

    const accepted = await handler({
      update_id: 77,
      message: { message_id: 1, text: "hi" },
    });
    expect(accepted).toBe(true);
    expect(handleWebhook).toHaveBeenCalledTimes(1);
    expect(applyProviderLifecycleEffects).toHaveBeenCalledTimes(1);
  });

  it("skips runtime invalidation when a fatal polling callback has a stale context", async () => {
    const invalidateRuntime = vi.fn(async () => true);
    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    };
    const staleContext = {
      credentialFingerprint: "old-fp",
      generation: 1,
      localEpoch: 1,
      version: "1:old-fp:1",
    };

    await handleTelegramPollingFatalError(fakeDb as never, {
      endpointId: "ep-reconnected",
      status: 401,
      description: "Unauthorized",
      context: staleContext as never,
      runtimeCallbackEndpoint: async () => null,
      invalidateRuntime,
    });

    expect(invalidateRuntime).not.toHaveBeenCalled();
  });

  it("passes the failing runtime context to invalidateRuntime when the fatal callback is still current", async () => {
    const invalidateRuntime = vi.fn(async () => true);
    const updates: Array<Record<string, unknown>> = [];
    const fakeTx = {
      execute: vi.fn(async () => undefined),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
          },
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx),
    };
    const currentContext = {
      credentialFingerprint: "fp-current",
      generation: 2,
      localEpoch: 1,
      version: "2:fp-current:1",
    };

    await handleTelegramPollingFatalError(fakeDb as never, {
      endpointId: "ep-active",
      status: 401,
      description: "Unauthorized",
      context: currentContext as never,
      runtimeCallbackEndpoint: async () =>
        ({
          id: "ep-active",
          companyId: "company-1",
          connectionId: "conn-1",
        }) as never,
      invalidateRuntime,
    });

    expect(updates).toHaveLength(2);
    expect(invalidateRuntime).toHaveBeenCalledTimes(1);
    expect(invalidateRuntime).toHaveBeenCalledWith("ep-active", currentContext);
  });

  it("refuses to invalidate a replacement runtime when context A races behind runtime B", () => {
    const runtimeA = { id: "runtime-a" } as never;
    const runtimeB = { id: "runtime-b" } as never;
    const contextA = {
      credentialFingerprint: "fp-a",
      generation: 1,
      localEpoch: 1,
      version: "1:fp-a:1",
      endpointRuntime: runtimeA,
    };
    const contextB = {
      credentialFingerprint: "fp-b",
      generation: 2,
      localEpoch: 2,
      version: "2:fp-b:2",
      endpointRuntime: runtimeB,
    };

    // Runtime B replaced runtime A after context A's DB check: every identity
    // dimension independently blocks stale invalidation.
    expect(
      matchesExpectedRuntimeContext(
        {
          endpointRuntime: runtimeB,
          version: contextA.version,
          ownershipContext: contextA,
        },
        contextA,
      ),
    ).toBe(false);
    expect(
      matchesExpectedRuntimeContext(
        {
          endpointRuntime: runtimeA,
          version: contextB.version,
          ownershipContext: contextA,
        },
        contextA,
      ),
    ).toBe(false);
    expect(
      matchesExpectedRuntimeContext(
        {
          endpointRuntime: runtimeA,
          version: contextA.version,
          ownershipContext: contextB,
        },
        contextA,
      ),
    ).toBe(false);

    // Current context B matches and is allowed to invalidate.
    expect(
      matchesExpectedRuntimeContext(
        {
          endpointRuntime: runtimeB,
          version: contextB.version,
          ownershipContext: contextB,
        },
        contextB,
      ),
    ).toBe(true);
  });

  it("derives leased receiver predicates from one coherent transport policy", () => {
    expect(receiverLeaseKey("telegram")).toBe("telegram_polling_runtime");
    expect(leasedChatProvider("discord")).toBe(true);
    expect(leasedChatProvider("imessage-photon")).toBe(true);
    expect(leasedChatProvider("telegram")).toBe(false);
    expect(isLeasedChatEndpoint({ provider: "telegram", setup: { telegramTransport: "webhook" } })).toBe(false);
    expect(isLeasedChatEndpoint({ provider: "telegram", setup: { telegramTransport: "long_polling" } })).toBe(true);
  });

  it("backs off exponentially when getUpdates returns 200 but onUpdate repeatedly throws", async () => {
    vi.useFakeTimers();
    const persistence = createMemoryPersistence();
    const requestTimes: number[] = [];
    let loop: TelegramPollingLoop | null = null;
    try {
      const fetchImpl = vi.fn(async () => {
        requestTimes.push(Date.now());
        if (requestTimes.length >= 4) {
          void loop?.stop();
          return new Response(JSON.stringify({ ok: true, result: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 500, message: { text: "transient fail" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof globalThis.fetch;

      loop = new TelegramPollingLoop({
        botToken: "123456:test-token",
        companyId: "c-backoff",
        endpointId: "e-backoff",
        persistence,
        fetchImpl,
        pollTimeoutSeconds: 1,
        assertOwned: async () => true,
        onUpdate: async () => {
          throw new Error("Transient Telegram polled-update ingress error (503)");
        },
      });
      loop.start();
      for (let i = 0; i < 3; i += 1) {
        await vi.waitFor(() => expect(requestTimes.length).toBeGreaterThanOrEqual(i + 1));
        await vi.advanceTimersToNextTimerAsync();
      }
      await vi.waitFor(() => expect(requestTimes.length).toBeGreaterThanOrEqual(4));
      await loop.stop();

      const gaps = [
        requestTimes[1]! - requestTimes[0]!,
        requestTimes[2]! - requestTimes[1]!,
        requestTimes[3]! - requestTimes[2]!,
      ];
      expect(gaps).toEqual([1_000, 2_000, 4_000]);
    } finally {
      await loop?.stop();
      vi.useRealTimers();
    }
  });

  it("retries loadOffset failures instead of resetting offset to undefined", async () => {
    vi.useFakeTimers();
    let readAttempts = 0;
    const seenOffsets: Array<number | undefined> = [];
    const basePersistence = createMemoryPersistence();
    const state = createPaperclipChatSdkState({
      companyId: "c-offset",
      endpointId: "e-offset",
      persistence: basePersistence,
    });
    await state.connect();
    await state.set(TELEGRAM_POLLING_OFFSET_KEY, 4242);

    const flakyPersistence: ChatSdkStatePersistence = {
      ...basePersistence,
      read: async (scope, key) => {
        readAttempts += 1;
        if (readAttempts === 1) {
          throw new Error("temporary db blip");
        }
        return basePersistence.read(scope, key);
      },
    };
    let loop: TelegramPollingLoop | null = null;
    try {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { offset?: number };
        seenOffsets.push(body.offset);
        void loop?.stop();
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof globalThis.fetch;

      loop = new TelegramPollingLoop({
        botToken: "123456:test-token",
        companyId: "c-offset",
        endpointId: "e-offset",
        persistence: flakyPersistence,
        fetchImpl,
        pollTimeoutSeconds: 1,
        assertOwned: async () => true,
        onUpdate: async () => true,
      });
      loop.start();
      await vi.waitFor(() => expect(readAttempts).toBe(1));
      expect(seenOffsets).toEqual([]);
      await vi.advanceTimersToNextTimerAsync();
      await vi.waitFor(() => expect(seenOffsets).toEqual([4242]));
      await loop.stop();
    } finally {
      await loop?.stop();
      vi.useRealTimers();
    }
  });

  it("redacts Telegram bot tokens from handleTelegramPollingFatalError health messages", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const fakeTx = {
      execute: vi.fn(async () => undefined),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
          },
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx),
    };
    const token = "123456789:AAH_secretFatalToken_0123456789abcdef-";
    await handleTelegramPollingFatalError(fakeDb as never, {
      endpointId: "ep-redact",
      status: 404,
      description: `Not Found for https://api.telegram.org/bot${token}/getUpdates`,
      context: {
        credentialFingerprint: "fp-1",
        generation: 1,
        localEpoch: 1,
        version: "1:fp-1:1",
      } as never,
      runtimeCallbackEndpoint: async () =>
        ({
          id: "ep-redact",
          companyId: "company-1",
          connectionId: "conn-1",
        }) as never,
      invalidateRuntime: async () => true,
    });
    expect(updates).toHaveLength(2);
    for (const row of updates) {
      expect(String(row.healthMessage)).not.toContain("AAH_secretFatalToken");
      expect(String(row.lastError)).not.toContain("AAH_secretFatalToken");
    }
  });
});
