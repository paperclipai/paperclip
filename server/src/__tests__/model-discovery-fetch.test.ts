import { describe, expect, it, vi } from "vitest";
import {
  ModelDiscoveryEndpointError,
  createModelDiscoveryFetch,
  modelDiscoveryPrivateEndpointAllowlist,
} from "../adapters/model-discovery-fetch.js";

function okResponse() {
  return new Response(JSON.stringify({ data: [] }), { status: 200 });
}

describe("model discovery fetch", () => {
  it("rejects a private endpoint that is not allowlisted", async () => {
    const unpinnedFetch = vi.fn(async () => okResponse());
    const guarded = createModelDiscoveryFetch({ privateEndpointAllowlist: new Set(), unpinnedFetch });

    await expect(guarded("http://10.0.0.5:8317/v1/models")).rejects.toBeInstanceOf(ModelDiscoveryEndpointError);
    expect(unpinnedFetch).not.toHaveBeenCalled();
  });

  it("reaches an allowlisted private origin without following redirects", async () => {
    const unpinnedFetch = vi.fn(async (_input: string, _init?: RequestInit) => okResponse());
    const guarded = createModelDiscoveryFetch({
      privateEndpointAllowlist: modelDiscoveryPrivateEndpointAllowlist("http://10.0.0.5:8317"),
      unpinnedFetch: unpinnedFetch as unknown as typeof fetch,
    });

    const response = await guarded("http://10.0.0.5:8317/v1/models", { headers: { authorization: "Bearer key" } });

    expect(response.status).toBe(200);
    expect(unpinnedFetch).toHaveBeenCalledTimes(1);
    expect(unpinnedFetch.mock.calls[0]?.[0]).toBe("http://10.0.0.5:8317/v1/models");
    expect(unpinnedFetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("matches the allowlist by exact origin", async () => {
    const unpinnedFetch = vi.fn(async () => okResponse());
    const guarded = createModelDiscoveryFetch({
      privateEndpointAllowlist: modelDiscoveryPrivateEndpointAllowlist("http://10.0.0.5:8317"),
      unpinnedFetch,
    });

    await expect(guarded("http://10.0.0.5:9000/v1/models")).rejects.toBeInstanceOf(ModelDiscoveryEndpointError);
    expect(unpinnedFetch).not.toHaveBeenCalled();
  });

  it("keeps link-local metadata denied even when listed", async () => {
    const unpinnedFetch = vi.fn(async () => okResponse());
    const guarded = createModelDiscoveryFetch({
      privateEndpointAllowlist: modelDiscoveryPrivateEndpointAllowlist("http://169.254.169.254"),
      unpinnedFetch,
    });

    await expect(guarded("http://169.254.169.254/v1/models")).rejects.toBeInstanceOf(ModelDiscoveryEndpointError);
    expect(unpinnedFetch).not.toHaveBeenCalled();
  });

  it("ignores allowlist entries with a path, credentials or a non-HTTP scheme", () => {
    const allowlist = modelDiscoveryPrivateEndpointAllowlist(
      "http://10.0.0.5:8317/v1, http://user:pass@10.0.0.6, ftp://10.0.0.7, https://Gateway.Internal",
    );

    expect([...allowlist]).toEqual(["https://gateway.internal"]);
  });
});
