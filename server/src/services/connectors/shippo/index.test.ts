import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  SHIPPO_API_URL,
  SHIPPO_CATALOG_TOOLS,
  SHIPPO_METHOD,
  SHIPPO_TOOLS,
  isCurrentShippoCatalogEntry,
  isShippoConnection,
  shippoClient,
  shippoRisk,
} from "./index.js";

const ADDR_FROM = "cc61a05007dd41d5ad99b54bebd556d5";
const ADDR_TO = "aa11b22007dd41d5ad99b54bebd556d5";
const PARCEL_ID = "bb22c33007dd41d5ad99b54bebd556d5";
const SHIPMENT_ID = "dd33e44007dd41d5ad99b54bebd556d5";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Shippo REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "shippo", connectionMethodKey: SHIPPO_METHOD, url: SHIPPO_API_URL },
    };
    expect(restConnectorFor(validConn)?.sourceTemplateKey).toBe("shippo");
    expect(isShippoConnection(validConn)).toBe(true);
    expect(isShippoConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isShippoConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "shippo", connectionMethodKey: SHIPPO_METHOD, url: "https://evil.example" },
      }),
    ).toBe(false);

    expect(shippoRisk("shippo_list_addresses")).toBe("read");
    expect(shippoRisk("shippo_create_shipment")).toBe("write");
    expect(shippoRisk("shippo_unknown")).toBe("destructive");

    const first = SHIPPO_CATALOG_TOOLS[0]!;
    expect(
      isCurrentShippoCatalogEntry({
        toolName: first.name,
        schemaHash: stableHash(first.inputSchema),
        versionHash: descriptorHash(first, "read"),
        riskLevel: "read",
      }),
    ).toBe(true);
    expect(
      isCurrentShippoCatalogEntry({
        toolName: first.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 8 tools with exact URLs, methods, decoded POST bodies, and ShippoToken Authorization header", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({
        url,
        method,
        headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url === "https://api.goshippo.com/addresses/?results=1" && method === "GET") {
        return jsonResponse({ next: null, previous: null, results: [{ object_id: ADDR_FROM, name: "Paperclip Test Address" }] });
      }
      if (url === "https://api.goshippo.com/addresses/?page=1&results=10" && method === "GET") {
        return jsonResponse({
          next: null,
          previous: null,
          results: [{ object_id: ADDR_FROM, name: "Paperclip Test Address", city: "San Francisco", state: "CA", country: "US", test: true }],
        });
      }
      if (url === `https://api.goshippo.com/addresses/${ADDR_FROM}` && method === "GET") {
        return jsonResponse({
          object_id: ADDR_FROM,
          name: "Paperclip Test Address",
          street1: "1 Main St",
          city: "San Francisco",
          state: "CA",
          zip: "94105",
          country: "US",
          validation_results: { is_valid: true },
        });
      }
      if (url === "https://api.goshippo.com/shipments/?page=1&results=10" && method === "GET") {
        return jsonResponse({
          next: null,
          previous: null,
          results: [{ object_id: SHIPMENT_ID, status: "SUCCESS", address_from: { object_id: ADDR_FROM }, address_to: { object_id: ADDR_TO }, rates: [] }],
        });
      }
      if (url === "https://api.goshippo.com/transactions/?page=1&results=10" && method === "GET") {
        return jsonResponse({
          next: null,
          previous: null,
          results: [{ object_id: "ee44f55007dd41d5ad99b54bebd556d5", status: "SUCCESS", tracking_number: "SHIPPO_TRANSIT", tracking_status: "TRANSIT" }],
        });
      }
      if (url === "https://api.goshippo.com/carrier_accounts/?carrier=usps&page=1&results=10" && method === "GET") {
        return jsonResponse({
          next: null,
          previous: null,
          results: [{ object_id: "ff55066007dd41d5ad99b54bebd556d5", carrier: "usps", carrier_name: "USPS", active: true, is_shippo_account: true }],
        });
      }
      if (url === "https://api.goshippo.com/tracks/shippo/SHIPPO_TRANSIT" && method === "GET") {
        return jsonResponse({
          carrier: "shippo",
          tracking_number: "SHIPPO_TRANSIT",
          tracking_status: { status: "TRANSIT", status_details: "In transit", status_date: "2026-12-12T12:00:00Z" },
          tracking_history: [{ status: "TRANSIT", location: { city: "San Francisco", state: "CA", country: "US" } }],
        });
      }
      if (url === "https://api.goshippo.com/addresses/" && method === "POST") {
        return jsonResponse({ object_id: ADDR_TO, name: "Jane Doe", city: "Austin", state: "TX", country: "US", test: true }, 201);
      }
      if (url === "https://api.goshippo.com/shipments/" && method === "POST") {
        return jsonResponse({
          object_id: SHIPMENT_ID,
          status: "SUCCESS",
          address_from: { object_id: ADDR_FROM },
          address_to: { object_id: ADDR_TO },
          rates: Array.from({ length: 12 }, (_, idx) => ({
            object_id: `${String(idx).padStart(2, "0")}223344556677889900aabbccddeeff`,
            provider: "USPS",
            servicelevel: { name: `Service ${idx + 1}` },
            amount: `${(8.5 + idx).toFixed(2)}`,
            currency: "USD",
          })),
        }, 201);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = shippoClient({ Authorization: "Bearer shippo_test_secret_token" }, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, sampleAddressCount: 1 });

    const addresses = await client.invoke("shippo_list_addresses", { page: 1, results: 10 });
    const address = await client.invoke("shippo_get_address", { addressId: ADDR_FROM });
    const shipments = await client.invoke("shippo_list_shipments", { page: 1, results: 10 });
    const transactions = await client.invoke("shippo_list_transactions", { page: 1, results: 10 });
    const carriers = await client.invoke("shippo_list_carrier_accounts", { carrier: "usps", page: 1, results: 10 });
    const tracking = await client.invoke("shippo_get_tracking_status", { carrier: "shippo", trackingNumber: "SHIPPO_TRANSIT" });
    const createdAddress = await client.invoke("shippo_create_address", {
      name: "Jane Doe",
      company: "Acme",
      street1: "500 Congress Ave",
      street2: "Suite 200",
      city: "Austin",
      state: "TX",
      zip: "78701",
      country: "US",
      phone: "5125551234",
      email: "jane@example.com",
      isResidential: false,
      validate: true,
      metadata: "qa-addr",
    });
    const createdShipment = await client.invoke("shippo_create_shipment", {
      addressFrom: ADDR_FROM,
      addressTo: ADDR_TO,
      parcels: [
        PARCEL_ID,
        { length: 10, width: 8, height: 4, distanceUnit: "in", weight: 2.5, massUnit: "lb" },
      ],
      async: false,
      metadata: "qa-ship",
    });

    expect(addresses).toMatchObject({ count: 1, addresses: [expect.objectContaining({ objectId: ADDR_FROM })] });
    expect(address).toMatchObject({ objectId: ADDR_FROM, validationResults: { is_valid: true } });
    expect(shipments).toMatchObject({ count: 1, shipments: [expect.objectContaining({ objectId: SHIPMENT_ID })] });
    expect(transactions).toMatchObject({ count: 1, transactions: [expect.objectContaining({ trackingNumber: "SHIPPO_TRANSIT" })] });
    expect(carriers).toMatchObject({ count: 1, carrierAccounts: [expect.objectContaining({ carrier: "usps" })] });
    expect(tracking).toMatchObject({ trackingNumber: "SHIPPO_TRANSIT", status: "TRANSIT", historyCount: 1 });
    expect(createdAddress).toMatchObject({ objectId: ADDR_TO, name: "Jane Doe" });
    expect(createdShipment).toMatchObject({ objectId: SHIPMENT_ID, rateCount: 12 });
    expect((createdShipment as { rates: unknown[] }).rates).toHaveLength(12);

    const addrPost = seen.find((c) => c.method === "POST" && c.url === "https://api.goshippo.com/addresses/");
    expect(addrPost?.body).toEqual({
      name: "Jane Doe",
      company: "Acme",
      street1: "500 Congress Ave",
      street2: "Suite 200",
      city: "Austin",
      state: "TX",
      zip: "78701",
      country: "US",
      phone: "5125551234",
      email: "jane@example.com",
      is_residential: false,
      validate: true,
      metadata: "qa-addr",
    });
    const shipPost = seen.find((c) => c.method === "POST" && c.url === "https://api.goshippo.com/shipments/");
    expect(shipPost?.body).toEqual({
      address_from: ADDR_FROM,
      address_to: ADDR_TO,
      parcels: [
        PARCEL_ID,
        { length: "10", width: "8", height: "4", distance_unit: "in", weight: "2.5", mass_unit: "lb" },
      ],
      async: false,
      metadata: "qa-ship",
    });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("ShippoToken shippo_test_secret_token");
    }
  });

  it("rejects invalid inputs, missing creds, incomplete writes (null/array/empty), HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => shippoClient({}, vi.fn(async () => jsonResponse({ results: [] })))).toThrow(/Shippo API token is missing/);

    const client = shippoClient({ Authorization: "ShippoToken shippo_test_key" }, vi.fn(async () => jsonResponse({ results: [] })));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["shippo_list_addresses", { results: 500 }, { extra: true }],
      ["shippo_get_address", { addressId: "not-32-hex" }, { addressId: ADDR_FROM, extra: true }],
      ["shippo_list_shipments", { page: 0 }, { extra: true }],
      ["shippo_list_transactions", { page: -1 }, { extra: true }],
      ["shippo_list_carrier_accounts", { carrier: "INVALID CARRIER" }, { extra: true }],
      ["shippo_get_tracking_status", { carrier: "usps", trackingNumber: "../etc" }, { carrier: "usps", trackingNumber: "1234", extra: true }],
      ["shippo_create_address", { name: "A", street1: "1", city: "SF", state: "CA", zip: "94105", country: "USA" }, { name: "A", street1: "1", city: "SF", state: "CA", zip: "94105", country: "US", extra: true }],
      ["shippo_create_shipment", { addressFrom: ADDR_FROM, addressTo: ADDR_TO, parcels: [] }, { addressFrom: ADDR_FROM, addressTo: ADDR_TO, parcels: [PARCEL_ID], extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(SHIPPO_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("shippo_unknown", {})).rejects.toMatchObject({ status: 404 });

    for (const badBody of [null, [], { ok: true }]) {
      const incompleteWrite = shippoClient({ Authorization: "ShippoToken shippo_test_key" }, vi.fn(async () => jsonResponse(badBody)));
      await expect(
        incompleteWrite.invoke("shippo_create_address", { name: "A", street1: "1 Main", city: "SF", state: "CA", zip: "94105", country: "US" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "shippo_outcome_unknown" } });
      await expect(
        incompleteWrite.invoke("shippo_create_shipment", { addressFrom: ADDR_FROM, addressTo: ADDR_TO, parcels: [PARCEL_ID] }),
      ).rejects.toMatchObject({ status: 502, details: { code: "shippo_outcome_unknown" } });
    }

    const unauthClient = shippoClient({ Authorization: "ShippoToken bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = shippoClient({ Authorization: "ShippoToken k" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = shippoClient(
      { Authorization: "ShippoToken k" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("shippo_list_addresses", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "shippo_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = shippoClient({ Authorization: "ShippoToken k" }, vi.fn(async () => jsonResponse({ results: [] })), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
