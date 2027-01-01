import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  DIFFBOT_METHOD,
  DIFFBOT_TOOLS,
  diffbotClient,
  diffbotRisk,
  isCurrentDiffbotCatalogEntry,
  isDiffbotConnection,
  type DiffbotRequest,
} from "./index.js";

const SECRET_TOKEN = "diffbot_secret_tok_987654321";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Diffbot REST connector", () => {
  it("registers in restConnectorFor and exposes 5 read-only tools", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "diffbot", methodId: DIFFBOT_METHOD },
    };
    expect(isDiffbotConnection(conn)).toBe(true);
    expect(isDiffbotConnection({ transport: "mcp_http", config: { sourceTemplateKey: "diffbot" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("diffbot");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "diffbot_get_account",
      "diffbot_search_knowledge_graph",
      "diffbot_enhance_entity",
      "diffbot_analyze_url",
      "diffbot_extract_article",
    ]);
    expect(DIFFBOT_TOOLS).toHaveLength(5);
    for (const tool of DIFFBOT_TOOLS) {
      expect(diffbotRisk(tool.name)).toBe("read");
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    expect(
      isCurrentDiffbotCatalogEntry({
        toolName: "diffbot_get_account",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes /v4/account and executes all 5 tools with exact URLs while stripping token/email", async () => {
    const seen: Array<{ url: string; method: string; authHeader: string | undefined }> = [];
    const request: DiffbotRequest = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({
        url,
        method: init.method ?? "GET",
        authHeader: headers.Authorization ?? headers.authorization,
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/v4/account") {
        return jsonResponse({
          status: "active",
          plan: "kgfree",
          planCredits: 10000,
          planStart: "2026-12-13",
          created: "2026-12-13",
          email: "private@example.com",
          name: "Private Name",
          token: SECRET_TOKEN,
          usage: [{ date: "2026-12-13", credits: 50, entities: 2, extractions: 1, facets: 0 }],
        });
      }
      if (parsed.pathname === "/kg/v3/dql") {
        return jsonResponse({
          hits: 4,
          kgversion: "496",
          data: [
            {
              score: 3684.6,
              entity: {
                id: "EYX123",
                name: "Diffbot",
                type: "Organization",
                homepageUri: "diffbot.com",
                nbEmployees: 45,
                industries: ["Software"],
              },
            },
          ],
        });
      }
      if (parsed.pathname === "/kg/v3/enhance") {
        return jsonResponse({
          hits: 1,
          kgversion: "496",
          data: [
            {
              score: 0.93,
              entity: {
                id: "EYX123",
                name: "Diffbot",
                type: "Organization",
                homepageUri: "diffbot.com",
              },
            },
          ],
        });
      }
      if (parsed.pathname === "/v3/analyze") {
        return jsonResponse({
          humanLanguage: "en",
          objects: [
            {
              type: "other",
              title: "Diffbot",
              pageUrl: "https://www.diffbot.com/",
              content: "Knowledge without the cutoff.",
            },
          ],
        });
      }
      if (parsed.pathname === "/v3/article") {
        return jsonResponse({
          humanLanguage: "en",
          objects: [
            {
              type: "article",
              title: "Diffbot Launch",
              author: "Jane Doe",
              date: "2026-12-01",
              siteName: "Diffbot Blog",
              text: "Article body text.",
              tags: [{ label: "Knowledge Graph", score: 0.95 }],
            },
          ],
        });
      }
      return jsonResponse({ errorCode: 404, error: "Not found" }, 404);
    };

    const client = diffbotClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, request);
    const probeRes = await client.probe();
    expect(probeRes).toEqual({ plan: "kgfree", planCredits: 10000, status: "active" });

    const accountRes = (await client.invoke("diffbot_get_account", {})) as Record<string, unknown>;
    expect(accountRes.plan).toBe("kgfree");
    expect(accountRes.planCredits).toBe(10000);
    expect(accountRes).not.toHaveProperty("token");
    expect(accountRes).not.toHaveProperty("email");
    expect(accountRes).not.toHaveProperty("name");

    const dqlRes = (await client.invoke("diffbot_search_knowledge_graph", {
      query: 'type:Organization name:"Diffbot"',
      size: 1,
      from: 0,
    })) as Record<string, unknown>;
    expect(dqlRes.hits).toBe(4);
    expect(dqlRes.hasMore).toBe(true);
    expect(dqlRes.nextFrom).toBe(1);

    const enhanceRes = (await client.invoke("diffbot_enhance_entity", {
      type: "Organization",
      name: "Diffbot",
      url: "diffbot.com",
    })) as Record<string, unknown>;
    expect(enhanceRes.hits).toBe(1);

    const analyzeRes = (await client.invoke("diffbot_analyze_url", {
      url: "https://www.diffbot.com/",
    })) as Record<string, unknown>;
    expect(analyzeRes.objectCount).toBe(1);

    const articleRes = (await client.invoke("diffbot_extract_article", {
      url: "https://www.diffbot.com/blog/post",
      maxTags: 5,
    })) as Record<string, unknown>;
    expect((articleRes.article as Record<string, unknown>).title).toBe("Diffbot Launch");

    expect(seen).toHaveLength(6);
    for (const req of seen) {
      expect(req.method).toBe("GET");
      expect(req.authHeader).toBeUndefined();
      expect(new URL(req.url).searchParams.get("token")).toBe(SECRET_TOKEN);
    }
    expect(new URL(seen[0]!.url).origin + new URL(seen[0]!.url).pathname).toBe("https://api.diffbot.com/v4/account");
    expect(new URL(seen[2]!.url).origin + new URL(seen[2]!.url).pathname).toBe("https://kg.diffbot.com/kg/v3/dql");
    expect(new URL(seen[3]!.url).origin + new URL(seen[3]!.url).pathname).toBe("https://kg.diffbot.com/kg/v3/enhance");
    expect(new URL(seen[4]!.url).origin + new URL(seen[4]!.url).pathname).toBe("https://api.diffbot.com/v3/analyze");
    expect(new URL(seen[5]!.url).origin + new URL(seen[5]!.url).pathname).toBe("https://api.diffbot.com/v3/article");
  });

  it("rejects unknown tools, invalid inputs, missing identifiers, and private/SSRF URLs", async () => {
    const request: DiffbotRequest = async () => jsonResponse({});
    const client = diffbotClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, request);

    await expect(client.invoke("diffbot_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("diffbot_enhance_entity", { type: "Organization" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("diffbot_analyze_url", { url: "http://127.0.0.1/admin" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("diffbot_analyze_url", { url: "http://[::ffff:7f00:1]/" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      client.invoke("diffbot_extract_article", { url: "http://169.254.169.254/latest/meta-data" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("diffbot_search_knowledge_graph", { query: "" })).rejects.toMatchObject({
      status: 400,
    });

    const boundaryClient = diffbotClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, async () =>
      jsonResponse({
        hits: 20_000,
        kgversion: "496",
        data: [{ score: 1, entity: { id: "E1", name: "Acme", type: "Organization" } }],
      }),
    );
    const boundaryRes = (await boundaryClient.invoke("diffbot_search_knowledge_graph", {
      query: "type:Organization",
      size: 1,
      from: 10_000,
    })) as Record<string, unknown>;
    expect(boundaryRes.hasMore).toBe(false);
    expect(boundaryRes.nextFrom).toBeNull();
    expect(boundaryRes.truncatedByOffsetLimit).toBe(true);
  });

  it("handles HTTP errors, HTTP-200 errorCode payloads, redacts token, and enforces 4 MiB response cap", async () => {
    const authErrClient = diffbotClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () => jsonResponse({ errorCode: 401, error: `Invalid token ${SECRET_TOKEN}` }, 401),
    );
    let caught: unknown;
    try {
      await authErrClient.probe();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(401);
    expect((caught as HttpError).message).not.toContain(SECRET_TOKEN);

    const ok200ErrClient = diffbotClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () => jsonResponse({ errorCode: 404, error: `Missing for ${SECRET_TOKEN}` }, 200),
    );
    let ok200Err: unknown;
    try {
      await ok200ErrClient.invoke("diffbot_extract_article", { url: "https://example.com/missing" });
    } catch (err) {
      ok200Err = err;
    }
    expect(ok200Err).toBeInstanceOf(HttpError);
    expect((ok200Err as HttpError).status).toBe(404);
    expect((ok200Err as HttpError).message).not.toContain(SECRET_TOKEN);

    const hugeClient = diffbotClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 128), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(hugeClient.invoke("diffbot_get_account", {})).rejects.toMatchObject({ status: 502 });
  });
});
