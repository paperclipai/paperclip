import type { IncomingMessage } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { authorizeUpgrade } from "../realtime/live-events-ws.js";
import { boardAuthService } from "../services/board-auth.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../services/board-auth.js", () => ({
  boardAuthService: vi.fn(),
}));

const COMPANY_ID = "company-1";

function createFakeDb() {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "from", "where", "update", "set", "limit"]) {
    chain[method] = () => chain;
  }
  chain.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([]));
  return chain;
}

function bearerRequest(token: string) {
  return {
    url: `/api/companies/${COMPANY_ID}/events/ws`,
    headers: { authorization: `Bearer ${token}` },
  } as unknown as IncomingMessage;
}

function boardKey(overrides: Record<string, unknown> = {}) {
  return {
    id: "key-1",
    userId: "user-1",
    companyId: null,
    lockedProfile: null,
    scopes: null,
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function boardAccess(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "user-1", name: "User One", email: "user@example.com" },
    companyIds: [COMPANY_ID],
    memberships: [{ companyId: COMPANY_ID, membershipRole: "owner", status: "active" }],
    isInstanceAdmin: false,
    ...overrides,
  };
}

describe("authorizeUpgrade with board API keys", () => {
  let boardAuth: { authenticateBoardApiKey: Mock; touchBoardApiKey: Mock };

  function run(token = "pcp_board_token") {
    return authorizeUpgrade(createFakeDb() as never, bearerRequest(token), COMPANY_ID, {
      deploymentMode: "authenticated",
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    boardAuth = {
      authenticateBoardApiKey: vi.fn().mockResolvedValue(null),
      touchBoardApiKey: vi.fn().mockResolvedValue(undefined),
    };
    (boardAuthService as Mock).mockReturnValue(boardAuth);
  });

  it("accepts a board key whose owner is a member of the requested company", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({ key: boardKey(), access: boardAccess() });

    const context = await run();

    expect(context).toMatchObject({
      companyId: COMPANY_ID,
      actorType: "board",
      actorId: "user-1",
      boardApiKeyId: "key-1",
      actor: { type: "board", userId: "user-1", source: "board_key", keyId: "key-1", companyIds: [COMPANY_ID] },
    });
    expect(context?.apiKeyId).toBeUndefined();
    expect(boardAuth.touchBoardApiKey).toHaveBeenCalledWith("key-1");
  });

  it("accepts an instance admin key without a membership in the company", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ userId: "admin-1" }),
      access: boardAccess({ companyIds: [], memberships: [], isInstanceAdmin: true }),
    });

    const context = await run();

    expect(context).toMatchObject({ actorType: "board", actorId: "admin-1" });
    expect(context?.actor).not.toHaveProperty("isInstanceAdmin");
  });

  it("rejects a board key whose owner is not a member and not an instance admin", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey(),
      access: boardAccess({ companyIds: ["company-2"], memberships: [{ companyId: "company-2" }] }),
    });

    expect(await run()).toBeNull();
    expect(boardAuth.touchBoardApiKey).not.toHaveBeenCalled();
  });

  it("rejects a board key restricted to another company", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ companyId: "company-2" }),
      access: boardAccess({ companyIds: [COMPANY_ID, "company-2"] }),
    });

    expect(await run()).toBeNull();
  });

  it("drops instance admin rights for a company-restricted board key", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ companyId: COMPANY_ID, userId: "admin-1" }),
      access: boardAccess({ companyIds: [], memberships: [], isInstanceAdmin: true }),
    });

    expect(await run()).toBeNull();
  });

  it("keeps a company-restricted key scoped to that company", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ companyId: COMPANY_ID }),
      access: boardAccess({
        companyIds: [COMPANY_ID, "company-2"],
        memberships: [{ companyId: COMPANY_ID }, { companyId: "company-2" }],
        isInstanceAdmin: true,
      }),
    });

    const context = await run();

    expect(context).toMatchObject({
      actor: { companyIds: [COMPANY_ID], ignoreInstanceAdmin: true },
    });
    expect(context?.actor).not.toHaveProperty("isInstanceAdmin");
  });

  it("rejects a board key with scopes", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ scopes: { issues: ["read"] } }),
      access: boardAccess(),
    });

    expect(await run()).toBeNull();
  });

  it("rejects a board key with a locked profile", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({
      key: boardKey({ lockedProfile: "reviewer" }),
      access: boardAccess(),
    });

    expect(await run()).toBeNull();
  });

  it("rejects an unknown, revoked or expired token", async () => {
    expect(await run("pcp_board_revoked")).toBeNull();
    expect(boardAuth.touchBoardApiKey).not.toHaveBeenCalled();
  });

  it("still authorizes when the lastUsedAt write fails", async () => {
    boardAuth.authenticateBoardApiKey.mockResolvedValue({ key: boardKey(), access: boardAccess() });
    boardAuth.touchBoardApiKey.mockRejectedValue(new Error("transient write failure"));

    expect(await run()).toMatchObject({ actorType: "board", actorId: "user-1" });
  });
});
