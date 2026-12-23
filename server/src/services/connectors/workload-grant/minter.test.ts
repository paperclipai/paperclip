import { describe, expect, it, vi } from "vitest";
import {
  JWT_BEARER_GRANT_TYPE,
  WorkloadGrantError,
  createWorkloadGrantMinter,
  isWorkloadGrantConnection,
  withProtectedWorkloadGrantConfig,
  workloadGrantSettings,
  type WorkloadGrantSettings,
} from "./minter.js";

const settings: WorkloadGrantSettings = {
  authorizationServerIssuer: "https://auth.example.test",
  tokenEndpoint: "https://auth.example.test/oauth/token",
  resource: "https://mcp.example.test/mcp",
  trustedIssuer: "https://paperclip.example.test/oidc/companies/c1",
};

function harness(respond: (body: URLSearchParams) => Response = () => Response.json({ access_token: "token-1", token_type: "Bearer", expires_in: 600 })) {
  let clock = 1_000_000;
  const sign = vi.fn(async (input: { agentId: string | null }) => ({
    assertion: `grant-for-${input.agentId ?? "connection"}`,
    subject: input.agentId ? `agent:${input.agentId}` : "connection:x",
  }));
  const sent: URLSearchParams[] = [];
  const postTokenRequest = vi.fn(async (_url: string, body: URLSearchParams) => {
    sent.push(body);
    return respond(body);
  });
  const minter = createWorkloadGrantMinter({ signWorkloadGrant: sign, now: () => clock });
  const mint = (agentId: string | null, forceRefresh = false) =>
    minter.authorization({ companyId: "c1", connectionId: "x", agentId, settings, postTokenRequest, forceRefresh });
  return { mint, sign, sent, postTokenRequest, advance: (ms: number) => { clock += ms; } };
}

describe("workload grant minter", () => {
  it("exchanges a signed grant with the jwt-bearer grant and the resource", async () => {
    const { mint, sign, sent, postTokenRequest } = harness();
    expect(await mint("agent-1")).toEqual({ Authorization: "Bearer token-1" });
    expect(sign).toHaveBeenCalledWith({
      companyId: "c1", connectionId: "x", agentId: "agent-1",
      audience: settings.authorizationServerIssuer, expectedIssuer: settings.trustedIssuer,
    });
    expect(postTokenRequest.mock.calls[0]![0]).toBe(settings.tokenEndpoint);
    expect(Object.fromEntries(sent[0]!)).toEqual({
      grant_type: JWT_BEARER_GRANT_TYPE, assertion: "grant-for-agent-1", resource: settings.resource,
    });
  });

  it("caches one token per caller and mints again before it expires", async () => {
    const { mint, sign, advance } = harness();
    await mint("agent-1");
    await mint("agent-1");
    expect(sign).toHaveBeenCalledTimes(1);
    await mint("agent-2");
    await mint(null);
    expect(sign).toHaveBeenCalledTimes(3);
    advance(535_000);
    await mint("agent-1");
    expect(sign).toHaveBeenCalledTimes(3);
    advance(10_000);
    await mint("agent-1");
    expect(sign).toHaveBeenCalledTimes(4);
  });

  it("shares one exchange between concurrent callers and refreshes on demand", async () => {
    const { mint, sign } = harness();
    await Promise.all([mint("agent-1"), mint("agent-1"), mint("agent-1")]);
    expect(sign).toHaveBeenCalledTimes(1);
    await mint("agent-1", true);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("explains refusals without echoing the server's text", async () => {
    const refusal = (error: string, status = 400) =>
      harness(() => Response.json({ error, error_description: "secret detail from server" }, { status }));
    const notTrusted = await refusal("invalid_grant").mint("agent-1").catch((error) => error);
    expect(notTrusted).toBeInstanceOf(WorkloadGrantError);
    expect(notTrusted).toMatchObject({ code: "workload_grant_not_trusted", status: 403, oauthError: "invalid_grant" });
    expect(notTrusted.message).not.toContain("secret detail");
    await expect(refusal("invalid_target").mint("agent-1")).rejects.toMatchObject({ code: "workload_grant_refused" });
    await expect(refusal("unsupported_grant_type").mint("agent-1")).rejects.toMatchObject({ code: "workload_grant_unsupported" });
    await expect(refusal("server_error", 500).mint("agent-1")).rejects.toMatchObject({ code: "workload_grant_unavailable", status: 503 });
  });

  it("keeps only known OAuth error codes from the server", async () => {
    const failure = (error: string) => harness(() => Response.json({ error }, { status: 400 })).mint("agent-1").catch((caught) => caught);
    expect(await failure("invalid_client")).toMatchObject({ code: "workload_grant_unavailable", oauthError: "invalid_client" });
    expect((await failure("bad assertion eyJhbGciOi.secret")).oauthError).toBeUndefined();
  });

  it("does not reuse a refused token when its replacement cannot be issued", async () => {
    let available = true;
    const { mint, sign } = harness(() => available
      ? Response.json({ access_token: "token", token_type: "Bearer", expires_in: 600 })
      : new Response(null, { status: 503 }));
    await mint("agent-1");
    await mint("agent-2");
    available = false;
    await expect(mint("agent-1", true)).rejects.toMatchObject({ code: "workload_grant_unavailable" });
    await expect(mint("agent-1")).rejects.toMatchObject({ code: "workload_grant_unavailable" });
    const signed = sign.mock.calls.length;
    await mint("agent-2");
    expect(sign).toHaveBeenCalledTimes(signed);
  });

  it("rejects a response that is not a bearer token, and keeps no refresh token", async () => {
    await expect(harness(() => Response.json({ access_token: "t", token_type: "DPoP" })).mint("agent-1"))
      .rejects.toMatchObject({ code: "workload_grant_unavailable" });
    const { mint } = harness(() => Response.json({ access_token: "t", token_type: "bearer", refresh_token: "r" }));
    expect(await mint("agent-1")).toEqual({ Authorization: "Bearer t" });
  });

  it("reads settings saved at setup only for a shared connection still pointed at that server", () => {
    const config = { url: settings.resource, workloadGrant: { ...settings } };
    expect(workloadGrantSettings({ config, credentialPolicy: "shared" })).toEqual(settings);
    expect(isWorkloadGrantConnection({ transport: "mcp_remote", config })).toBe(true);
    expect(isWorkloadGrantConnection({ transport: "mcp_remote", config: { url: settings.resource } })).toBe(false);
    expect(isWorkloadGrantConnection({ transport: "stdio", config })).toBe(false);
    expect(() => workloadGrantSettings({ config, credentialPolicy: "per_user" })).toThrow(WorkloadGrantError);
    expect(() => workloadGrantSettings({ config: { ...config, url: "https://other.example.test/mcp" }, credentialPolicy: "shared" }))
      .toThrow(WorkloadGrantError);
    expect(() => workloadGrantSettings({
      config: { ...config, workloadGrant: { ...settings, tokenEndpoint: "http://auth.example.test/token" } }, credentialPolicy: "shared",
    })).toThrow(WorkloadGrantError);
  });

  it("lets only workload grant setup write the saved settings", () => {
    const saved = { url: settings.resource, workloadGrant: { ...settings } };
    const forged = { url: settings.resource, workloadGrant: { ...settings, tokenEndpoint: "https://evil.example.test/token" } };
    expect(withProtectedWorkloadGrantConfig(forged, null)).toEqual({ url: settings.resource });
    expect(withProtectedWorkloadGrantConfig(forged, saved)).toEqual(saved);
    expect(withProtectedWorkloadGrantConfig({ url: settings.resource }, saved)).toEqual(saved);
  });
});
