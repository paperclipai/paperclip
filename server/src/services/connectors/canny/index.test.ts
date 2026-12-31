import { describe, expect, it } from "vitest";
import {
  CANNY_API_URL,
  CANNY_METHOD,
  CANNY_TOOLS,
  cannyClient,
  cannyRisk,
  isCannyConnection,
  isCurrentCannyCatalogEntry,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "canny_test_secret_api_key_value";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };
const BOARD_ID = "6b1df496e0c533fb027685a9";
const POST_ID = "6b1df4a04f037b7ead7a4495";
const USER_ID = "6b1df49f0f7e80fb7722f603";
const ADMIN_ID = "6a612f25d4058d953b45429d";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("canny REST connector", () => {
  it("matches only canny rest_api connections on the canonical base URL", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "canny", connectionMethodKey: CANNY_METHOD, url: CANNY_API_URL },
    };
    expect(isCannyConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("canny");
    expect(isCannyConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "canny", connectionMethodKey: CANNY_METHOD, url: "https://evil.example/api/v1" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes and risk levels for all 11 tools", () => {
    expect(CANNY_TOOLS).toHaveLength(11);
    for (const tool of CANNY_TOOLS) {
      expect(isCurrentCannyCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, cannyRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: cannyRisk(tool.name),
      })).toBe(true);
    }
    expect(cannyRisk("canny_list_boards")).toBe("read");
    expect(cannyRisk("canny_create_post")).toBe("write");
    expect(cannyRisk("canny_change_post_status")).toBe("write");
    expect(cannyRisk("canny_unknown")).toBe("destructive");
  });

  it("executes probe and all 11 Canny tools with apiKey in JSON body, stripped Authorization header, and token redaction", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: Record<string, unknown> }> = [];
    const client = cannyClient(AUTH_HEADERS, async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ url, method, auth: headers.Authorization, body });

      if (url.endsWith("/boards/list")) {
        return jsonResponse({
          boards: [{
            id: BOARD_ID,
            name: `Feature Requests ${VALID_TOKEN}`,
            postCount: 1,
            isPrivate: false,
            token: "secret-board-token-should-be-stripped",
            url: "https://paperclip-sandbox.canny.io/feature-requests",
          }],
        });
      }
      if (url.endsWith("/posts/list")) {
        return jsonResponse({ hasMore: false, posts: [{ id: POST_ID, title: "Paperclip Test Item" }] });
      }
      if (url.endsWith("/posts/retrieve")) {
        return jsonResponse({ id: POST_ID, title: "Paperclip Test Item", status: "open" });
      }
      if (url.endsWith("/comments/list")) {
        return jsonResponse({ hasMore: false, comments: [{ id: "6b1df4b04f037b7ead7a4401", value: "Great idea" }] });
      }
      if (url.endsWith("/votes/list")) {
        return jsonResponse({ hasMore: false, votes: [{ id: "6b1df4b04f037b7ead7a4402" }] });
      }
      if (url.endsWith("/status_changes/list")) {
        return jsonResponse({ hasMore: false, statusChanges: [{ id: "6b1df4b04f037b7ead7a4403", status: "planned" }] });
      }
      if (url.endsWith("/users/list")) {
        return jsonResponse([{ id: ADMIN_ID, name: "Dotta", isAdmin: true }]);
      }
      if (url.endsWith("/posts/create")) {
        return jsonResponse({ id: POST_ID });
      }
      if (url.endsWith("/posts/change_status")) {
        return jsonResponse({ id: POST_ID, status: body?.status });
      }
      if (url.endsWith("/comments/create")) {
        return jsonResponse({ id: "6b1df4b04f037b7ead7a4404" });
      }
      if (url.endsWith("/votes/create")) {
        return jsonResponse({ id: "6b1df4b04f037b7ead7a4405" });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as { boardCount: number; boards: Array<Record<string, unknown>> };
    expect(probe.boardCount).toBe(1);
    expect(probe.boards[0]?.id).toBe(BOARD_ID);
    expect(probe.boards[0]?.token).toBeUndefined();
    expect(String(probe.boards[0]?.name)).not.toContain(VALID_TOKEN);
    expect(calls[0]?.auth).toBeUndefined();
    expect(calls[0]?.body?.apiKey).toBe(VALID_TOKEN);

    expect((await client.invoke("canny_list_boards", {}) as { boards: Array<Record<string, unknown>> }).boards).toHaveLength(1);
    expect((await client.invoke("canny_list_posts", { boardID: BOARD_ID, limit: 10 }) as { posts: unknown[] }).posts).toHaveLength(1);
    expect((await client.invoke("canny_get_post", { id: POST_ID }) as { id: string }).id).toBe(POST_ID);
    expect((await client.invoke("canny_list_comments", { postID: POST_ID }) as { comments: unknown[] }).comments).toHaveLength(1);
    expect((await client.invoke("canny_list_votes", { postID: POST_ID }) as { votes: unknown[] }).votes).toHaveLength(1);
    expect((await client.invoke("canny_list_status_changes", { boardID: BOARD_ID }) as { statusChanges: unknown[] }).statusChanges).toHaveLength(1);
    expect((await client.invoke("canny_list_users", { limit: 10 }) as { users: unknown[] }).users).toHaveLength(1);
    expect((await client.invoke("canny_create_post", {
      authorID: USER_ID,
      boardID: BOARD_ID,
      title: "Dark mode",
      details: "Add dark mode support",
    }) as { id: string }).id).toBe(POST_ID);
    expect((await client.invoke("canny_change_post_status", {
      changerID: ADMIN_ID,
      postID: POST_ID,
      status: "planned",
      commentValue: "Scheduled for Q2",
    }) as { status: string }).status).toBe("planned");
    expect((await client.invoke("canny_create_comment", {
      authorID: USER_ID,
      postID: POST_ID,
      value: "Looking forward to this!",
      internal: false,
    }) as { id: string }).id).toBe("6b1df4b04f037b7ead7a4404");
    expect((await client.invoke("canny_create_vote", {
      postID: POST_ID,
      voterID: USER_ID,
    }) as { id: string }).id).toBe("6b1df4b04f037b7ead7a4405");

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      "POST https://canny.io/api/v1/boards/list",
      "POST https://canny.io/api/v1/boards/list",
      "POST https://canny.io/api/v1/posts/list",
      "POST https://canny.io/api/v1/posts/retrieve",
      "POST https://canny.io/api/v1/comments/list",
      "POST https://canny.io/api/v1/votes/list",
      "POST https://canny.io/api/v1/status_changes/list",
      "POST https://canny.io/api/v1/users/list",
      "POST https://canny.io/api/v1/posts/create",
      "POST https://canny.io/api/v1/posts/change_status",
      "POST https://canny.io/api/v1/comments/create",
      "POST https://canny.io/api/v1/votes/create",
    ]);
  });

  it("rejects missing token, invalid arguments, HTTP errors, and oversized >4 MiB responses", async () => {
    expect(() => cannyClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Canny/);
    const client = cannyClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("canny_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("canny_get_post", { id: "not-a-hex-id" })).rejects.toThrow(/Invalid Canny/);
    await expect(client.invoke("canny_list_boards", { extraKey: true })).rejects.toThrow(/Invalid Canny/);

    const err401 = cannyClient(AUTH_HEADERS, async () => jsonResponse({ error: "invalid api key" }, 401));
    await expect(err401.probe()).rejects.toThrow(/Canny denied access/);

    const err429 = cannyClient(AUTH_HEADERS, async () => jsonResponse({ error: "rate limited" }, 429));
    await expect(err429.invoke("canny_list_boards", {})).rejects.toThrow(/rate limited/);

    const huge = cannyClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 64), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await expect(huge.invoke("canny_list_boards", {})).rejects.toThrow(/exceeded 4 MiB/);
  });
});
