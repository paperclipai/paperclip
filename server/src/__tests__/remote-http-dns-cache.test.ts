import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { dnsLookupMock } = vi.hoisted(() => ({
  dnsLookupMock: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({
  lookup: dnsLookupMock,
}));

type ResolveFn = typeof import("../services/remote-http-endpoint-guard.js").resolveApprovedRemoteHttpAddresses;
let resolveApprovedRemoteHttpAddresses: ResolveFn;

function guardError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

describe("default DNS cache in resolveApprovedRemoteHttpAddresses (#28053)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    dnsLookupMock.mockReset();
    vi.resetModules();
    ({ resolveApprovedRemoteHttpAddresses } = await import("../services/remote-http-endpoint-guard.js"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses a cached default lookup within 60 seconds and refreshes after expiry", async () => {
    dnsLookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.35", family: 4 }]);

    const url = new URL("https://ttl-test.example.test/mcp");
    const first = await resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError);
    vi.advanceTimersByTime(59_999);
    const second = await resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError);

    expect(first).toEqual(["93.184.216.34"]);
    expect(second).toEqual(["93.184.216.34"]);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    const third = await resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError);
    expect(third).toEqual(["93.184.216.35"]);
    expect(dnsLookupMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache default lookups unless useDnsCache is enabled", async () => {
    dnsLookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.35", family: 4 }]);

    const url = new URL("https://uncached-default.example.test/mcp");
    expect(await resolveApprovedRemoteHttpAddresses(url, {}, guardError)).toEqual([
      "93.184.216.34",
    ]);
    expect(await resolveApprovedRemoteHttpAddresses(url, {}, guardError)).toEqual([
      "93.184.216.35",
    ]);
    expect(dnsLookupMock).toHaveBeenCalledTimes(2);
  });

  it("re-runs private-range and link-local checks on every cached hit", async () => {
    dnsLookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.12", family: 4 },
    ]);

    const url = new URL("https://private-cache.example.test/mcp");
    const allowed = await resolveApprovedRemoteHttpAddresses(
      url,
      { allowPrivateNetwork: true, useDnsCache: true },
      guardError,
    );
    expect(allowed).toEqual(["93.184.216.34", "10.0.0.12"]);

    await expect(
      resolveApprovedRemoteHttpAddresses(url, { allowPrivateNetwork: false, useDnsCache: true }, guardError),
    ).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
    await expect(
      resolveApprovedRemoteHttpAddresses(url, { allowPrivateNetwork: false, useDnsCache: true }, guardError),
    ).rejects.toMatchObject({ code: "remote_http_private_endpoint" });

    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache lookup failures, timeouts, or empty answers", async () => {
    dnsLookupMock
      .mockRejectedValueOnce(Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);

    const url = new URL("https://no-negative-cache.example.test/mcp");
    await expect(resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError)).rejects.toMatchObject({
      code: "remote_http_dns_failed",
    });

    const timeoutPromise = resolveApprovedRemoteHttpAddresses(
      url,
      { dnsTimeoutMs: 50, useDnsCache: true },
      guardError,
    );
    const timeoutAssertion = expect(timeoutPromise).rejects.toMatchObject({
      code: "remote_http_dns_failed",
    });
    await vi.advanceTimersByTimeAsync(50);
    await timeoutAssertion;

    await expect(resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError)).rejects.toMatchObject({
      code: "remote_http_dns_failed",
    });

    await expect(resolveApprovedRemoteHttpAddresses(url, { useDnsCache: true }, guardError)).resolves.toEqual([
      "93.184.216.34",
    ]);
    expect(dnsLookupMock).toHaveBeenCalledTimes(4);
  });

  it("clears the cache once it reaches 256 hosts", async () => {
    dnsLookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

    for (let i = 0; i < 256; i += 1) {
      await resolveApprovedRemoteHttpAddresses(
        new URL(`https://cap-${i}.example.test/mcp`),
        { useDnsCache: true },
        guardError,
      );
    }
    expect(dnsLookupMock).toHaveBeenCalledTimes(256);

    // Within capacity: hit without another lookup.
    await resolveApprovedRemoteHttpAddresses(
      new URL("https://cap-0.example.test/mcp"),
      { useDnsCache: true },
      guardError,
    );
    expect(dnsLookupMock).toHaveBeenCalledTimes(256);

    // 257th distinct host clears the full map before storing the new entry.
    await resolveApprovedRemoteHttpAddresses(
      new URL("https://cap-256.example.test/mcp"),
      { useDnsCache: true },
      guardError,
    );
    expect(dnsLookupMock).toHaveBeenCalledTimes(257);

    await resolveApprovedRemoteHttpAddresses(
      new URL("https://cap-0.example.test/mcp"),
      { useDnsCache: true },
      guardError,
    );
    expect(dnsLookupMock).toHaveBeenCalledTimes(258);
  });

  it("bypasses the cache when caller passes a custom lookup", async () => {
    const customLookup = vi
      .fn()
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.35", family: 4 }]);

    const url = new URL("https://custom-lookup.example.test/mcp");
    expect(
      await resolveApprovedRemoteHttpAddresses(url, { lookup: customLookup, useDnsCache: true }, guardError),
    ).toEqual(["93.184.216.34"]);
    expect(
      await resolveApprovedRemoteHttpAddresses(url, { lookup: customLookup, useDnsCache: true }, guardError),
    ).toEqual(["93.184.216.35"]);

    expect(customLookup).toHaveBeenCalledTimes(2);
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });
});
