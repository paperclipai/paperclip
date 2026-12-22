import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  PRINTIFY_API_URL,
  PRINTIFY_METHOD,
  PRINTIFY_TOOLS,
  printifyClient,
  printifyRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Printify reviewed REST connector", () => {
  const headers = { Authorization: "Bearer pfy_test_secret_token_123456" };

  it("registers in REST_CONNECTORS and matches only pinned printify rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "printify",
          connectionMethodKey: PRINTIFY_METHOD,
          url: PRINTIFY_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("printify");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "printify",
          connectionMethodKey: PRINTIFY_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBeUndefined();

    expect(PRINTIFY_TOOLS).toHaveLength(9);
    expect(PRINTIFY_TOOLS.filter((t) => printifyRisk(t.name) === "read")).toHaveLength(7);
    expect(PRINTIFY_TOOLS.filter((t) => printifyRisk(t.name) === "write")).toHaveLength(2);
  });

  it("probes /shops.json with Bearer auth and redacts leaked secrets", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = printifyClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse([{ id: 30123454, title: "My new store" }]);
    });

    expect(await client.probe()).toEqual({ ok: true, shopCount: 1 });
    expect(seen).toEqual([
      {
        url: `${PRINTIFY_API_URL}/shops.json`,
        method: "GET",
        auth: "Bearer pfy_test_secret_token_123456",
      },
    ]);

    const leakClient = printifyClient(headers, async () =>
      jsonResponse({ id: 5, title: "echo pfy_test_secret_token_123456" }),
    );
    const leakRes = await leakClient.invoke("printify_get_blueprint", { blueprintId: 5 });
    expect(JSON.stringify(leakRes)).not.toContain("pfy_test_secret_token_123456");
  });

  it("invokes all 9 tools with exact URLs, methods, query params, JSON bodies, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = printifyClient(headers, async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/shops.json") || url.endsWith("/print_providers.json")) {
        return jsonResponse([{ id: 1, title: "Item" }]);
      }
      if (url.includes("/products.json?") || url.includes("/orders.json?")) {
        return jsonResponse({ data: [{ id: "p_1" }], total: 1, current_page: 1, last_page: 1 });
      }
      if (url.endsWith("/products.json") && init.method === "POST") {
        return jsonResponse({ id: "prod_new_1", title: "Test Tee" }, 201);
      }
      if (url.endsWith("/publish.json") && init.method === "POST") {
        return jsonResponse({ status: "queued" });
      }
      return jsonResponse({ id: "obj_1", title: "Detail" });
    });

    await client.invoke("printify_list_shops", {});
    await client.invoke("printify_list_products", { shopId: 30123454, limit: 10, page: 2 });
    await client.invoke("printify_get_product", { shopId: 30123454, productId: "prod_1" });
    await client.invoke("printify_list_orders", { shopId: 30123454, limit: 5, page: 1, status: "pending" });
    await client.invoke("printify_get_order", { shopId: 30123454, orderId: "ord_1" });
    await client.invoke("printify_list_print_providers", {});
    await client.invoke("printify_get_blueprint", { blueprintId: 5 });
    const created = (await client.invoke("printify_create_product", {
      shopId: 30123454,
      title: "Test Tee",
      description: "Cotton tee",
      blueprintId: 5,
      printProviderId: 1,
      variants: [{ id: 101, price: 2500, isEnabled: true }],
      printAreas: [{ variant_ids: [101], placeholders: [] }],
    })) as Record<string, unknown>;
    expect(created.id).toBe("prod_new_1");

    const published = (await client.invoke("printify_publish_product", {
      shopId: 30123454,
      productId: "prod_new_1",
      tags: false,
    })) as Record<string, unknown>;
    expect(published).toMatchObject({ published: true, productId: "prod_new_1" });

    expect(calls).toEqual([
      { url: `${PRINTIFY_API_URL}/shops.json`, method: "GET", body: null },
      { url: `${PRINTIFY_API_URL}/shops/30123454/products.json?limit=10&page=2`, method: "GET", body: null },
      { url: `${PRINTIFY_API_URL}/shops/30123454/products/prod_1.json`, method: "GET", body: null },
      {
        url: `${PRINTIFY_API_URL}/shops/30123454/orders.json?limit=5&page=1&status=pending`,
        method: "GET",
        body: null,
      },
      { url: `${PRINTIFY_API_URL}/shops/30123454/orders/ord_1.json`, method: "GET", body: null },
      { url: `${PRINTIFY_API_URL}/catalog/print_providers.json`, method: "GET", body: null },
      { url: `${PRINTIFY_API_URL}/catalog/blueprints/5.json`, method: "GET", body: null },
      {
        url: `${PRINTIFY_API_URL}/shops/30123454/products.json`,
        method: "POST",
        body: JSON.stringify({
          title: "Test Tee",
          description: "Cotton tee",
          blueprint_id: 5,
          print_provider_id: 1,
          variants: [{ id: 101, price: 2500, is_enabled: true }],
          print_areas: [{ variant_ids: [101], placeholders: [] }],
        }),
      },
      {
        url: `${PRINTIFY_API_URL}/shops/30123454/products/prod_new_1/publish.json`,
        method: "POST",
        body: JSON.stringify({
          title: true,
          description: true,
          images: true,
          variants: true,
          tags: false,
        }),
      },
    ]);
  });

  it("returns printify_outcome_unknown for non-id 2xx create_product and rejects invalid inputs & dot IDs", async () => {
    for (const resp of [
      () => jsonResponse({ title: "missing id" }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badWrite = printifyClient(headers, async () => resp());
      await expect(
        badWrite.invoke("printify_create_product", {
          shopId: 1,
          title: "Tee",
          description: "Desc",
          blueprintId: 5,
          printProviderId: 1,
          variants: [{ id: 101, price: 2000 }],
          printAreas: [{ variant_ids: [101] }],
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "printify_outcome_unknown" } });
    }

    const nonArray = printifyClient(headers, async () => jsonResponse({ bad: true }));
    await expect(nonArray.invoke("printify_list_shops", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "printify_invalid_response" },
    });

    await expect(
      nonArray.invoke("printify_get_product", { shopId: 1, productId: "." }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      nonArray.invoke("printify_get_product", { shopId: 1, productId: "../etc" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(nonArray.invoke("printify_list_shops", { extra: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});
