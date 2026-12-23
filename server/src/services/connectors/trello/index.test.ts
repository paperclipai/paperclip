import { describe, expect, it } from "vitest";
import {
  TRELLO_API_URL,
  TRELLO_METHOD,
  TRELLO_TOOLS,
  isCurrentTrelloCatalogEntry,
  isTrelloConnection,
  trelloClient,
  trelloRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const VALID_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const VALID_TOKEN = "ATTA_test_secret_token_value";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };
const BOARD_ID = "6b1d7b09c1680f1dd7d63a6f";
const LIST_ID = "6b1d7b09c1680f1dd7d63a70";
const DEST_LIST_ID = "6b1d7b09c1680f1dd7d63a71";
const CARD_ID = "6b1d7bc8630acde367b1755c";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("trello REST connector", () => {
  it("matches only trello rest_api connections on the canonical base URL", () => {
    expect(isTrelloConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "trello", connectionMethodKey: TRELLO_METHOD, url: TRELLO_API_URL },
    })).toBe(true);
    expect(isTrelloConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "trello", connectionMethodKey: TRELLO_METHOD, url: "https://evil.example/1" },
    })).toBe(false);
    expect(isTrelloConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "trello", connectionMethodKey: TRELLO_METHOD, url: TRELLO_API_URL },
    })).toBe(false);
  });

  it("validates current catalog entry hashes", () => {
    const tool = TRELLO_TOOLS[0]!;
    expect(isCurrentTrelloCatalogEntry({
      toolName: tool.name,
      versionHash: descriptorHash(tool, trelloRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: trelloRisk(tool.name),
    })).toBe(true);
    expect(isCurrentTrelloCatalogEntry({
      toolName: tool.name,
      versionHash: "stale",
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: trelloRisk(tool.name),
    })).toBe(false);
  });

  it("rejects missing token or malformed API key", () => {
    expect(() => trelloClient({}, async () => jsonResponse({}), VALID_KEY)).toThrow(/Reconnect Trello/);
    expect(() => trelloClient(AUTH_HEADERS, async () => jsonResponse({}), "not-32-hex")).toThrow(/32-character/);
  });

  it("executes all 10 Trello tools with OAuth header auth, verified request bodies, and token redaction", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: unknown }> = [];
    const client = trelloClient(AUTH_HEADERS, async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const method = init.method ?? "GET";
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, auth: headers.Authorization, body: parsedBody });

      if (url.includes("/members/me/boards")) {
        return jsonResponse([{ id: BOARD_ID, name: "Sandbox", closed: false }]);
      }
      if (url.includes("/members/me?")) {
        return jsonResponse({ id: "6b1d7b09c1680f1dd7d63a6e", username: "dottab", fullName: `Dotta ${VALID_TOKEN}`, url: "https://trello.com/dottab" });
      }
      if (url.includes(`/boards/${BOARD_ID}/lists`)) {
        return jsonResponse([{ id: LIST_ID, name: "To Do", closed: false, idBoard: BOARD_ID }]);
      }
      if (url.includes(`/boards/${BOARD_ID}/cards`) || url.includes(`/lists/${LIST_ID}/cards`)) {
        return jsonResponse([{ id: CARD_ID, name: "Card 1", idBoard: BOARD_ID, idList: LIST_ID }]);
      }
      if (url.includes(`/boards/${BOARD_ID}?`)) {
        return jsonResponse({ id: BOARD_ID, name: "Sandbox", closed: false });
      }
      if (url.includes(`/cards/${CARD_ID}/actions/comments`) && method === "POST") {
        return jsonResponse({ id: "act1", type: "commentCard", date: "2026-01-01T00:00:00Z", data: { text: "Looks good" } });
      }
      if (url.includes(`/cards/${CARD_ID}`) && method === "GET") {
        return jsonResponse({ id: CARD_ID, name: "Card 1", idBoard: BOARD_ID, idList: LIST_ID });
      }
      if (url.includes(`/cards/${CARD_ID}`) && method === "PUT") {
        return jsonResponse({ id: CARD_ID, name: parsedBody?.name ?? "Card 1", idList: parsedBody?.idList ?? LIST_ID, closed: Boolean(parsedBody?.closed) });
      }
      if (url.endsWith("/cards") && method === "POST") {
        return jsonResponse({ id: CARD_ID, name: parsedBody.name, idList: parsedBody.idList, desc: parsedBody.desc });
      }
      return jsonResponse({}, 404);
    }, VALID_KEY);

    const probe = await client.probe() as Record<string, unknown>;
    expect(probe.username).toBe("dottab");
    expect(String(probe.fullName)).not.toContain(VALID_TOKEN);
    expect(calls[0]?.auth).toBe(`OAuth oauth_consumer_key="${VALID_KEY}", oauth_token="${VALID_TOKEN}"`);
    expect(calls[0]?.url).not.toContain(VALID_TOKEN);

    expect((await client.invoke("trello_get_me", {}) as { username: string }).username).toBe("dottab");
    expect((await client.invoke("trello_list_boards", { filter: "open" }) as { boards: unknown[] }).boards).toHaveLength(1);
    expect((await client.invoke("trello_get_board", { boardId: BOARD_ID }) as { lists: unknown[] }).lists).toHaveLength(1);
    expect((await client.invoke("trello_list_lists", { boardId: BOARD_ID }) as { lists: unknown[] }).lists).toHaveLength(1);
    expect((await client.invoke("trello_list_cards", { boardId: BOARD_ID }) as { cards: unknown[] }).cards).toHaveLength(1);
    expect((await client.invoke("trello_list_cards", { listId: LIST_ID }) as { cards: unknown[] }).cards).toHaveLength(1);
    expect((await client.invoke("trello_get_card", { cardId: CARD_ID }) as { id: string }).id).toBe(CARD_ID);

    const created = await client.invoke("trello_create_card", { listId: LIST_ID, name: "Ship PR", desc: "Verify write body" }) as { name: string };
    expect(created.name).toBe("Ship PR");
    const createCall = calls.find(c => c.method === "POST" && c.url.endsWith("/cards"));
    expect(createCall?.body).toEqual({ idList: LIST_ID, name: "Ship PR", desc: "Verify write body" });

    const updated = await client.invoke("trello_update_card", { cardId: CARD_ID, name: "Shipped", closed: true }) as { closed: boolean };
    expect(updated.closed).toBe(true);
    const updateCall = calls.find(c => c.method === "PUT" && c.url.includes(`/cards/${CARD_ID}`) && (c.body as Record<string, unknown>)?.name === "Shipped");
    expect(updateCall?.body).toEqual({ name: "Shipped", closed: true });

    const moved = await client.invoke("trello_move_card", { cardId: CARD_ID, listId: DEST_LIST_ID, pos: "top" }) as { idList: string };
    expect(moved.idList).toBe(DEST_LIST_ID);
    const moveCall = calls.find(c => c.method === "PUT" && (c.body as Record<string, unknown>)?.idList === DEST_LIST_ID);
    expect(moveCall?.body).toEqual({ idList: DEST_LIST_ID, pos: "top" });

    const commented = await client.invoke("trello_add_comment", { cardId: CARD_ID, text: "Looks good" }) as { id: string; text: string };
    expect(commented).toMatchObject({ id: "act1", text: "Looks good" });
    const commentCall = calls.find(c => c.url.includes("/actions/comments"));
    expect(commentCall?.url).toContain("text=Looks+good");
  });

  it("rejects invalid arguments and unknown tools", async () => {
    const client = trelloClient(AUTH_HEADERS, async () => jsonResponse({}), VALID_KEY);
    await expect(client.invoke("trello_nonexistent", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("trello_list_cards", {})).rejects.toThrow(/boardId or listId/);
    await expect(client.invoke("trello_list_cards", { boardId: BOARD_ID, listId: LIST_ID })).rejects.toThrow(/only one/);
    await expect(client.invoke("trello_update_card", { cardId: CARD_ID })).rejects.toThrow(/at least one field/);
  });
});
