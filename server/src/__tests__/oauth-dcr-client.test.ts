import { describe, expect, it } from "vitest";
import { createOAuthClientProtocol } from "../services/tool-access/oauth/client.js";

const redirectUri = "https://paperclip.example.test/api/tools/oauth/callback";

function registerClient(method: string, metadata: Record<string, unknown>) {
  const { requestOAuthClientRegistration } = createOAuthClientProtocol({
    assertOAuthEndpointUrl: (_kind, value) => String(value),
    fetchRemoteHttpUrl: async (_url, init) => {
      expect(JSON.parse(String(init?.body)).token_endpoint_auth_method).toBe(method);
      return new Response(JSON.stringify({
        client_id: "registered-client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: method,
        ...metadata,
      }), { status: 201, headers: { "content-type": "application/json" } });
    },
  });
  return requestOAuthClientRegistration({
    endpoints: {
      provider: "fixture",
      scopes: [],
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      registrationUrl: "https://auth.example.test/register",
      tokenEndpointAuthMethodsSupported: [method],
    },
    redirectUri,
  });
}

describe("OAuth dynamic client registration secrets", () => {
  it.each([undefined, null, 0])(
    "normalizes an empty public client secret with expiry %s",
    async (expiry) => {
      await expect(registerClient("none", {
        client_secret: "",
        client_secret_expires_at: expiry,
      })).resolves.toEqual({
        clientId: "registered-client",
        clientSecret: null,
        tokenEndpointAuthMethod: "none",
        clientIdIssuedAt: null,
        clientSecretExpiresAt: null,
      });
    },
  );

  it("rejects a positive expiry for an empty public client secret", async () => {
    await expect(registerClient("none", {
      client_secret: "",
      client_secret_expires_at: 1_900_000_000,
    })).rejects.toMatchObject({
      details: {
        code: "oauth_dcr_response_invalid",
        field: "client_secret_expires_at",
        reason: "client_secret_missing",
      },
    });
  });

  it.each(["client_secret_basic", "client_secret_post"])(
    "rejects an empty secret for %s",
    async (method) => {
      await expect(registerClient(method, { client_secret: "" })).rejects.toMatchObject({
        details: {
          code: "oauth_dcr_response_invalid",
          field: "client_secret",
          reason: "invalid_string",
        },
      });
    },
  );
});
