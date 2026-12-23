import { describe, expect, it } from "vitest";
import { createOAuthClientProtocol } from "./client.js";

const redirectUri = "https://paperclip.example/api/tools/oauth/callback";

function registerClient(
  tokenEndpointAuthMethod: string,
  registration: Record<string, unknown>,
) {
  const { requestOAuthClientRegistration } = createOAuthClientProtocol({
    fetchRemoteHttpUrl: async () =>
      new Response(
        JSON.stringify({
          client_id: "registered-client",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: tokenEndpointAuthMethod,
          ...registration,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    assertOAuthEndpointUrl: (_kind, value) => String(value),
  });
  return requestOAuthClientRegistration({
    endpoints: {
      provider: "example",
      scopes: [],
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      registrationUrl: "https://auth.example.test/register",
      codeChallengeMethodsSupported: ["S256"],
      tokenEndpointAuthMethodsSupported: [tokenEndpointAuthMethod],
    },
    redirectUri,
  });
}

describe("OAuth dynamic client registration", () => {
  it.each([{ expiry: undefined }, { expiry: null }, { expiry: 0 }])(
    "treats an empty secret on a public client as no secret (expiry $expiry)",
    async ({ expiry }) => {
      await expect(
        registerClient("none", {
          client_secret: "",
          client_secret_expires_at: expiry,
        }),
      ).resolves.toEqual({
        clientId: "registered-client",
        clientSecret: null,
        tokenEndpointAuthMethod: "none",
        clientIdIssuedAt: null,
        clientSecretExpiresAt: null,
      });
    },
  );

  it.each([
    {
      method: "none",
      registration: { client_secret: "", client_secret_expires_at: 1_900_000_000 },
      field: "client_secret_expires_at",
      reason: "client_secret_missing",
    },
    {
      method: "client_secret_basic",
      registration: { client_secret: "" },
      field: "client_secret",
      reason: "invalid_string",
    },
    {
      method: "client_secret_post",
      registration: { client_secret: "" },
      field: "client_secret",
      reason: "invalid_string",
    },
  ])(
    "rejects an empty secret for $method with $field $reason",
    async ({ method, registration, field, reason }) => {
      await expect(registerClient(method, registration)).rejects.toMatchObject({
        status: 502,
        details: { code: "oauth_dcr_response_invalid", field, reason },
      });
    },
  );
});
