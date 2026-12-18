import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  CAPSULE_CRM_API_URL,
  CAPSULE_CRM_METHOD,
  CAPSULE_CRM_TOOLS,
  capsuleCrmClient,
  capsuleCrmRisk,
  isCurrentCapsuleCrmCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Capsule CRM reviewed REST connector", () => {
  const headers = { Authorization: "Bearer capsule_test_secret_token_777777" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 9 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "capsule-crm",
          connectionMethodKey: CAPSULE_CRM_METHOD,
          url: CAPSULE_CRM_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("capsule-crm");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "capsule-crm",
          connectionMethodKey: CAPSULE_CRM_METHOD,
          url: "https://evil.example.com/api/v2",
        },
      }),
    ).toBeUndefined();

    expect(CAPSULE_CRM_TOOLS).toHaveLength(9);
    expect(CAPSULE_CRM_TOOLS.filter((t) => capsuleCrmRisk(t.name) === "read")).toHaveLength(7);
    expect(CAPSULE_CRM_TOOLS.filter((t) => capsuleCrmRisk(t.name) === "write")).toHaveLength(2);
    expect(capsuleCrmRisk("capsule_crm_unknown")).toBe("destructive");

    for (const tool of CAPSULE_CRM_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = capsuleCrmRisk(tool.name);
      expect(
        isCurrentCapsuleCrmCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /users/current with Bearer auth and redacts leaked tokens in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = capsuleCrmClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({
        user: {
          id: 727903,
          username: "dotta",
          name: "echo capsule_test_secret_token_777777",
        },
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, userId: 727903, username: "dotta" });
    expect(JSON.stringify(probeRes)).not.toContain("capsule_test_secret_token_777777");
    expect(seen).toEqual([
      {
        url: `${CAPSULE_CRM_API_URL}/users/current`,
        method: "GET",
        auth: "Bearer capsule_test_secret_token_777777",
      },
    ]);

    const userRes = await client.invoke("capsule_crm_get_current_user", {});
    expect(JSON.stringify(userRes)).not.toContain("capsule_test_secret_token_777777");
  });

  it("invokes all 9 tools with exact URLs, methods, query params, decoded JSON bodies, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = capsuleCrmClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.includes("/users/current")) return jsonResponse({ user: { id: 727903, username: "dotta" } });
      if (url.includes("/parties/search")) return jsonResponse({ parties: [{ id: 290997043 }] });
      if (url.includes("/parties/290997043")) return jsonResponse({ party: { id: 290997043, type: "person" } });
      if (url.includes("/parties") && method === "GET") return jsonResponse({ parties: [{ id: 290997043 }] });
      if (url.includes("/parties") && method === "POST") return jsonResponse({ party: { id: 290997099, type: "person" } });
      if (url.includes("/opportunities")) return jsonResponse({ opportunities: [{ id: 21106866 }] });
      if (url.includes("/tasks") && method === "GET") return jsonResponse({ tasks: [{ id: 1001 }] });
      if (url.includes("/tasks") && method === "POST") return jsonResponse({ task: { id: 1002 } });
      if (url.includes("/kases")) return jsonResponse({ kases: [{ id: 6092820 }] });
      return jsonResponse({});
    });

    await client.invoke("capsule_crm_get_current_user", {});
    await client.invoke("capsule_crm_list_parties", { page: 1, perPage: 5 });
    await client.invoke("capsule_crm_search_parties", { query: "Paperclip", page: 1, perPage: 5 });
    await client.invoke("capsule_crm_get_party", { partyId: "290997043" });
    await client.invoke("capsule_crm_list_opportunities", { page: 1, perPage: 5 });
    await client.invoke("capsule_crm_list_tasks", { status: "open", page: 1, perPage: 5 });
    await client.invoke("capsule_crm_list_projects", { page: 1, perPage: 5 });
    const createdParty = (await client.invoke("capsule_crm_create_party", {
      type: "person",
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
    })) as { party: { id: number } };
    expect(createdParty.party.id).toBe(290997099);

    const createdTask = (await client.invoke("capsule_crm_create_task", {
      description: "Follow up",
      dueOn: "2027-01-15",
      partyId: "290997043",
    })) as { task: { id: number } };
    expect(createdTask.task.id).toBe(1002);

    expect(calls).toEqual([
      { url: `${CAPSULE_CRM_API_URL}/users/current`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/parties?page=1&perPage=5`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/parties/search?q=Paperclip&page=1&perPage=5`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/parties/290997043`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/opportunities?page=1&perPage=5`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/tasks?status=open&page=1&perPage=5`, method: "GET", body: null },
      { url: `${CAPSULE_CRM_API_URL}/kases?page=1&perPage=5`, method: "GET", body: null },
      {
        url: `${CAPSULE_CRM_API_URL}/parties`,
        method: "POST",
        body: JSON.stringify({
          party: {
            type: "person",
            firstName: "Jane",
            lastName: "Doe",
            emailAddresses: [{ address: "jane@example.com" }],
          },
        }),
      },
      {
        url: `${CAPSULE_CRM_API_URL}/tasks`,
        method: "POST",
        body: JSON.stringify({
          task: {
            description: "Follow up",
            dueOn: "2027-01-15",
            party: { id: 290997043 },
          },
        }),
      },
    ]);
  });

  it("returns capsule_crm_outcome_unknown for unconfirmed 2xx writes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse({ party: { id: "bad" }, task: { id: "bad" } }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badClient = capsuleCrmClient(headers, async () => resp());
      await expect(
        badClient.invoke("capsule_crm_create_party", { type: "organisation", name: "Acme" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "capsule_crm_outcome_unknown" } });

      await expect(
        badClient.invoke("capsule_crm_create_task", { description: "Check" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "capsule_crm_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = capsuleCrmClient(
      headers,
      async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("capsule_crm_list_projects", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    const client = capsuleCrmClient(headers, async () => jsonResponse({}));
    await expect(client.invoke("capsule_crm_create_party", { type: "person" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("capsule_crm_create_party", { type: "organisation" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      client.invoke("capsule_crm_create_task", { description: "Bad date", dueOn: "2027-02-30" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("capsule_crm_get_party", { partyId: "../1" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("capsule_crm_get_current_user", { extra: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});
