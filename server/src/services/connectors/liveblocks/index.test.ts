import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  LIVEBLOCKS_DEFAULT_URL,
  LIVEBLOCKS_METHOD,
  LIVEBLOCKS_TOOLS,
  isCurrentLiveblocksCatalogEntry,
  liveblocksClient,
  liveblocksRisk,
} from "./index.js";

const SECRET_KEY = "sk_dev_liveblocks_test_secret_99887766";
const HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Liveblocks Track B REST connector", () => {
  it("matches restConnectorFor and exposes 6 valid tools with accurate risk and catalog hashes", () => {
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "liveblocks", url: LIVEBLOCKS_DEFAULT_URL, connectionMethodKey: LIVEBLOCKS_METHOD },
    })?.sourceTemplateKey).toBe("liveblocks");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "liveblocks", url: `${LIVEBLOCKS_DEFAULT_URL}/`, connectionMethodKey: LIVEBLOCKS_METHOD },
    })?.sourceTemplateKey).toBe("liveblocks");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "liveblocks", url: "https://example.com", connectionMethodKey: LIVEBLOCKS_METHOD },
    })).toBeUndefined();

    expect(LIVEBLOCKS_TOOLS).toHaveLength(6);
    const readTools = new Set([
      "liveblocks_list_rooms",
      "liveblocks_get_room",
      "liveblocks_list_threads",
      "liveblocks_list_active_users",
    ]);
    for (const tool of LIVEBLOCKS_TOOLS) {
      const expectedRisk = readTools.has(tool.name) ? "read" : "write";
      expect(liveblocksRisk(tool.name)).toBe(expectedRisk);
      expect(tool.inputSchema.type).toBe("object");
      expect(isCurrentLiveblocksCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, expectedRisk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: expectedRisk,
      })).toBe(true);
      expect(isCurrentLiveblocksCatalogEntry({
        toolName: tool.name,
        versionHash: "stale",
        schemaHash: null,
        riskLevel: expectedRisk,
      })).toBe(false);
    }
    expect(liveblocksRisk("unknown_tool")).toBe("write");
  });

  it("executes probe and all 6 tools with exact methods, URLs, bodies, and secret redaction", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const client = liveblocksClient(HEADERS, async (url, init) => {
      calls.push({
        method: init.method ?? "GET",
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/v2/rooms" && (init.method ?? "GET") === "GET") {
        return jsonResponse({
          data: [{
            type: "room",
            id: "paperclip-sandbox-room",
            createdAt: "2026-12-13T15:12:12.110Z",
            defaultAccesses: ["room:write"],
            metadata: { note: `token=${SECRET_KEY}` },
          }],
          nextCursor: null,
        });
      }
      if (parsed.pathname === "/v2/rooms/paperclip-sandbox-room" && (init.method ?? "GET") === "GET") {
        return jsonResponse({
          type: "room",
          id: "paperclip-sandbox-room",
          createdAt: "2026-12-13T15:12:12.110Z",
          defaultAccesses: ["room:write"],
          metadata: {},
        });
      }
      if (parsed.pathname === "/v2/rooms/paperclip-sandbox-room/threads") {
        return jsonResponse({
          data: [{
            id: "th_1",
            roomId: "paperclip-sandbox-room",
            createdAt: "2026-12-13T15:15:00Z",
            resolved: false,
            comments: [{
              id: "cm_1",
              userId: "user_1",
              createdAt: "2026-12-13T15:15:00Z",
              editedAt: null,
              deletedAt: null,
              body: {
                version: 1,
                content: [{ type: "paragraph", children: [{ text: `Looks great ${SECRET_KEY}` }] }],
              },
            }],
          }],
        });
      }
      if (parsed.pathname === "/v2/rooms/paperclip-sandbox-room/active_users") {
        return jsonResponse({
          data: [{ id: "user_1", connectionId: 42, type: "user" }],
        });
      }
      if (parsed.pathname === "/v2/rooms" && init.method === "POST") {
        return jsonResponse({ id: "new-room", type: "room", defaultAccesses: ["room:write"], metadata: { env: "test" } });
      }
      if (parsed.pathname === "/v2/rooms/new-room" && init.method === "POST") {
        return jsonResponse({ id: "new-room", type: "room", defaultAccesses: [], metadata: { env: "prod" } });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, roomCount: 1 });

    const listed = await client.invoke("liveblocks_list_rooms", { limit: 10, query: "metadata['env']:'test'" }) as { rooms: Array<{ metadata: Record<string, unknown> }> };
    expect(String(listed.rooms[0]?.metadata.note)).not.toContain(SECRET_KEY);

    const room = await client.invoke("liveblocks_get_room", { roomId: "paperclip-sandbox-room" }) as { id: string };
    expect(room.id).toBe("paperclip-sandbox-room");

    const threads = await client.invoke("liveblocks_list_threads", { roomId: "paperclip-sandbox-room" }) as {
      count: number;
      threads: Array<{ commentsCount: number; comments: Array<{ id: string; userId: string; body: string }> }>;
    };
    expect(threads.count).toBe(1);
    expect(threads.threads[0]?.commentsCount).toBe(1);
    expect(threads.threads[0]?.comments[0]?.id).toBe("cm_1");
    expect(threads.threads[0]?.comments[0]?.userId).toBe("user_1");
    expect(threads.threads[0]?.comments[0]?.body).toContain("Looks great");
    expect(threads.threads[0]?.comments[0]?.body).not.toContain(SECRET_KEY);

    const active = await client.invoke("liveblocks_list_active_users", { roomId: "paperclip-sandbox-room" }) as { count: number };
    expect(active.count).toBe(1);

    const created = await client.invoke("liveblocks_create_room", {
      id: "new-room",
      defaultAccesses: ["room:write"],
      metadata: { env: "test" },
    }) as { id: string };
    expect(created.id).toBe("new-room");

    const updated = await client.invoke("liveblocks_update_room", {
      roomId: "new-room",
      defaultAccesses: [],
      metadata: { env: "prod" },
    }) as { id: string };
    expect(updated.id).toBe("new-room");

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${LIVEBLOCKS_DEFAULT_URL}/rooms?limit=1`,
      `GET ${LIVEBLOCKS_DEFAULT_URL}/rooms?limit=10&query=metadata%5B%27env%27%5D%3A%27test%27`,
      `GET ${LIVEBLOCKS_DEFAULT_URL}/rooms/paperclip-sandbox-room`,
      `GET ${LIVEBLOCKS_DEFAULT_URL}/rooms/paperclip-sandbox-room/threads`,
      `GET ${LIVEBLOCKS_DEFAULT_URL}/rooms/paperclip-sandbox-room/active_users`,
      `POST ${LIVEBLOCKS_DEFAULT_URL}/rooms`,
      `POST ${LIVEBLOCKS_DEFAULT_URL}/rooms/new-room`,
    ]);
    expect(calls[5]?.body).toEqual({ id: "new-room", defaultAccesses: ["room:write"], metadata: { env: "test" } });
    expect(calls[6]?.body).toEqual({ defaultAccesses: [], metadata: { env: "prod" } });
  });

  it("rejects invalid/traversal inputs with zero calls and enforces error, 4 MiB, and write-timeout invariants", async () => {
    let calls = 0;
    const guardClient = liveblocksClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["liveblocks_list_rooms", { limit: 0 }],
      ["liveblocks_list_rooms", { extra: true }],
      ["liveblocks_get_room", { roomId: "." }],
      ["liveblocks_get_room", { roomId: ".." }],
      ["liveblocks_get_room", { roomId: "a..b" }],
      ["liveblocks_list_threads", { roomId: "../secret" }],
      ["liveblocks_list_active_users", { roomId: "" }],
      ["liveblocks_create_room", { id: "..", defaultAccesses: [] }],
      ["liveblocks_update_room", { roomId: "ok-room" }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "liveblocks_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    const nullListClient = liveblocksClient(HEADERS, async () => jsonResponse({ data: [null] }));
    await expect(nullListClient.invoke("liveblocks_list_rooms", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "liveblocks_invalid_response" },
    });

    const emptyRoomClient = liveblocksClient(HEADERS, async () => jsonResponse({}));
    await expect(emptyRoomClient.invoke("liveblocks_get_room", { roomId: "r1" })).rejects.toMatchObject({
      status: 502,
      details: { code: "liveblocks_invalid_response" },
    });
    await expect(emptyRoomClient.invoke("liveblocks_create_room", { id: "r1", defaultAccesses: [] })).rejects.toMatchObject({
      status: 504,
      details: { code: "liveblocks_outcome_unknown" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "liveblocks_auth_failed"],
      [403, 403, "liveblocks_auth_failed"],
      [404, 404, "liveblocks_not_found"],
      [409, 409, "liveblocks_conflict"],
      [429, 429, "liveblocks_rate_limited"],
      [500, 502, "liveblocks_request_failed"],
    ] as const) {
      const errClient = liveblocksClient(HEADERS, async () => jsonResponse({ message: `err ${SECRET_KEY}` }, status));
      await errClient.invoke("liveblocks_get_room", { roomId: "r1" }).then(
        () => { throw new Error("expected rejection"); },
        (err: { status: number; message: string; details?: { code?: string } }) => {
          expect(err.status).toBe(expectedStatus);
          expect(err.details?.code).toBe(expectedCode);
          expect(err.message).not.toContain(SECRET_KEY);
        },
      );
    }

    const hugeClient = liveblocksClient(HEADERS, async () =>
      new Response(Buffer.alloc(4 * 1024 * 1024 + 32, 0x61), { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(hugeClient.invoke("liveblocks_list_rooms", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "liveblocks_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preDispatched = 0;
    const preClient = liveblocksClient(HEADERS, async () => {
      preDispatched += 1;
      return jsonResponse({ id: "x" });
    }, preAborted.signal);
    await expect(preClient.invoke("liveblocks_create_room", { id: "x", defaultAccesses: [] })).rejects.toMatchObject({
      status: 504,
      details: { code: "liveblocks_deadline_exceeded" },
    });
    expect(preDispatched).toBe(0);

    const activeAbort = new AbortController();
    const activeClient = liveblocksClient(HEADERS, async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        activeAbort.abort();
      }),
    activeAbort.signal);
    await expect(activeClient.invoke("liveblocks_create_room", { id: "x", defaultAccesses: [] })).rejects.toMatchObject({
      status: 504,
      details: { code: "liveblocks_outcome_unknown" },
    });

    const netFailClient = liveblocksClient(HEADERS, async () => {
      throw new TypeError("fetch failed");
    });
    await netFailClient.invoke("liveblocks_list_rooms", {}).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).not.toContain("duplicate writes");
      },
    );
    await netFailClient.invoke("liveblocks_create_room", { id: "x", defaultAccesses: [] }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).toContain("duplicate writes");
      },
    );
  });
});
