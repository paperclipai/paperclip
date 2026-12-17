import { describe, expect, it } from "vitest";
import {
  CROWDIN_API_URL,
  CROWDIN_METHOD,
  CROWDIN_TOOLS,
  crowdinClient,
  crowdinRisk,
  isCrowdinConnection,
  isCurrentCrowdinCatalogEntry,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "test-crowdin-pat-value-0001";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("crowdin REST API v2 connector", () => {
  it("matches only crowdin rest_api connections on the canonical API v2 URL", () => {
    expect(isCrowdinConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "crowdin", connectionMethodKey: CROWDIN_METHOD, url: CROWDIN_API_URL },
    })).toBe(true);
    expect(isCrowdinConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "crowdin", connectionMethodKey: CROWDIN_METHOD, url: `${CROWDIN_API_URL}/` },
    })).toBe(true);
    expect(isCrowdinConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "crowdin", connectionMethodKey: "other", url: CROWDIN_API_URL },
    })).toBe(false);
    expect(isCrowdinConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "crowdin", connectionMethodKey: CROWDIN_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "crowdin", connectionMethodKey: CROWDIN_METHOD, url: CROWDIN_API_URL },
    });
    expect(registered?.sourceTemplateKey).toBe("crowdin");
  });

  it("validates current catalog entry hashes and risk levels for all 10 tools", () => {
    expect(CROWDIN_TOOLS).toHaveLength(10);
    for (const tool of CROWDIN_TOOLS) {
      const risk = crowdinRisk(tool.name);
      expect(isCurrentCrowdinCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(crowdinRisk("crowdin_get_user")).toBe("read");
    expect(crowdinRisk("crowdin_list_projects")).toBe("read");
    expect(crowdinRisk("crowdin_add_string")).toBe("write");
    expect(crowdinRisk("crowdin_add_translation")).toBe("write");
    expect(crowdinRisk("crowdin_add_comment")).toBe("write");
    expect(crowdinRisk("unknown_tool")).toBe("destructive");
  });

  it("executes probe and all 10 tools with exact URLs, payloads, large offsets, and redaction", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: Record<string, unknown> }> = [];
    const client = crowdinClient(AUTH_HEADERS, async (url, init) => {
      const hdrs = init.headers as Record<string, string>;
      const parsedBody = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method: init.method ?? "GET", auth: hdrs.Authorization, body: parsedBody });

      if (url === `${CROWDIN_API_URL}/user`) {
        return jsonResponse({ data: { id: 1, username: `dotta ${VALID_TOKEN}`, email: "dotta@paperclip.ing", fullName: "Dotta", timezone: "UTC" } });
      }
      if (url.startsWith(`${CROWDIN_API_URL}/projects?`)) {
        return jsonResponse({
          data: [{ data: { id: 953743, name: "Paperclip Test Project", identifier: "paperclip-test-project", sourceLanguageId: "en", targetLanguageIds: ["de"], visibility: "private" } }],
          pagination: { offset: 10100, limit: 25 },
        });
      }
      if (url === `${CROWDIN_API_URL}/projects/953743`) {
        return jsonResponse({ data: { id: 953743, name: "Paperclip Test Project", identifier: "paperclip-test-project", description: "QA", sourceLanguageId: "en", targetLanguageIds: ["de"], visibility: "private" } });
      }
      if (url.startsWith(`${CROWDIN_API_URL}/projects/953743/languages/progress`)) {
        return jsonResponse({
          data: [{ data: { languageId: "de", language: { name: "German" }, translationProgress: 50, approvalProgress: 25, words: { total: 10 }, phrases: { total: 2 } } }],
          pagination: { offset: 0, limit: 25 },
        });
      }
      if (url.startsWith(`${CROWDIN_API_URL}/projects/953743/files`)) {
        return jsonResponse({ data: [{ data: { id: 10, name: "app.json", path: "/app.json", type: "json", status: "active" } }], pagination: { offset: 0, limit: 25 } });
      }
      if (url.startsWith(`${CROWDIN_API_URL}/projects/953743/strings`) && (init.method ?? "GET") === "GET") {
        return jsonResponse({ data: [{ data: { id: 20, identifier: "welcome", text: "Hello", context: "Home", fileId: 10, isHidden: false } }], pagination: { offset: 0, limit: 25 } });
      }
      if (url.startsWith(`${CROWDIN_API_URL}/projects/953743/translations`) && (init.method ?? "GET") === "GET") {
        return jsonResponse({ data: [{ data: { id: 30, text: "Hallo", rating: 1, createdAt: "2026-12-12T00:00:00Z" } }], pagination: { offset: 0, limit: 25 } });
      }
      if (url === `${CROWDIN_API_URL}/projects/953743/strings` && init.method === "POST") {
        return jsonResponse({ data: { id: 21, identifier: "cta", text: "Start" } }, 201);
      }
      if (url === `${CROWDIN_API_URL}/projects/953743/translations` && init.method === "POST") {
        return jsonResponse({ data: { id: 31, text: "Starten", createdAt: "2026-12-12T00:00:00Z" } }, 201);
      }
      if (url === `${CROWDIN_API_URL}/projects/953743/comments` && init.method === "POST") {
        return jsonResponse({ data: { id: 41, text: "Please check tone", type: "comment" } }, 201);
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as { id: number; username: string };
    expect(probe.id).toBe(1);
    expect(probe.username).not.toContain(VALID_TOKEN);

    expect((await client.invoke("crowdin_get_user", {}) as { email: string }).email).toBe("dotta@paperclip.ing");
    const projects = await client.invoke("crowdin_list_projects", { limit: 25, offset: 10100 }) as { projects: Array<{ id: number }>; pagination: { offset: number } };
    expect(projects.projects[0]?.id).toBe(953743);
    expect(projects.pagination.offset).toBe(10100);

    expect((await client.invoke("crowdin_get_project", { projectId: 953743 }) as { identifier: string }).identifier).toBe("paperclip-test-project");
    expect((await client.invoke("crowdin_get_language_progress", { projectId: 953743 }) as { languages: Array<{ languageId: string; translationProgress: number }> }).languages[0]).toMatchObject({ languageId: "de", translationProgress: 50 });
    expect((await client.invoke("crowdin_list_files", { projectId: 953743 }) as { files: Array<{ name: string }> }).files[0]?.name).toBe("app.json");
    expect((await client.invoke("crowdin_list_strings", { projectId: 953743, filter: "Hello" }) as { strings: Array<{ id: number }> }).strings[0]?.id).toBe(20);
    expect((await client.invoke("crowdin_list_translations", { projectId: 953743, stringId: 20, languageId: "de" }) as { translations: Array<{ text: string }> }).translations[0]?.text).toBe("Hallo");

    expect((await client.invoke("crowdin_add_string", { projectId: 953743, text: "Start", identifier: "cta", context: "Hero" }) as { id: number }).id).toBe(21);
    expect((await client.invoke("crowdin_add_translation", { projectId: 953743, stringId: 21, languageId: "de", text: "Starten" }) as { id: number }).id).toBe(31);
    expect((await client.invoke("crowdin_add_comment", { projectId: 953743, stringId: 21, targetLanguageId: "de", text: "Please check tone" }) as { id: number }).id).toBe(41);

    expect(calls.every((c) => c.auth === `Bearer ${VALID_TOKEN}`)).toBe(true);
    expect(calls[2]?.url).toBe(`${CROWDIN_API_URL}/projects?limit=25&offset=10100`);
    expect(calls[8]?.body).toEqual({ text: "Start", identifier: "cta", context: "Hero" });
    expect(calls[9]?.body).toEqual({ stringId: 21, languageId: "de", text: "Starten" });
    expect(calls[10]?.body).toEqual({ text: "Please check tone", stringId: 21, targetLanguageId: "de", type: "comment" });
  });

  it("rejects missing token, invalid arguments, non-array list payloads, HTTP errors, and >4 MiB responses", async () => {
    expect(() => crowdinClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Crowdin/);
    const client = crowdinClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("crowdin_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("crowdin_get_project", { projectId: -1 })).rejects.toThrow(/Invalid Crowdin/);
    await expect(client.invoke("crowdin_list_translations", { projectId: 1, stringId: 2, languageId: "bad lang!" })).rejects.toThrow(/Invalid Crowdin/);

    const badList = crowdinClient(AUTH_HEADERS, async () => jsonResponse({ data: { not: "an array" } }));
    await expect(badList.invoke("crowdin_list_projects", {})).rejects.toThrow(/unexpected list response/);

    const err401 = crowdinClient(AUTH_HEADERS, async () => jsonResponse({ error: { message: "Unauthorized" } }, 401));
    await expect(err401.probe()).rejects.toThrow(/Crowdin denied access/);

    const huge = crowdinClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 64), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await expect(huge.invoke("crowdin_list_projects", {})).rejects.toThrow(/exceeded 4 MiB/);
  });

  it("handles stalled requests (timeout/abort) and interrupted responses for both read and write paths", async () => {
    const stalledRequest = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      }, { once: true });
    });

    const stalledRead = crowdinClient(AUTH_HEADERS, stalledRequest, new AbortController().signal, Date.now() + 25);
    await expect(stalledRead.invoke("crowdin_list_projects", {})).rejects.toThrow(/timed out/i);

    const stalledWrite = crowdinClient(AUTH_HEADERS, stalledRequest, new AbortController().signal, Date.now() + 25);
    await expect(stalledWrite.invoke("crowdin_add_string", { projectId: 953743, text: "Hello" })).rejects.toThrow(/timed out|Inspect the project/i);

    const interrupted = crowdinClient(AUTH_HEADERS, async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"data\":"));
          controller.error(new Error("connection reset by peer"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    await expect(interrupted.invoke("crowdin_list_projects", {})).rejects.toThrow(/interrupted/i);
    await expect(interrupted.invoke("crowdin_add_string", { projectId: 953743, text: "Hello" })).rejects.toThrow(/interrupted/i);
  });
});
