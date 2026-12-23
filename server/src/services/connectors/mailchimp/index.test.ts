import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  MAILCHIMP_API_URL,
  MAILCHIMP_METHOD,
  MAILCHIMP_TOOLS,
  isCurrentMailchimpCatalogEntry,
  isMailchimpConnection,
  mailchimpClient,
  mailchimpRisk,
} from "./index.js";

const API_KEY = `${"testmc".repeat(4)}1234-us5`;
const BASIC_TOKEN = Buffer.from(`anystring:${API_KEY}`, "utf8").toString("base64");
const AUTH_HEADERS = { Authorization: `Bearer ${API_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? {} : { "content-type": "application/json" },
  });
}

describe("Mailchimp REST connector", () => {
  it("registers in restConnectorFor and matches valid Mailchimp connections only", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mailchimp",
        connectionMethodKey: MAILCHIMP_METHOD,
        url: MAILCHIMP_API_URL,
      },
    };
    expect(isMailchimpConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("mailchimp");
    expect(isMailchimpConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "mailchimp", connectionMethodKey: MAILCHIMP_METHOD, url: "https://evil.example.com/3.0" },
    })).toBe(false);
    expect(isMailchimpConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "mailchimp", connectionMethodKey: MAILCHIMP_METHOD, url: MAILCHIMP_API_URL },
    })).toBe(false);
  });

  it("classifies risks and validates catalog entry currency", () => {
    expect(MAILCHIMP_TOOLS).toHaveLength(11);
    expect(mailchimpRisk("mailchimp_get_account")).toBe("read");
    expect(mailchimpRisk("mailchimp_list_audiences")).toBe("read");
    expect(mailchimpRisk("mailchimp_get_audience")).toBe("read");
    expect(mailchimpRisk("mailchimp_list_members")).toBe("read");
    expect(mailchimpRisk("mailchimp_get_member")).toBe("read");
    expect(mailchimpRisk("mailchimp_list_campaigns")).toBe("read");
    expect(mailchimpRisk("mailchimp_get_campaign")).toBe("read");
    expect(mailchimpRisk("mailchimp_upsert_member")).toBe("write");
    expect(mailchimpRisk("mailchimp_update_member_tags")).toBe("write");
    expect(mailchimpRisk("mailchimp_create_campaign")).toBe("write");
    expect(mailchimpRisk("mailchimp_set_campaign_content")).toBe("write");
    expect(mailchimpRisk("unknown_tool")).toBe("destructive");
    expect(isCurrentMailchimpCatalogEntry({
      toolName: "mailchimp_get_account",
      versionHash: "wrong",
      schemaHash: "wrong",
      riskLevel: "read",
    })).toBe(false);
  });

  it("rejects missing or malformed API keys without valid data-center suffix", () => {
    const req = vi.fn();
    expect(() => mailchimpClient({}, req)).toThrow();
    expect(() => mailchimpClient({ Authorization: "Bearer missingdash" }, req)).toThrow(/data-center suffix/);
    expect(() => mailchimpClient({ Authorization: "Bearer a1b2c3d4e5f6a1b2c3d4-evil.com" }, req)).toThrow(/valid key/);
    expect(() => mailchimpClient({ Authorization: "Bearer short-us5" }, req)).toThrow(/valid key/);
  });

  it("probes GET /3.0/ on the API key's data center using Basic auth", async () => {
    const req = vi.fn().mockResolvedValue(jsonResponse({ account_id: "acct_1", account_name: "Paperclip Sandbox", total_subscribers: 1 }));
    const client = mailchimpClient(AUTH_HEADERS, req);
    expect(await client.probe()).toEqual({ account_id: "acct_1", account_name: "Paperclip Sandbox", total_subscribers: 1 });
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe("https://us5.api.mailchimp.com/3.0/");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${BASIC_TOKEN}`);
  });

  it("invokes all 11 Mailchimp tools with exact URLs, HTTP methods, and JSON request bodies", async () => {
    const calls: Array<{ url: string; method: string; body: unknown; auth: string }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        auth: headers.Authorization ?? "",
      });
      if (url === "https://us5.api.mailchimp.com/3.0/") return jsonResponse({ account_id: "acct_1", account_name: "Paperclip Sandbox" });
      if (url.startsWith("https://us5.api.mailchimp.com/3.0/lists?")) return jsonResponse({ lists: [{ id: "a6d386148a", name: "Paperclip Sandbox" }], total_items: 1 });
      if (url === "https://us5.api.mailchimp.com/3.0/lists/a6d386148a") return jsonResponse({ id: "a6d386148a", name: "Paperclip Sandbox" });
      if (url.startsWith("https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members?")) return jsonResponse({ members: [{ id: "6537a9689b9e77aaa8c4054c3553144d", email_address: "test@example.com" }], total_items: 1 });
      if (url.endsWith("/tags")) return jsonResponse(null, 204);
      if (url.includes("/members/")) return jsonResponse({ id: "6537a9689b9e77aaa8c4054c3553144d", email_address: "test@example.com", status: "subscribed" });
      if (url.startsWith("https://us5.api.mailchimp.com/3.0/campaigns?")) return jsonResponse({ campaigns: [{ id: "camp123", status: "save" }], total_items: 1 });
      if (url === "https://us5.api.mailchimp.com/3.0/campaigns" && init.method === "POST") return jsonResponse({ id: "camp123", type: "regular", status: "save" });
      if (url === "https://us5.api.mailchimp.com/3.0/campaigns/camp123") return jsonResponse({ id: "camp123", type: "regular", status: "save" });
      if (url === "https://us5.api.mailchimp.com/3.0/campaigns/camp123/content") return jsonResponse({ html: "<p>Hello</p>", plain_text: "Hello" });
      return jsonResponse({}, 404);
    });

    const client = mailchimpClient(AUTH_HEADERS, req);
    expect(await client.invoke("mailchimp_get_account", {})).toMatchObject({ account_id: "acct_1" });
    expect(await client.invoke("mailchimp_list_audiences", { count: 10, offset: 0 })).toMatchObject({ total_items: 1 });
    expect(await client.invoke("mailchimp_get_audience", { listId: "a6d386148a" })).toMatchObject({ id: "a6d386148a" });
    expect(await client.invoke("mailchimp_list_members", { listId: "a6d386148a", status: "subscribed", count: 10 })).toMatchObject({ total_items: 1 });
    expect(await client.invoke("mailchimp_get_member", { listId: "a6d386148a", subscriberHash: "6537a9689b9e77aaa8c4054c3553144d" })).toMatchObject({ status: "subscribed" });
    expect(await client.invoke("mailchimp_upsert_member", { listId: "a6d386148a", emailAddress: "Test@Example.com", statusIfNew: "subscribed", mergeFields: { FNAME: "Test" } })).toMatchObject({ status: "subscribed" });
    expect(await client.invoke("mailchimp_update_member_tags", { listId: "a6d386148a", subscriberHash: "6537a9689b9e77aaa8c4054c3553144d", tags: [{ name: "vip", status: "active" }] })).toEqual({ ok: true, listId: "a6d386148a", subscriberHash: "6537a9689b9e77aaa8c4054c3553144d" });
    expect(await client.invoke("mailchimp_list_campaigns", { status: "save", type: "regular", count: 5 })).toMatchObject({ total_items: 1 });
    expect(await client.invoke("mailchimp_get_campaign", { campaignId: "camp123" })).toMatchObject({ id: "camp123" });
    expect(await client.invoke("mailchimp_create_campaign", { listId: "a6d386148a", subjectLine: "Welcome", fromName: "Paperclip", replyTo: "dotta@paperclip.ing", title: "Q1 Update" })).toMatchObject({ id: "camp123" });
    expect(await client.invoke("mailchimp_set_campaign_content", { campaignId: "camp123", html: "<p>Hello</p>", plainText: "Hello" })).toMatchObject({ plain_text: "Hello" });

    // md5("test@example.com") === "55502f40dc8b7c769880b10874abc9d0"
    expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://us5.api.mailchimp.com/3.0/", method: "GET", body: undefined },
      { url: "https://us5.api.mailchimp.com/3.0/lists?count=10&offset=0", method: "GET", body: undefined },
      { url: "https://us5.api.mailchimp.com/3.0/lists/a6d386148a", method: "GET", body: undefined },
      { url: "https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members?count=10&offset=0&status=subscribed", method: "GET", body: undefined },
      { url: "https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members/6537a9689b9e77aaa8c4054c3553144d", method: "GET", body: undefined },
      {
        url: "https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members/55502f40dc8b7c769880b10874abc9d0",
        method: "PUT",
        body: { email_address: "Test@Example.com", status_if_new: "subscribed", merge_fields: { FNAME: "Test" } },
      },
      {
        url: "https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members/6537a9689b9e77aaa8c4054c3553144d/tags",
        method: "POST",
        body: { tags: [{ name: "vip", status: "active" }] },
      },
      { url: "https://us5.api.mailchimp.com/3.0/campaigns?count=5&offset=0&status=save&type=regular", method: "GET", body: undefined },
      { url: "https://us5.api.mailchimp.com/3.0/campaigns/camp123", method: "GET", body: undefined },
      {
        url: "https://us5.api.mailchimp.com/3.0/campaigns",
        method: "POST",
        body: {
          type: "regular",
          recipients: { list_id: "a6d386148a" },
          settings: { subject_line: "Welcome", from_name: "Paperclip", reply_to: "dotta@paperclip.ing", title: "Q1 Update" },
        },
      },
      {
        url: "https://us5.api.mailchimp.com/3.0/campaigns/camp123/content",
        method: "PUT",
        body: { html: "<p>Hello</p>", plain_text: "Hello" },
      },
    ]);
    for (const call of calls) {
      expect(call.auth).toBe(`Basic ${BASIC_TOKEN}`);
    }
  });

  it("redacts API key and Basic auth token in returned values and object keys", async () => {
    const req = vi.fn().mockResolvedValue(jsonResponse({
      account_id: "acct_1",
      account_name: `secret=${API_KEY} basic=${BASIC_TOKEN}`,
    }));
    const result = await mailchimpClient(AUTH_HEADERS, req).invoke("mailchimp_get_account", {});
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain(BASIC_TOKEN);
    expect(serialized).toContain("[REDACTED]");
  });

  it("rejects invalid inputs, path traversal, unknown tools, HTTP errors, and >4 MiB responses", async () => {
    const req401 = vi.fn().mockResolvedValue(jsonResponse({ detail: "API key invalid" }, 401));
    const client = mailchimpClient(AUTH_HEADERS, req401);
    await expect(client.invoke("mailchimp_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("mailchimp_get_audience", { listId: "../etc/passwd" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailchimp_set_campaign_content", { campaignId: "camp123" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailchimp_get_account", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailchimp_get_account", {})).rejects.toMatchObject({ status: 401 });

    const req429 = vi.fn().mockResolvedValue(jsonResponse({ detail: "Too many requests" }, 429));
    await expect(mailchimpClient(AUTH_HEADERS, req429).invoke("mailchimp_list_audiences", {})).rejects.toMatchObject({ status: 429 });

    const reqBadList = vi.fn(async () => jsonResponse({ lists: "not-an-array", members: null, campaigns: {} }));
    const badClient = mailchimpClient(AUTH_HEADERS, reqBadList);
    await expect(badClient.invoke("mailchimp_list_audiences", {})).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("mailchimp_list_members", { listId: "a6d386148a" })).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("mailchimp_list_campaigns", {})).rejects.toMatchObject({ status: 502 });

    const oversized = new Response("x".repeat(4 * 1024 * 1024 + 128), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const reqBig = vi.fn().mockResolvedValue(oversized);
    await expect(mailchimpClient(AUTH_HEADERS, reqBig).invoke("mailchimp_list_audiences", {})).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("exceeded 4 MiB"),
    });
  });

  it("supports paginating audience members beyond offset 10000", async () => {
    const calls: string[] = [];
    const req = vi.fn(async (url: string) => {
      calls.push(url);
      return jsonResponse({ members: [], total_items: 12500 });
    });
    const client = mailchimpClient(AUTH_HEADERS, req);
    const res = await client.invoke("mailchimp_list_members", {
      listId: "a6d386148a",
      count: 50,
      offset: 10100,
    });
    expect(res).toMatchObject({ total_items: 12500, members: [] });
    expect(calls).toEqual([
      "https://us5.api.mailchimp.com/3.0/lists/a6d386148a/members?count=50&offset=10100",
    ]);
  });

  it("returns mailchimp_outcome_unknown when create campaign returns empty or missing id", async () => {
    const payload = {
      listId: "a6d386148a",
      subjectLine: "Update",
      fromName: "Paperclip",
      replyTo: "team@paperclip.ing",
    };
    const emptyClient = mailchimpClient(AUTH_HEADERS, vi.fn(async () => new Response("", { status: 200 })));
    await expect(emptyClient.invoke("mailchimp_create_campaign", payload)).rejects.toMatchObject({
      status: 504,
      details: { code: "mailchimp_outcome_unknown" },
    });
    const missingIdClient = mailchimpClient(AUTH_HEADERS, vi.fn(async () => jsonResponse({})));
    await expect(missingIdClient.invoke("mailchimp_create_campaign", payload)).rejects.toMatchObject({
      status: 504,
      details: { code: "mailchimp_outcome_unknown" },
    });
  });
});
