import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  INNGEST_API_URL,
  INNGEST_METHOD,
  INNGEST_TOOLS,
  inngestClient,
  inngestRisk,
  isCurrentInngestCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Inngest reviewed REST connector", () => {
  const headers = { Authorization: "Bearer signkey-prod-secret-inngest-999999" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 8 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "inngest",
          connectionMethodKey: INNGEST_METHOD,
          url: INNGEST_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("inngest");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "inngest",
          connectionMethodKey: INNGEST_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBeUndefined();

    expect(INNGEST_TOOLS).toHaveLength(8);
    expect(INNGEST_TOOLS.filter((t) => inngestRisk(t.name) === "read")).toHaveLength(5);
    expect(INNGEST_TOOLS.filter((t) => inngestRisk(t.name) === "write")).toHaveLength(0);
    expect(INNGEST_TOOLS.filter((t) => inngestRisk(t.name) === "destructive")).toHaveLength(3);
    expect(inngestRisk("inngest_create_cancellation")).toBe("destructive");
    expect(inngestRisk("inngest_unknown")).toBe("destructive");

    for (const tool of INNGEST_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = inngestRisk(tool.name);
      expect(
        isCurrentInngestCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /events?limit=1 with Bearer auth and redacts leaked signing keys in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = inngestClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({
        data: [
          {
            id: "01M9Q3KRTERJZNJ7M63KRHGS3K",
            name: "paperclip/connector.test",
            environment_id: "env-123",
            note: "echo signkey-prod-secret-inngest-999999",
          },
        ],
        metadata: { fetched_at: "2026-12-13T07:00:00Z" },
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, sampleCount: 1, environmentId: "env-123" });
    expect(JSON.stringify(probeRes)).not.toContain("signkey-prod-secret-inngest-999999");
    expect(seen).toEqual([
      {
        url: `${INNGEST_API_URL}/events?limit=1`,
        method: "GET",
        auth: "Bearer signkey-prod-secret-inngest-999999",
      },
    ]);

    const listRes = await client.invoke("inngest_list_events", { limit: 1 });
    expect(JSON.stringify(listRes)).not.toContain("signkey-prod-secret-inngest-999999");
  });

  it("invokes all 8 tools with exact URLs, methods, query params, decoded JSON bodies, and returned write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = inngestClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.includes("/events/01EV/runs")) return jsonResponse({ data: [{ run_id: "01RUN" }] });
      if (url.includes("/events/01EV")) return jsonResponse({ data: { id: "01EV", name: "app/test" } });
      if (url.includes("/events?")) return jsonResponse({ data: [{ id: "01EV" }] });
      if (url.includes("/runs/01RUN") && method === "GET") return jsonResponse({ data: { run_id: "01RUN", status: "Completed" } });
      if (url.includes("/runs/01RUN") && method === "DELETE") return new Response(null, { status: 204 });
      if (url.endsWith("/cancellations") && method === "GET") return jsonResponse({ data: [{ id: "01CAN" }] });
      if (url.endsWith("/cancellations") && method === "POST") return jsonResponse({ data: { id: "01CAN2" } });
      if (url.includes("/cancellations/01CAN2") && method === "DELETE") return jsonResponse({ data: { id: "01CAN2", deleted: true } });
      return jsonResponse({ data: {} });
    });

    await client.invoke("inngest_list_events", {
      name: "app/test",
      limit: 10,
      cursor: "cur_1",
      receivedAfter: "2026-12-01T00:00:00Z",
      receivedBefore: "2026-12-13T00:00:00Z",
    });
    await client.invoke("inngest_get_event", { eventId: "01EV" });
    await client.invoke("inngest_list_event_runs", { eventId: "01EV" });
    await client.invoke("inngest_get_run", { runId: "01RUN" });
    await client.invoke("inngest_list_cancellations", {});
    const created = (await client.invoke("inngest_create_cancellation", {
      appId: "acme-app",
      functionId: "send-email",
      startedAfter: "2026-12-01T00:00:00Z",
      startedBefore: "2026-12-02T00:00:00Z",
      ifExpression: "event.data.userId == '123'",
    })) as { cancellation: { id: string } };
    expect(created.cancellation.id).toBe("01CAN2");

    const cancelled = (await client.invoke("inngest_cancel_run", { runId: "01RUN" })) as { cancelled: boolean };
    expect(cancelled).toMatchObject({ cancelled: true, runId: "01RUN" });

    const deleted = (await client.invoke("inngest_delete_cancellation", { cancellationId: "01CAN2" })) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);

    expect(calls).toEqual([
      {
        url: `${INNGEST_API_URL}/events?name=app%2Ftest&limit=10&cursor=cur_1&received_after=2026-12-01T00%3A00%3A00Z&received_before=2026-12-13T00%3A00%3A00Z`,
        method: "GET",
        body: null,
      },
      { url: `${INNGEST_API_URL}/events/01EV`, method: "GET", body: null },
      { url: `${INNGEST_API_URL}/events/01EV/runs`, method: "GET", body: null },
      { url: `${INNGEST_API_URL}/runs/01RUN`, method: "GET", body: null },
      { url: `${INNGEST_API_URL}/cancellations`, method: "GET", body: null },
      {
        url: `${INNGEST_API_URL}/cancellations`,
        method: "POST",
        body: JSON.stringify({
          app_id: "acme-app",
          function_id: "send-email",
          started_after: "2026-12-01T00:00:00Z",
          started_before: "2026-12-02T00:00:00Z",
          if: "event.data.userId == '123'",
        }),
      },
      { url: `${INNGEST_API_URL}/runs/01RUN`, method: "DELETE", body: null },
      { url: `${INNGEST_API_URL}/cancellations/01CAN2`, method: "DELETE", body: null },
    ]);
  });

  it("returns inngest_outcome_unknown for unconfirmed 2xx writes/deletes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse({ data: { id: "../bad" } }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badClient = inngestClient(headers, async () => resp());
      await expect(
        badClient.invoke("inngest_create_cancellation", {
          appId: "acme-app",
          functionId: "fn",
          startedAfter: "2026-12-01T00:00:00Z",
          startedBefore: "2026-12-02T00:00:00Z",
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "inngest_outcome_unknown" } });

      await expect(
        badClient.invoke("inngest_cancel_run", { runId: "01RUN" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "inngest_outcome_unknown" } });

      await expect(
        badClient.invoke("inngest_delete_cancellation", { cancellationId: "01CAN" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "inngest_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = inngestClient(
      headers,
      async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("inngest_list_cancellations", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    const client = inngestClient(headers, async () => jsonResponse({ data: [] }));
    await expect(
      client.invoke("inngest_create_cancellation", {
        appId: "acme",
        functionId: "fn",
        startedAfter: "2026-02-30T00:00:00Z",
        startedBefore: "2026-03-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("inngest_create_cancellation", {
        appId: "acme",
        functionId: "fn",
        startedAfter: "2026-12-02T00:00:00Z",
        startedBefore: "2026-12-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("inngest_get_event", { eventId: "../secret" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("inngest_list_cancellations", { extra: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});
