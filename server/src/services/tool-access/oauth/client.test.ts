import { describe, expect, it } from "vitest";
import { createOAuthClientProtocol } from "./client.js";
import type { OAuthProviderEndpoints } from "./types.js";

const redirectUri = "https://paperclip.example/api/tools/oauth/callback";

function registrationProtocol(registration: Record<string, unknown>) {
  return createOAuthClientProtocol({
    fetchRemoteHttpUrl: async () =>
      new Response(JSON.stringify(registration), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    assertOAuthEndpointUrl: (_kind, value) => String(value),
  });
}

function endpoints(tokenEndpointAuthMethodsSupported: string[]): OAuthProviderEndpoints {
  return {
    provider: "example",
    scopes: [],
    authorizationUrl: "https://auth.example.test/authorize",
    tokenUrl: "https://auth.example.test/token",
    registrationUrl: "https://auth.example.test/register",
    codeChallengeMethodsSupported: ["S256"],
    tokenEndpointAuthMethodsSupported,
  };
}

describe("OAuth dynamic client registration", () => {
  it("treats an empty secret on a public client as no secret", async () => {
    const protocol = registrationProtocol({
      client_id: "public-client",
      client_secret: "",
      client_secret_expires_at: 0,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    });

    await expect(
      protocol.requestOAuthClientRegistration({
        endpoints: endpoints(["none"]),
        redirectUri,
      }),
    ).resolves.toMatchObject({
      clientId: "public-client",
      clientSecret: null,
      clientSecretExpiresAt: null,
      tokenEndpointAuthMethod: "none",
    });
  });

  it("rejects a positive secret expiry when a public client's secret is empty", async () => {
    const protocol = registrationProtocol({
      client_id: "public-client",
      client_secret: "",
      client_secret_expires_at: 1_900_000_000,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    });

    await expect(
      protocol.requestOAuthClientRegistration({
        endpoints: endpoints(["none"]),
        redirectUri,
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: {
        code: "oauth_dcr_response_invalid",
        field: "client_secret_expires_at",
        reason: "client_secret_missing",
      },
    });
  });

  it("still rejects an empty secret on a confidential client", async () => {
    const protocol = registrationProtocol({
      client_id: "confidential-client",
      client_secret: "",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "client_secret_post",
    });

    await expect(
      protocol.requestOAuthClientRegistration({
        endpoints: endpoints(["client_secret_post"]),
        redirectUri,
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: {
        code: "oauth_dcr_response_invalid",
        field: "client_secret",
        reason: "invalid_string",
      },
    });
  });
});
