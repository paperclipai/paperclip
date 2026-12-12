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
});
