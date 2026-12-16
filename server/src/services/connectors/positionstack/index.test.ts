import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  POSITIONSTACK_METHOD,
  POSITIONSTACK_TOOLS,
  isCurrentPositionstackCatalogEntry,
  isPositionstackConnection,
  positionstackClient,
  positionstackRisk,
  type PositionstackRequest,
} from "./index.js";

const SECRET_KEY = "pos_secret_key_99887766";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Positionstack REST connector", () => {
  it("registers in restConnectorFor and exposes 2 read-only tools", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "positionstack", methodId: POSITIONSTACK_METHOD },
    };
    expect(isPositionstackConnection(conn)).toBe(true);
    expect(isPositionstackConnection({ transport: "mcp_http", config: { sourceTemplateKey: "positionstack" } })).toBe(
      false,
    );

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("positionstack");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "positionstack_forward_geocode",
      "positionstack_reverse_geocode",
    ]);
    expect(POSITIONSTACK_TOOLS).toHaveLength(2);
    for (const tool of POSITIONSTACK_TOOLS) {
      expect(positionstackRisk(tool.name)).toBe("read");
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    expect(
      isCurrentPositionstackCatalogEntry({
        toolName: "positionstack_forward_geocode",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes /forward with zero-cost validation_error check and invokes both tools with access_key while stripping Authorization", async () => {
    const seen: Array<{ url: string; method: string; hasAnyAuthHeader: boolean }> = [];
    const request: PositionstackRequest = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({
        url,
        method: init.method ?? "GET",
        hasAnyAuthHeader: Object.keys(headers).some((k) => k.toLowerCase() === "authorization"),
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/positionstack/v1/forward" && !parsed.searchParams.has("query")) {
        return jsonResponse(
          { error: { code: "validation_error", message: "Request failed with validation error" } },
          422,
        );
      }
      return jsonResponse({
        data: [
          {
            latitude: 37.422002,
            longitude: -122.084936,
            type: "address",
            name: "1600 Amphitheatre Parkway",
            postal_code: "94043",
            locality: "Mountain View",
            region: "California",
            region_code: "CA",
            country: "United States",
            country_code: "USA",
            confidence: 1,
          },
        ],
      });
    };

    const client = positionstackClient({ Authorization: `Bearer ${SECRET_KEY}` }, request);
    expect(await client.probe()).toEqual({ ok: true });
    expect(new URL(seen[0]!.url).searchParams.has("query")).toBe(false);

    const fwd = (await client.invoke("positionstack_forward_geocode", {
      query: "1600 Amphitheatre Parkway, Mountain View, CA",
      country: "us",
      limit: 1,
    })) as Record<string, unknown>;
    expect(fwd.count).toBe(1);
    expect(((fwd.results as Array<Record<string, unknown>>)[0]!).locality).toBe("Mountain View");

    const rev = (await client.invoke("positionstack_reverse_geocode", {
      latitude: 37.422002,
      longitude: -122.084936,
      limit: 1,
    })) as Record<string, unknown>;
    expect(rev.count).toBe(1);
    expect(((rev.results as Array<Record<string, unknown>>)[0]!).postalCode).toBe("94043");

    expect(seen).toHaveLength(3);
    for (const req of seen) {
      expect(req.method).toBe("GET");
      expect(req.hasAnyAuthHeader).toBe(false);
      expect(new URL(req.url).searchParams.get("access_key")).toBe(SECRET_KEY);
    }
    expect(new URL(seen[1]!.url).origin + new URL(seen[1]!.url).pathname).toBe(
      "https://api.apilayer.net/positionstack/v1/forward",
    );
    expect(new URL(seen[1]!.url).searchParams.get("country")).toBe("US");
    expect(new URL(seen[2]!.url).origin + new URL(seen[2]!.url).pathname).toBe(
      "https://api.apilayer.net/positionstack/v1/reverse",
    );
    expect(new URL(seen[2]!.url).searchParams.get("query")).toBe("37.422002,-122.084936");
  });

  it("rejects unknown tools and invalid forward/reverse inputs without making upstream calls", async () => {
    let calls = 0;
    const client = positionstackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    });

    await expect(client.invoke("positionstack_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("positionstack_forward_geocode", { query: "" })).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("positionstack_forward_geocode", { query: "Berlin", country: "INVALID" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("positionstack_forward_geocode", { query: "Berlin", country: `${"US,".repeat(17)}US` }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("positionstack_reverse_geocode", { latitude: 95, longitude: 0 }),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, HTTP-200 error objects, redacts access_key, and enforces 4 MiB response cap", async () => {
    const authErrClient = positionstackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({ error: { code: "invalid_access_key", message: `Bad key ${SECRET_KEY}` } }, 200),
    );
    let caught: unknown;
    try {
      await authErrClient.probe();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(401);
    expect((caught as HttpError).message).not.toContain(SECRET_KEY);

    const rateClient = positionstackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({ error: { code: "usage_limit_reached", message: "Quota reached" } }, 429),
    );
    await expect(rateClient.invoke("positionstack_forward_geocode", { query: "Paris" })).rejects.toMatchObject({
      status: 429,
    });

    const hugeClient = positionstackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.probe()).rejects.toMatchObject({ status: 502 });
    await expect(hugeClient.invoke("positionstack_forward_geocode", { query: "Paris" })).rejects.toMatchObject({
      status: 502,
    });
  });
});
