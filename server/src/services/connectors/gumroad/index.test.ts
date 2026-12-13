import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  GUMROAD_API_URL,
  GUMROAD_METHOD,
  GUMROAD_TOOLS,
  gumroadClient,
  gumroadRisk,
  isCurrentGumroadCatalogEntry,
  isGumroadConnection,
  type GumroadRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer gumroad_access_secret_98765" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Gumroad REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "gumroad", connectionMethodKey: GUMROAD_METHOD, url: GUMROAD_API_URL },
    };
    expect(isGumroadConnection(conn)).toBe(true);
    expect(
      isGumroadConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "gumroad", connectionMethodKey: GUMROAD_METHOD, url: `${GUMROAD_API_URL}/` },
      }),
    ).toBe(true);
    expect(isGumroadConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isGumroadConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "gumroad", connectionMethodKey: GUMROAD_METHOD, url: "https://evil.example/v2" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("gumroad");
    expect(registered?.tools).toHaveLength(8);
    expect(GUMROAD_TOOLS.map((t) => t.name)).toEqual([
      "gumroad_get_user",
      "gumroad_list_products",
      "gumroad_get_product",
      "gumroad_list_offer_codes",
      "gumroad_list_subscribers",
      "gumroad_list_sales",
      "gumroad_enable_product",
      "gumroad_disable_product",
    ]);

    const expectedRisks: Record<string, "read" | "write"> = {
      gumroad_get_user: "read",
      gumroad_list_products: "read",
      gumroad_get_product: "read",
      gumroad_list_offer_codes: "read",
      gumroad_list_subscribers: "read",
      gumroad_list_sales: "read",
      gumroad_enable_product: "write",
      gumroad_disable_product: "write",
    };
    for (const tool of GUMROAD_TOOLS) {
      const riskLevel = expectedRisks[tool.name];
      expect(riskLevel).toBeDefined();
      expect(gumroadRisk(tool.name)).toBe(riskLevel);
      expect(registered?.risk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentGumroadCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(gumroadRisk("gumroad_unknown")).toBe("write");
    expect(
      isCurrentGumroadCatalogEntry({
        toolName: "gumroad_get_user",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, Bearer auth, and encoded product IDs", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null }> = [];
    const prodId = "X1Tv_yacd6mHN54olxXAkQ==";
    const encodedId = encodeURIComponent(prodId);

    const mockReq: GumroadRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({ url, method: init.method ?? "GET", auth: h.get("authorization") });

      if (url.endsWith("/user")) {
        return jsonResponse({
          success: true,
          user: { id: "127123918896", name: "Dotta B", display_name: "Dotta B", url: "https://dottapaperclip.gumroad.com" },
        });
      }
      if (url.endsWith(`/products/${encodedId}/enable`) && init.method === "PUT") {
        return jsonResponse({ success: true, product: { id: prodId, published: true } });
      }
      if (url.endsWith(`/products/${encodedId}/disable`) && init.method === "PUT") {
        return jsonResponse({ success: true, product: { id: prodId, published: false } });
      }
      if (url.endsWith(`/products/${encodedId}/offer_codes`)) {
        return jsonResponse({ success: true, offer_codes: [{ id: "oc1", name: "LAUNCH20" }] });
      }
      if (url.includes(`/products/${encodedId}/subscribers`)) {
        return jsonResponse({ success: true, subscribers: [{ id: "sub1", status: "alive" }] });
      }
      if (url.endsWith(`/products/${encodedId}`)) {
        return jsonResponse({ success: true, product: { id: prodId, name: "Paperclip Test Product", price: 0 } });
      }
      if (url.endsWith("/products")) {
        return jsonResponse({ success: true, products: [{ id: prodId, name: "Paperclip Test Product", price: 0 }] });
      }
      if (url.includes("/sales") && url.includes("page_key=")) {
        return jsonResponse({ success: true, sales: [{ id: "sale2", price: 500 }] });
      }
      if (url.includes("/sales")) {
        return jsonResponse({ success: true, sales: [{ id: "sale1", price: 0 }], next_page_key: "cursor/2+a=b" });
      }
      return jsonResponse({ success: false, message: "unexpected" }, 404);
    };

    const client = gumroadClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({
      ok: true,
      user: { id: "127123918896", name: "Dotta B", display_name: "Dotta B", url: "https://dottapaperclip.gumroad.com" },
    });
    expect(await client.invoke("gumroad_get_user", {})).toMatchObject({ user: { id: "127123918896" } });
    expect(await client.invoke("gumroad_list_products", {})).toMatchObject({ count: 1 });
    expect(await client.invoke("gumroad_get_product", { productId: prodId })).toMatchObject({
      product: { id: prodId, name: "Paperclip Test Product" },
    });
    expect(await client.invoke("gumroad_list_offer_codes", { productId: prodId })).toMatchObject({ count: 1 });
    expect(
      await client.invoke("gumroad_list_subscribers", { productId: prodId, email: "buyer@example.com" }),
    ).toMatchObject({ count: 1 });
    const salesPage1 = (await client.invoke("gumroad_list_sales", {
      after: "2026-01-01",
      before: "2026-12-31",
      productId: prodId,
    })) as { count: number; sales: unknown[]; nextPageKey?: string };
    expect(salesPage1).toEqual({ count: 1, sales: [{ id: "sale1", price: 0 }], nextPageKey: "cursor/2+a=b" });
    expect(await client.invoke("gumroad_list_sales", { pageKey: salesPage1.nextPageKey })).toEqual({
      count: 1,
      sales: [{ id: "sale2", price: 500 }],
    });
    expect(await client.invoke("gumroad_enable_product", { productId: prodId })).toEqual({
      product: { id: prodId, published: true },
    });
    expect(await client.invoke("gumroad_disable_product", { productId: prodId })).toEqual({
      product: { id: prodId, published: false },
    });

    expect(captured).toHaveLength(10);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer gumroad_access_secret_98765");
    }
    expect(captured[0]!.url).toBe(`${GUMROAD_API_URL}/user`);
    expect(captured[5]!.url).toBe(`${GUMROAD_API_URL}/products/${encodedId}/subscribers?email=buyer%40example.com`);
    expect(captured[6]!.url).toBe(
      `${GUMROAD_API_URL}/sales?after=2026-01-01&before=2026-12-31&product_id=${encodedId}`,
    );
    expect(captured[7]!.url).toBe(`${GUMROAD_API_URL}/sales?page_key=${encodeURIComponent("cursor/2+a=b")}`);
    expect(captured[8]).toMatchObject({ method: "PUT", url: `${GUMROAD_API_URL}/products/${encodedId}/enable` });
    expect(captured[9]).toMatchObject({ method: "PUT", url: `${GUMROAD_API_URL}/products/${encodedId}/disable` });
  });

  it("rejects missing credentials and invalid IDs or dates with zero upstream requests", async () => {
    let calls = 0;
    const noop: GumroadRequest = async () => {
      calls += 1;
      return jsonResponse({ success: true });
    };

    expect(() => gumroadClient({}, noop)).toThrow(/Reconnect Gumroad/);
    expect(() => gumroadClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Gumroad/);

    const client = gumroadClient(HEADERS, noop);
    await expect(client.invoke("gumroad_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("gumroad_get_product", { productId: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("gumroad_get_product", { productId: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("gumroad_list_sales", { after: "2026-02-30" })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, bad envelopes, incomplete 2xx writes, 4 MiB limit, and mid-flight abort", async () => {
    const unauthorized = gumroadClient(HEADERS, async () => jsonResponse({ success: false, message: "Invalid" }, 401));
    await expect(unauthorized.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = gumroadClient(HEADERS, async () => jsonResponse({ success: false }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const leaky = gumroadClient(HEADERS, async () =>
      jsonResponse({ success: true, user: { id: "1", name: "Leaked gumroad_access_secret_98765" } }),
    );
    const sanitized = (await leaky.invoke("gumroad_get_user", {})) as { user: { name: string } };
    expect(sanitized.user.name).not.toContain("gumroad_access_secret_98765");

    const badList = gumroadClient(HEADERS, async () => jsonResponse({ success: true, products: "not-array" }));
    await expect(badList.invoke("gumroad_list_products", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "gumroad_bad_response" },
    });

    for (const badWriteRes of [
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ success: false, message: "error" }),
      () => jsonResponse({ success: true, product: {} }),
    ]) {
      const incomplete = gumroadClient(HEADERS, async () => badWriteRes());
      await expect(incomplete.invoke("gumroad_enable_product", { productId: "prod1" })).rejects.toMatchObject({
        status: 502,
        details: { code: "gumroad_outcome_unknown" },
      });
    }

    const huge = gumroadClient(HEADERS, async () =>
      new Response(JSON.stringify({ success: true, products: [{ blob: "a".repeat(4 * 1024 * 1024 + 64) }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(huge.invoke("gumroad_list_products", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "gumroad_output_limit" },
    });

    const controller = new AbortController();
    const aborting = gumroadClient(
      HEADERS,
      async (_url, init) => {
        controller.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse({ success: true, user: { id: "1" } });
      },
      controller.signal,
    );
    await expect(aborting.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "gumroad_deadline_exceeded" },
    });
  });
});
