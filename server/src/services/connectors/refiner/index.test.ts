import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  REFINER_API_URL,
  REFINER_METHOD,
  REFINER_TOOLS,
  isCurrentRefinerCatalogEntry,
  isRefinerConnection,
  refinerClient,
  refinerRisk,
  type RefinerRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer refiner_secret_api_key_555" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Refiner REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "refiner", connectionMethodKey: REFINER_METHOD, url: REFINER_API_URL },
    };
    expect(isRefinerConnection(conn)).toBe(true);
    expect(
      isRefinerConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "refiner", connectionMethodKey: REFINER_METHOD, url: `${REFINER_API_URL}/` },
      }),
    ).toBe(true);
    expect(isRefinerConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isRefinerConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "refiner", connectionMethodKey: REFINER_METHOD, url: "https://evil.example/v1" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("refiner");
    expect(registered?.tools).toHaveLength(8);
    expect(REFINER_TOOLS.map((t) => t.name)).toEqual([
      "refiner_get_project",
      "refiner_get_team_stats",
      "refiner_list_forms",
      "refiner_list_responses",
      "refiner_list_contacts",
      "refiner_list_segments",
      "refiner_identify_user",
      "refiner_track_event",
    ]);

    const expectedRisks: Record<string, "read" | "write"> = {
      refiner_get_project: "read",
      refiner_get_team_stats: "read",
      refiner_list_forms: "read",
      refiner_list_responses: "read",
      refiner_list_contacts: "read",
      refiner_list_segments: "read",
      refiner_identify_user: "write",
      refiner_track_event: "write",
    };
    for (const tool of REFINER_TOOLS) {
      const riskLevel = expectedRisks[tool.name];
      expect(riskLevel).toBeDefined();
      expect(refinerRisk(tool.name)).toBe(riskLevel);
      expect(registered?.risk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentRefinerCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(refinerRisk("refiner_unknown")).toBe("write");
    expect(
      isCurrentRefinerCatalogEntry({
        toolName: "refiner_get_project",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, cursor pagination round-trip, Bearer auth, and JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockReq: RefinerRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url === `${REFINER_API_URL}/`) {
        return jsonResponse({
          project_uuid: "1ae65cf0-f6c9-11f1-a616-cd2eedd8b2ea",
          project_name: "Environment #1",
          message: "Authentication successful",
        });
      }
      if (url.endsWith("/team/stats")) {
        return jsonResponse({ subscription: { plan: "Free Trial", mtu_count: 0, mtu_limit: 5000 } });
      }
      if (url.includes("/forms")) {
        return jsonResponse({
          items: [{ uuid: "2909c220-f6c9-11f1-b477-0370f706e425", name: "Customer Satisfaction (CSAT)" }],
          pagination: { items_count: 1, current_page: 1, last_page: 1, next_page_cursor: null },
        });
      }
      if (url.includes("/responses") && url.includes("cursor=")) {
        return jsonResponse({
          items: [{ uuid: "resp-page-2" }],
          pagination: { items_count: 1, next_page_cursor: null },
        });
      }
      if (url.includes("/responses")) {
        return jsonResponse({
          items: [{ uuid: "2cf4f5d0-f6c9-11f1-831d-a3ec77f38001" }],
          pagination: { items_count: 1, next_page_cursor: "cur/2+a=b" },
        });
      }
      if (url.includes("/contacts")) {
        return jsonResponse({
          items: [{ uuid: "31f127b0-f6c9-11f1-b15d-a1e23d7a07a8", display_name: "Test User" }],
          pagination: { items_count: 1, next_page_cursor: null },
        });
      }
      if (url.includes("/segments")) {
        return jsonResponse({
          items: [{ uuid: "1b05ab20-f6c9-11f1-88fc-e99557817ae9", name: "All Users" }],
          pagination: { items_count: 1, next_page_cursor: null },
        });
      }
      if (url.endsWith("/identify-user") && init.method === "POST") {
        return jsonResponse({ status: "success", uuid: "contact-123" });
      }
      if (url.endsWith("/track-event") && init.method === "POST") {
        return jsonResponse({ status: "success" });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = refinerClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({
      ok: true,
      projectUuid: "1ae65cf0-f6c9-11f1-a616-cd2eedd8b2ea",
      projectName: "Environment #1",
      message: "Authentication successful",
    });
    expect(await client.invoke("refiner_get_project", {})).toMatchObject({ projectName: "Environment #1" });
    expect(await client.invoke("refiner_get_team_stats", {})).toMatchObject({
      stats: { subscription: { plan: "Free Trial" } },
    });
    expect(await client.invoke("refiner_list_forms", { page: 1, perPage: 10 })).toMatchObject({ count: 1 });
    const respPage1 = (await client.invoke("refiner_list_responses", {
      formUuid: "2909c220-f6c9-11f1-b477-0370f706e425",
      perPage: 5,
    })) as { count: number; pagination?: { next_page_cursor?: string } };
    expect(respPage1.pagination?.next_page_cursor).toBe("cur/2+a=b");
    expect(
      await client.invoke("refiner_list_responses", { cursor: respPage1.pagination?.next_page_cursor }),
    ).toMatchObject({ count: 1 });
    expect(
      await client.invoke("refiner_list_contacts", {
        segmentUuid: "1b05ab20-f6c9-11f1-88fc-e99557817ae9",
        perPage: 5,
      }),
    ).toMatchObject({ count: 1 });
    expect(await client.invoke("refiner_list_segments", { page: 1 })).toMatchObject({ count: 1 });
    expect(
      await client.invoke("refiner_identify_user", {
        id: "user_42",
        email: "user@example.com",
        attributes: { plan: "pro", seats: 5 },
      }),
    ).toEqual({ result: { status: "success", uuid: "contact-123" } });
    expect(
      await client.invoke("refiner_track_event", {
        event: "checkout_completed",
        email: "user@example.com",
      }),
    ).toEqual({ result: { status: "success" } });

    expect(captured).toHaveLength(10);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer refiner_secret_api_key_555");
    }
    expect(captured[0]!.url).toBe(`${REFINER_API_URL}/`);
    expect(captured[1]!.url).toBe(`${REFINER_API_URL}/`);
    expect(captured[2]!.url).toBe(`${REFINER_API_URL}/team/stats`);
    expect(captured[3]!.url).toBe(`${REFINER_API_URL}/forms?page=1&per_page=10`);
    expect(captured[4]!.url).toBe(
      `${REFINER_API_URL}/responses?form_uuid=2909c220-f6c9-11f1-b477-0370f706e425&per_page=5`,
    );
    expect(captured[5]!.url).toBe(`${REFINER_API_URL}/responses?cursor=${encodeURIComponent("cur/2+a=b")}`);
    expect(captured[6]!.url).toBe(
      `${REFINER_API_URL}/contacts?segment_uuid=1b05ab20-f6c9-11f1-88fc-e99557817ae9&per_page=5`,
    );
    expect(captured[7]!.url).toBe(`${REFINER_API_URL}/segments?page=1`);
    expect(captured[8]).toMatchObject({
      method: "POST",
      url: `${REFINER_API_URL}/identify-user`,
      body: { id: "user_42", email: "user@example.com", plan: "pro", seats: 5 },
    });
    expect(captured[9]).toMatchObject({
      method: "POST",
      url: `${REFINER_API_URL}/track-event`,
      body: { event: "checkout_completed", email: "user@example.com" },
    });
  });

  it("rejects missing credentials and invalid arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: RefinerRequest = async () => {
      calls += 1;
      return jsonResponse({ items: [] });
    };

    expect(() => refinerClient({}, noop)).toThrow(/Reconnect Refiner/);
    expect(() => refinerClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Refiner/);

    const client = refinerClient(HEADERS, noop);
    await expect(client.invoke("refiner_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("refiner_list_responses", { formUuid: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("refiner_list_contacts", { segmentUuid: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("refiner_identify_user", {})).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("refiner_identify_user", { id: "user_42", attributes: { email: false } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("refiner_identify_user", { email: "user@example.com", attributes: { id: "override" } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("refiner_track_event", { event: "clicked" })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, bad lists, incomplete 2xx writes, 4 MiB limit, and mid-flight abort", async () => {
    const unauthorized = refinerClient(HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(unauthorized.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = refinerClient(HEADERS, async () => jsonResponse({ message: "Too many" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const leaky = refinerClient(HEADERS, async () =>
      jsonResponse({
        project_uuid: "uuid-1",
        project_name: "Leaked refiner_secret_api_key_555",
        message: "ok",
      }),
    );
    const sanitized = (await leaky.probe()) as { projectName: string };
    expect(sanitized.projectName).not.toContain("refiner_secret_api_key_555");

    const badList = refinerClient(HEADERS, async () => jsonResponse({ items: "not-array" }));
    await expect(badList.invoke("refiner_list_forms", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "refiner_bad_response" },
    });

    for (const badWriteRes of [
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ status: "error" }),
      () => jsonResponse({}),
    ]) {
      const incomplete = refinerClient(HEADERS, async () => badWriteRes());
      await expect(
        incomplete.invoke("refiner_track_event", { event: "signup", id: "u1" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "refiner_outcome_unknown" } });
    }

    const huge = refinerClient(HEADERS, async () =>
      new Response(JSON.stringify({ items: [{ blob: "a".repeat(4 * 1024 * 1024 + 64) }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(huge.invoke("refiner_list_forms", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "refiner_output_limit" },
    });

    const controller = new AbortController();
    const aborting = refinerClient(
      HEADERS,
      async (_url, init) => {
        controller.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse({ project_uuid: "uuid-1" });
      },
      controller.signal,
    );
    await expect(aborting.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "refiner_deadline_exceeded" },
    });
  });
});
