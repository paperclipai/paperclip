import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { isUpstreamCredentialRejection } from "../rest-transport.js";
import {
  MONDAY_API_URL,
  MONDAY_API_VERSION,
  MONDAY_METHOD,
  MONDAY_TOOLS,
  isCurrentMondayCatalogEntry,
  isMondayConnection,
  mondayClient,
  mondayRisk,
  type MondayRequest,
} from "./index.js";

const SECRET_TOKEN = "eyJhbGciOiJIUzI1NiJ9.monday-test-secret-token";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("monday connector catalog", () => {
  it("matches only pinned rest-api-key monday connections", () => {
    expect(
      isMondayConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "monday",
          connectionMethodKey: MONDAY_METHOD,
          url: MONDAY_API_URL,
        },
      }),
    ).toBe(true);
    expect(
      isMondayConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "monday",
          connectionMethodKey: MONDAY_METHOD,
          url: `${MONDAY_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isMondayConnection({
        transport: "mcp_remote",
        config: {
          sourceTemplateKey: "monday",
          connectionMethodKey: "mcp-oauth",
          url: "https://mcp.monday.com/mcp",
        },
      }),
    ).toBe(false);
    expect(
      isMondayConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "monday",
          connectionMethodKey: MONDAY_METHOD,
          url: "https://evil.example.com/v2",
        },
      }),
    ).toBe(false);
  });

  it("classifies read, write, and destructive tools accurately and verifies catalog hashes", () => {
    expect(MONDAY_TOOLS).toHaveLength(11);
    expect(mondayRisk("monday_get_current_user")).toBe("read");
    expect(mondayRisk("monday_list_boards")).toBe("read");
    expect(mondayRisk("monday_get_board")).toBe("read");
    expect(mondayRisk("monday_list_board_items")).toBe("read");
    expect(mondayRisk("monday_search_items_by_column")).toBe("read");
    expect(mondayRisk("monday_get_item")).toBe("read");
    expect(mondayRisk("monday_list_item_updates")).toBe("read");
    expect(mondayRisk("monday_create_item")).toBe("write");
    expect(mondayRisk("monday_update_item_columns")).toBe("write");
    expect(mondayRisk("monday_create_update")).toBe("write");
    expect(mondayRisk("monday_archive_item")).toBe("destructive");
    expect(mondayRisk("monday_unknown_tool")).toBe("destructive");

    for (const tool of MONDAY_TOOLS) {
      const risk = mondayRisk(tool.name);
      expect(
        isCurrentMondayCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentMondayCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });
});

describe("mondayClient", () => {
  it("probes with raw Authorization header and pinned API-Version even when Bearer is passed", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; version: string | null; body: unknown }> = [];
    const request: MondayRequest = async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("Authorization"),
        version: headers.get("API-Version"),
        body: JSON.parse(String(init.body ?? "{}")),
      });
      return jsonResponse({
        data: {
          me: {
            id: "1001",
            name: "Pete Moore",
            email: "pete@example.com",
            title: "Founder",
            account: { id: "500", name: "Munificent", slug: "munificent" },
          },
        },
      });
    };

    const client = mondayClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, request);
    const result = await client.probe();
    expect(result.ok).toBe(true);
    expect(result.user).toMatchObject({ id: "1001", name: "Pete Moore" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(MONDAY_API_URL);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.auth).toBe(SECRET_TOKEN);
    expect(calls[0]?.version).toBe(MONDAY_API_VERSION);
  });

  it("executes board, item, search, and update read tools", async () => {
    const seenVariables: Array<Record<string, unknown>> = [];
    const request: MondayRequest = async (_url, init) => {
      const payload = JSON.parse(String(init.body ?? "{}")) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      seenVariables.push(payload.variables ?? {});
      if (payload.query.includes("ListBoards")) {
        return jsonResponse({
          data: {
            boards: [{ id: "12345", name: "CRM Deals", state: "active", board_kind: "public", items_count: 12 }],
          },
        });
      }
      if (payload.query.includes("GetBoard")) {
        return jsonResponse({
          data: {
            boards: [
              {
                id: "12345",
                name: "CRM Deals",
                groups: [{ id: "topics", title: "Active Deals" }],
                columns: [{ id: "status", title: "Stage", type: "status" }],
              },
            ],
          },
        });
      }
      if (payload.query.includes("ListBoardItems")) {
        return jsonResponse({
          data: {
            boards: [
              {
                id: "12345",
                name: "CRM Deals",
                items_page: {
                  cursor: "cursor-page-2",
                  items: [{ id: "9001", name: "Acme Corp Deal", group: { id: "topics", title: "Active Deals" }, column_values: [] }],
                },
              },
            ],
          },
        });
      }
      if (payload.query.includes("NextItemsPage")) {
        return jsonResponse({
          data: {
            next_items_page: {
              cursor: null,
              items: [{ id: "9002", name: "Beta Inc Deal", group: { id: "topics", title: "Active Deals" }, column_values: [] }],
            },
          },
        });
      }
      if (payload.query.includes("SearchItemsByColumn")) {
        return jsonResponse({
          data: {
            items_page_by_column_values: {
              cursor: null,
              items: [{ id: "9001", name: "Acme Corp Deal", column_values: [{ id: "status", text: "Qualified" }] }],
            },
          },
        });
      }
      if (payload.query.includes("GetItem")) {
        return jsonResponse({
          data: {
            items: [{ id: "9001", name: "Acme Corp Deal", board: { id: "12345", name: "CRM Deals" }, updates: [] }],
          },
        });
      }
      if (payload.query.includes("ListItemUpdates")) {
        return jsonResponse({
          data: {
            items: [{ id: "9001", name: "Acme Corp Deal", updates: [{ id: "7001", text_body: "Sent proposal", replies: [] }] }],
          },
        });
      }
      return jsonResponse({ data: { me: { id: "1001" } } });
    };

    const client = mondayClient({ Authorization: SECRET_TOKEN }, request);

    const boards = await client.invoke("monday_list_boards", { limit: 10, state: "active", workspaceIds: ["42"] });
    expect(boards.boards).toHaveLength(1);

    const board = await client.invoke("monday_get_board", { boardId: "12345" });
    expect((board.board as Record<string, unknown>).id).toBe("12345");

    const page1 = await client.invoke("monday_list_board_items", { boardId: "12345", limit: 1, columnIds: ["status"] });
    expect(page1.cursor).toBe("cursor-page-2");
    expect(page1.items).toHaveLength(1);

    const page2 = await client.invoke("monday_list_board_items", { cursor: "cursor-page-2", limit: 1 });
    expect(page2.cursor).toBeNull();
    expect(page2.items).toHaveLength(1);

    const search = await client.invoke("monday_search_items_by_column", {
      boardId: "12345",
      columns: [{ columnId: "status", columnValues: ["Qualified"] }],
    });
    expect(search.items).toHaveLength(1);
    expect(seenVariables[4]).toMatchObject({
      boardId: "12345",
      columns: [{ column_id: "status", column_values: ["Qualified"] }],
    });

    const item = await client.invoke("monday_get_item", { itemId: "9001", updatesLimit: 5 });
    expect((item.item as Record<string, unknown>).id).toBe("9001");

    const updates = await client.invoke("monday_list_item_updates", { itemId: "9001", limit: 10, page: 1 });
    expect(updates.updates).toHaveLength(1);
  });

  it("executes create_item, update_item_columns, create_update, and archive_item mutations", async () => {
    const payloads: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const request: MondayRequest = async (_url, init) => {
      const parsed = JSON.parse(String(init.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };
      payloads.push(parsed);
      if (parsed.query.includes("CreateItem")) {
        return jsonResponse({ data: { create_item: { id: "9999", name: "New Deal", state: "active" } } });
      }
      if (parsed.query.includes("UpdateItemColumns")) {
        return jsonResponse({ data: { change_multiple_column_values: { id: "9999", name: "New Deal", state: "active" } } });
      }
      if (parsed.query.includes("CreateUpdate")) {
        return jsonResponse({ data: { create_update: { id: "8888", text_body: "Called founder" } } });
      }
      if (parsed.query.includes("ArchiveItem")) {
        return jsonResponse({ data: { archive_item: { id: "9999", name: "New Deal", state: "archived" } } });
      }
      return jsonResponse({ data: {} });
    };

    const client = mondayClient({ Authorization: SECRET_TOKEN }, request);

    const created = await client.invoke("monday_create_item", {
      boardId: "12345",
      itemName: "New Deal",
      groupId: "topics",
      columnValues: { status: { label: "Lead" } },
      createLabelsIfMissing: true,
    });
    expect((created.item as Record<string, unknown>).id).toBe("9999");
    expect(payloads[0]?.variables.columnValues).toBe(JSON.stringify({ status: { label: "Lead" } }));

    const updated = await client.invoke("monday_update_item_columns", {
      boardId: "12345",
      itemId: "9999",
      columnValues: { status: { label: "Won" } },
    });
    expect((updated.item as Record<string, unknown>).id).toBe("9999");
    expect(payloads[1]?.variables.columnValues).toBe(JSON.stringify({ status: { label: "Won" } }));

    const note = await client.invoke("monday_create_update", {
      itemId: "9999",
      body: "Called founder",
    });
    expect((note.update as Record<string, unknown>).id).toBe("8888");

    const archived = await client.invoke("monday_archive_item", { itemId: "9999" });
    expect((archived.item as Record<string, unknown>).state).toBe("archived");
  });

  it("enforces strict input validation, 404 handling, auth rejection, rate limits, redaction, and 4 MiB cap", async () => {
    expect(() => mondayClient({}, fetch)).toThrow(HttpError);

    const authErrorRequest: MondayRequest = async () =>
      jsonResponse({
        errors: [{ message: `Not authenticated for ${SECRET_TOKEN}`, extensions: { code: "NOT_AUTHENTICATED" } }],
      });
    const authClient = mondayClient({ Authorization: SECRET_TOKEN }, authErrorRequest);
    try {
      await authClient.probe();
      expect.unreachable("expected auth failure");
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(401);
      expect(isUpstreamCredentialRejection(err)).toBe(true);
      expect((err as HttpError).message).not.toContain(SECRET_TOKEN);
    }

    const rateLimitRequest: MondayRequest = async () =>
      jsonResponse({
        error_code: "ComplexityException",
        error_message: `Complexity budget exhausted for ${SECRET_TOKEN}`,
        status_code: 429,
      });
    const rateClient = mondayClient({ Authorization: SECRET_TOKEN }, rateLimitRequest);
    await expect(rateClient.invoke("monday_list_boards", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "monday_rate_limited" },
    });

    const emptyBoardRequest: MondayRequest = async () => jsonResponse({ data: { boards: [] } });
    const emptyClient = mondayClient({ Authorization: SECRET_TOKEN }, emptyBoardRequest);
    await expect(emptyClient.invoke("monday_get_board", { boardId: "12345" })).rejects.toMatchObject({
      status: 404,
      details: { code: "monday_not_found" },
    });

    await expect(emptyClient.invoke("monday_list_board_items", {})).rejects.toMatchObject({
      status: 422,
      details: { code: "monday_invalid_input" },
    });
    await expect(
      emptyClient.invoke("monday_update_item_columns", {
        boardId: "12345",
        itemId: "9999",
        columnValues: {},
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "monday_invalid_input" },
    });
    await expect(emptyClient.invoke("monday_get_item", { itemId: "not-a-number" })).rejects.toMatchObject({
      status: 422,
      details: { code: "monday_invalid_input" },
    });

    const writeErrorRequest: MondayRequest = async () =>
      jsonResponse({
        errors: [{ message: `Write failed with ${SECRET_TOKEN}` }],
      });
    const writeErrClient = mondayClient({ Authorization: SECRET_TOKEN }, writeErrorRequest);
    try {
      await writeErrClient.invoke("monday_create_update", { itemId: "9999", body: "Hello" });
      expect.unreachable("expected write outcome_unknown");
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(502);
      expect((err as HttpError).details).toMatchObject({ code: "monday_outcome_unknown" });
      expect((err as HttpError).message).not.toContain(SECRET_TOKEN);
    }

    const hugeRequest: MondayRequest = async () =>
      new Response(JSON.stringify({ data: { me: { id: "1", padding: "x".repeat(4 * 1024 * 1024 + 1024) } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const hugeClient = mondayClient({ Authorization: SECRET_TOKEN }, hugeRequest);
    await expect(hugeClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "monday_output_limit" },
    });
  });

  it("treats empty or missing-id mutation results as monday_outcome_unknown", async () => {
    const cases: Array<{
      tool: string;
      params: Record<string, unknown>;
      field: string;
      payload: unknown;
    }> = [
      { tool: "monday_create_item", params: { boardId: "12345", itemName: "Deal" }, field: "create_item", payload: {} },
      { tool: "monday_create_item", params: { boardId: "12345", itemName: "Deal" }, field: "create_item", payload: { id: "   ", name: "Deal" } },
      { tool: "monday_update_item_columns", params: { boardId: "12345", itemId: "9999", columnValues: { status: { label: "Won" } } }, field: "change_multiple_column_values", payload: {} },
      { tool: "monday_update_item_columns", params: { boardId: "12345", itemId: "9999", columnValues: { status: { label: "Won" } } }, field: "change_multiple_column_values", payload: { name: "Deal" } },
      { tool: "monday_create_update", params: { itemId: "9999", body: "Note" }, field: "create_update", payload: {} },
      { tool: "monday_create_update", params: { itemId: "9999", body: "Note" }, field: "create_update", payload: { body: "Note" } },
      { tool: "monday_archive_item", params: { itemId: "9999" }, field: "archive_item", payload: {} },
      { tool: "monday_archive_item", params: { itemId: "9999" }, field: "archive_item", payload: { state: "archived" } },
    ];

    for (const testCase of cases) {
      const request: MondayRequest = async () => jsonResponse({ data: { [testCase.field]: testCase.payload } });
      const client = mondayClient({ Authorization: SECRET_TOKEN }, request);
      await expect(client.invoke(testCase.tool, testCase.params)).rejects.toMatchObject({
        status: 502,
        details: { code: "monday_outcome_unknown" },
      });
    }
  });
});
