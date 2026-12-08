import { describe, expect, it, vi } from "vitest";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import {
  TELEGRAM_ALLOWED_UPDATES,
  TELEGRAM_POLLING_OFFSET_KEY,
  TelegramPollingLoop,
} from "./polling.js";

function createMemoryPersistence(): ChatSdkStatePersistence {
  const store = new Map<string, unknown>();
  const keyOf = (companyId: string, endpointId: string, key: string) =>
    `${companyId}:${endpointId}:${key}`;
  return {
    async get(companyId, endpointId, key) {
      return store.get(keyOf(companyId, endpointId, key)) ?? null;
    },
    async set(companyId, endpointId, key, value) {
      store.set(keyOf(companyId, endpointId, key), value);
    },
    async setIfNotExists(companyId, endpointId, key, value) {
      const fullKey = keyOf(companyId, endpointId, key);
      if (store.has(fullKey)) return false;
      store.set(fullKey, value);
      return true;
    },
    async delete(companyId, endpointId, key) {
      store.delete(keyOf(companyId, endpointId, key));
    },
    async deleteByPrefix() {},
    async acquireLock() {
      return null;
    },
    async extendLock() {
      return false;
    },
    async releaseLock() {},
    async subscribe() {},
    async unsubscribe() {},
    async isSubscribed() {
      return false;
    },
  };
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
      await persistence.get("company-1", "endpoint-1", TELEGRAM_POLLING_OFFSET_KEY),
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
      await persistence.get("company-1", "endpoint-1", TELEGRAM_POLLING_OFFSET_KEY),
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
});
