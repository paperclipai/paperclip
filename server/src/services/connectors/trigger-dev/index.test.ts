import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  TRIGGER_DEV_API_URL,
  TRIGGER_DEV_METHOD,
  TRIGGER_DEV_TOOLS,
  isCurrentTriggerDevCatalogEntry,
  isTriggerDevConnection,
  triggerDevClient,
  triggerDevRisk,
} from "./index.js";

const TEST_TOKEN = "test-trigger-dev-secret-key-0001";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_TOKEN}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Trigger.dev REST connector", () => {
  it("registers in REST_CONNECTORS and matches trigger-dev connections", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "trigger-dev",
        connectionMethodKey: TRIGGER_DEV_METHOD,
        url: TRIGGER_DEV_API_URL,
      },
    };
    const legacyMethodKeyConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "trigger-dev",
        methodKey: TRIGGER_DEV_METHOD,
        url: `${TRIGGER_DEV_API_URL}/`,
      },
    };
    const wrongConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "trigger-dev",
        connectionMethodKey: "mcp",
        url: TRIGGER_DEV_API_URL,
      },
    };

    expect(isTriggerDevConnection(conn)).toBe(true);
    expect(isTriggerDevConnection(legacyMethodKeyConn)).toBe(true);
    expect(isTriggerDevConnection(wrongConn)).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("trigger-dev");
    expect(restConnectorFor(legacyMethodKeyConn)?.sourceTemplateKey).toBe("trigger-dev");
    expect(restConnectorFor(wrongConn)).toBeUndefined();
    expect(TRIGGER_DEV_TOOLS).toHaveLength(9);
    expect(triggerDevRisk("trigger_dev_list_runs")).toBe("read");
    expect(triggerDevRisk("trigger_dev_trigger_task")).toBe("write");
    expect(triggerDevRisk("trigger_dev_cancel_run")).toBe("write");
    expect(triggerDevRisk("trigger_dev_replay_run")).toBe("write");
    expect(triggerDevRisk("trigger_dev_unknown")).toBe("destructive");
    expect(isCurrentTriggerDevCatalogEntry({
      toolName: "trigger_dev_list_runs",
      versionHash: "stale",
      schemaHash: "stale",
      riskLevel: "read",
    })).toBe(false);
  });

  it("enforces Bearer auth, probes /runs, and redacts token from responses", async () => {
    expect(() => triggerDevClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Trigger\.dev/i);

    const calls: Array<{ url: string; method?: string; auth?: string }> = [];
    const client = triggerDevClient(AUTH_HEADERS, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method, auth: headers.get("authorization") ?? undefined });
      if (url.includes("/runs/run_1")) {
        return jsonResponse({ id: "run_1", status: "COMPLETED", output: { echo: TEST_TOKEN } });
      }
      return jsonResponse({ data: [] });
    });

    await expect(client.probe()).resolves.toEqual({ status: "ok", runSampleCount: 0 });
    expect(calls[0]).toEqual({
      url: "https://api.trigger.dev/api/v1/runs?page%5Bsize%5D=1",
      method: "GET",
      auth: `Bearer ${TEST_TOKEN}`,
    });

    const run = await client.invoke("trigger_dev_get_run", { runId: "run_1" }) as Record<string, unknown>;
    expect(JSON.stringify(run)).not.toContain(TEST_TOKEN);
  });

  it("invokes all 9 tools with exact URLs, methods, and payloads", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const client = triggerDevClient(AUTH_HEADERS, async (url, init) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init.method ?? "GET", body });
      if (url.endsWith("/runs/run_123/cancel")) return jsonResponse({ id: "run_123", status: "CANCELED" });
      if (url.endsWith("/runs/run_123/replay")) return jsonResponse({ id: "run_456" });
      if (url.endsWith("/tasks/hello-world/trigger")) return jsonResponse({ id: "run_789" });
      if (url.endsWith("/runs/run_123")) return jsonResponse({ id: "run_123", status: "COMPLETED" });
      if (url.includes("/runs?")) return jsonResponse({ data: [{ id: "run_123" }], pagination: { next: "cur_2" } });
      if (url.endsWith("/schedules/sched_1")) return jsonResponse({ id: "sched_1", task: "daily-sync" });
      if (url.includes("/schedules?")) return jsonResponse({ data: [{ id: "sched_1" }], pagination: { count: 1 } });
      if (url.endsWith("/queues/queue_1")) return jsonResponse({ id: "queue_1", name: "default" });
      if (url.includes("/queues?")) return jsonResponse({ data: [{ id: "queue_1" }], pagination: { count: 1 } });
      return jsonResponse({}, 404);
    });

    const runs = await client.invoke("trigger_dev_list_runs", {
      pageSize: 10,
      after: "cur_1",
      status: ["COMPLETED", "FAILED"],
      taskIdentifier: ["hello-world"],
      tag: ["prod"],
      period: "7d",
    }) as Record<string, unknown>;
    expect((runs.runs as unknown[]).length).toBe(1);
    expect(calls[0]?.url).toContain("https://api.trigger.dev/api/v1/runs?");
    expect(calls[0]?.url).toContain("page%5Bsize%5D=10");
    expect(calls[0]?.url).toContain("page%5Bafter%5D=cur_1");
    expect(calls[0]?.url).toContain("filter%5Bstatus%5D=COMPLETED%2CFAILED");
    expect(calls[0]?.url).toContain("filter%5BcreatedAt%5D%5Bperiod%5D=7d");

    await expect(client.invoke("trigger_dev_get_run", { runId: "run_123" })).resolves.toMatchObject({ id: "run_123" });
    await expect(client.invoke("trigger_dev_cancel_run", { runId: "run_123" })).resolves.toMatchObject({ status: "CANCELED" });
    expect(calls[2]).toMatchObject({ url: "https://api.trigger.dev/api/v1/runs/run_123/cancel", method: "POST" });

    await expect(client.invoke("trigger_dev_replay_run", { runId: "run_123" })).resolves.toMatchObject({ id: "run_456" });
    expect(calls[3]).toMatchObject({ url: "https://api.trigger.dev/api/v1/runs/run_123/replay", method: "POST" });

    await expect(client.invoke("trigger_dev_trigger_task", {
      taskIdentifier: "hello-world",
      payload: { name: "Paperclip" },
      idempotencyKey: "idem-1",
      delay: "5m",
      ttl: "1h",
      tags: ["qa"],
      queueName: "default",
      maxAttempts: 3,
      metadata: { env: "dev" },
    })).resolves.toMatchObject({ id: "run_789" });
    expect(calls[4]).toEqual({
      url: "https://api.trigger.dev/api/v1/tasks/hello-world/trigger",
      method: "POST",
      body: {
        payload: { name: "Paperclip" },
        options: {
          idempotencyKey: "idem-1",
          delay: "5m",
          ttl: "1h",
          tags: ["qa"],
          queue: { name: "default" },
          maxAttempts: 3,
          metadata: { env: "dev" },
        },
      },
    });

    await expect(client.invoke("trigger_dev_list_schedules", { page: 1, perPage: 5 })).resolves.toMatchObject({ schedules: [{ id: "sched_1" }] });
    await expect(client.invoke("trigger_dev_get_schedule", { scheduleId: "sched_1" })).resolves.toMatchObject({ id: "sched_1" });
    await expect(client.invoke("trigger_dev_list_queues", { page: 1, perPage: 5 })).resolves.toMatchObject({ queues: [{ id: "queue_1" }] });
    await expect(client.invoke("trigger_dev_get_queue", { queueId: "queue_1" })).resolves.toMatchObject({ id: "queue_1" });
  });

  it("rejects invalid inputs, unknown keys, and path traversal across all tools", async () => {
    const client = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({}));

    await expect(client.invoke("trigger_dev_missing", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("trigger_dev_list_runs", { pageSize: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_list_runs", { period: "invalid" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_list_runs", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_get_run", { runId: "../secret" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_get_run", { runId: "run_1", extra: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_cancel_run", { runId: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_replay_run", { runId: "" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_trigger_task", { taskIdentifier: "../evil" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_trigger_task", { taskIdentifier: "ok", maxAttempts: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_list_schedules", { page: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_get_schedule", { scheduleId: "sched?x=1" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_list_queues", { perPage: 101 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("trigger_dev_get_queue", { queueId: "q..1" })).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, non-array 502 guards, 4 MiB limit, timeouts, and interrupted streams for reads and writes", async () => {
    const err401 = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({ error: "Unauthorized" }, 401));
    await expect(err401.invoke("trigger_dev_list_runs", {})).rejects.toMatchObject({ status: 401 });

    const err404 = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({ error: "Not found" }, 404));
    await expect(err404.invoke("trigger_dev_get_run", { runId: "run_404" })).rejects.toMatchObject({ status: 404 });

    const err429 = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(err429.invoke("trigger_dev_list_queues", {})).rejects.toMatchObject({ status: 429 });

    const err500 = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({ error: "Server error" }, 500));
    await expect(err500.invoke("trigger_dev_list_runs", {})).rejects.toMatchObject({ status: 502 });

    const nonArray = triggerDevClient(AUTH_HEADERS, async () => jsonResponse({ data: "bad" }));
    await expect(nonArray.invoke("trigger_dev_list_runs", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("trigger_dev_list_schedules", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("trigger_dev_list_queues", {})).rejects.toMatchObject({ status: 502 });

    const huge = triggerDevClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 1), { status: 200 }));
    await expect(huge.invoke("trigger_dev_get_run", { runId: "run_1" })).rejects.toMatchObject({ status: 502 });

    const stalledRead = triggerDevClient(
      AUTH_HEADERS,
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalledRead.invoke("trigger_dev_get_run", { runId: "run_1" })).rejects.toMatchObject({ status: 504 });

    const stalledWrite = triggerDevClient(
      AUTH_HEADERS,
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalledWrite.invoke("trigger_dev_trigger_task", { taskIdentifier: "hello-world" })).rejects.toMatchObject({ status: 504 });

    const interruptedRead = triggerDevClient(AUTH_HEADERS, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new Error("reset"));
      },
    }), { status: 200 }));
    await expect(interruptedRead.invoke("trigger_dev_get_run", { runId: "run_1" })).rejects.toMatchObject({ status: 502 });

    const interruptedWrite = triggerDevClient(AUTH_HEADERS, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new Error("reset"));
      },
    }), { status: 200 }));
    await expect(interruptedWrite.invoke("trigger_dev_cancel_run", { runId: "run_1" })).rejects.toMatchObject({ status: 502 });

    const emptyCreate = triggerDevClient(AUTH_HEADERS, async () => new Response("", { status: 200 }));
    await expect(emptyCreate.invoke("trigger_dev_trigger_task", { taskIdentifier: "hello-world" })).rejects.toMatchObject({
      status: 504,
      details: { code: "trigger_dev_outcome_unknown" },
    });
    await expect(emptyCreate.invoke("trigger_dev_replay_run", { runId: "run_1" })).rejects.toMatchObject({
      status: 504,
      details: { code: "trigger_dev_outcome_unknown" },
    });

    const missingIdCreate = triggerDevClient(AUTH_HEADERS, async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    await expect(missingIdCreate.invoke("trigger_dev_trigger_task", { taskIdentifier: "hello-world" })).rejects.toMatchObject({
      status: 504,
      details: { code: "trigger_dev_outcome_unknown" },
    });
    await expect(missingIdCreate.invoke("trigger_dev_replay_run", { runId: "run_1" })).rejects.toMatchObject({
      status: 504,
      details: { code: "trigger_dev_outcome_unknown" },
    });
  });
});
