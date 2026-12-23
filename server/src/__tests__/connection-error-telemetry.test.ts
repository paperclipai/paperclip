import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { HttpError } from "../errors.js";

const mockTrackCloudPostHogEvent = vi.hoisted(() => vi.fn());
const mockIsServerTelemetryActive = vi.hoisted(() => vi.fn(() => true));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => null),
  isServerTelemetryActive: mockIsServerTelemetryActive,
  trackCloudPostHogEvent: mockTrackCloudPostHogEvent,
}));

import {
  onboardingTelemetryRoutes,
  TELEMETRY_DELIVERED_HEADER,
  type OnboardingTelemetryRouteOptions,
} from "../routes/onboarding-telemetry.js";
import {
  classifyServerConnectionError,
  emitConnectionError,
} from "../services/connector-telemetry.js";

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

describe("connection error telemetry (server + route)", () => {
  beforeEach(() => {
    mockTrackCloudPostHogEvent.mockReset();
    mockTrackCloudPostHogEvent.mockResolvedValue(true);
    mockIsServerTelemetryActive.mockReset();
    mockIsServerTelemetryActive.mockReturnValue(true);
  });

  describe("classifyServerConnectionError", () => {
    it("extracts typed code, allowlisted providerError, and httpStatus without reflecting prose", () => {
      const err = new HttpError(422, "Sensitive provider prose: sk-ant-secret", {
        code: "oauth_authorization_denied",
        providerError: "access_denied",
      });

      expect(classifyServerConnectionError(err)).toEqual({
        errorCode: "oauth_authorization_denied",
        providerError: "access_denied",
        httpStatus: 422,
      });
    });

    it("collapses unrecognized provider errors and falls back to http status", () => {
      const err = new HttpError(502, "Upstream blew up", {
        providerError: "arbitrary_attacker_string",
      });

      expect(classifyServerConnectionError(err)).toEqual({
        errorCode: "unrecognized",
        providerError: "unrecognized",
        httpStatus: 502,
      });

      const plainHttp = new HttpError(401, "Unauthorized");
      expect(classifyServerConnectionError(plainHttp)).toEqual({
        errorCode: "http_401",
        httpStatus: 401,
      });
    });
  });

  describe("emitConnectionError", () => {
    it("emits normalized connection.error with source=server via PostHog direct path", () => {
      emitConnectionError({
        companyId: COMPANY_ID,
        userId: "paperclip-id:user-1",
        connectorKind: "ai_model",
        connectorKey: "Anthropic",
        adapterType: "claude_local",
        authMethod: "setup_token",
        stage: "callback",
        flow: "api",
        errorCode: "setup_token_failed",
        httpStatus: 500,
      });

      expect(mockTrackCloudPostHogEvent).toHaveBeenCalledExactlyOnceWith(
        "connection.error",
        {
          connector_kind: "ai_model",
          connector_key: "anthropic",
          adapter_type: "claude_local",
          auth_method: "setup_token",
          stage: "callback",
          flow: "api",
          error_code: "setup_token_failed",
          http_status: 500,
          source: "server",
        },
        {
          userId: "paperclip-id:user-1",
          companyId: COMPANY_ID,
        },
      );
    });
  });

  describe("POST /api/telemetry/connection-error", () => {
    it("forwards validated client connection error to PostHog and marks delivered=1", async () => {
      const app = createTestApp({
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      });

      const res = await request(app)
        .post("/api/telemetry/connection-error")
        .send({
          companyId: COMPANY_ID,
          connectorKind: "ai_model",
          connectorKey: "anthropic",
          adapterType: "claude_local",
          authMethod: "setup_token",
          stage: "callback",
          flow: "new_agent",
          errorCode: "authorization_failed",
          httpStatus: 422,
          source: "server", // route enforces source=client
        });

      expect(res.status).toBe(204);
      expect(res.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("1");
      expect(mockTrackCloudPostHogEvent).toHaveBeenCalledExactlyOnceWith(
        "connection.error",
        {
          connector_kind: "ai_model",
          connector_key: "anthropic",
          adapter_type: "claude_local",
          auth_method: "setup_token",
          stage: "callback",
          flow: "new_agent",
          error_code: "authorization_failed",
          http_status: 422,
          source: "client",
        },
        {
          userId: "paperclip-id:user-1",
          companyId: COMPANY_ID,
        },
        undefined,
      );
    });

    it("returns delivered=0 when server telemetry is inactive", async () => {
      mockIsServerTelemetryActive.mockReturnValue(false);
      const app = createTestApp({
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      });

      const res = await request(app)
        .post("/api/telemetry/connection-error")
        .send({
          companyId: COMPANY_ID,
          connectorKind: "tool",
          connectorKey: "notion",
          authMethod: "oauth",
          stage: "start",
          flow: "connections",
          errorCode: "oauth_start_failed",
        });

      expect(res.status).toBe(204);
      expect(res.headers[TELEMETRY_DELIVERED_HEADER.toLowerCase()]).toBe("0");
      expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
    });

    it("rejects non-board callers, cross-company callers, and free-text payloads", async () => {
      const agentApp = createTestApp({
        type: "agent",
        agentId: "agent-1",
        companyId: COMPANY_ID,
        source: "agent_key",
      });
      const agentRes = await request(agentApp)
        .post("/api/telemetry/connection-error")
        .send({
          connectorKind: "tool",
          connectorKey: "slack",
          authMethod: "oauth",
          stage: "callback",
          flow: "connections",
          errorCode: "oauth_callback_failed",
        });
      expect(agentRes.status).toBe(403);

      const boardApp = createTestApp({
        type: "board",
        userId: "paperclip-id:user-1",
        source: "cloud_tenant",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      });
      const crossCompanyRes = await request(boardApp)
        .post("/api/telemetry/connection-error")
        .send({
          companyId: OTHER_COMPANY_ID,
          connectorKind: "tool",
          connectorKey: "slack",
          authMethod: "oauth",
          stage: "callback",
          flow: "connections",
          errorCode: "oauth_callback_failed",
        });
      expect(crossCompanyRes.status).toBe(403);

      const badPayloadRes = await request(boardApp)
        .post("/api/telemetry/connection-error")
        .send({
          companyId: COMPANY_ID,
          connectorKind: "tool",
          connectorKey: "slack",
          authMethod: "oauth",
          stage: "callback",
          flow: "connections",
          errorCode: "Authorization Failed with raw token sk-123",
        });
      expect(badPayloadRes.status).toBe(400);
      expect(mockTrackCloudPostHogEvent).not.toHaveBeenCalled();
    });
  });
});
