import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  FOLK_API_URL,
  FOLK_METHOD,
  FOLK_TOOLS,
  folkClient,
  folkRisk,
  isCurrentFolkCatalogEntry,
  isFolkConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Folk REST connector", () => {
  it("matches only host-pinned Folk connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "folk",
        connectionMethodKey: FOLK_METHOD,
        url: FOLK_API_URL,
      },
    };
    expect(isFolkConnection(valid)).toBe(true);
    expect(
      isFolkConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "folk",
          connectionMethodKey: FOLK_METHOD,
          url: `${FOLK_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isFolkConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "folk",
          connectionMethodKey: FOLK_METHOD,
          url: "https://evil.example/v1",
        },
      }),
    ).toBe(false);
    expect(isFolkConnection({ transport: "mcp_remote", config: valid.config })).toBe(false);

    const registered = restConnectorFor(valid);
    expect(registered?.sourceTemplateKey).toBe("folk");

    expect(FOLK_TOOLS).toHaveLength(9);
    for (const tool of FOLK_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = folkRisk(tool.name);
      expect(
        isCurrentFolkCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(folkRisk("folk_create_person")).toBe("write");
    expect(folkRisk("folk_create_note")).toBe("write");
    expect(folkRisk("folk_list_people")).toBe("read");
    expect(folkRisk("folk_unknown")).toBe("destructive");
  });

  it("probes auth and executes all 9 Folk tools with exact URLs, cursor pagination, and decoded POST bodies", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, auth: headers.get("Authorization"), body });

      if (url === `${FOLK_API_URL}/users/me`) {
        return jsonResponse({ data: { id: "usr_1", fullName: "Dotta B", email: "dotta@example.com" } });
      }
      if (url === `${FOLK_API_URL}/groups?limit=10`) {
        return jsonResponse({
          data: {
            items: [{ id: "grp_1", name: "Leads", visibility: "public", emoji: "🤑" }],
            pagination: { nextLink: "https://api.folk.app/v1/groups?limit=10&cursor=cur_grp_2" },
          },
        });
      }
      if (url === `${FOLK_API_URL}/people?limit=2&cursor=cur_p1`) {
        return jsonResponse({
          data: {
            items: [{ id: "per_1", firstName: "Ada", lastName: "Lovelace", fullName: "Ada Lovelace", emails: ["ada@example.com"] }],
            pagination: { nextLink: "https://evil.example/v1/people?cursor=bad" },
          },
        });
      }
      if (url === `${FOLK_API_URL}/people/per_1`) {
        return jsonResponse({
          data: { id: "per_1", firstName: "Ada", lastName: "Lovelace", fullName: "Ada Lovelace", jobTitle: "Engineer" },
        });
      }
      if (url === `${FOLK_API_URL}/companies?limit=5`) {
        return jsonResponse({
          data: {
            items: [{ id: "com_1", name: "Globex Corp", industry: "Tech" }],
            pagination: {},
          },
        });
      }
      if (url === `${FOLK_API_URL}/companies/com_1`) {
        return jsonResponse({ data: { id: "com_1", name: "Globex Corp", industry: "Tech" } });
      }
      if (url === `${FOLK_API_URL}/notes?limit=5`) {
        return jsonResponse({
          data: {
            items: [{ id: "nte_1", content: "Follow up", visibility: "public", entity: { id: "per_1", entityType: "person", fullName: "Ada Lovelace" } }],
            pagination: {},
          },
        });
      }
      if (method === "POST" && url === `${FOLK_API_URL}/people`) {
        return jsonResponse({
          data: { id: "per_2", firstName: "Grace", lastName: "Hopper", fullName: "Grace Hopper", emails: ["grace@example.com"] },
        });
      }
      if (method === "POST" && url === `${FOLK_API_URL}/notes`) {
        return jsonResponse({
          data: { id: "nte_2", content: "Sent proposal", visibility: "public", entity: { id: "per_2", entityType: "person" } },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const client = folkClient({ Authorization: "Bearer folk_secret_999" }, request);

    expect(await client.probe()).toEqual({ id: "usr_1", fullName: "Dotta B", email: "dotta@example.com" });
    expect(await client.invoke("folk_get_current_user", {})).toMatchObject({ user: { id: "usr_1" } });
    expect(await client.invoke("folk_list_groups", { limit: 10 })).toMatchObject({
      nextCursor: "cur_grp_2",
      hasNext: true,
    });
    expect(await client.invoke("folk_list_people", { limit: 2, cursor: "cur_p1" })).toMatchObject({
      nextCursor: null,
      hasNext: false,
    });
    expect(await client.invoke("folk_get_person", { personId: "per_1" })).toMatchObject({ person: { id: "per_1" } });
    expect(await client.invoke("folk_list_companies", { limit: 5 })).toMatchObject({ hasNext: false });
    expect(await client.invoke("folk_get_company", { companyId: "com_1" })).toMatchObject({ company: { id: "com_1" } });
    expect(await client.invoke("folk_list_notes", { limit: 5 })).toMatchObject({ hasNext: false });
    expect(
      await client.invoke("folk_create_person", {
        firstName: "Grace",
        lastName: "Hopper",
        emails: ["grace@example.com"],
        groupIds: ["grp_1"],
      }),
    ).toMatchObject({ person: { id: "per_2" } });
    expect(
      await client.invoke("folk_create_note", {
        entityId: "per_2",
        content: "Sent proposal",
        visibility: "public",
      }),
    ).toMatchObject({ note: { id: "nte_2" } });

    for (const call of calls) {
      expect(call.auth).toBe("Bearer folk_secret_999");
    }
    expect(calls[8]?.body).toEqual({
      firstName: "Grace",
      lastName: "Hopper",
      emails: ["grace@example.com"],
      groups: [{ id: "grp_1" }],
    });
    expect(calls[9]?.body).toEqual({
      entity: { id: "per_2" },
      content: "Sent proposal",
      visibility: "public",
    });
  });

  it("validates inputs, handles incomplete writes, redacts secrets, enforces 4 MiB cap, and aborts on timeout", async () => {
    let upstreamCalls = 0;
    const authFailClient = folkClient(
      { Authorization: "Bearer folk_super_secret" },
      async () => {
        upstreamCalls += 1;
        return jsonResponse({ error: "unauthorized" }, 401);
      },
    );

    await expect(authFailClient.invoke("folk_create_person", {})).rejects.toMatchObject({ status: 422 });
    await expect(authFailClient.invoke("folk_get_person", { personId: "../etc" })).rejects.toMatchObject({ status: 422 });
    await expect(authFailClient.invoke("folk_list_people", { extra: true })).rejects.toMatchObject({ status: 422 });
    expect(upstreamCalls).toBe(0);

    await expect(authFailClient.probe()).rejects.toMatchObject({ status: 401 });

    const redactClient = folkClient(
      { Authorization: "Bearer folk_super_secret" },
      async () => jsonResponse({ data: { id: "per_1", fullName: "leaked folk_super_secret" } }),
    );
    const sanitized = await redactClient.invoke("folk_get_person", { personId: "per_1" });
    expect(JSON.stringify(sanitized)).not.toContain("folk_super_secret");

    for (const badBody of [null, [], {}, { data: {} }]) {
      const incompleteWrite = folkClient(
        { Authorization: "Bearer folk_secret" },
        async () => jsonResponse(badBody, 200),
      );
      await expect(
        incompleteWrite.invoke("folk_create_person", { firstName: "Ada" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "folk_outcome_unknown" } });
      await expect(
        incompleteWrite.invoke("folk_create_note", { entityId: "per_1", content: "Hi" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "folk_outcome_unknown" } });
    }

    const oversized = folkClient(
      { Authorization: "Bearer folk_secret" },
      async () =>
        new Response(JSON.stringify({ data: { id: "per_1", description: "x".repeat(4 * 1024 * 1024 + 1024) } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.invoke("folk_get_person", { personId: "per_1" })).rejects.toMatchObject({ status: 502 });

    const controller = new AbortController();
    const slow = folkClient(
      { Authorization: "Bearer folk_secret" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          setTimeout(() => controller.abort(), 15);
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(slow.invoke("folk_get_person", { personId: "per_1" })).rejects.toMatchObject({ status: 504 });

    const writeController = new AbortController();
    const slowWrite = folkClient(
      { Authorization: "Bearer folk_secret" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          setTimeout(() => writeController.abort(), 15);
        }),
      writeController.signal,
      Date.now() + 5_000,
    );
    await expect(
      slowWrite.invoke("folk_create_person", { firstName: "Ada" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "folk_outcome_unknown" },
      message: expect.stringContaining("Inspect Folk CRM before retrying"),
    });
  });
});
