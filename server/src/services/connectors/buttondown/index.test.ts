import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  BUTTONDOWN_API_URL,
  BUTTONDOWN_METHOD,
  BUTTONDOWN_TOOLS,
  buttondownClient,
  buttondownRisk,
  isButtondownConnection,
  isCurrentButtondownCatalogEntry,
} from "./index.js";

const SECRET_TOKEN = "bd_secret_token_do_not_leak_987654321";
const AUTH_HEADERS = { Authorization: `Token ${SECRET_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Buttondown reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "buttondown",
        connectionMethodKey: BUTTONDOWN_METHOD,
        url: BUTTONDOWN_API_URL,
      },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "buttondown",
        connectionMethodKey: BUTTONDOWN_METHOD,
        url: `${BUTTONDOWN_API_URL}/`,
      },
    };
    expect(isButtondownConnection(conn)).toBe(true);
    expect(isButtondownConnection(trailingSlashConn)).toBe(true);
    expect(isButtondownConnection({ transport: "mcp_remote", config: conn.config })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("buttondown");
    expect(restConnectorFor(trailingSlashConn)?.sourceTemplateKey).toBe("buttondown");

    expect(BUTTONDOWN_TOOLS).toHaveLength(8);
    for (const tool of BUTTONDOWN_TOOLS) {
      expect(tool.inputSchema?.type).toBe("object");
      const risk = buttondownRisk(tool.name);
      expect(
        isCurrentButtondownCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(buttondownRisk("buttondown_unknown")).toBe("destructive");
  });

  it("probes /ping with Token auth and redacts secrets from probe and tool outputs", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = buttondownClient(AUTH_HEADERS, async (url, init) => {
      seen.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
      });
      if (url === "https://api.buttondown.com/v1/ping") {
        return jsonResponse({ echoed: SECRET_TOKEN });
      }
      if (url === "https://api.buttondown.com/v1/newsletters") {
        return jsonResponse({
          count: 1,
          next: "https://api.buttondown.com/v1/newsletters?page=10001",
          results: [
            {
              id: "news_123",
              username: "paperclip-sandbox",
              name: "Paperclip Sandbox",
              description: `Leak test ${SECRET_TOKEN}`,
              api_key: "should_never_be_returned",
              creation_date: "2026-12-13T00:00:00Z",
            },
          ],
        });
      }
      if (url === "https://api.buttondown.com/v1/newsletters?page=10001") {
        return jsonResponse({ count: 1, next: null, results: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const probeResult = await client.probe();
    expect(seen[0]).toEqual({
      url: "https://api.buttondown.com/v1/ping",
      method: "GET",
      auth: `Token ${SECRET_TOKEN}`,
    });
    expect(JSON.stringify(probeResult)).not.toContain(SECRET_TOKEN);

    const listResult = await client.invoke("buttondown_list_newsletters", {}) as {
      count: number;
      hasMore: boolean;
      nextPage: number | null;
      newsletters: Array<Record<string, unknown>>;
    };
    expect(listResult.count).toBe(1);
    expect(listResult.hasMore).toBe(true);
    expect(listResult.nextPage).toBe(10001);
    expect(listResult.newsletters[0]?.api_key).toBeUndefined();
    expect(JSON.stringify(listResult)).not.toContain(SECRET_TOKEN);

    const pageResult = await client.invoke("buttondown_list_newsletters", { page: listResult.nextPage }) as {
      hasMore: boolean;
      nextPage: number | null;
      newsletters: Array<Record<string, unknown>>;
    };
    expect(pageResult.hasMore).toBe(false);
    expect(pageResult.nextPage).toBeNull();
    expect(pageResult.newsletters).toEqual([]);
  });

  it("handles read endpoints, suppresses cross-endpoint next URLs, and guards non-array results", async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const client = buttondownClient(AUTH_HEADERS, async (url, init) => {
      seen.push({ url, method: init.method ?? "GET" });
      if (url === "https://api.buttondown.com/v1/subscribers?page=2&email=seed&tag=vip&type=regular") {
        return jsonResponse({
          count: 1,
          next: "https://api.buttondown.com/v1/emails?page=3",
          results: [{ id: "sub_1", email_address: "seed@example.com", type: "regular" }],
        });
      }
      if (url === "https://api.buttondown.com/v1/subscribers/sub_1") {
        return jsonResponse({ id: "sub_1", email_address: "seed@example.com" });
      }
      if (url === "https://api.buttondown.com/v1/emails?status=draft") {
        return jsonResponse({
          count: 1,
          next: null,
          results: [{ id: "em_1", subject: "Draft 1", status: "draft" }],
        });
      }
      if (url === "https://api.buttondown.com/v1/emails/em_1") {
        return jsonResponse({ id: "em_1", subject: "Draft 1", status: "draft", body: "Hello" });
      }
      if (url === "https://api.buttondown.com/v1/tags") {
        return jsonResponse({ results: "not-an-array" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const subs = await client.invoke("buttondown_list_subscribers", {
      page: 2,
      email: "seed",
      tag: "vip",
      type: "regular",
    }) as { hasMore: boolean; nextPage: number | null; subscribers: Array<Record<string, unknown>> };
    expect(subs.hasMore).toBe(false);
    expect(subs.nextPage).toBeNull();
    expect(subs.subscribers[0]?.id).toBe("sub_1");

    const sub = await client.invoke("buttondown_get_subscriber", { subscriberId: "sub_1" }) as {
      subscriber: Record<string, unknown>;
    };
    expect(sub.subscriber.email_address).toBe("seed@example.com");

    const emails = await client.invoke("buttondown_list_emails", { status: "draft" }) as {
      emails: Array<Record<string, unknown>>;
    };
    expect(emails.emails[0]?.id).toBe("em_1");

    const email = await client.invoke("buttondown_get_email", { emailId: "em_1" }) as {
      email: Record<string, unknown>;
    };
    expect(email.email.body).toBe("Hello");

    await expect(client.invoke("buttondown_list_tags", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "buttondown_invalid_response" },
    });

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      "GET https://api.buttondown.com/v1/subscribers?page=2&email=seed&tag=vip&type=regular",
      "GET https://api.buttondown.com/v1/subscribers/sub_1",
      "GET https://api.buttondown.com/v1/emails?status=draft",
      "GET https://api.buttondown.com/v1/emails/em_1",
      "GET https://api.buttondown.com/v1/tags",
    ]);
  });

  it("submits writes with exact bodies, forces draft status, and flags unconfirmed or timed-out writes", async () => {
    const bodies: Array<{ url: string; method: string; body: unknown }> = [];
    const client = buttondownClient(AUTH_HEADERS, async (url, init) => {
      const parsedBody = init.body ? JSON.parse(String(init.body)) : undefined;
      bodies.push({ url, method: init.method ?? "GET", body: parsedBody });
      if (url === "https://api.buttondown.com/v1/subscribers") {
        if ((parsedBody as Record<string, unknown>).email_address === "unconfirmed@example.com") {
          return jsonResponse({});
        }
        return jsonResponse({ id: "sub_new", email_address: "new@example.com", type: "regular" }, 201);
      }
      if (url === "https://api.buttondown.com/v1/emails") {
        return jsonResponse({ id: "em_draft", subject: "Weekly", body: "Body", status: "draft" }, 201);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const createdSub = await client.invoke("buttondown_create_subscriber", {
      emailAddress: "new@example.com",
      notes: "QA",
      tags: ["beta"],
      type: "regular",
    }) as { subscriber: Record<string, unknown> };
    expect(createdSub.subscriber.id).toBe("sub_new");

    const createdDraft = await client.invoke("buttondown_create_draft_email", {
      subject: "Weekly",
      body: "Body",
      description: "Preview",
    }) as { email: Record<string, unknown> };
    expect(createdDraft.email.id).toBe("em_draft");

    expect(bodies).toEqual([
      {
        url: "https://api.buttondown.com/v1/subscribers",
        method: "POST",
        body: { email_address: "new@example.com", notes: "QA", tags: ["beta"], type: "regular" },
      },
      {
        url: "https://api.buttondown.com/v1/emails",
        method: "POST",
        body: { subject: "Weekly", body: "Body", status: "draft", description: "Preview" },
      },
    ]);

    await expect(
      client.invoke("buttondown_create_subscriber", { emailAddress: "unconfirmed@example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "buttondown_outcome_unknown" },
    });

    const controller = new AbortController();
    const timeoutClient = buttondownClient(
      AUTH_HEADERS,
      async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          controller.abort();
        });
      },
      controller.signal,
    );
    await expect(
      timeoutClient.invoke("buttondown_create_draft_email", { subject: "Timeout", body: "Test" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "buttondown_outcome_unknown" },
    });
  });

  it("enforces 4 MiB output cap, abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = buttondownClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("buttondown_list_tags", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "buttondown_output_limit" },
    });

    const abortController = new AbortController();
    const abortClient = buttondownClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          abortController.abort();
        }),
      abortController.signal,
    );
    await expect(abortClient.invoke("buttondown_list_tags", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "buttondown_deadline_exceeded" },
    });

    let upstreamCalls = 0;
    const strictClient = buttondownClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["buttondown_list_newsletters", { page: 0 }],
      ["buttondown_list_newsletters", { unknownKey: true }],
      ["buttondown_list_subscribers", { type: "invalid_type" }],
      ["buttondown_list_subscribers", { extra: 1 }],
      ["buttondown_get_subscriber", { subscriberId: "../etc/passwd" }],
      ["buttondown_get_subscriber", { subscriberId: "sub_1", extra: 1 }],
      ["buttondown_list_emails", { status: "bogus" }],
      ["buttondown_list_emails", { extra: 1 }],
      ["buttondown_get_email", { emailId: "a/b" }],
      ["buttondown_get_email", { emailId: "em_1", extra: 1 }],
      ["buttondown_list_tags", { page: -1 }],
      ["buttondown_list_tags", { extra: 1 }],
      ["buttondown_create_subscriber", { emailAddress: "not-an-email" }],
      ["buttondown_create_subscriber", { emailAddress: "a@b.com", extra: 1 }],
      ["buttondown_create_draft_email", { subject: "", body: "x" }],
      ["buttondown_create_draft_email", { subject: "S", body: "B", status: "sent" }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "buttondown_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });
});
