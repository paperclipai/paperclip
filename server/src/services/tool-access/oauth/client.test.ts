import { describe, expect, it, vi } from "vitest";
import { createOAuthClientProtocol } from "./client.js";

const redirectUri = "https://paperclip.example.test/api/tools/oauth/callback";
const endpoints = {
  provider: "fixture",
  scopes: [],
  authorizationUrl: "https://provider.example.test/authorize",
  registrationUrl: "https://provider.example.test/register",
  tokenUrl: "https://provider.example.test/token",
  tokenEndpointAuthMethodsSupported: ["none", "client_secret_post"],
};

function createProtocol(registration: Record<string, unknown>) {
  const fetchRemoteHttpUrl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === endpoints.registrationUrl) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        token_endpoint_auth_method: "none",
      });
      return Response.json({
        client_id: "registered-client",
        redirect_uris: [redirectUri],
        ...registration,
      }, { status: 201 });
    }
    expect(url).toBe(endpoints.tokenUrl);
    return Response.json({ access_token: "access-token" });
  });
  const protocol = createOAuthClientProtocol({
    fetchRemoteHttpUrl,
    assertOAuthEndpointUrl: (_kind, url) => String(url),
  });
  return { ...protocol, fetchRemoteHttpUrl };
}

describe("OAuth dynamic client registration", () => {
  it("uses the provider's replacement client_secret_post method for exchange and refresh", async () => {
    const protocol = createProtocol({
      token_endpoint_auth_method: "client_secret_post",
      client_secret: "registered-secret",
    });
    const client = await protocol.requestOAuthClientRegistration({ endpoints, redirectUri });
    expect(client.tokenEndpointAuthMethod).toBe("client_secret_post");

    await protocol.exchangeOAuthToken({ ...client, tokenUrl: endpoints.tokenUrl, redirectUri, code: "code" });
    await protocol.exchangeOAuthToken({
      ...client,
      tokenUrl: endpoints.tokenUrl,
      grantType: "refresh_token",
      refreshToken: "refresh",
    });

    const tokenRequests = protocol.fetchRemoteHttpUrl.mock.calls.slice(1);
    expect(tokenRequests.map(([, init]) => (init?.body as URLSearchParams).get("grant_type")))
      .toEqual(["authorization_code", "refresh_token"]);
    for (const [, init] of tokenRequests) {
      const body = init?.body as URLSearchParams;
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(body.get("client_id")).toBe("registered-client");
      expect(body.get("client_secret")).toBe("registered-secret");
    }
  });

  it.each([
    {
      registration: { token_endpoint_auth_method: "client_secret_post" },
      reason: "client_secret_missing",
    },
    {
      registration: { token_endpoint_auth_method: "client_secret_basic", client_secret: "" },
      reason: "client_secret_invalid_string",
    },
    {
      registration: { token_endpoint_auth_method: "private_key_jwt", client_secret: "unused" },
      reason: "unsupported_method",
    },
  ])("rejects replacement authentication metadata with $reason", async ({ registration, reason }) => {
    const protocol = createProtocol(registration);
    await expect(protocol.requestOAuthClientRegistration({ endpoints, redirectUri })).rejects.toMatchObject({
      status: 502,
      details: { code: "oauth_dcr_response_invalid", field: "token_endpoint_auth_method", reason },
    });
  });
});
