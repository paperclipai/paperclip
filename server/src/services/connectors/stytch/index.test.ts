import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  STYTCH_API_URL,
  STYTCH_METHOD,
  STYTCH_TEST_API_URL,
  STYTCH_TOOLS,
  isCurrentStytchCatalogEntry,
  isStytchConnection,
  stytchClient,
  stytchRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_PROJECT_ID = "project-test-00000000-0000-0000-0000-000000000001";
const LIVE_PROJECT_ID = "project-live-00000000-0000-0000-0000-000000000002";
const TEST_SECRET = "secret-test-stytch-9876543210";

describe("Stytch B2B REST connector", () => {
  it("matches only host-pinned Stytch connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "stytch",
        connectionMethodKey: STYTCH_METHOD,
        url: STYTCH_API_URL,
      },
    };
    expect(isStytchConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("stytch");
    expect(isStytchConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "stytch", connectionMethodKey: STYTCH_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isStytchConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "stytch", connectionMethodKey: STYTCH_METHOD, url: STYTCH_API_URL },
    })).toBe(false);

    expect(STYTCH_TOOLS.map((tool) => tool.name)).toEqual([
      "stytch_search_organizations",
      "stytch_get_organization",
      "stytch_search_members",
      "stytch_get_member",
      "stytch_create_organization",
      "stytch_create_member",
    ]);

    for (const tool of STYTCH_TOOLS) {
      const risk = stytchRisk(tool.name);
      expect(isCurrentStytchCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(stytchRisk("stytch_unknown")).toBe("destructive");
    expect(() => stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, fetch, "bad-project")).toThrow(HttpError);
  });

  it("routes test/live project IDs to the matching Stytch host with Basic auth and executes probe plus all 6 tools", async () => {
    const expectedBasic = `Basic ${Buffer.from(`${TEST_PROJECT_ID}:${TEST_SECRET}`).toString("base64")}`;
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const parsedBody = typeof init.body === "string" && init.body ? JSON.parse(init.body) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: parsedBody,
      });

      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations/search`) {
        return jsonResponse({
          organizations: [{
            organization_id: "organization-test-1",
            organization_name: "Acme Corp",
            organization_slug: "acme",
            organization_external_id: null,
            auth_methods: "ALL_ALLOWED",
            mfa_policy: "OPTIONAL",
            email_allowed_domains: ["acme.example"],
            created_at: "2026-12-13T00:00:00Z",
            updated_at: "2026-12-13T00:00:00Z",
          }],
          results_metadata: { total: 1, next_cursor: null },
        });
      }
      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1`) {
        return jsonResponse({
          organization: {
            organization_id: "organization-test-1",
            organization_name: "Acme Corp",
            organization_slug: "acme",
            auth_methods: "ALL_ALLOWED",
            mfa_policy: "OPTIONAL",
            email_allowed_domains: [],
          },
        });
      }
      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations/members/search`) {
        return jsonResponse({
          members: [{
            member_id: "member-test-1",
            organization_id: "organization-test-1",
            email_address: "alice@acme.example",
            name: "Alice",
            status: "active",
            email_address_verified: true,
            is_admin: false,
            roles: [{ role_id: "stytch_member" }],
            totp_registration_id: "totp-secret-id",
            password_id: "password-secret-id",
          }],
          results_metadata: { total: 1, next_cursor: null },
        });
      }
      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1/members/member-test-1`) {
        return jsonResponse({
          member: {
            member_id: "member-test-1",
            organization_id: "organization-test-1",
            email_address: "alice@acme.example",
            name: "Alice",
            status: "active",
            email_address_verified: true,
            is_admin: true,
            roles: [{ role_id: "stytch_admin" }],
            totp_registration_id: "totp-secret-id",
          },
        });
      }
      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations` && init.method === "POST") {
        return jsonResponse({
          organization: {
            organization_id: "organization-test-2",
            organization_name: "New Org",
            organization_slug: "new-org",
          },
        });
      }
      if (url === `${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1/members` && init.method === "POST") {
        return jsonResponse({
          member: {
            member_id: "member-test-2",
            organization_id: "organization-test-1",
            email_address: "bob@acme.example",
            name: "Bob",
            status: "active",
            roles: [{ role_id: "stytch_member" }],
          },
        });
      }
      throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
    }, TEST_PROJECT_ID);

    expect(await client.probe()).toEqual({ ok: true, environment: "test" });

    const orgs = await client.invoke("stytch_search_organizations", {});
    expect(orgs).toMatchObject({ total: 1, nextCursor: null });

    expect(await client.invoke("stytch_get_organization", { organizationId: "organization-test-1" })).toMatchObject({
      organizationId: "organization-test-1",
      organizationName: "Acme Corp",
    });

    const members = await client.invoke("stytch_search_members", {
      organizationIds: ["organization-test-1"],
      limit: 10,
    });
    expect(JSON.stringify(members)).not.toContain("totp-secret-id");
    expect(JSON.stringify(members)).not.toContain("password-secret-id");

    const member = await client.invoke("stytch_get_member", {
      organizationId: "organization-test-1",
      memberId: "member-test-1",
    });
    expect(member).toMatchObject({ memberId: "member-test-1", roles: ["stytch_admin"] });
    expect(JSON.stringify(member)).not.toContain("totp-secret-id");

    expect(await client.invoke("stytch_create_organization", {
      organizationName: "New Org",
      organizationSlug: "new-org",
      emailAllowedDomains: ["new.example"],
    })).toMatchObject({ organizationId: "organization-test-2", organizationName: "New Org" });

    expect(await client.invoke("stytch_create_member", {
      organizationId: "organization-test-1",
      emailAddress: "bob@acme.example",
      name: "Bob",
      roles: ["stytch_member"],
    })).toMatchObject({ memberId: "member-test-2", emailAddress: "bob@acme.example" });

    expect(calls.every((call) => call.auth === expectedBasic)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${STYTCH_TEST_API_URL}/v1/b2b/organizations/search`,
      `POST ${STYTCH_TEST_API_URL}/v1/b2b/organizations/search`,
      `GET ${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1`,
      `POST ${STYTCH_TEST_API_URL}/v1/b2b/organizations/members/search`,
      `GET ${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1/members/member-test-1`,
      `POST ${STYTCH_TEST_API_URL}/v1/b2b/organizations`,
      `POST ${STYTCH_TEST_API_URL}/v1/b2b/organizations/organization-test-1/members`,
    ]);
    expect(calls[1]?.body).toEqual({ limit: 20 });
    expect(calls[3]?.body).toEqual({ organization_ids: ["organization-test-1"], limit: 10 });
    expect(calls[5]?.body).toEqual({
      organization_name: "New Org",
      organization_slug: "new-org",
      email_allowed_domains: ["new.example"],
    });
    expect(calls[6]?.body).toEqual({
      email_address: "bob@acme.example",
      name: "Bob",
      roles: ["stytch_member"],
    });

    const liveUrls: string[] = [];
    const liveClient = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async (url) => {
      liveUrls.push(url);
      return jsonResponse({ organizations: [] });
    }, LIVE_PROJECT_ID);
    expect(await liveClient.probe()).toEqual({ ok: true, environment: "live" });
    expect(liveUrls).toEqual([`${STYTCH_API_URL}/v1/b2b/organizations/search`]);
  });

  it("rejects invalid and dot-segment inputs across all 6 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () => {
      calls += 1;
      return jsonResponse({});
    }, TEST_PROJECT_ID);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["stytch_search_organizations", { limit: 0 }],
      ["stytch_search_organizations", { extra: true }],
      ["stytch_get_organization", { organizationId: "." }],
      ["stytch_get_organization", { organizationId: ".." }],
      ["stytch_get_organization", { organizationId: "org-1", extra: true }],
      ["stytch_search_members", { organizationIds: [] }],
      ["stytch_search_members", { organizationIds: [".."] }],
      ["stytch_search_members", { organizationIds: ["org-1"], extra: true }],
      ["stytch_get_member", { organizationId: ".", memberId: "m-1" }],
      ["stytch_get_member", { organizationId: "org-1", memberId: ".." }],
      ["stytch_get_member", { organizationId: "org-1", memberId: "m-1", extra: true }],
      ["stytch_create_organization", { organizationName: "" }],
      ["stytch_create_organization", { organizationName: "Acme", extra: true }],
      ["stytch_create_member", { organizationId: "org-1", emailAddress: "bad-email" }],
      ["stytch_create_member", { organizationId: "..", emailAddress: "a@b.com" }],
      ["stytch_create_member", { organizationId: "org-1", emailAddress: "a@b.com", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "stytch_arguments_invalid" },
      });
    }

    await expect(client.invoke("stytch_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "stytch_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("enforces read error semantics on POST search, redacts secrets on outputs and errors, enforces 4 MiB cap, and separates pre-aborted vs in-flight write timeouts", async () => {
    const basicEncoded = Buffer.from(`${TEST_PROJECT_ID}:${TEST_SECRET}`).toString("base64");

    const badSearchList = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () =>
      jsonResponse({ organizations: [null] }),
      TEST_PROJECT_ID,
    );
    await expect(badSearchList.invoke("stytch_search_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "stytch_invalid_response" },
    });

    const search500 = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () =>
      jsonResponse({ error_message: `Fail Basic ${basicEncoded} ${TEST_SECRET}` }, 500),
      TEST_PROJECT_ID,
    );
    const searchErr = await search500.invoke("stytch_search_organizations", {}).catch((thrown: unknown) => thrown);
    expect(searchErr).toBeInstanceOf(HttpError);
    if (!(searchErr instanceof HttpError)) throw new Error("Expected HttpError");
    expect(searchErr.status).toBe(502);
    expect(searchErr.details).toMatchObject({ code: "stytch_request_failed" });
    expect(searchErr.message).not.toContain(TEST_SECRET);
    expect(searchErr.message).not.toContain(basicEncoded);

    const searchBadJson = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () =>
      new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
      TEST_PROJECT_ID,
    );
    await expect(searchBadJson.invoke("stytch_search_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "stytch_invalid_response" },
    });

    const leakySuccess = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () =>
      jsonResponse({
        organization: {
          organization_id: "organization-test-1",
          organization_name: `Org ${TEST_SECRET} Basic ${basicEncoded}`,
        },
      }),
      TEST_PROJECT_ID,
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("stytch_get_organization", { organizationId: "organization-test-1" }));
    expect(sanitized).not.toContain(TEST_SECRET);
    expect(sanitized).not.toContain(basicEncoded);

    const huge = stytchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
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
      TEST_PROJECT_ID,
    );
    await expect(huge.invoke("stytch_search_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "stytch_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = stytchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ organization: { organization_id: "org-1" } });
      },
      TEST_PROJECT_ID,
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(preAbortedClient.invoke("stytch_create_organization", { organizationName: "Never" })).rejects.toMatchObject({
      status: 504,
      details: { code: "stytch_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeAbort = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const slowWrite = stytchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          markDispatched();
        }),
      TEST_PROJECT_ID,
      writeAbort.signal,
      Date.now() + 5_000,
    );
    const pendingWrite = slowWrite.invoke("stytch_create_organization", { organizationName: "In flight" });
    await dispatchedPromise;
    writeAbort.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "stytch_outcome_unknown" },
    });

    const weirdWrite = stytchClient({ Authorization: `Bearer ${TEST_SECRET}` }, async () =>
      jsonResponse({ status_code: 200 }),
      TEST_PROJECT_ID,
    );
    await expect(weirdWrite.invoke("stytch_create_organization", { organizationName: "Weird" })).rejects.toMatchObject({
      status: 502,
      details: { code: "stytch_outcome_unknown" },
    });
  });
});
