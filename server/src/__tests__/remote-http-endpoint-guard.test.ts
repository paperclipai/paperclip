import { describe, expect, it } from "vitest";
import {
  assertPublicRemoteHttpEndpoint,
  isAlwaysDeniedLinkLocalIp,
  isPrivateOrReservedIp,
  normalizeIpAddress,
} from "../services/remote-http-endpoint-guard.js";
import { readRemoteConnectionFailure } from "../services/remote-connection-failure.js";

function guardError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

describe("remote HTTP endpoint guard", () => {
  it.each(["ENOTFOUND", "ENODATA", "EAI_AGAIN"])("retains proven DNS failure %s across the public wrapper", async (code) => {
    const failure = await assertPublicRemoteHttpEndpoint(new URL("https://missing.example.test/mcp"), {
      lookup: async () => { throw Object.assign(new Error("lookup failed"), { code }); },
    }, guardError).catch((error) => error);
    expect(failure).toMatchObject({ code: "remote_http_dns_failed" });
    expect(readRemoteConnectionFailure(failure)).toBe("dns_failure");
  });

  it("marks its exact DNS deadline without trusting unknown lookup exceptions", async () => {
    const timedOut = await assertPublicRemoteHttpEndpoint(new URL("https://silent.example.test/mcp"), {
      lookup: async () => new Promise(() => {}), dnsTimeoutMs: 1,
    }, guardError).catch((error) => error);
    expect(timedOut).toMatchObject({ code: "remote_http_dns_failed" });
    expect(readRemoteConnectionFailure(timedOut)).toBe("connection_timeout");
    const unknown = await assertPublicRemoteHttpEndpoint(new URL("https://broken.example.test/mcp"), {
      lookup: async () => { throw new TypeError("internal lookup bug: ENOTFOUND"); },
    }, guardError).catch((error) => error);
    expect(unknown).toMatchObject({ code: "remote_http_dns_failed" });
    expect(readRemoteConnectionFailure(unknown)).toBeNull();
  });

  it("blocks hostnames that resolve to private network addresses", async () => {
    await expect(assertPublicRemoteHttpEndpoint(
      new URL("https://metadata.example/mcp"),
      { lookup: async () => [{ address: "10.0.0.12", family: 4 }] },
      guardError,
    )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
  });

  it("allows hostnames when every resolved address is public", async () => {
    await expect(assertPublicRemoteHttpEndpoint(
      new URL("https://public.example/mcp"),
      { lookup: async () => [{ address: "93.184.216.34", family: 4 }] },
      guardError,
    )).resolves.toBeUndefined();
  });

  it.each([
    "169.254.0.1",
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "fe80::1",
    "febf::1",
  ])("always rejects link-local literal %s when private networking is allowed", async (address) => {
    const url = address.includes(":") ? `http://[${address}]/mcp` : `http://${address}/mcp`;
    await expect(assertPublicRemoteHttpEndpoint(
      new URL(url),
      { allowPrivateNetwork: true },
      guardError,
    )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
  });

  it.each(["169.254.42.1", "fe80::1234"])(
    "always rejects link-local DNS answer %s when private networking is allowed",
    async (address) => {
      await expect(assertPublicRemoteHttpEndpoint(
        new URL("https://operator-endpoint.example/mcp"),
        { allowPrivateNetwork: true, lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] },
        guardError,
      )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
    },
  );

  it.each(["127.0.0.1", "10.1.2.3", "fd00::1", "64:ff9b:1::10.0.0.1"])(
    "allows intended private address %s when private networking is allowed",
    async (address) => {
      const url = address.includes(":") ? `http://[${address}]/mcp` : `http://${address}/mcp`;
      await expect(assertPublicRemoteHttpEndpoint(
        new URL(url),
        { allowPrivateNetwork: true },
        guardError,
      )).resolves.toBeUndefined();
    },
  );

  it.each([
    "http://[2001::1]/mcp",
    "http://[2001:20::1]/mcp",
    "http://[2001:2f::1]/mcp",
    "http://[64:ff9b:1::1]/mcp",
    "http://[::127.0.0.1]/mcp",
    "http://[::169.254.169.254]/latest/meta-data/",
    "http://[::ffff:0:127.0.0.1]/mcp",
    "http://[::ffff:0:169.254.169.254]/latest/meta-data/",
    "http://[fec0::1]/mcp",
    "http://[2001:0db8::1]/mcp",
    "http://[2001:0020::1]/mcp",
  ])("rejects reserved IPv6 endpoint %s", async (url) => {
    await expect(assertPublicRemoteHttpEndpoint(
      new URL(url),
      {},
      guardError,
    )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
  });

  it.each([
    "::169.254.169.254",
    "::ffff:0:169.254.169.254",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::169.254.169.254",
    "64:ff9b:1:abcd::a9fe:a9fe",
    "64:ff9b:1:a9fe:a9:fe00::",
    "64:ff9b:1:12a9:fe:a9fe::",
    "64:ff9b:1:1234:a9:fea9:fe00:0",
    "2002:a9fe:a9fe::1",
    "0:0:0:0:0:ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
  ])("always rejects embedded or uncompressed link-local IPv6 %s when private networking is allowed", async (address) => {
    await expect(assertPublicRemoteHttpEndpoint(
      new URL("https://operator-endpoint.example/mcp"),
      { allowPrivateNetwork: true, lookup: async () => [{ address, family: 6 }] },
      guardError,
    )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
  });

  it.each([
    "0:0:0:0:0:0:0:1",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "2001:0db8::1",
  ])("rejects uncompressed or leading-zero private IPv6 DNS answer %s", async (address) => {
    await expect(assertPublicRemoteHttpEndpoint(
      new URL("https://evil.example/mcp"),
      { lookup: async () => [{ address, family: 6 }] },
      guardError,
    )).rejects.toMatchObject({ code: "remote_http_private_endpoint" });
  });

  it("distinguishes short hex first-hextet public IPv6 prefixes from link-local, unique-local, and multicast ranges", () => {
    expect(isAlwaysDeniedLinkLocalIp("fe8::1")).toBe(false);
    expect(isPrivateOrReservedIp("fe8::1")).toBe(false);
    expect(isPrivateOrReservedIp("fc::1")).toBe(false);
    expect(isPrivateOrReservedIp("ff::1")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    expect(normalizeIpAddress("0:0:0:0:0:ffff:169.254.169.254")).toBe("169.254.169.254");
    expect(normalizeIpAddress("0:0:0:0:0:ffff:a9fe:a9fe")).toBe("169.254.169.254");
    expect(normalizeIpAddress("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(normalizeIpAddress("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8::1");
  });
});
