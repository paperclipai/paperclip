import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";

const mockTrackCloudPostHogEvent = vi.hoisted(() => vi.fn());
const mockIsServerTelemetryActive = vi.hoisted(() => vi.fn(() => true));

vi.mock("../telemetry.js", () => ({
  isServerTelemetryActive: mockIsServerTelemetryActive,
  emitServerTelemetryPluginEvent: mockTrackCloudPostHogEvent,
}));

import {
  onboardingTelemetryRoutes,
  TELEMETRY_DELIVERED_HEADER,
  type OnboardingTelemetryRouteOptions,
} from "../routes/onboarding-telemetry.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";

function createTestApp(
  actor: Express.Request["actor"],
  options?: OnboardingTelemetryRouteOptions,
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", onboardingTelemetryRoutes(options));
  app.use(errorHandler);
  return app;
}

describe("POST /api/onboarding/telemetry", () => {
  beforeEach(() => {
    mockTrackCloudPostHogEvent.mockReset();
    mockTrackCloudPostHogEvent.mockResolvedValue("accepted");
    mockIsServerTelemetryActive.mockReset();
    mockIsServerTelemetryActive.mockReturnValue(true);
  });

  it("forwards validated onboarding events to PostHog with board user and company context", async () => {
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const res = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_step_completed",
        companyId: COMPANY_ID,
        step: "connect_model",
        outcome: "subscription",
        provider: "anthropic",
        adapterType: "claude_local",
      });

    expect(res.status).toBe(204);
    expect(mockTrackCloudPostHogEvent).toHaveBeenCalledExactlyOnceWith(
      "onboarding_step_completed",
      {
        step: "connect_model",
        outcome: "subscription",
        provider: "anthropic",
        adapter_type: "claude_local",
      },
      {
        userId: "paperclip-id:user-1",
        companyId: COMPANY_ID,
      },
      undefined,
    );
  });

  it("accepts pre-company Step 1 events without a companyId", async () => {
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [],
    });

    const res = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_opened",
        step: "name_org",
        source: "manual",
        isMobile: false,
        resumedDraft: false,
        hasExistingCompany: false,
      });

    expect(res.status).toBe(204);
    expect(mockTrackCloudPostHogEvent).toHaveBeenCalledExactlyOnceWith(
      "onboarding_opened",
      {
        step: "name_org",
        source: "manual",
        is_mobile: false,
        resumed_draft: false,
        has_existing_company: false,
      },
      {
        userId: "paperclip-id:user-1",
        companyId: null,
      },
      undefined,
    );
  });

  it("forwards granular connect-model and workspace-loaded events with snake_case properties", async () => {
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-2",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const loaded = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_workspace_loaded",
        companyId: COMPANY_ID,
        hasCompany: true,
        hasAgent: false,
        willAutoOpen: true,
        isMobile: true,
      });
    expect(loaded.status).toBe(204);

    const oauth = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_oauth_progress",
        companyId: COMPANY_ID,
        stage: "auth_link_opened",
        provider: "anthropic",
        adapterType: "claude_local",
        phase: "ready",
      });
    expect(oauth.status).toBe(204);

    expect(mockTrackCloudPostHogEvent.mock.calls).toEqual([
      [
        "onboarding_workspace_loaded",
        {
          has_company: true,
          has_agent: false,
          will_auto_open: true,
          is_mobile: true,
        },
        { userId: "paperclip-id:user-2", companyId: COMPANY_ID },
        undefined,
      ],
      [
        "onboarding_oauth_progress",
        {
          stage: "auth_link_opened",
          provider: "anthropic",
          adapter_type: "claude_local",
          phase: "ready",
        },
        { userId: "paperclip-id:user-2", companyId: COMPANY_ID },
        undefined,
      ],
    ]);
  });

  it("rejects unauthenticated and agent actors", async () => {
    const unauthApp = createTestApp({ type: "none", source: "none" });
    const unauthRes = await request(unauthApp)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    expect(unauthRes.status).toBe(403);

    const agentApp = createTestApp({
      type: "agent",
      agentId: "agent-1",
      companyId: COMPANY_ID,
      source: "agent_key",
    });
    const agentRes = await request(agentApp)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    expect(agentRes.status).toBe(403);
    expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
  });

  it("rejects cross-company telemetry when the user lacks access to companyId", async () => {
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const res = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_opened",
        companyId: OTHER_COMPANY_ID,
        step: "create_agent",
      });

    expect(res.status).toBe(403);
    expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
  });

  it("rejects unknown events, extra properties, and unsafe slug strings", async () => {
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const unknownEvent = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "arbitrary_event" });
    expect(unknownEvent.status).toBe(400);

    const unsafeProvider = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_step_failed",
        step: "connect_model",
        reason: "api_key_save_failed",
        provider: "sk-secret-key with spaces",
      });
    expect(unsafeProvider.status).toBe(400);

    const extraField = await request(app)
      .post("/api/onboarding/telemetry")
      .send({
        event: "onboarding_opened",
        step: "create_agent",
        email: "user@example.com",
      });
    expect(extraField.status).toBe(400);
    expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
  });

  it("signals X-Paperclip-Telemetry-Delivered: 0 when direct delivery is inactive", async () => {
    mockIsServerTelemetryActive.mockReturnValue(false);
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const res = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });

    expect(res.status).toBe(204);
    expect(res.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("0");
    expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
  });

  it("signals X-Paperclip-Telemetry-Delivered: 0 when a plugin is the only server sender and refuses delivery", async () => {
    mockIsServerTelemetryActive.mockReturnValue(true);
    mockTrackCloudPostHogEvent.mockResolvedValue("refused");
    const app = createTestApp({
      type: "board",
      userId: "paperclip-id:user-1",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    });

    const res = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });

    expect(res.status).toBe(204);
    expect(res.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("0");
    expect(mockTrackCloudPostHogEvent).toHaveBeenCalledTimes(1);
  });

  it("rate limits excessive events per actor", async () => {
    let clock = 1_000;
    const app = createTestApp(
      {
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      },
      { maxEventsPerWindow: 2, windowMs: 60_000, now: () => clock },
    );

    const first = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent" });
    const second = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_step_viewed", step: "create_agent" });
    const third = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_step_viewed", step: "connect_model" });

    expect(first.status).toBe(204);
    expect(first.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("1");
    expect(second.status).toBe(204);
    expect(third.status).toBe(429);
    expect(mockTrackCloudPostHogEvent).toHaveBeenCalledTimes(2);

    // After the window advances, the actor can send again.
    clock += 60_001;
    const afterWindow = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_step_viewed", step: "connect_model" });
    expect(afterWindow.status).toBe(204);
    expect(mockTrackCloudPostHogEvent).toHaveBeenCalledTimes(3);
  });

  it("forwards occurredAt within ±5 minutes of server time and ignores skewed timestamps", async () => {
    const serverNow = Date.parse("2026-12-08T12:00:00.000Z");
    const app = createTestApp(
      {
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      },
      { now: () => serverNow },
    );

    const inRange = "2026-12-08T11:59:59.500Z";
    const okRes = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_opened", step: "create_agent", occurredAt: inRange });
    expect(okRes.status).toBe(204);

    const skewed = "2026-12-08T11:00:00.000Z";
    const skewedRes = await request(app)
      .post("/api/onboarding/telemetry")
      .send({ event: "onboarding_step_viewed", step: "create_agent", occurredAt: skewed });
    expect(skewedRes.status).toBe(204);

    expect(mockTrackCloudPostHogEvent.mock.calls).toEqual([
      [
        "onboarding_opened",
        { step: "create_agent" },
        { userId: "paperclip-id:user-1", companyId: null },
        { occurredAt: inRange },
      ],
      [
        "onboarding_step_viewed",
        { step: "create_agent" },
        { userId: "paperclip-id:user-1", companyId: null },
        undefined,
      ],
    ]);
  });
});
