import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  SAVVYCAL_API_URL,
  SAVVYCAL_METHOD,
  SAVVYCAL_TOOLS,
  isCurrentSavvyCalCatalogEntry,
  isSavvyCalConnection,
  savvyCalClient,
  savvyCalRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "pt_secret_savvycal+key=9876543210";

describe("SavvyCal REST connector", () => {
  it("matches only host-pinned SavvyCal connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "savvycal",
        connectionMethodKey: SAVVYCAL_METHOD,
        url: SAVVYCAL_API_URL,
      },
    };
    expect(isSavvyCalConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("savvycal");
    expect(
      isSavvyCalConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "savvycal", connectionMethodKey: SAVVYCAL_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isSavvyCalConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "savvycal", connectionMethodKey: SAVVYCAL_METHOD, url: SAVVYCAL_API_URL },
      }),
    ).toBe(false);

    expect(SAVVYCAL_TOOLS.map((tool) => tool.name)).toEqual([
      "savvycal_get_me",
      "savvycal_list_links",
      "savvycal_get_link",
      "savvycal_list_events",
      "savvycal_create_event",
    ]);

    for (const tool of SAVVYCAL_TOOLS) {
      const risk = savvyCalRisk(tool.name);
      expect(
        isCurrentSavvyCalCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(savvyCalRisk("savvycal_unknown")).toBe("destructive");
  });

  it("executes probe and all 5 tools with exact URLs, Bearer auth, and default limits", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization"), body });

      if (url === `${SAVVYCAL_API_URL}/v1/me`) {
        return jsonResponse({
          id: "user_01TEST",
          display_name: "Alex Doe",
          first_name: "Alex",
          last_name: "Doe",
          email: "private@example.com",
          time_zone: "America/Chicago",
          plan: "free",
          time_format: "12h",
          first_day_of_week: "sunday",
        });
      }
      if (url.startsWith(`${SAVVYCAL_API_URL}/v1/links?`)) {
        return jsonResponse({
          entries: [
            {
              id: "link_01TEST",
              name: "Intro Call",
              slug: "intro",
              state: "active",
              default_duration: 30,
              durations: [15, 30],
              increment: 15,
              scope: { id: "scope_01", name: "Alex Doe", slug: "alex" },
            },
          ],
          metadata: { after: "cur_next", before: null, limit: 20 },
        });
      }
      if (url === `${SAVVYCAL_API_URL}/v1/links/link_01TEST`) {
        return jsonResponse({
          id: "link_01TEST",
          name: "Intro Call",
          slug: "intro",
          state: "active",
          default_duration: 30,
          durations: [15, 30],
          increment: 15,
          scope: { id: "scope_01", name: "Alex Doe", slug: "alex" },
        });
      }
      if (url.startsWith(`${SAVVYCAL_API_URL}/v1/events?`)) {
        return jsonResponse({
          entries: [
            {
              id: "evt_01TEST",
              summary: "Intro Call with Sam",
              state: "confirmed",
              start_at: "2026-12-14T15:00:00Z",
              end_at: "2026-12-14T15:30:00Z",
              time_zone: "America/Chicago",
              location: "Zoom",
              link_id: "link_01TEST",
              attendees: [{ email: "sam@example.com" }],
            },
          ],
          metadata: { after: null, before: null, limit: 20 },
        });
      }
      if (url === `${SAVVYCAL_API_URL}/v1/events` && init.method === "POST") {
        return jsonResponse({
          id: "evt_02NEW",
          summary: "Demo",
          state: "confirmed",
          start_at: "2026-12-15T16:00:00Z",
          end_at: "2026-12-15T16:30:00Z",
          time_zone: "America/Chicago",
          location: null,
          link_id: "link_01TEST",
          attendees: [{ email: "guest@example.com" }],
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, id: "user_01TEST", plan: "free", timeZone: "America/Chicago" });
    const me = await client.invoke("savvycal_get_me", {});
    expect(me).toEqual({
      id: "user_01TEST",
      displayName: "Alex Doe",
      firstName: "Alex",
      lastName: "Doe",
      timeZone: "America/Chicago",
      plan: "free",
      timeFormat: "12h",
      firstDayOfWeek: "sunday",
    });
    expect(JSON.stringify(me)).not.toContain("private@example.com");

    expect(await client.invoke("savvycal_list_links", {})).toEqual({
      count: 1,
      nextAfter: "cur_next",
      prevBefore: null,
      links: [
        {
          id: "link_01TEST",
          name: "Intro Call",
          slug: "intro",
          state: "active",
          defaultDuration: 30,
          durations: [15, 30],
          increment: 15,
          scopeId: "scope_01",
          scopeName: "Alex Doe",
          scopeSlug: "alex",
        },
      ],
    });

    expect(await client.invoke("savvycal_get_link", { linkId: "link_01TEST" })).toMatchObject({
      id: "link_01TEST",
      name: "Intro Call",
    });

    const events = await client.invoke("savvycal_list_events", { status: "confirmed" });
    expect(events).toEqual({
      count: 1,
      nextAfter: null,
      prevBefore: null,
      events: [
        {
          id: "evt_01TEST",
          summary: "Intro Call with Sam",
          state: "confirmed",
          startAt: "2026-12-14T15:00:00Z",
          endAt: "2026-12-14T15:30:00Z",
          timeZone: "America/Chicago",
          location: "Zoom",
          linkId: "link_01TEST",
          attendeeCount: 1,
        },
      ],
    });
    expect(JSON.stringify(events)).not.toContain("sam@example.com");

    expect(
      await client.invoke("savvycal_create_event", {
        linkId: "link_01TEST",
        startAt: "2026-12-15T16:00:00Z",
        duration: 30,
        timeZone: "America/Chicago",
        displayName: "Guest User",
        email: "guest@example.com",
        summary: "Demo",
      }),
    ).toMatchObject({ id: "evt_02NEW", summary: "Demo", state: "confirmed", attendeeCount: 1 });

    expect(calls.every((call) => call.auth === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${SAVVYCAL_API_URL}/v1/me`,
      `GET ${SAVVYCAL_API_URL}/v1/me`,
      `GET ${SAVVYCAL_API_URL}/v1/links?limit=20`,
      `GET ${SAVVYCAL_API_URL}/v1/links/link_01TEST`,
      `GET ${SAVVYCAL_API_URL}/v1/events?limit=20&status=confirmed`,
      `POST ${SAVVYCAL_API_URL}/v1/events`,
    ]);
    expect(calls[5]?.body).toEqual({
      link_id: "link_01TEST",
      start_at: "2026-12-15T16:00:00Z",
      duration: 30,
      time_zone: "America/Chicago",
      display_name: "Guest User",
      email: "guest@example.com",
      summary: "Demo",
    });
  });

  it("rejects invalid and unknown-key arguments across all 5 tools with zero upstream calls", async () => {
    let calls = 0;
    const client = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ id: "ok" });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["savvycal_get_me", { extra: true }],
      ["savvycal_list_links", { limit: 0 }],
      ["savvycal_list_links", { extra: true }],
      ["savvycal_get_link", { linkId: "." }],
      ["savvycal_get_link", { linkId: ".." }],
      ["savvycal_get_link", { linkId: "bad/id" }],
      ["savvycal_get_link", { linkId: "link_01", extra: true }],
      ["savvycal_list_events", { status: "pending" }],
      ["savvycal_list_events", { scopeId: ".." }],
      ["savvycal_list_events", { extra: true }],
      ["savvycal_create_event", { linkId: "..", startAt: "2026-12-15T16:00:00Z", duration: 30, timeZone: "UTC", displayName: "A", email: "a@example.com" }],
      ["savvycal_create_event", { linkId: "link_01", startAt: "not-a-date", duration: 30, timeZone: "UTC", displayName: "A", email: "a@example.com" }],
      ["savvycal_create_event", { linkId: "link_01", startAt: "2026-12-15T16:00:00Z", duration: 30, timeZone: "UTC", displayName: "A", email: "bad-email" }],
      ["savvycal_create_event", { linkId: "link_01", startAt: "2026-12-15T16:00:00Z", duration: 30, timeZone: "UTC", displayName: "A", email: "a@example.com", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "savvycal_arguments_invalid" },
      });
    }

    await expect(client.invoke("savvycal_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "savvycal_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, redacts secrets, enforces 4 MiB cap, and handles pre-aborted vs in-flight write timeouts", async () => {
    const emptyObj = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "savvycal_invalid_response" },
    });

    const nullEntry = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({ entries: [null] }));
    await expect(nullEntry.invoke("savvycal_list_links", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "savvycal_invalid_response" },
    });

    for (const makeResponse of [
      () => new Response(null, { status: 204 }),
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
      () => jsonResponse({}, 200),
    ]) {
      const weirdWrite = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => makeResponse());
      await expect(
        weirdWrite.invoke("savvycal_create_event", {
          linkId: "link_01",
          startAt: "2026-12-15T16:00:00Z",
          duration: 30,
          timeZone: "UTC",
          displayName: "Guest",
          email: "guest@example.com",
        }),
      ).rejects.toMatchObject({
        status: 502,
        details: { code: "savvycal_outcome_unknown" },
      });
    }

    const leakySuccess = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        id: "user_01",
        display_name: `raw ${TEST_KEY} encoded ${encodeURIComponent(TEST_KEY)}`,
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("savvycal_get_me", {}));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain(encodeURIComponent(TEST_KEY));

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "savvycal_unauthorized"],
      [403, 403, "savvycal_forbidden"],
      [404, 404, "savvycal_not_found"],
      [429, 429, "savvycal_rate_limited"],
      [500, 502, "savvycal_request_failed"],
    ] as const) {
      const failing = savvyCalClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ error: `Rejected ${TEST_KEY} ${encodeURIComponent(TEST_KEY)}` }, status),
      );
      const err = await failing.invoke("savvycal_get_me", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    const huge = savvyCalClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(huge.invoke("savvycal_get_me", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "savvycal_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = savvyCalClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ id: "evt_01" });
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(
      preAbortedClient.invoke("savvycal_create_event", {
        linkId: "link_01",
        startAt: "2026-12-15T16:00:00Z",
        duration: 30,
        timeZone: "UTC",
        displayName: "Guest",
        email: "guest@example.com",
      }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "savvycal_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeController = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slowWrite = savvyCalClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      writeController.signal,
      Date.now() + 5_000,
    );
    const pendingWrite = slowWrite.invoke("savvycal_create_event", {
      linkId: "link_01",
      startAt: "2026-12-15T16:00:00Z",
      duration: 30,
      timeZone: "UTC",
      displayName: "Guest",
      email: "guest@example.com",
    });
    await dispatchedPromise;
    writeController.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "savvycal_outcome_unknown" },
    });
    expect(signalAborted).toBe(true);
  });
});
