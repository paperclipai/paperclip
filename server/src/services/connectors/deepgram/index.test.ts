import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  DEEPGRAM_TOOLS,
  deepgramClient,
  deepgramRisk,
  isCurrentDeepgramCatalogEntry,
  isDeepgramConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Deepgram REST connector", () => {
  const token = "dg_secret_token_abc123456";

  it("registers in restConnectorFor and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "deepgram", connectionMethodKey: "rest-api-key" } };
    expect(isDeepgramConnection(conn)).toBe(true);
    expect(isDeepgramConnection({ transport: "rest_api", config: { sourceTemplateKey: "deepgram", methodKey: "rest-api-key" } })).toBe(true);
    expect(isDeepgramConnection({ transport: "rest_api", config: { sourceTemplateKey: "deepgram", connectionMethodKey: "oauth-mcp" } })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("deepgram");
    expect(DEEPGRAM_TOOLS).toHaveLength(8);

    for (const tool of DEEPGRAM_TOOLS) {
      const risk = deepgramRisk(tool.name);
      expect(["read", "write"]).toContain(risk);
      expect(
        isCurrentDeepgramCatalogEntry({
          toolName: tool.name,
          riskLevel: risk,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
        }),
      ).toBe(true);
    }
  });

  it("invokes all 8 tools with Authorization Token header, exact URLs, methods, bodies, and summaries", async () => {
    const seen: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url, method: init.method ?? "GET", body, auth: headers.get("Authorization") });

      if (url === "https://api.deepgram.com/v1/projects") {
        return jsonResponse({ projects: [{ project_id: "proj-1", name: "Paperclip Project", mip_opt_out: false }] });
      }
      if (url.startsWith("https://api.deepgram.com/v1/models")) {
        return jsonResponse({ stt: [{ name: "nova-3", canonical_name: "nova-3", architecture: "nova-3", languages: ["en"], batch: true, streaming: true }], tts: [] });
      }
      if (url === "https://api.deepgram.com/v1/projects/proj-1/balances") {
        return jsonResponse({ balances: [{ balance_id: "b1", amount: 200, units: "usd" }] });
      }
      if (url.startsWith("https://api.deepgram.com/v1/projects/proj-1/usage")) {
        return jsonResponse({ start: "2026-12-01", end: "2026-12-12", results: [{ hours: 1.5 }] });
      }
      if (url.startsWith("https://api.deepgram.com/v1/projects/proj-1/requests")) {
        return jsonResponse({ page: 0, limit: 10, requests: [{ request_id: "req-1", created: "2026-12-12", path: "/v1/read", code: 200 }] });
      }
      if (url.startsWith("https://api.deepgram.com/v1/read")) {
        return jsonResponse({ metadata: { request_id: "r1", language: "en" }, results: { summary: { text: "Short summary." }, sentiments: { average: { sentiment: "positive" } } } });
      }
      if (url.startsWith("https://api.deepgram.com/v1/listen")) {
        return jsonResponse({
          metadata: { request_id: "l1", duration: 4.2 },
          results: {
            channels: [
              {
                alternatives: [
                  {
                    transcript: "Hello world",
                    confidence: 0.99,
                    words: [
                      { word: "hello", punctuated_word: "Hello", speaker: 0, start: 0.1, end: 0.4, confidence: 0.99 },
                      { word: "world", punctuated_word: "world", speaker: 1, start: 0.5, end: 0.9, confidence: 0.98 },
                    ],
                    paragraphs: { transcript: "Speaker 0: Hello\nSpeaker 1: world" },
                  },
                ],
              },
            ],
          },
        });
      }
      if (url === "https://api.deepgram.com/v1/projects/proj-1" && init.method === "PATCH") {
        return jsonResponse({ message: "Updated" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = deepgramClient({ Authorization: `Token ${token}` }, request);
    await expect(client.probe()).resolves.toEqual({ projectCount: 1, projects: [{ projectId: "proj-1", name: "Paperclip Project" }] });

    const projects = await client.invoke("deepgram_list_projects", {});
    const models = await client.invoke("deepgram_list_models", { includeOutdated: false });
    const balances = await client.invoke("deepgram_get_project_balances", { projectId: "proj-1" });
    const usage = await client.invoke("deepgram_get_project_usage", { projectId: "proj-1", start: "2026-12-01", end: "2026-12-12" });
    const requests = await client.invoke("deepgram_list_requests", { projectId: "proj-1", limit: 10, status: "succeeded" });
    const analyzed = await client.invoke("deepgram_analyze_text", { text: "Great tool!", language: "en", summarize: true, sentiment: true });
    const transcribed = await client.invoke("deepgram_transcribe_url", { url: "https://static.deepgram.com/examples/Bueller-Life-moves-pretty-fast.wav", model: "nova-3", diarize: true });
    const updated = await client.invoke("deepgram_update_project", { projectId: "proj-1", name: "Renamed" });

    expect(projects).toMatchObject({ projects: [expect.objectContaining({ projectId: "proj-1", name: "Paperclip Project" })] });
    expect(models).toMatchObject({ sttCount: 1, ttsCount: 0, stt: [expect.objectContaining({ name: "nova-3" })] });
    expect(balances).toMatchObject({ projectId: "proj-1", balances: [expect.objectContaining({ balanceId: "b1", amount: 200, units: "usd" })] });
    expect(usage).toMatchObject({ projectId: "proj-1", start: "2026-12-01", end: "2026-12-12" });
    expect(requests).toMatchObject({ projectId: "proj-1", requests: [expect.objectContaining({ requestId: "req-1", code: 200 })] });
    expect(analyzed).toMatchObject({ requestId: "r1", language: "en", summary: "Short summary." });
    expect(transcribed).toMatchObject({
      requestId: "l1",
      duration: 4.2,
      transcript: "Hello world",
      confidence: 0.99,
      words: [
        { word: "Hello", speaker: 0, start: 0.1, end: 0.4, confidence: 0.99 },
        { word: "world", speaker: 1, start: 0.5, end: 0.9, confidence: 0.98 },
      ],
      paragraphs: { transcript: "Speaker 0: Hello\nSpeaker 1: world" },
    });
    expect(updated).toEqual({ projectId: "proj-1", message: "Updated", updated: true });

    for (const call of seen) {
      expect(call.auth).toBe(`Token ${token}`);
    }

    expect(seen.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://api.deepgram.com/v1/projects", method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/projects", method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/models?include_outdated=false", method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/projects/proj-1/balances", method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/projects/proj-1/usage?start=2026-12-01&end=2026-12-12", method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/projects/proj-1/requests?start=&end=&limit=10&status=succeeded".replace("start=&end=&", ""), method: "GET", body: undefined },
      { url: "https://api.deepgram.com/v1/read?language=en&summarize=true&sentiment=true", method: "POST", body: { text: "Great tool!" } },
      {
        url: "https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&diarize=true",
        method: "POST",
        body: { url: "https://static.deepgram.com/examples/Bueller-Life-moves-pretty-fast.wav" },
      },
      { url: "https://api.deepgram.com/v1/projects/proj-1", method: "PATCH", body: { name: "Renamed" } },
    ]);
  });

  it("rejects invalid inputs and unknown keys for all 8 tools, non-array payloads, HTTP errors, 4 MiB responses, AbortSignal, and redacts token", async () => {
    const client = deepgramClient({ Authorization: `Token ${token}` }, vi.fn(async () => jsonResponse({ projects: [] })));

    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["deepgram_list_projects", { extra: true }, { extra: 1 }],
      ["deepgram_list_models", { includeOutdated: "yes" }, { includeOutdated: true, extra: true }],
      ["deepgram_get_project_balances", { projectId: "../bad" }, { projectId: "proj-1", extra: true }],
      ["deepgram_get_project_usage", { projectId: "proj-1", start: "bad-date" }, { projectId: "proj-1", extra: true }],
      ["deepgram_list_requests", { projectId: "proj-1", limit: 0 }, { projectId: "proj-1", extra: true }],
      ["deepgram_analyze_text", { text: "Hello" }, { text: "Hello", summarize: true, extra: true }],
      ["deepgram_transcribe_url", { url: "http://127.0.0.1/secret.wav" }, { url: "https://example.com/a.wav", extra: true }],
      ["deepgram_update_project", { projectId: "proj-1" }, { projectId: "proj-1", name: "Ok", extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(DEEPGRAM_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("deepgram_unknown", {})).rejects.toMatchObject({ status: 404 });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = deepgramClient({ Authorization: `Token ${token}` }, vi.fn(async () => jsonResponse({ projects: [] })), abortController.signal);
    await expect(abortedClient.invoke("deepgram_list_projects", {})).rejects.toMatchObject({ status: 504 });

    const badListClient = deepgramClient({ Authorization: `Token ${token}` }, vi.fn(async () => jsonResponse({ projects: "oops" })));
    await expect(badListClient.invoke("deepgram_list_projects", {})).rejects.toMatchObject({ status: 502 });

    const deniedClient = deepgramClient({ Authorization: `Token ${token}` }, vi.fn(async () => new Response("nope", { status: 401 })));
    await expect(deniedClient.probe()).rejects.toMatchObject({ status: 401 });

    const hugeClient = deepgramClient(
      { Authorization: `Token ${token}` },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("deepgram_analyze_text", { text: "Hello", summarize: true })).rejects.toThrow(/4 MiB/);

    const leakClient = deepgramClient(
      { Authorization: `Token ${token}` },
      vi.fn(async () => jsonResponse({ projects: [{ project_id: "p1", name: `leak-${token}` }] })),
    );
    const leaked = JSON.stringify(await leakClient.invoke("deepgram_list_projects", {}));
    expect(leaked).not.toContain(token);
    expect(leaked).toContain("[REDACTED]");
  });

  it("returns all STT and TTS models without truncating at 50", async () => {
    const stt = Array.from({ length: 60 }, (_, i) => ({ name: `stt-${i}`, canonical_name: `stt-${i}`, architecture: "nova-3", languages: ["en"], batch: true, streaming: true }));
    const tts = Array.from({ length: 55 }, (_, i) => ({ name: `tts-${i}`, canonical_name: `tts-${i}`, architecture: "aura-2", languages: ["en"] }));
    const client = deepgramClient({ Authorization: `Token ${token}` }, vi.fn(async () => jsonResponse({ stt, tts })));
    const result = (await client.invoke("deepgram_list_models", {})) as { sttCount: number; ttsCount: number; stt: unknown[]; tts: unknown[] };
    expect(result.sttCount).toBe(60);
    expect(result.ttsCount).toBe(55);
    expect(result.stt).toHaveLength(60);
    expect(result.tts).toHaveLength(55);
  });
});
