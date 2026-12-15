import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  TYPEFORM_TOOLS,
  isCurrentTypeformCatalogEntry,
  isTypeformConnection,
  typeformClient,
  typeformRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Typeform REST connector", () => {
  const token = "tfp_secret_personal_access_token_12345";

  it("registers in restConnectorFor and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "typeform", connectionMethodKey: "rest-api-key" } };
    expect(isTypeformConnection(conn)).toBe(true);
    expect(isTypeformConnection({ transport: "rest_api", config: { sourceTemplateKey: "typeform", connectionMethodKey: "unsupported" } })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("typeform");
    expect(TYPEFORM_TOOLS).toHaveLength(9);

    for (const tool of TYPEFORM_TOOLS) {
      const risk = typeformRisk(tool.name);
      expect(["read", "write"]).toContain(risk);
      expect(
        isCurrentTypeformCatalogEntry({
          toolName: tool.name,
          riskLevel: risk,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
        }),
      ).toBe(true);
    }
    expect(
      isCurrentTypeformCatalogEntry({
        toolName: "typeform_list_forms",
        riskLevel: "write",
        versionHash: "stale",
        schemaHash: null,
      }),
    ).toBe(false);
  });

  it("invokes all 9 tools with exact URLs, HTTP methods, and decoded JSON request bodies", async () => {
    const seen: Array<{ url: string; method: string; body: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url, method: init.method ?? "GET", body });
      if (url.endsWith("/me")) return jsonResponse({ user_id: "u1", email: "d@e.com", alias: "Dotta", language: "en" });
      if (url.includes("/workspaces") && init.method === "POST") return jsonResponse({ id: "ws2", name: "New WS" });
      if (url.includes("/workspaces")) return jsonResponse({ total_items: 1, page_count: 1, items: [{ id: "s2qBKr", name: "My workspace", forms: { count: 1 } }] });
      if (url.includes("/responses")) return jsonResponse({ total_items: 1, page_count: 1, items: [{ response_id: "r1", token: "t1", answers: [] }] });
      if (url.includes("/webhooks")) return jsonResponse({ items: [{ id: "wh1", form_id: "f1", tag: "hook", url: "https://example.com/hook", enabled: true }] });
      if (init.method === "PATCH") return new Response(null, { status: 204 });
      if (url.endsWith("/forms") && init.method === "POST") return jsonResponse({ id: "f2", title: "Survey", type: "form" });
      if (url.endsWith("/forms/f1")) {
        return jsonResponse({
          id: "f1",
          title: "Demo Form",
          type: "quiz",
          settings: { is_public: true, language: "en", show_progress_bar: true },
          fields: [
            {
              id: "q1",
              ref: "r1",
              title: "Pick one?",
              type: "multiple_choice",
              properties: { choices: [{ label: "Yes" }, { label: "No" }] },
              validations: { required: true },
            },
          ],
        });
      }
      return jsonResponse({ total_items: 1, page_count: 1, items: [{ id: "f1", title: "Demo Form", type: "quiz" }] });
    });

    const client = typeformClient({ Authorization: `Bearer ${token}` }, request);

    const account = await client.invoke("typeform_get_account", {});
    const workspaces = await client.invoke("typeform_list_workspaces", { search: "My", page: 1, pageSize: 10 });
    const forms = await client.invoke("typeform_list_forms", { workspaceId: "s2qBKr", search: "Demo", pageSize: 10 });
    const form = await client.invoke("typeform_get_form", { formId: "f1" });
    const responses = await client.invoke("typeform_list_responses", { formId: "f1", pageSize: 15, completed: true });
    const webhooks = await client.invoke("typeform_list_webhooks", { formId: "f1" });
    const createdForm = await client.invoke("typeform_create_form", {
      title: "Survey",
      type: "form",
      workspaceId: "s2qBKr",
      fields: [
        { title: "Your email?", type: "email", ref: "email_q", required: true },
        { title: "Favorite plan?", type: "multiple_choice", choices: ["Starter", "Pro"] },
      ],
    });
    const renamed = await client.invoke("typeform_update_form_title", { formId: "f1", title: "Renamed Form" });
    const createdWs = await client.invoke("typeform_create_workspace", { name: "New WS" });

    expect(account).toMatchObject({ userId: "u1", email: "d@e.com", alias: "Dotta" });
    expect(workspaces).toMatchObject({ totalItems: 1, workspaces: [expect.objectContaining({ id: "s2qBKr", name: "My workspace", formCount: 1 })] });
    expect(forms).toMatchObject({ totalItems: 1, forms: [expect.objectContaining({ id: "f1", title: "Demo Form" })] });
    expect(form).toMatchObject({
      id: "f1",
      title: "Demo Form",
      settings: { is_public: true, language: "en", show_progress_bar: true },
      fields: [
        expect.objectContaining({
          id: "q1",
          type: "multiple_choice",
          properties: { choices: [{ label: "Yes" }, { label: "No" }] },
          validations: { required: true },
        }),
      ],
    });
    expect(responses).toMatchObject({ totalItems: 1, responses: [expect.objectContaining({ responseId: "r1", token: "t1" })] });
    expect(webhooks).toMatchObject({ webhooks: [expect.objectContaining({ id: "wh1", tag: "hook", enabled: true })] });
    expect(createdForm).toMatchObject({ id: "f2", title: "Survey", type: "form" });
    expect(renamed).toEqual({ formId: "f1", title: "Renamed Form", updated: true });
    expect(createdWs).toMatchObject({ id: "ws2", name: "New WS" });

    expect(seen).toEqual([
      { url: "https://api.typeform.com/me", method: "GET", body: undefined },
      { url: "https://api.typeform.com/workspaces?search=My&page=1&page_size=10", method: "GET", body: undefined },
      { url: "https://api.typeform.com/forms?search=Demo&workspace_id=s2qBKr&page_size=10", method: "GET", body: undefined },
      { url: "https://api.typeform.com/forms/f1", method: "GET", body: undefined },
      { url: "https://api.typeform.com/forms/f1/responses?page_size=15&completed=true", method: "GET", body: undefined },
      { url: "https://api.typeform.com/forms/f1/webhooks", method: "GET", body: undefined },
      {
        url: "https://api.typeform.com/forms",
        method: "POST",
        body: {
          title: "Survey",
          type: "form",
          workspace: { href: "https://api.typeform.com/workspaces/s2qBKr" },
          fields: [
            { title: "Your email?", type: "email", ref: "email_q", validations: { required: true } },
            { title: "Favorite plan?", type: "multiple_choice", properties: { choices: [{ label: "Starter" }, { label: "Pro" }] } },
          ],
        },
      },
      {
        url: "https://api.typeform.com/forms/f1",
        method: "PATCH",
        body: [{ op: "replace", path: "/title", value: "Renamed Form" }],
      },
      { url: "https://api.typeform.com/workspaces", method: "POST", body: { name: "New WS" } },
    ]);
  });

  it("rejects invalid arguments, path traversal, unknown keys, non-array list payloads, HTTP errors, and 4 MiB responses", async () => {
    const okClient = typeformClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => jsonResponse({ items: [] })));
    await expect(okClient.invoke("typeform_get_form", { formId: "../secret" })).rejects.toMatchObject({ status: 422 });
    await expect(okClient.invoke("typeform_get_form", { formId: "f1", extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(
      okClient.invoke("typeform_create_form", {
        title: "Bad MC",
        fields: [{ title: "Missing choices", type: "multiple_choice" }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(okClient.invoke("typeform_unknown", {})).rejects.toMatchObject({ status: 404 });

    const badListClient = typeformClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => jsonResponse({ items: "not-an-array" })));
    await expect(badListClient.invoke("typeform_list_forms", {})).rejects.toMatchObject({ status: 502 });
    await expect(badListClient.invoke("typeform_list_workspaces", {})).rejects.toMatchObject({ status: 502 });
    await expect(badListClient.invoke("typeform_list_responses", { formId: "f1" })).rejects.toMatchObject({ status: 502 });
    await expect(badListClient.invoke("typeform_list_webhooks", { formId: "f1" })).rejects.toMatchObject({ status: 502 });

    const deniedClient = typeformClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => new Response("nope", { status: 401 })));
    await expect(deniedClient.probe()).rejects.toMatchObject({ status: 401 });

    const hugeClient = typeformClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("typeform_list_forms", {})).rejects.toThrow(/4 MiB/);

    const emptyCreateClient = typeformClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => new Response("", { status: 200 })));
    await expect(emptyCreateClient.invoke("typeform_create_form", { title: "Demo" })).rejects.toMatchObject({
      status: 504,
      details: { code: "typeform_outcome_unknown" },
    });
    await expect(emptyCreateClient.invoke("typeform_create_workspace", { name: "Ops" })).rejects.toMatchObject({
      status: 504,
      details: { code: "typeform_outcome_unknown" },
    });

    const incompleteCreateClient = typeformClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(incompleteCreateClient.invoke("typeform_create_form", { title: "Demo" })).rejects.toMatchObject({
      status: 504,
      details: { code: "typeform_outcome_unknown" },
    });
    await expect(incompleteCreateClient.invoke("typeform_create_workspace", { name: "Ops" })).rejects.toMatchObject({
      status: 504,
      details: { code: "typeform_outcome_unknown" },
    });
  });
});
