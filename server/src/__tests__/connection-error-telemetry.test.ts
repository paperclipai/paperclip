import { beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeTelemetryConnectorKey } from "@paperclipai/shared";
import { HttpError } from "../errors.js";

const mockTrackCloudPostHogEvent = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => null),
  emitServerTelemetryPluginEvent: mockTrackCloudPostHogEvent,
}));

import {
  classifyServerConnectionError,
  emitConnectionError,
} from "../services/connector-telemetry.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

describe("connection error telemetry (server)", () => {
  beforeEach(() => {
    mockTrackCloudPostHogEvent.mockReset();
    mockTrackCloudPostHogEvent.mockResolvedValue("accepted");
  });

  describe("sanitizeTelemetryConnectorKey", () => {
    it("redacts private plugin slugs and unknown keys to custom", () => {
      expect(sanitizeTelemetryConnectorKey("tool", "plugin:acme.private-crm")).toBe("custom");
      expect(sanitizeTelemetryConnectorKey("tool", "unknown-private-app")).toBe("custom");
      expect(sanitizeTelemetryConnectorKey("tool", "notion")).toBe("notion");
      expect(sanitizeTelemetryConnectorKey("ai_model", "anthropic")).toBe("anthropic");
      expect(sanitizeTelemetryConnectorKey("ai_model", "plugin:acme.llm")).toBe("custom");
      expect(sanitizeTelemetryConnectorKey("chat", "slack")).toBe("slack");
      expect(sanitizeTelemetryConnectorKey("chat", "private-chat")).toBe("custom");
    });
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
    it("emits normalized connection.error with source=server via telemetry sink", () => {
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

    it("replaces private plugin slugs with custom before emitting", () => {
      emitConnectionError({
        companyId: COMPANY_ID,
        userId: "paperclip-id:user-1",
        connectorKind: "tool",
        connectorKey: "plugin:acme.internal-tool",
        authMethod: "oauth",
        stage: "start",
        flow: "connections",
        errorCode: "oauth_start_failed",
      });

      expect(mockTrackCloudPostHogEvent).toHaveBeenCalledExactlyOnceWith(
        "connection.error",
        expect.objectContaining({
          connector_kind: "tool",
          connector_key: "custom",
          error_code: "oauth_start_failed",
          source: "server",
        }),
        {
          userId: "paperclip-id:user-1",
          companyId: COMPANY_ID,
        },
      );
    });
  });
});
