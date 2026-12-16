import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  STORYBLOK_METHOD,
  STORYBLOK_TOOLS,
  isCurrentStoryblokCatalogEntry,
  isStoryblokConnection,
  storyblokClient,
  storyblokRisk,
} from "./index.js";

const SPACE_ID = 297206670493085;
const STORY_ID = 251707100751405;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Storyblok REST connector", () => {
  it("registers in restConnectorFor, checks methodKey, and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "storyblok", methodKey: STORYBLOK_METHOD } };
    expect(isStoryblokConnection(conn)).toBe(true);
    expect(isStoryblokConnection({ transport: "rest_api", config: { sourceTemplateKey: "storyblok", methodKey: "other" } })).toBe(false);
    expect(isStoryblokConnection({ transport: "mcp_remote", config: { sourceTemplateKey: "storyblok" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered).toBeDefined();
    expect(registered?.sourceTemplateKey).toBe("storyblok");
    expect(registered?.tools).toHaveLength(7);

    expect(storyblokRisk("storyblok_list_spaces")).toBe("read");
    expect(storyblokRisk("storyblok_list_stories")).toBe("read");
    expect(storyblokRisk("storyblok_get_story")).toBe("read");
    expect(storyblokRisk("storyblok_list_components")).toBe("read");
    expect(storyblokRisk("storyblok_list_assets")).toBe("read");
    expect(storyblokRisk("storyblok_create_story")).toBe("write");
    expect(storyblokRisk("storyblok_update_story")).toBe("write");
    expect(storyblokRisk("storyblok_unknown")).toBe("write");

    expect(
      isCurrentStoryblokCatalogEntry({
        toolName: "storyblok_list_spaces",
        versionHash: "wrong",
        schemaHash: "wrong",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 7 tools with exact URLs, methods, bodies, and raw Authorization PAT (no Bearer prefix)", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({
        url,
        method,
        headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url === "https://mapi.storyblok.com/v1/spaces/" && method === "GET") {
        return jsonResponse({ spaces: [{ id: SPACE_ID, name: "Paperclip Sandbox", plan: "Joyride", region: "eu-central-1" }] });
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories?text_search=Home&page=1&per_page=10` && method === "GET") {
        return jsonResponse({
          stories: [{ id: STORY_ID, uuid: "9fab14aa", name: "Home", slug: "home", full_slug: "home", is_folder: false, published: false }],
        });
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories/${STORY_ID}` && method === "GET") {
        return jsonResponse({
          story: { id: STORY_ID, uuid: "9fab14aa", name: "Home", slug: "home", full_slug: "home", content: { component: "page" } },
        });
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/components` && method === "GET") {
        return jsonResponse({
          components: [{
            id: 251707100685024,
            name: "feature",
            is_root: false,
            is_nestable: true,
            schema: {
              name: { type: "text", required: true, pos: 0 },
              variant: { type: "option", options: [{ name: "Primary", value: "primary" }] },
            },
          }],
        });
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/assets?page=1&per_page=10` && method === "GET") {
        return jsonResponse({
          assets: [{ id: 101, filename: "https://a.storyblok.com/f/1/hero.png", short_filename: "hero.png", content_type: "image/png" }],
        });
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories` && method === "POST") {
        return jsonResponse({
          story: { id: 999, name: "About", slug: "about", full_slug: "about", published: false },
        }, 201);
      }
      if (url === `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories/999` && method === "PUT") {
        return jsonResponse({
          story: { id: 999, name: "About Us", slug: "about", full_slug: "about", published: true },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = storyblokClient({ Authorization: "storyblok_pat_secret_123" }, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, spaceCount: 1 });

    const spaces = await client.invoke("storyblok_list_spaces", {});
    const stories = await client.invoke("storyblok_list_stories", { spaceId: SPACE_ID, search: "Home", perPage: 10 });
    const story = await client.invoke("storyblok_get_story", { spaceId: SPACE_ID, storyId: STORY_ID });
    const components = await client.invoke("storyblok_list_components", { spaceId: SPACE_ID });
    const assets = await client.invoke("storyblok_list_assets", { spaceId: SPACE_ID, perPage: 10 });
    const created = await client.invoke("storyblok_create_story", {
      spaceId: SPACE_ID,
      name: "About",
      slug: "about",
      content: { component: "page" },
    });
    const updated = await client.invoke("storyblok_update_story", {
      spaceId: SPACE_ID,
      storyId: 999,
      name: "About Us",
      publish: true,
    });

    expect(spaces).toMatchObject({ count: 1, spaces: [expect.objectContaining({ id: SPACE_ID, name: "Paperclip Sandbox" })] });
    expect(stories).toMatchObject({ count: 1, stories: [expect.objectContaining({ id: STORY_ID, slug: "home" })] });
    expect(story).toMatchObject({ id: STORY_ID, content: { component: "page" } });
    expect(components).toMatchObject({
      count: 1,
      components: [
        expect.objectContaining({
          name: "feature",
          schemaFields: ["name", "variant"],
          schema: {
            name: { type: "text", required: true, pos: 0 },
            variant: { type: "option", options: [{ name: "Primary", value: "primary" }] },
          },
        }),
      ],
    });
    expect(assets).toMatchObject({ count: 1, assets: [expect.objectContaining({ shortFilename: "hero.png" })] });
    expect(created).toMatchObject({ id: 999, slug: "about" });
    expect(updated).toMatchObject({ id: 999, name: "About Us", published: true });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("storyblok_pat_secret_123");
      expect(call.headers.Authorization.startsWith("Bearer ")).toBe(false);
    }

    expect(seen.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://mapi.storyblok.com/v1/spaces/", method: "GET", body: undefined },
      { url: "https://mapi.storyblok.com/v1/spaces/", method: "GET", body: undefined },
      { url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories?text_search=Home&page=1&per_page=10`, method: "GET", body: undefined },
      { url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories/${STORY_ID}`, method: "GET", body: undefined },
      { url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/components`, method: "GET", body: undefined },
      { url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/assets?page=1&per_page=10`, method: "GET", body: undefined },
      {
        url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories`,
        method: "POST",
        body: { story: { name: "About", slug: "about", content: { component: "page" } } },
      },
      {
        url: `https://mapi.storyblok.com/v1/spaces/${SPACE_ID}/stories/999`,
        method: "PUT",
        body: { story: { name: "About Us" }, publish: 1 },
      },
    ]);
  });

  it("rejects invalid inputs, dot slugs, missing creds, incomplete writes, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => storyblokClient({}, vi.fn(async () => jsonResponse({ spaces: [] })))).toThrow(/Personal Access Token is missing/);

    const client = storyblokClient({ Authorization: "storyblok_pat_test" }, vi.fn(async () => jsonResponse({ spaces: [] })));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["storyblok_list_spaces", { extra: true }, { extra: 1 }],
      ["storyblok_list_stories", { spaceId: 0 }, { spaceId: SPACE_ID, extra: true }],
      ["storyblok_get_story", { spaceId: SPACE_ID, storyId: -1 }, { spaceId: SPACE_ID, storyId: STORY_ID, extra: true }],
      ["storyblok_list_components", { spaceId: "bad" }, { spaceId: SPACE_ID, extra: true }],
      ["storyblok_list_assets", { spaceId: SPACE_ID, perPage: 500 }, { spaceId: SPACE_ID, extra: true }],
      ["storyblok_create_story", { spaceId: SPACE_ID, name: "Bad", slug: ".." }, { spaceId: SPACE_ID, name: "Ok", slug: "ok", extra: true }],
      ["storyblok_update_story", { spaceId: SPACE_ID, storyId: STORY_ID }, { spaceId: SPACE_ID, storyId: STORY_ID, name: "Ok", extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(STORYBLOK_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("storyblok_unknown", {})).rejects.toMatchObject({ status: 404 });

    const incompleteWrite = storyblokClient({ Authorization: "storyblok_pat_test" }, vi.fn(async () => jsonResponse({ ok: true })));
    await expect(
      incompleteWrite.invoke("storyblok_create_story", { spaceId: SPACE_ID, name: "Test", slug: "test" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "storyblok_outcome_unknown" } });
    await expect(
      incompleteWrite.invoke("storyblok_update_story", { spaceId: SPACE_ID, storyId: STORY_ID, name: "Test" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "storyblok_outcome_unknown" } });

    const unauthClient = storyblokClient({ Authorization: "bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = storyblokClient({ Authorization: "storyblok_pat_test" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = storyblokClient(
      { Authorization: "storyblok_pat_test" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("storyblok_list_spaces", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "storyblok_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = storyblokClient({ Authorization: "storyblok_pat_test" }, vi.fn(async () => jsonResponse({ spaces: [] })), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
