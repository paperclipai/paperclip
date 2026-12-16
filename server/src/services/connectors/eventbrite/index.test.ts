import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  EVENTBRITE_API_URL,
  EVENTBRITE_METHOD,
  EVENTBRITE_TOOLS,
  eventbriteClient,
  eventbriteRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Eventbrite reviewed REST connector", () => {
  const headers = { Authorization: "Bearer eb_test_secret_token_777777" };

  it("registers in REST_CONNECTORS and matches only pinned eventbrite rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "eventbrite",
          connectionMethodKey: EVENTBRITE_METHOD,
          url: EVENTBRITE_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("eventbrite");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "eventbrite",
          connectionMethodKey: EVENTBRITE_METHOD,
          url: "https://evil.example.com/v3",
        },
      }),
    ).toBeUndefined();

    expect(EVENTBRITE_TOOLS).toHaveLength(9);
    expect(EVENTBRITE_TOOLS.filter((t) => eventbriteRisk(t.name) === "read")).toHaveLength(7);
    expect(EVENTBRITE_TOOLS.filter((t) => eventbriteRisk(t.name) === "write")).toHaveLength(2);
  });

  it("probes /users/me/ with Bearer auth and redacts leaked secrets in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = eventbriteClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({ id: "3023604788774", name: "Dotta eb_test_secret_token_777777" });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, userId: "3023604788774" });
    expect(JSON.stringify(probeRes)).not.toContain("eb_test_secret_token_777777");
    expect(seen).toEqual([
      {
        url: `${EVENTBRITE_API_URL}/users/me/`,
        method: "GET",
        auth: "Bearer eb_test_secret_token_777777",
      },
    ]);

    const userRes = await client.invoke("eventbrite_get_current_user", {});
    expect(JSON.stringify(userRes)).not.toContain("eb_test_secret_token_777777");
  });

  it("invokes all 9 tools with exact URLs, methods, query params, JSON bodies, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = eventbriteClient(headers, async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/users/me/")) return jsonResponse({ id: "1", name: "Dotta" });
      if (url.endsWith("/organizations/")) return jsonResponse({ organizations: [{ id: "10" }], pagination: {} });
      if (url.includes("/organizations/10/events/") && init.method === "POST") {
        return jsonResponse({ id: "999", status: "draft" }, 201);
      }
      if (url.includes("/organizations/10/events/")) return jsonResponse({ events: [{ id: "999" }], pagination: {} });
      if (url.includes("/events/999/orders/")) return jsonResponse({ orders: [], pagination: {} });
      if (url.includes("/events/999/attendees/")) return jsonResponse({ attendees: [], pagination: {} });
      if (url.includes("/organizations/10/venues/")) return jsonResponse({ venues: [], pagination: {} });
      if (url.endsWith("/events/999/publish/")) return jsonResponse({ published: true });
      return jsonResponse({ id: "999", status: "draft" });
    });

    await client.invoke("eventbrite_get_current_user", {});
    await client.invoke("eventbrite_list_organizations", {});
    await client.invoke("eventbrite_list_events", { organizationId: "10", status: "draft", pageSize: 10 });
    await client.invoke("eventbrite_get_event", { eventId: "999" });
    await client.invoke("eventbrite_list_event_orders", { eventId: "999", status: "active" });
    await client.invoke("eventbrite_list_event_attendees", { eventId: "999", status: "attending" });
    await client.invoke("eventbrite_list_venues", { organizationId: "10" });
    const created = (await client.invoke("eventbrite_create_event", {
      organizationId: "10",
      name: "Launch Meetup",
      startUtc: "2027-03-01T18:00:00Z",
      endUtc: "2027-03-01T20:00:00Z",
      timezone: "America/Los_Angeles",
      currency: "USD",
      onlineEvent: true,
      listed: false,
      summary: "Demo meetup",
    })) as Record<string, unknown>;
    expect(created).toMatchObject({ id: "999", status: "draft" });

    const published = (await client.invoke("eventbrite_publish_event", {
      eventId: "999",
    })) as Record<string, unknown>;
    expect(published).toEqual({ published: true });

    expect(calls).toEqual([
      { url: `${EVENTBRITE_API_URL}/users/me/`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/users/me/organizations/`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/organizations/10/events/?status=draft&page_size=10`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/events/999/`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/events/999/orders/?status=active`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/events/999/attendees/?status=attending`, method: "GET", body: null },
      { url: `${EVENTBRITE_API_URL}/organizations/10/venues/`, method: "GET", body: null },
      {
        url: `${EVENTBRITE_API_URL}/organizations/10/events/`,
        method: "POST",
        body: JSON.stringify({
          event: {
            name: { html: "Launch Meetup" },
            start: { timezone: "America/Los_Angeles", utc: "2027-03-01T18:00:00Z" },
            end: { timezone: "America/Los_Angeles", utc: "2027-03-01T20:00:00Z" },
            currency: "USD",
            online_event: true,
            listed: false,
            summary: "Demo meetup",
          },
        }),
      },
      { url: `${EVENTBRITE_API_URL}/events/999/publish/`, method: "POST", body: null },
    ]);
  });

  it("returns eventbrite_outcome_unknown for unconfirmed 2xx writes and rejects impossible dates & reversed ranges", async () => {
    for (const resp of [
      () => jsonResponse({ status: "draft" }),
      () => jsonResponse({ id: "not-numeric" }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badWrite = eventbriteClient(headers, async () => resp());
      await expect(
        badWrite.invoke("eventbrite_create_event", {
          organizationId: "10",
          name: "Test",
          startUtc: "2027-03-01T18:00:00Z",
          endUtc: "2027-03-01T19:00:00Z",
          timezone: "UTC",
          currency: "USD",
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "eventbrite_outcome_unknown" } });
    }

    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse({ published: false }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badPublish = eventbriteClient(headers, async () => resp());
      await expect(
        badPublish.invoke("eventbrite_publish_event", { eventId: "999" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "eventbrite_outcome_unknown" } });
    }

    const client = eventbriteClient(headers, async () => jsonResponse({}));
    await expect(
      client.invoke("eventbrite_create_event", {
        organizationId: "10",
        name: "Impossible Feb 30",
        startUtc: "2027-02-30T18:00:00Z",
        endUtc: "2027-03-01T19:00:00Z",
        timezone: "UTC",
        currency: "USD",
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      client.invoke("eventbrite_create_event", {
        organizationId: "10",
        name: "Reversed",
        startUtc: "2027-03-01T20:00:00Z",
        endUtc: "2027-03-01T18:00:00Z",
        timezone: "UTC",
        currency: "USD",
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(client.invoke("eventbrite_get_event", { eventId: "../123" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("eventbrite_get_current_user", { extra: 1 })).rejects.toMatchObject({
      status: 400,
    });
  });
});
