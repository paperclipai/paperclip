import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { CLERK_METHOD, CLERK_TOOLS, clerkClient, clerkRisk, isClerkConnection } from "./index.js";

const SECRET = "sk_test_clerk_secret_999";
const AUTH = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Clerk reviewed REST connector", () => {
  it("registers in REST_CONNECTORS and matches only pinned clerk rest_api connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "clerk", connectionMethodKey: CLERK_METHOD, url: "https://api.clerk.com/v1" },
    };
    expect(isClerkConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("clerk");
    expect(
      isClerkConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "clerk", connectionMethodKey: CLERK_METHOD, url: "https://evil.example/v1" },
      }),
    ).toBe(false);
    expect(CLERK_TOOLS.map((t) => t.name)).toEqual([
      "clerk_get_instance",
      "clerk_list_domains",
      "clerk_count_users",
      "clerk_list_users",
      "clerk_get_user",
      "clerk_list_invitations",
      "clerk_list_organizations",
      "clerk_create_invitation",
    ]);
    expect(clerkRisk("clerk_get_instance")).toBe("read");
    expect(clerkRisk("clerk_create_invitation")).toBe("write");
  });

  it("probes /instance with Bearer auth and redacts leaked secret material", async () => {
    const req = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.clerk.com/v1/instance");
      expect(init.method).toBe("GET");
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
      return jsonResponse({
        id: "ins_123",
        environment_type: "development",
        workspace_id: `leaked-${SECRET}`,
        max_allowed_users: 100,
      });
    });

    const out = (await clerkClient(AUTH, req).probe()) as Record<string, unknown>;
    expect(out.id).toBe("ins_123");
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("invokes all 8 tools with exact URLs, methods, query params, and JSON bodies", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: typeof init.body === "string" ? init.body : undefined });
      if (url.endsWith("/instance")) return jsonResponse({ id: "ins_1", environment_type: "development" });
      if (url.endsWith("/domains")) return jsonResponse({ data: [{ id: "dmn_1", name: "a.dev" }], total_count: 1 });
      if (url.includes("/users/count")) return jsonResponse({ total_count: 4 });
      if (url.includes("/users/user_1")) {
        return jsonResponse({
          id: "user_1",
          username: "alice",
          primary_email_address_id: "idn_1",
          email_addresses: [{ id: "idn_1", email_address: "alice@example.com" }],
        });
      }
      if (url.includes("/users?")) {
        return jsonResponse([
          {
            id: "user_1",
            username: "alice",
            primary_email_address_id: "idn_1",
            email_addresses: [{ id: "idn_1", email_address: "alice@example.com" }],
          },
        ]);
      }
      if (url.includes("/invitations?")) return jsonResponse([{ id: "inv_1", email_address: "a@b.com", status: "pending" }]);
      if (url.includes("/organizations?")) return jsonResponse({ data: [{ id: "org_1", name: "Acme", slug: "acme" }], total_count: 1 });
      if (url.endsWith("/invitations") && init.method === "POST") {
        return jsonResponse({ id: "inv_2", email_address: "b@c.com", status: "pending" });
      }
      return jsonResponse({}, 404);
    });

    const client = clerkClient(AUTH, req);
    await client.invoke("clerk_get_instance", {});
    await client.invoke("clerk_list_domains", {});
    await client.invoke("clerk_count_users", { query: "alice" });
    const listedUsers = (await client.invoke("clerk_list_users", {
      limit: 10,
      offset: 25000,
      query: "alice",
      orderBy: "-created_at",
    })) as { users: Array<Record<string, unknown>> };
    expect(listedUsers.users[0]?.primary_email_address).toBe("alice@example.com");
    const singleUser = (await client.invoke("clerk_get_user", { userId: "user_1" })) as Record<string, unknown>;
    expect(singleUser.primary_email_address).toBe("alice@example.com");
    await client.invoke("clerk_list_invitations", { limit: 5, offset: 0, status: "pending" });
    await client.invoke("clerk_list_organizations", { limit: 5, offset: 0, query: "acme" });
    await client.invoke("clerk_create_invitation", { emailAddress: "b@c.com", notify: false, ignoreExisting: true });

    expect(calls).toEqual([
      { url: "https://api.clerk.com/v1/instance", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/domains", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/users/count?query=alice", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/users?limit=10&offset=25000&query=alice&order_by=-created_at", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/users/user_1", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/invitations?limit=5&offset=0&status=pending", method: "GET", body: undefined },
      { url: "https://api.clerk.com/v1/organizations?limit=5&offset=0&query=acme", method: "GET", body: undefined },
      {
        url: "https://api.clerk.com/v1/invitations",
        method: "POST",
        body: JSON.stringify({ email_address: "b@c.com", notify: false, ignore_existing: true }),
      },
    ]);
  });

  it("returns clerk_outcome_unknown when create_invitation returns 2xx without id and guards invalid inputs & payloads", async () => {
    expect(() => clerkClient({}, vi.fn())).toThrow(HttpError);

    const incompleteWrite = vi.fn(async () => jsonResponse({ status: "pending" }));
    await expect(
      clerkClient(AUTH, incompleteWrite).invoke("clerk_create_invitation", { emailAddress: "a@b.com" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "clerk_outcome_unknown" } });

    const nonArrayReq = vi.fn(async () => jsonResponse({ not: "array" }));
    await expect(clerkClient(AUTH, nonArrayReq).invoke("clerk_list_users", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "clerk_invalid_response" },
    });

    const client = clerkClient(AUTH, vi.fn());
    await expect(client.invoke("clerk_get_instance", { extra: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_list_domains", { extra: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_count_users", { query: "" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_list_users", { limit: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_get_user", { userId: "../secret" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_get_user", { userId: "." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_list_invitations", { status: "bogus" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_list_organizations", { limit: 999 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clerk_create_invitation", { emailAddress: "not-an-email" })).rejects.toMatchObject({ status: 422 });
  });
});
