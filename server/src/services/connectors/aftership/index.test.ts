import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  AFTERSHIP_API_URL,
  AFTERSHIP_METHOD,
  AFTERSHIP_TOOLS,
  aftershipClient,
  aftershipRisk,
  isAfterShipConnection,
  isCurrentAfterShipCatalogEntry,
} from "./index.js";

const TEST_SECRET = "asat_secret_9876543210abcdef";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("aftership REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    expect(REST_CONNECTORS.some((c) => c.sourceTemplateKey === "aftership")).toBe(true);
    const conn = {
      transport: "rest_api",
      config: {
        url: `${AFTERSHIP_API_URL}/`,
        sourceTemplateKey: "aftership",
        connectionMethodKey: AFTERSHIP_METHOD,
      },
    };
    expect(isAfterShipConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("aftership");
    expect(
      isAfterShipConnection({
        transport: "rest_api",
        config: { url: "https://evil.example", sourceTemplateKey: "aftership", connectionMethodKey: AFTERSHIP_METHOD },
      }),
    ).toBe(false);

    expect(AFTERSHIP_TOOLS).toHaveLength(6);
    const readTools = [
      "aftership_list_couriers",
      "aftership_list_trackings",
      "aftership_get_tracking",
    ];
    for (const tool of AFTERSHIP_TOOLS) {
      const expectedRisk = readTools.includes(tool.name)
        ? "read"
        : tool.name === "aftership_delete_tracking"
          ? "destructive"
          : "write";
      expect(aftershipRisk(tool.name)).toBe(expectedRisk);
      expect(
        isCurrentAfterShipCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, expectedRisk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: expectedRisk,
        }),
      ).toBe(true);
    }
    const deleteTool = AFTERSHIP_TOOLS.find((t) => t.name === "aftership_delete_tracking")!;
    expect(deleteTool.annotations.destructiveHint).toBe(true);
    expect(aftershipRisk("aftership_delete_tracking")).toBe("destructive");
    expect(
      isCurrentAfterShipCatalogEntry({
        toolName: "aftership_delete_tracking",
        versionHash: descriptorHash(deleteTool, "destructive"),
        schemaHash: stableHash(deleteTool.inputSchema),
        riskLevel: "destructive",
      }),
    ).toBe(true);
    expect(
      isCurrentAfterShipCatalogEntry({
        toolName: "aftership_delete_tracking",
        versionHash: descriptorHash(deleteTool, "write"),
        schemaHash: stableHash(deleteTool.inputSchema),
        riskLevel: "write",
      }),
    ).toBe(false);
    expect(
      isCurrentAfterShipCatalogEntry({
        toolName: "aftership_list_couriers",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("sends as-api-key without Authorization, redacts keys in outputs, and executes probe plus all 6 read/write tools", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const sampleTracking = {
      id: "mtrqorkkwyvmfmxm0kg70017",
      tracking_number: "9400111899223197428490",
      slug: "usps",
      title: `Order with ${TEST_SECRET}`,
      tag: "Pending",
      subtag: "Pending_001",
      subtag_message: "Pending",
      active: true,
      order_id: "ORD-100",
      customer_name: "Ada",
      note: "Sandbox",
      emails: ["private@example.com"],
      smses: ["+15551234567"],
      checkpoints: [
        { slug: "usps", checkpoint_time: "2026-12-13T10:00:00Z", location: "Austin, TX", tag: "InfoReceived", message: "Label created" },
      ],
    };

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      expect(headers.get("as-api-key")).toBe(TEST_SECRET);
      expect(headers.get("authorization")).toBeNull();
      const method = init.method ?? "GET";
      const parsed = new URL(url);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: parsed.pathname, body });

      if (method === "GET" && parsed.pathname === "/tracking/2024-04/couriers") {
        return jsonResponse({
          meta: { code: 200 },
          data: {
            total: 2,
            couriers: [
              { slug: "fedex", name: "FedEx", phone: "123", web_url: "https://fedex.com", required_fields: [] },
              { slug: "usps", name: "USPS", phone: "456", web_url: "https://usps.com", required_fields: [] },
            ],
          },
        });
      }
      if (method === "GET" && parsed.pathname === "/tracking/2024-04/trackings") {
        expect(parsed.searchParams.get("limit")).toBe("10");
        expect(parsed.searchParams.get("page")).toBe("1");
        expect(parsed.searchParams.get("slug")).toBe("usps");
        expect(parsed.searchParams.get("tag")).toBe("Pending");
        return jsonResponse({
          meta: { code: 200 },
          data: { page: 1, limit: 10, count: 1, trackings: [sampleTracking] },
        });
      }
      if (method === "GET" && parsed.pathname === "/tracking/2024-04/trackings/mtrqorkkwyvmfmxm0kg70017") {
        return jsonResponse({ meta: { code: 200 }, data: { tracking: sampleTracking } });
      }
      if (method === "POST" && parsed.pathname === "/tracking/2024-04/trackings") {
        expect(body).toEqual({ tracking_number: "1Z999AA10123456784", slug: "ups", title: "New Pkg" });
        return jsonResponse({ meta: { code: 201 }, data: { tracking: { ...sampleTracking, id: "trk_new", slug: "ups" } } }, 201);
      }
      if (method === "PUT" && parsed.pathname === "/tracking/2024-04/trackings/mtrqorkkwyvmfmxm0kg70017") {
        expect(body).toEqual({ title: "Updated Title", note: "Updated note" });
        return jsonResponse({ meta: { code: 200 }, data: { tracking: { ...sampleTracking, title: "Updated Title" } } });
      }
      if (method === "DELETE" && parsed.pathname === "/tracking/2024-04/trackings/mtrqorkkwyvmfmxm0kg70017") {
        return jsonResponse({ meta: { code: 200 }, data: { tracking: sampleTracking } });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    const client = aftershipClient({ "as-api-key": TEST_SECRET }, request);
    expect(await client.probe()).toEqual({ ok: true, courierCount: 2, sampleCourier: "fedex" });

    const couriers = (await client.invoke("aftership_list_couriers", { limit: 1 })) as { total: number; count: number; couriers: Array<{ slug: string }> };
    expect(couriers.total).toBe(2);
    expect(couriers.count).toBe(1);
    expect(couriers.couriers[0]?.slug).toBe("fedex");

    const list = (await client.invoke("aftership_list_trackings", { slug: "usps", tag: "Pending", limit: 10 })) as {
      count: number;
      trackings: Array<Record<string, unknown>>;
    };
    expect(list.count).toBe(1);
    expect(String(list.trackings[0]?.title)).not.toContain(TEST_SECRET);
    expect(list.trackings[0]).not.toHaveProperty("emails");
    expect(list.trackings[0]).not.toHaveProperty("smses");

    const detail = (await client.invoke("aftership_get_tracking", { id: "mtrqorkkwyvmfmxm0kg70017" })) as {
      id: string;
      checkpoints: Array<{ location: string }>;
    };
    expect(detail.id).toBe("mtrqorkkwyvmfmxm0kg70017");
    expect(detail.checkpoints[0]?.location).toBe("Austin, TX");

    const created = (await client.invoke("aftership_create_tracking", {
      trackingNumber: "1Z999AA10123456784",
      slug: "ups",
      title: "New Pkg",
    })) as { id: string };
    expect(created.id).toBe("trk_new");

    const updated = (await client.invoke("aftership_update_tracking", {
      id: "mtrqorkkwyvmfmxm0kg70017",
      title: "Updated Title",
      note: "Updated note",
    })) as { title: string };
    expect(updated.title).toBe("Updated Title");

    const deleted = (await client.invoke("aftership_delete_tracking", {
      id: "mtrqorkkwyvmfmxm0kg70017",
    })) as { id: string; deleted: boolean };
    expect(deleted.deleted).toBe(true);
    expect(deleted.id).toBe("mtrqorkkwyvmfmxm0kg70017");
    expect(calls).toHaveLength(7);
  });

  it("rejects missing key, invalid inputs, and unknown keys for all 6 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => aftershipClient({}, request)).toThrow(/API key/i);
    const client = aftershipClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    await expect(client.invoke("aftership_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["aftership_list_couriers", { limit: 0 }],
      ["aftership_list_couriers", { unexpected: true }],
      ["aftership_list_trackings", { slug: "INVALID SLUG" }],
      ["aftership_list_trackings", { tag: "NotATag" }],
      ["aftership_list_trackings", { unexpected: true }],
      ["aftership_get_tracking", { id: "." }],
      ["aftership_get_tracking", { id: ".." }],
      ["aftership_get_tracking", { id: "../bad" }],
      ["aftership_get_tracking", { id: "mtrqorkkwyvmfmxm0kg70017", unexpected: true }],
      ["aftership_create_tracking", { trackingNumber: "12" }],
      ["aftership_create_tracking", { trackingNumber: "9400111899", unexpected: true }],
      ["aftership_update_tracking", { id: "mtrqorkkwyvmfmxm0kg70017" }],
      ["aftership_update_tracking", { id: "..", title: "x" }],
      ["aftership_update_tracking", { id: "mtrqorkkwyvmfmxm0kg70017", title: "x", unexpected: true }],
      ["aftership_delete_tracking", { id: ".." }],
      ["aftership_delete_tracking", { id: "mtrqorkkwyvmfmxm0kg70017", unexpected: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "aftership_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  it("redacts API key on HTTP errors, rejects empty probe and malformed payloads, enforces write outcome_unknown, 4 MiB cap, and active abort", async () => {
    for (const status of [401, 403, 404, 429, 500]) {
      const client = aftershipClient(
        { "as-api-key": TEST_SECRET },
        async () => new Response(`upstream error echoing ${TEST_SECRET}`, { status }),
      );
      await expect(client.invoke("aftership_list_couriers", {})).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return !msg.includes(TEST_SECRET) && !msg.includes(TEST_SECRET.slice(0, 8));
      });
    }

    const emptyProbeClient = aftershipClient({ "as-api-key": TEST_SECRET }, async () => jsonResponse({}));
    await expect(emptyProbeClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "aftership_invalid_response" },
    });

    const malformedListClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async () => jsonResponse({ data: { trackings: [null] } }),
    );
    await expect(malformedListClient.invoke("aftership_list_trackings", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "aftership_invalid_response" },
    });

    const malformedGetClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async () => jsonResponse({ data: { tracking: {} } }),
    );
    await expect(
      malformedGetClient.invoke("aftership_get_tracking", { id: "mtrqorkkwyvmfmxm0kg70017" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "aftership_invalid_response" } });

    const missingIdWriteClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async () => jsonResponse({ data: { tracking: {} } }),
    );
    await expect(
      missingIdWriteClient.invoke("aftership_create_tracking", { trackingNumber: "940011189922" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "aftership_outcome_unknown" } });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async () => jsonResponse({ data: { tracking: { id: "1" } } }),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("aftership_create_tracking", { trackingNumber: "940011189922" }),
    ).rejects.toMatchObject({ status: 504, details: { code: "aftership_deadline_exceeded" } });

    const hugeClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
    );
    await expect(hugeClient.invoke("aftership_list_couriers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "aftership_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let resolveDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      resolveDispatched = resolve;
    });
    const abortClient = aftershipClient(
      { "as-api-key": TEST_SECRET },
      async (_url, init) => {
        dispatched = true;
        resolveDispatched();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("aftership_create_tracking", { trackingNumber: "940011189922" });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504, details: { code: "aftership_outcome_unknown" } });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
