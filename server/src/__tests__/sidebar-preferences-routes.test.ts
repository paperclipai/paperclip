import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSidebarPreferenceService = vi.hoisted(() => ({
  getCompanyOrder: vi.fn(),
  upsertCompanyOrder: vi.fn(),
  getProjectOrder: vi.fn(),
  upsertProjectOrder: vi.fn(),
  getPinnedNavigation: vi.fn(),
  upsertPinnedNavigation: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockRecordPresence = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/user-presence.js", () => ({ recordUserPresence: mockRecordPresence }));
  vi.doMock("../services/index.js", () => ({
    sidebarPreferenceService: () => mockSidebarPreferenceService,
    logActivity: mockLogActivity,
  }));
}

async function createApp(actor: Record<string, unknown>) {
  const { errorHandler } = await import("../middleware/index.js");
  const { sidebarPreferenceRoutes } = await import("../routes/sidebar-preferences.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as never;
    next();
  });
  app.use("/api", sidebarPreferenceRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const ORDERED_IDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];

describe("sidebar preference routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../routes/sidebar-preferences.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockSidebarPreferenceService.getCompanyOrder.mockResolvedValue({
      orderedIds: ORDERED_IDS,
      updatedAt: null,
    });
    mockSidebarPreferenceService.upsertCompanyOrder.mockResolvedValue({
      orderedIds: ORDERED_IDS,
      updatedAt: null,
    });
    mockSidebarPreferenceService.getProjectOrder.mockResolvedValue({
      orderedIds: ORDERED_IDS,
      updatedAt: null,
    });
    mockSidebarPreferenceService.upsertProjectOrder.mockResolvedValue({
      orderedIds: ORDERED_IDS,
      updatedAt: null,
    });
    mockSidebarPreferenceService.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    mockSidebarPreferenceService.upsertPinnedNavigation.mockImplementation(
      async (_companyId: string, _userId: string, pins: string[]) => ({ pins, updatedAt: null }),
    );
  });

  it("returns company rail order for board users", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app).get("/api/sidebar-preferences/me");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      orderedIds: ORDERED_IDS,
      updatedAt: null,
    });
    expect(mockSidebarPreferenceService.getCompanyOrder).toHaveBeenCalledWith("user-1");
  });

  it("updates company rail order for board users", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .put("/api/sidebar-preferences/me")
      .send({ orderedIds: ORDERED_IDS });

    expect(res.status).toBe(200);
    expect(mockSidebarPreferenceService.upsertCompanyOrder).toHaveBeenCalledWith("user-1", ORDERED_IDS);
  });

  it("returns project order for companies the board user can access", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app).get("/api/companies/company-1/sidebar-preferences/me");

    expect(res.status).toBe(200);
    expect(mockSidebarPreferenceService.getProjectOrder).toHaveBeenCalledWith("company-1", "user-1");
  });

  it("logs project order updates for company-scoped writes", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      runId: "run-1",
    });

    const res = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me")
      .send({ orderedIds: ORDERED_IDS });

    expect(res.status).toBe(200);
    expect(mockSidebarPreferenceService.upsertProjectOrder).toHaveBeenCalledWith("company-1", "user-1", ORDERED_IDS);
    expect(mockLogActivity).toHaveBeenCalledWith(
      {} as never,
      expect.objectContaining({
        companyId: "company-1",
        action: "sidebar_preferences.project_order_updated",
        details: expect.objectContaining({
          userId: "user-1",
          orderedIds: ORDERED_IDS,
        }),
      }),
    );
  });

  it("rejects company-scoped reads when the board user lacks company access", async () => {
    const app = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-2"],
    });

    const res = await request(app).get("/api/companies/company-1/sidebar-preferences/me");

    expect(res.status).toBe(403);
    expect(mockSidebarPreferenceService.getProjectOrder).not.toHaveBeenCalled();
  });

  it("rejects agent callers", async () => {
    const app = await createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    });

    const res = await request(app).get("/api/sidebar-preferences/me");

    expect(res.status).toBe(403);
    expect(mockSidebarPreferenceService.getCompanyOrder).not.toHaveBeenCalled();
  });

  const BOARD_USER = {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: false,
    companyIds: ["company-1"],
  };
  const PINS = ["/apps", "agent-chat:company-1:agent-1", "task:company-1:task-1"];

  it("returns the caller's saved sidebar pins for a company", async () => {
    const app = await createApp(BOARD_USER);

    const res = await request(app).get("/api/companies/company-1/sidebar-preferences/me/pins");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pins: null, updatedAt: null });
    expect(mockSidebarPreferenceService.getPinnedNavigation).toHaveBeenCalledWith("company-1", "user-1");
  });

  it("saves sidebar pins for the caller and logs the change for live sync", async () => {
    const app = await createApp(BOARD_USER);

    const res = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: PINS });

    expect(res.status).toBe(200);
    expect(res.body.pins).toEqual(PINS);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).toHaveBeenCalledWith("company-1", "user-1", PINS);
    expect(mockLogActivity).toHaveBeenCalledWith(
      {} as never,
      expect.objectContaining({
        companyId: "company-1",
        action: "sidebar_preferences.pinned_navigation_updated",
        details: { userId: "user-1", pinCount: 3 },
      }),
    );
  });

  it("rejects pins that name another company's records", async () => {
    const app = await createApp(BOARD_USER);

    const res = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: ["/apps", "task:company-2:task-1"] });

    expect(res.status).toBe(422);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("rejects pin reads and writes without company access", async () => {
    const app = await createApp({ ...BOARD_USER, companyIds: ["company-2"] });

    const read = await request(app).get("/api/companies/company-1/sidebar-preferences/me/pins");
    const write = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: ["/apps"] });

    expect(read.status).toBe(403);
    expect(write.status).toBe(403);
    expect(mockSidebarPreferenceService.getPinnedNavigation).not.toHaveBeenCalled();
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).not.toHaveBeenCalled();
  });

  it("lets an active viewer save their own pins", async () => {
    const app = await createApp({
      ...BOARD_USER,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "viewer" }],
    });

    const res = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: PINS });

    expect(res.status).toBe(200);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).toHaveBeenCalledWith("company-1", "user-1", PINS);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
  });

  it("rejects pin writes from inactive members and viewer board keys", async () => {
    const inactive = await createApp({
      ...BOARD_USER,
      memberships: [{ companyId: "company-1", status: "suspended", membershipRole: "viewer" }],
    });
    const viewerKey = await createApp({
      ...BOARD_USER,
      source: "board_key",
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "viewer" }],
    });

    const inactiveRes = await request(inactive)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: ["/apps"] });
    const viewerKeyRes = await request(viewerKey)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: ["/apps"] });

    expect(inactiveRes.status).toBe(403);
    expect(viewerKeyRes.status).toBe(403);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).not.toHaveBeenCalled();
  });

  it("rejects malformed pin lists", async () => {
    const app = await createApp(BOARD_USER);

    const res = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: [""] });

    expect(res.status).toBe(400);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).not.toHaveBeenCalled();
  });

  it("rejects saving more than 9 pinned agents while allowing 9 pinned agents plus other pins", async () => {
    const app = await createApp(BOARD_USER);
    const nineAgents = Array.from({ length: 9 }, (_, i) => `agent-chat:company-1:agent-${i}`);
    const tenAgents = Array.from({ length: 10 }, (_, i) => `agent-chat:company-1:agent-${i}`);

    const rejected = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: tenAgents });

    expect(rejected.status).toBe(400);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).not.toHaveBeenCalled();

    const accepted = await request(app)
      .put("/api/companies/company-1/sidebar-preferences/me/pins")
      .send({ pins: [...nineAgents, "/apps", "task:company-1:task-1"] });

    expect(accepted.status).toBe(200);
    expect(mockSidebarPreferenceService.upsertPinnedNavigation).toHaveBeenCalledWith(
      "company-1",
      "user-1",
      [...nineAgents, "/apps", "task:company-1:task-1"],
    );
  });

  it("records presence for a member and for nobody else", async () => {
    const member = { type: "board", source: "session", userId: "user-1", companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "viewer" }] };
    const report = async (actor: Record<string, unknown>) => request(await createApp(actor)).post("/api/companies/company-1/presence").send({});
    expect((await report(member)).status).toBe(204);
    expect(mockRecordPresence).toHaveBeenCalledExactlyOnceWith(expect.anything(), { companyId: "company-1", userId: "user-1" });
    expect((await report({ ...member, companyIds: ["company-2"] })).status).toBe(403);
    expect((await report({ type: "agent", agentId: "agent-1", companyId: "company-1" })).status).toBe(403);
    expect((await report({ ...member, source: "board_key" })).status).toBe(204);
    expect(mockRecordPresence).toHaveBeenCalledOnce();
  });
});
