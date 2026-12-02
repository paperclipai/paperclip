import { describe, expect, it } from "vitest";
import {
  AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
  aiGatewayBridgeBaseUrl,
  aiGatewayBridgeClientFrameSchema,
  aiGatewayBridgeHelloFrameSchema,
  aiGatewayBridgeMetadataSchema,
  aiGatewayBridgeRequestFrameSchema,
  aiGatewayBridgeServerFrameSchema,
  isAiGatewayBridgeBaseUrl,
  parseAiGatewayBridgeBaseUrl,
} from "./ai-gateway-bridge.js";
import { aiConnectionMetadataSchema } from "./ai-connections.js";

const BRIDGE_ID = "8a1f6f2e-3c1a-4f5b-9d0e-2b7c4a6f8e10";
const CONNECTION_ID = "0f2f4b8a-9c3d-4e5f-8a1b-6c7d8e9f0a1b";

describe("ai gateway bridge URLs", () => {
  it("builds a bridge base URL under the API base", () => {
    expect(aiGatewayBridgeBaseUrl("https://paperclip.example.com", BRIDGE_ID)).toBe(
      `https://paperclip.example.com/api/ai-gateway-bridge/${BRIDGE_ID}/v1`,
    );
    expect(aiGatewayBridgeBaseUrl("https://example.com/paperclip/", BRIDGE_ID)).toBe(
      `https://example.com/paperclip/api/ai-gateway-bridge/${BRIDGE_ID}/v1`,
    );
  });

  it("parses a bridge base URL with an optional trailing slash", () => {
    const base = `https://paperclip.example.com/api/ai-gateway-bridge/${BRIDGE_ID}/v1`;
    expect(parseAiGatewayBridgeBaseUrl(base)).toEqual({ bridgeId: BRIDGE_ID });
    expect(parseAiGatewayBridgeBaseUrl(`${base}/`)).toEqual({ bridgeId: BRIDGE_ID });
    expect(isAiGatewayBridgeBaseUrl(base)).toBe(true);
  });

  it("rejects other endpoint shapes", () => {
    expect(parseAiGatewayBridgeBaseUrl(undefined)).toBeNull();
    expect(parseAiGatewayBridgeBaseUrl("https://gateway.example.com/v1")).toBeNull();
    expect(
      parseAiGatewayBridgeBaseUrl(
        `https://paperclip.example.com/api/ai-gateway-bridge/${BRIDGE_ID}/v2`,
      ),
    ).toBeNull();
    expect(
      parseAiGatewayBridgeBaseUrl(
        "https://paperclip.example.com/api/ai-gateway-bridge/not-a-uuid/v1",
      ),
    ).toBeNull();
    expect(isAiGatewayBridgeBaseUrl("not a url")).toBe(false);
  });
});

describe("ai gateway bridge metadata", () => {
  it("accepts a bridge marker inside AI connection metadata", () => {
    const parsed = aiConnectionMetadataSchema.parse({
      provider: "anthropic",
      method: "api_key",
      routing: {
        kind: "gateway",
        protocol: "messages",
        baseUrl: aiGatewayBridgeBaseUrl("https://paperclip.example.com", BRIDGE_ID),
        auth: "bearer",
        models: [{ id: "claude-local" }],
      },
      gatewayBridge: {
        id: BRIDGE_ID,
        keyHash: "a".repeat(64),
        version: 1,
      },
    });
    expect(parsed.gatewayBridge?.id).toBe(BRIDGE_ID);
    expect(parsed.gatewayBridge?.version).toBe(AI_GATEWAY_BRIDGE_PROTOCOL_VERSION);
  });

  it("rejects unknown fields and malformed hashes", () => {
    expect(
      aiGatewayBridgeMetadataSchema.safeParse({
        id: BRIDGE_ID,
        keyHash: "not-a-hash",
        version: 1,
      }).success,
    ).toBe(false);
    expect(
      aiGatewayBridgeMetadataSchema.safeParse({
        id: BRIDGE_ID,
        keyHash: "a".repeat(64),
        version: 1,
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe("ai gateway bridge frames", () => {
  it("round-trips client hello and response frames", () => {
    const hello = aiGatewayBridgeHelloFrameSchema.parse({
      type: "hello",
      protocolVersion: 1,
      bridgeId: BRIDGE_ID,
      connectionId: CONNECTION_ID,
      protocol: "messages",
      agent: "claude",
      models: ["claude-local"],
    });
    expect(aiGatewayBridgeClientFrameSchema.parse(hello)).toEqual(hello);

    const chunk = aiGatewayBridgeClientFrameSchema.parse({
      type: "response-chunk",
      requestId: "request-1",
      data: Buffer.from("event: message_stop\n\n").toString("base64"),
    });
    expect(chunk.type).toBe("response-chunk");
  });

  it("parses server request frames with an optional body", () => {
    const frame = aiGatewayBridgeServerFrameSchema.parse({
      type: "request",
      requestId: "request-1",
      method: "POST",
      path: "/v1/messages",
      headers: { "content-type": "application/json" },
      body: Buffer.from("{}").toString("base64"),
    });
    expect(aiGatewayBridgeRequestFrameSchema.parse(frame).path).toBe("/v1/messages");

    expect(
      aiGatewayBridgeServerFrameSchema.safeParse({
        type: "request",
        requestId: "request-1",
        method: "PATCH",
        path: "/v1/messages",
        headers: {},
      }).success,
    ).toBe(false);
  });
});
