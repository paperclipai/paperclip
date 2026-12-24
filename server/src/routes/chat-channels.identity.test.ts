import express, { type Request } from "express";
import type { Db } from "@paperclipai/db";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError, unprocessable } from "../errors.js";
import { errorHandler } from "../middleware/index.js";
import type { ChatChannelService } from "../services/chat-channels.js";
import { chatChannelRoutes } from "./chat-channels.js";

const settings = vi.hoisted(() => ({ getExperimental: vi.fn() }));
vi.mock("../services/instance-settings.js", () => ({ instanceSettingsService: () => settings }));
vi.mock("./connection-management-authz.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connection-management-authz.js")>();
  return {
    ...actual,
    connectionManagementGuard: () => () => (_req: Request, _res: unknown, next: () => void) => next(),
  };
});
beforeEach(() => settings.getExperimental.mockResolvedValue({ enableChatConnectors: true }));

const token = "synthetic-identity-preview-token-for-route-test";
const preview = {
  companyId: "company-a",
  companyName: "Private company",
  companyPrefix: "PVT",
  endpointId: "endpoint-a",
  provider: "slack" as const,
  providerAccountLabel: "Private workspace",
  botLabel: "Private bot",
  externalLabel: "Private person",
  externalDetail: "@private-person",
  expiresAt: "2099-01-01T00:00:00.000Z",
};

function fixture(
  actor: Request["actor"] = {
    type: "board",
    source: "session",
    userId: "viewer",
    companyIds: ["company-a"],
  },
) {
  const previewIdentityLink = vi.fn().mockResolvedValue(preview);
  const confirmIdentityLink = vi.fn().mockResolvedValue({ ok: true });
  const requestIdentityAccess = vi.fn().mockResolvedValue({ ok: true });
  const create = vi.fn().mockImplementation(async (companyId: string, body: Record<string, unknown>) => ({
    id: "endpoint-created",
    companyId,
    provider: body.provider,
    assignedAgentId: body.assignedAgentId,
  }));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(
    "/api",
    chatChannelRoutes({} as Db, {
      service: { previewIdentityLink, confirmIdentityLink, requestIdentityAccess, create } as unknown as ChatChannelService,
      heartbeat: { wakeup: vi.fn() },
    }),
  );
  app.use(errorHandler);
  return { app, previewIdentityLink, confirmIdentityLink, requestIdentityAccess, create };
}

describe("chat identity-link preview authority", () => {
  it.each([false, undefined])("blocks experimental chat identity APIs when chat rollout is disabled (%s)", async (enabled) => {
    settings.getExperimental.mockResolvedValue({ enableChatConnectors: enabled });
    const f = fixture();
    await request(f.app).get("/api/chat-identity-links/preview").query({ token }).expect(403);
    await request(f.app).post("/api/chat-identity-links/confirm").send({ token }).expect(403);
    await request(f.app).post("/api/chat-identity-links/request-access").send({ token }).expect(403);
    expect(f.confirmIdentityLink).not.toHaveBeenCalled();
    expect(f.requestIdentityAccess).not.toHaveBeenCalled();
  });

  it.each(["github", "slack"])("admits GitHub identity links without experimental flags while gating Slack (%s)", async (provider) => {
    settings.getExperimental.mockResolvedValue({ enableChatConnectors: false, enableMicrosoftTeamsBot: false });
    const f = fixture();
    f.previewIdentityLink.mockResolvedValue({ ...preview, provider } as typeof preview);
    await request(f.app).get("/api/chat-identity-links/preview").query({ token }).expect(provider === "github" ? 200 : 403);
    await request(f.app).post("/api/chat-identity-links/confirm").send({ token }).expect(provider === "github" ? 200 : 403);
    expect(f.confirmIdentityLink.mock.calls.length).toBe(provider === "github" ? 1 : 0);
  });

  it("gates Microsoft Teams identity links and endpoint creation solely on enableMicrosoftTeamsBot", async () => {
    const adminActor: Request["actor"] = {
      type: "board",
      source: "local_implicit",
      userId: "admin-user",
      companyIds: ["11111111-1111-4111-8111-111111111111"],
      isInstanceAdmin: true,
    };
    const f = fixture(adminActor);
    f.previewIdentityLink.mockResolvedValue({
      ...preview,
      companyId: "11111111-1111-4111-8111-111111111111",
      provider: "microsoft-teams",
    } as unknown as typeof preview);

    // Cloud default posture: enableChatConnectors is true, enableMicrosoftTeamsBot is false.
    settings.getExperimental.mockResolvedValue({
      enableChatConnectors: true,
      enableMicrosoftTeamsBot: false,
    });
    await request(f.app).get("/api/chat-identity-links/preview").query({ token }).expect(403);
    await request(f.app).post("/api/chat-identity-links/confirm").send({ token }).expect(403);
    await request(f.app).post("/api/chat-identity-links/request-access").send({ token }).expect(403);
    const blockedCreate = await request(f.app)
      .post("/api/companies/11111111-1111-4111-8111-111111111111/chat-endpoints")
      .send({
        provider: "microsoft-teams",
        assignedAgentId: "22222222-2222-4222-8222-222222222222",
      })
      .expect(403);
    expect(blockedCreate.body.error).toContain("Microsoft Teams Bot is turned off on this instance");
    expect(f.create).not.toHaveBeenCalled();

    // Teams-only opt-in: enableChatConnectors is false, enableMicrosoftTeamsBot is true.
    settings.getExperimental.mockResolvedValue({
      enableChatConnectors: false,
      enableMicrosoftTeamsBot: true,
    });
    await request(f.app).get("/api/chat-identity-links/preview").query({ token }).expect(200);
    await request(f.app).post("/api/chat-identity-links/confirm").send({ token }).expect(200);
    await request(f.app)
      .post("/api/companies/11111111-1111-4111-8111-111111111111/chat-endpoints")
      .send({
        provider: "microsoft-teams",
        assignedAgentId: "22222222-2222-4222-8222-222222222222",
      })
      .expect(201);
    expect(f.create).toHaveBeenCalledTimes(1);

    // Other experimental chat providers remain blocked while enableChatConnectors is false.
    await request(f.app)
      .post("/api/companies/11111111-1111-4111-8111-111111111111/chat-endpoints")
      .send({
        provider: "discord",
        assignedAgentId: "22222222-2222-4222-8222-222222222222",
      })
      .expect(403);
  });
  it("returns the preview to a Board member of its exact company", async () => {
    const { app, previewIdentityLink } = fixture();
    const response = await request(app)
      .get("/api/chat-identity-links/preview")
      .query({ token });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(preview);
    expect(previewIdentityLink).toHaveBeenCalledExactlyOnceWith(token, "viewer");
  });

  it.each([false, true])(
    "hides foreign previews identically to invalid or expired tokens (instance admin %s)",
    async (isInstanceAdmin) => {
      const { app, previewIdentityLink } = fixture({
        type: "board",
        source: "session",
        userId: "other-user",
        companyIds: ["company-b"],
        isInstanceAdmin,
      });
      const foreign = await request(app)
        .get("/api/chat-identity-links/preview")
        .query({ token });
      previewIdentityLink.mockRejectedValueOnce(
        unprocessable("This identity-link request is invalid or expired"),
      );
      const missing = await request(app)
        .get("/api/chat-identity-links/preview")
        .query({ token: `${token}-missing` });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual({
        error: "Identity-link request not found",
      });
      expect(missing.body).toEqual(foreign.body);
      expect(JSON.stringify(foreign.body)).not.toContain("Private");
    },
  );

  it.each(["none", "agent"] as const)(
    "rejects %s actors before looking up the token",
    async (type) => {
      const { app, previewIdentityLink } = fixture({
        type,
        companyId: "company-a",
      });
      await request(app)
        .get("/api/chat-identity-links/preview")
        .query({ token })
        .expect(403);
      expect(previewIdentityLink).not.toHaveBeenCalled();
    },
  );

  it("keeps malformed tokens and unexpected service failures distinct from not found", async () => {
    const { app, previewIdentityLink } = fixture();
    await request(app)
      .get("/api/chat-identity-links/preview")
      .query({ token: "short" })
      .expect(400);
    expect(previewIdentityLink).not.toHaveBeenCalled();
    previewIdentityLink.mockRejectedValueOnce(
      new HttpError(503, "Temporarily unavailable"),
    );
    await request(app)
      .get("/api/chat-identity-links/preview")
      .query({ token })
      .expect(503);
  });
});
