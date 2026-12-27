import { describe, expect, it } from "vitest";
import {
  HUBSPOT_API_URL,
  HUBSPOT_METHOD,
  HUBSPOT_TOOLS,
  hubspotClient,
  hubspotRisk,
  isCurrentHubspotCatalogEntry,
  isHubspotConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "pat-na1-test-secret-token";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("hubspot REST connector", () => {
  it("matches only hubspot rest_api connections on the canonical base URL", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "hubspot", connectionMethodKey: HUBSPOT_METHOD, url: HUBSPOT_API_URL },
    };
    expect(isHubspotConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("hubspot");
    expect(isHubspotConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "hubspot", connectionMethodKey: HUBSPOT_METHOD, url: "https://evil.example" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes for every tool", () => {
    expect(HUBSPOT_TOOLS).toHaveLength(25);
    for (const tool of HUBSPOT_TOOLS) {
      expect(isCurrentHubspotCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, hubspotRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: hubspotRisk(tool.name),
      })).toBe(true);
    }
    const tool = HUBSPOT_TOOLS[0]!;
    expect(isCurrentHubspotCatalogEntry({
      toolName: tool.name,
      versionHash: "stale",
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: hubspotRisk(tool.name),
    })).toBe(false);
  });

  it("rejects missing bearer token", () => {
    expect(() => hubspotClient({}, async () => jsonResponse({}))).toThrow(/Reconnect HubSpot/);
  });

  it("executes all 23 HubSpot CRM, list, email, and event tools with verified URLs, headers, payloads, and token redaction", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
    const client = hubspotClient(AUTH_HEADERS, async (url, init) => {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) as unknown : undefined;
      calls.push({ url, method, headers, body });

      if (url.endsWith("/account-info/v3/details")) {
        return jsonResponse({ portalId: 248353035, accountType: "STANDARD", uiDomain: `app.hubspot.com ${VALID_TOKEN}` });
      }
      if (url.includes("/crm/v3/objects/contacts/search") && method === "POST") {
        return jsonResponse({ total: 1, results: [{ id: "101", properties: { email: "ada@example.com" } }] });
      }
      if (url.includes("/crm/v3/objects/contacts/102") && method === "PATCH") {
        return jsonResponse({ id: "102", properties: (body as Record<string, unknown>)?.properties });
      }
      if (url.includes("/crm/v3/objects/contacts") && method === "GET") {
        return jsonResponse({ results: [{ id: "101", properties: { email: "ada@example.com" } }], paging: { next: { after: "102" } } });
      }
      if (url.includes("/crm/v3/objects/contacts") && method === "POST") {
        return jsonResponse({ id: "102", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/companies") && method === "GET") {
        return jsonResponse({ results: [{ id: "201", properties: { name: "Acme" } }] });
      }
      if (url.includes("/crm/v3/objects/companies") && method === "POST") {
        return jsonResponse({ id: "202", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/deals") && method === "GET") {
        return jsonResponse({ results: [{ id: "301", properties: { dealname: "Enterprise" } }] });
      }
      if (url.includes("/crm/v3/objects/deals") && method === "POST") {
        return jsonResponse({ id: "302", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/notes") && method === "POST") {
        return jsonResponse({ id: "501", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/tasks") && method === "GET") {
        return jsonResponse({
          results: [{ id: "551", properties: { hs_task_subject: "Follow up on ABM page", hs_task_status: "NOT_STARTED" } }],
          paging: { next: { after: "552" } },
        });
      }
      if (url.includes("/crm/v3/objects/tasks") && method === "POST") {
        return jsonResponse({ id: "552", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.includes("/crm/v3/lists/search") && method === "POST") {
        return jsonResponse({
          lists: [{ listId: "42", name: `ABM Tier 1 ${VALID_TOKEN}`, objectTypeId: "0-2", processingType: "MANUAL", size: 12 }],
          offset: 1,
          hasMore: false,
          total: 1,
        });
      }
      if (url.endsWith("/crm/v3/lists/42/memberships/add") && method === "PUT") {
        return jsonResponse({ recordsIdsAdded: ["201", "202"], recordIdsMissing: [] });
      }
      if (url.endsWith("/crm/v3/lists/42/memberships/remove") && method === "PUT") {
        return jsonResponse({ recordsIdsRemoved: ["202"], recordIdsMissing: [] });
      }
      if (url.includes("/crm/v3/lists/42/memberships") && method === "GET") {
        return jsonResponse({
          results: [{ recordId: "201", membershipTimestamp: "2026-12-17T00:00:00Z" }],
          paging: { next: { after: "cursor-2" } },
        });
      }
      if (url.endsWith("/crm/v3/lists/42") && method === "GET") {
        return jsonResponse({ list: { listId: "42", name: "ABM Tier 1", objectTypeId: "0-2", processingType: "MANUAL", size: 12 } });
      }
      if (url.endsWith("/crm/v3/lists") && method === "POST") {
        return jsonResponse({ list: { listId: "43", name: "Nordic SaaS", objectTypeId: "0-2", processingType: "MANUAL", size: 0 } }, 201);
      }
      if (url.includes("/crm/v3/objects/emails") && method === "GET") {
        return jsonResponse({
          results: [{ id: "601", properties: { hs_email_subject: "Intro to Acme", hs_email_status: "SENT" } }],
          paging: { next: { after: "602" } },
        });
      }
      if (url.includes("/crm/v3/objects/emails") && method === "POST") {
        return jsonResponse({ id: "602", properties: (body as Record<string, unknown>)?.properties }, 201);
      }
      if (url.endsWith("/marketing/v4/email/single-send") && method === "POST") {
        return jsonResponse({ statusId: "send-1", status: "PENDING", requestedAt: "2026-12-17T12:00:00Z", eventId: { id: "evt-1" } });
      }
      if (url.includes("/marketing/v3/emails/statistics/list") && method === "GET") {
        return jsonResponse({
          aggregate: { counters: { sent: 100, open: 45, click: 12, bounce: 1 } },
          emails: ["9001"],
        });
      }
      if (url.includes("/marketing/v3/emails") && method === "GET") {
        return jsonResponse({
          total: 1,
          results: [{ id: "9001", name: "Q4 ABM Campaign", subject: "Creative automation", state: "PUBLISHED", stats: { counters: { click: 12 } } }],
          paging: { next: { after: "9002" } },
        });
      }
      if (url.includes("/email/public/v1/events") && method === "GET") {
        return jsonResponse({
          events: [{ id: "ev-1", type: "CLICK", recipient: "alex@acme.example", url: `https://acme.example/demo?token=${VALID_TOKEN}`, created: 1734436800000 }],
          hasMore: true,
          offset: "next-offset-1",
        });
      }
      if (url.includes("/events/v3/events") && method === "GET") {
        return jsonResponse({
          results: [{ id: "beh-1", eventType: "pe123_demo_click", objectType: "contact", objectId: "101", occurredAt: "2026-12-17T12:00:00Z", properties: { page: "/pricing" } }],
          paging: { next: { after: "ev-cursor-2" } },
        });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as Record<string, unknown>;
    expect(probe.portalId).toBe(248353035);
    expect(String(probe.uiDomain)).not.toContain(VALID_TOKEN);

    expect((await client.invoke("hubspot_get_account_info", {}) as { portalId: number }).portalId).toBe(248353035);
    expect((await client.invoke("hubspot_list_contacts", { limit: 10 }) as { nextAfter: string | null }).nextAfter).toBe("102");
    expect((await client.invoke("hubspot_search_contacts", { query: "ada" }) as { total: number }).total).toBe(1);
    expect((await client.invoke("hubspot_create_contact", { email: "grace@example.com", firstname: "Grace" }) as { id: string }).id).toBe("102");

    await client.invoke("hubspot_update_contact", { contactId: "102", firstname: "Grace", properties: { phone: null } });
    const patchCall = calls.find(c => c.method === "PATCH" && c.url.includes("/contacts/102"));
    expect(patchCall?.body).toEqual({ properties: { phone: "", firstname: "Grace" } });

    expect((await client.invoke("hubspot_list_companies", {}) as { companies: unknown[] }).companies).toHaveLength(1);
    expect((await client.invoke("hubspot_create_company", { name: "Paperclip", domain: "paperclip.ing" }) as { id: string }).id).toBe("202");
    expect((await client.invoke("hubspot_list_deals", {}) as { deals: unknown[] }).deals).toHaveLength(1);
    expect((await client.invoke("hubspot_create_deal", { dealname: "Pilot", amount: 5000 }) as { id: string }).id).toBe("302");

    const note = await client.invoke("hubspot_create_note", { body: "Follow up", contactId: "102", companyId: "202", dealId: "302" }) as { id: string };
    expect(note.id).toBe("501");
    const noteCall = calls.find(c => c.url.includes("/notes"));
    expect((noteCall?.body as Record<string, unknown>)?.associations).toHaveLength(3);

    const listedTasks = await client.invoke("hubspot_list_tasks", { limit: 10, after: "550" }) as { tasks: unknown[]; nextAfter: string | null };
    expect(listedTasks.tasks).toHaveLength(1);
    expect(listedTasks.nextAfter).toBe("552");

    const createdTask = await client.invoke("hubspot_create_task", {
      subject: "Review personalized ABM page",
      body: "Approve draft email and landing page before outreach.",
      status: "NOT_STARTED",
      priority: "HIGH",
      type: "TODO",
      timestamp: "2026-12-24T10:00:00.000Z",
      ownerId: "777",
      contactId: "102",
      companyId: "202",
      dealId: "302",
    }) as { id: string };
    expect(createdTask.id).toBe("552");
    const taskCall = calls.find(c => c.method === "POST" && c.url.includes("/crm/v3/objects/tasks"));
    expect(taskCall?.body).toEqual({
      properties: {
        hs_timestamp: "2026-12-24T10:00:00.000Z",
        hs_task_subject: "Review personalized ABM page",
        hs_task_status: "NOT_STARTED",
        hs_task_type: "TODO",
        hs_task_body: "Approve draft email and landing page before outreach.",
        hs_task_priority: "HIGH",
        hubspot_owner_id: "777",
      },
      associations: [
        { to: { id: "102" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 204 }] },
        { to: { id: "202" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 192 }] },
        { to: { id: "302" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 216 }] },
      ],
    });

    const searchedLists = await client.invoke("hubspot_search_lists", { query: "ABM", objectTypeId: "0-2", processingTypes: ["MANUAL"], count: 15, offset: 5 }) as {
      lists: Array<{ listId: string; name: string }>;
      total: number;
    };
    expect(searchedLists.total).toBe(1);
    expect(searchedLists.lists[0]?.listId).toBe("42");
    expect(searchedLists.lists[0]?.name).not.toContain(VALID_TOKEN);
    expect(calls.find(c => c.url.endsWith("/crm/v3/lists/search"))?.body).toEqual({
      query: "ABM",
      objectTypeId: "0-2",
      processingTypes: ["MANUAL"],
      count: 15,
      offset: 5,
    });

    const fetchedList = await client.invoke("hubspot_get_list", { listId: "42" }) as { listId: string; objectTypeId: string };
    expect(fetchedList.listId).toBe("42");
    expect(fetchedList.objectTypeId).toBe("0-2");

    const memberships = await client.invoke("hubspot_get_list_memberships", { listId: "42", limit: 25, after: "cursor-1" }) as {
      memberships: Array<{ recordId: string }>;
      nextAfter: string | null;
    };
    expect(memberships.memberships[0]?.recordId).toBe("201");
    expect(memberships.nextAfter).toBe("cursor-2");

    const createdList = await client.invoke("hubspot_create_list", { name: "Nordic SaaS", objectTypeId: "0-2" }) as { listId: string };
    expect(createdList.listId).toBe("43");
    expect(calls.find(c => c.method === "POST" && c.url.endsWith("/crm/v3/lists"))?.body).toEqual({
      name: "Nordic SaaS",
      objectTypeId: "0-2",
      processingType: "MANUAL",
    });

    const added = await client.invoke("hubspot_add_list_members", { listId: "42", recordIds: ["201", "202"] }) as { recordsIdsAdded: string[] };
    expect(added.recordsIdsAdded).toEqual(["201", "202"]);
    expect(calls.find(c => c.url.endsWith("/memberships/add"))?.body).toEqual(["201", "202"]);

    const removed = await client.invoke("hubspot_remove_list_members", { listId: "42", recordIds: ["202"] }) as { recordsIdsRemoved: string[] };
    expect(removed.recordsIdsRemoved).toEqual(["202"]);
    expect(calls.find(c => c.url.endsWith("/memberships/remove"))?.body).toEqual(["202"]);

    const listedEmails = await client.invoke("hubspot_list_emails", { limit: 10, after: "600" }) as { emails: unknown[]; nextAfter: string | null };
    expect(listedEmails.emails).toHaveLength(1);
    expect(listedEmails.nextAfter).toBe("602");

    const createdEmail = await client.invoke("hubspot_create_email", {
      subject: "ABM Outreach",
      text: "Hi Alex, quick note on creative automation.",
      html: "<p>Hi Alex, quick note on creative automation.</p>",
      timestamp: "2026-12-17T12:00:00.000Z",
      ownerId: "777",
      fromEmail: "sales@paperclip.ing",
      toEmail: "alex@acme.example",
      contactId: "102",
      companyId: "202",
      dealId: "302",
    }) as { id: string };
    expect(createdEmail.id).toBe("602");
    const emailCall = calls.find(c => c.method === "POST" && c.url.includes("/crm/v3/objects/emails"));
    expect(emailCall?.body).toEqual({
      properties: {
        hs_timestamp: "2026-12-17T12:00:00.000Z",
        hs_email_direction: "EMAIL",
        hs_email_status: "SENT",
        hs_email_subject: "ABM Outreach",
        hs_email_text: "Hi Alex, quick note on creative automation.",
        hs_email_html: "<p>Hi Alex, quick note on creative automation.</p>",
        hubspot_owner_id: "777",
        hs_email_headers: JSON.stringify({
          from: { email: "sales@paperclip.ing" },
          to: [{ email: "alex@acme.example" }],
        }),
      },
      associations: [
        { to: { id: "102" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 198 }] },
        { to: { id: "202" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 186 }] },
        { to: { id: "302" }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 210 }] },
      ],
    });

    const singleSend = await client.invoke("hubspot_send_single_email", {
      emailId: "9001",
      to: "alex@acme.example",
      from: "Team <hello@paperclip.ing>",
      replyTo: ["reply@paperclip.ing"],
      cc: ["cc@paperclip.ing"],
      bcc: ["bcc@paperclip.ing"],
      contactProperties: { firstname: "Alex" },
      customProperties: { account_tier: "enterprise" },
    }) as { statusId: string; status: string };
    expect(singleSend.statusId).toBe("send-1");
    expect(singleSend.status).toBe("PENDING");
    expect(calls.find(c => c.url.endsWith("/marketing/v4/email/single-send"))?.body).toEqual({
      emailId: 9001,
      message: {
        to: "alex@acme.example",
        from: "Team <hello@paperclip.ing>",
        replyTo: ["reply@paperclip.ing"],
        cc: ["cc@paperclip.ing"],
        bcc: ["bcc@paperclip.ing"],
      },
      contactProperties: { firstname: "Alex" },
      customProperties: { account_tier: "enterprise" },
    });

    const marketingEmails = await client.invoke("hubspot_list_marketing_emails", { limit: 10, after: "9000", state: "PUBLISHED" }) as {
      emails: Array<{ id: string }>;
      nextAfter: string | null;
    };
    expect(marketingEmails.emails[0]?.id).toBe("9001");
    expect(marketingEmails.nextAfter).toBe("9002");

    const stats = await client.invoke("hubspot_get_email_statistics", {
      startTimestamp: "2026-12-01T00:00:00Z",
      endTimestamp: "2026-12-17T00:00:00Z",
      emailIds: ["9001", "9002"],
    }) as { aggregate: { counters: { click: number } } };
    expect(stats.aggregate.counters.click).toBe(12);

    const emailEvents = await client.invoke("hubspot_list_email_events", {
      eventType: "CLICK",
      recipient: "alex@acme.example",
      campaignId: "8801",
      startTimestamp: 1734400000000,
      endTimestamp: 1734486400000,
      limit: 50,
      offset: "offset-0",
      excludeFilteredEvents: true,
    }) as { events: Array<{ type: string; url: string }>; hasMore: boolean; offset: string | null };
    expect(emailEvents.events[0]?.type).toBe("CLICK");
    expect(emailEvents.events[0]?.url).not.toContain(VALID_TOKEN);
    expect(emailEvents.hasMore).toBe(true);
    expect(emailEvents.offset).toBe("next-offset-1");

    const behavioralEvents = await client.invoke("hubspot_list_events", {
      objectType: "contact",
      objectId: "101",
      eventType: "pe123_demo_click",
      occurredAfter: "2026-12-01T00:00:00Z",
      occurredBefore: "2026-12-17T23:59:59Z",
      limit: 25,
      after: "ev-cursor-1",
    }) as { events: Array<{ id: string }>; nextAfter: string | null };
    expect(behavioralEvents.events[0]?.id).toBe("beh-1");
    expect(behavioralEvents.nextAfter).toBe("ev-cursor-2");

    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${VALID_TOKEN}`);
      expect(call.headers.get("accept")).toBe("application/json");
      expect(call.headers.get("user-agent")).toBe("Paperclip");
    }

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.hubapi.com/account-info/v3/details",
      "GET https://api.hubapi.com/account-info/v3/details",
      "GET https://api.hubapi.com/crm/v3/objects/contacts?limit=10&properties=email%2Cfirstname%2Clastname%2Ccompany%2Cphone%2Cjobtitle",
      "POST https://api.hubapi.com/crm/v3/objects/contacts/search",
      "POST https://api.hubapi.com/crm/v3/objects/contacts",
      "PATCH https://api.hubapi.com/crm/v3/objects/contacts/102",
      "GET https://api.hubapi.com/crm/v3/objects/companies?limit=20&properties=name%2Cdomain%2Cindustry%2Ccity%2Cphone",
      "POST https://api.hubapi.com/crm/v3/objects/companies",
      "GET https://api.hubapi.com/crm/v3/objects/deals?limit=20&properties=dealname%2Cdealstage%2Cpipeline%2Camount%2Cclosedate",
      "POST https://api.hubapi.com/crm/v3/objects/deals",
      "POST https://api.hubapi.com/crm/v3/objects/notes",
      "GET https://api.hubapi.com/crm/v3/objects/tasks?limit=10&after=550&properties=hs_timestamp%2Chs_task_subject%2Chs_task_body%2Chs_task_status%2Chs_task_priority%2Chs_task_type%2Chubspot_owner_id",
      "POST https://api.hubapi.com/crm/v3/objects/tasks",
      "POST https://api.hubapi.com/crm/v3/lists/search",
      "GET https://api.hubapi.com/crm/v3/lists/42",
      "GET https://api.hubapi.com/crm/v3/lists/42/memberships?limit=25&after=cursor-1",
      "POST https://api.hubapi.com/crm/v3/lists",
      "PUT https://api.hubapi.com/crm/v3/lists/42/memberships/add",
      "PUT https://api.hubapi.com/crm/v3/lists/42/memberships/remove",
      "GET https://api.hubapi.com/crm/v3/objects/emails?limit=10&after=600&properties=hs_timestamp%2Chs_email_subject%2Chs_email_status%2Chs_email_direction%2Chs_email_from_email%2Chs_email_to_email%2Chs_email_text",
      "POST https://api.hubapi.com/crm/v3/objects/emails",
      "POST https://api.hubapi.com/marketing/v4/email/single-send",
      "GET https://api.hubapi.com/marketing/v3/emails?limit=10&after=9000&includeStats=true&state=PUBLISHED",
      "GET https://api.hubapi.com/marketing/v3/emails/statistics/list?startTimestamp=2026-12-01T00%3A00%3A00Z&endTimestamp=2026-12-17T00%3A00%3A00Z&emailIds=9001%2C9002",
      "GET https://api.hubapi.com/email/public/v1/events?eventType=CLICK&recipient=alex%40acme.example&campaignId=8801&startTimestamp=1734400000000&endTimestamp=1734486400000&limit=50&offset=offset-0&excludeFilteredEvents=true",
      "GET https://api.hubapi.com/events/v3/events?objectType=contact&objectId=101&eventType=pe123_demo_click&occurredAfter=2026-12-01T00%3A00%3A00Z&occurredBefore=2026-12-17T23%3A59%3A59Z&limit=25&after=ev-cursor-1",
    ]);

    expect(HUBSPOT_TOOLS.map(t => [t.name, hubspotRisk(t.name)])).toEqual([
      ["hubspot_get_account_info", "read"],
      ["hubspot_list_contacts", "read"],
      ["hubspot_search_contacts", "read"],
      ["hubspot_create_contact", "write"],
      ["hubspot_update_contact", "write"],
      ["hubspot_list_companies", "read"],
      ["hubspot_create_company", "write"],
      ["hubspot_list_deals", "read"],
      ["hubspot_create_deal", "write"],
      ["hubspot_create_note", "write"],
      ["hubspot_list_tasks", "read"],
      ["hubspot_create_task", "write"],
      ["hubspot_search_lists", "read"],
      ["hubspot_get_list", "read"],
      ["hubspot_get_list_memberships", "read"],
      ["hubspot_create_list", "write"],
      ["hubspot_add_list_members", "write"],
      ["hubspot_remove_list_members", "destructive"],
      ["hubspot_list_emails", "read"],
      ["hubspot_create_email", "write"],
      ["hubspot_send_single_email", "write"],
      ["hubspot_list_marketing_emails", "read"],
      ["hubspot_get_email_statistics", "read"],
      ["hubspot_list_email_events", "read"],
      ["hubspot_list_events", "read"],
    ]);
  });

  it("rejects empty writes, invalid arguments, malformed responses, HTTP errors, and exceeded deadlines", async () => {
    const client = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("hubspot_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("hubspot_create_contact", {})).rejects.toThrow(/at least one contact property/);
    await expect(client.invoke("hubspot_update_contact", { contactId: "101" })).rejects.toThrow(/at least one contact property/);
    await expect(client.invoke("hubspot_update_contact", { contactId: "not-numeric", firstname: "Ada" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_search_contacts", { query: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_company", { name: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_deal", { dealname: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_note", { body: "" })).rejects.toThrow(/Invalid HubSpot/);

    await expect(client.invoke("hubspot_get_list", { listId: "bad-id" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_list", { name: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_add_list_members", { listId: "42", recordIds: [] })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_remove_list_members", { listId: "42", recordIds: ["abc"] })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_email", { subject: "No body" })).rejects.toThrow(/at least one of text or html/);
    await expect(client.invoke("hubspot_send_single_email", { emailId: "9001", to: "not-an-email" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_list_events", { objectId: "101" })).rejects.toThrow(/Provide objectType/);

    await expect(client.invoke("hubspot_search_lists", {})).rejects.toThrow(/invalid CRM lists search response/i);
    await expect(client.invoke("hubspot_get_list", { listId: "42" })).rejects.toThrow(/invalid list record/i);
    await expect(client.invoke("hubspot_list_email_events", {})).rejects.toThrow(/invalid email events response/i);
    await expect(client.invoke("hubspot_create_task", { subject: "Follow up" })).rejects.toThrow(/invalid CRM task record/i);

    const malformedTaskList = hubspotClient(AUTH_HEADERS, async () => jsonResponse({ results: [{}] }));
    await expect(malformedTaskList.invoke("hubspot_list_tasks", {})).rejects.toThrow(/invalid CRM task record/i);

    const rateLimited = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 429));
    await expect(rateLimited.invoke("hubspot_list_contacts", {})).rejects.toThrow(/rate limited/i);

    const denied = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 403));
    await expect(denied.probe()).rejects.toThrow(/denied access/i);

    const conflict = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 409));
    await expect(conflict.invoke("hubspot_create_contact", { email: "dup@example.com" })).rejects.toThrow(/already exists/i);

    const timedOut = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}), AbortSignal.abort(), Date.now() - 1);
    await expect(timedOut.probe()).rejects.toThrow(/timed out/i);

    const oversized = hubspotClient(
      AUTH_HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 16), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("hubspot_list_contacts", {})).rejects.toThrow(/exceeded 4 MiB/i);
  });
});
