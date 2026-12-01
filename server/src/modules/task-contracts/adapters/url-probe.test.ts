import { describe, expect, it } from "vitest";
import { isBlockedAddress, probeUrl } from "./url-probe.js";

describe("isBlockedAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])(
    "blocks private or local address %s",
    (address) => expect(isBlockedAddress(address)).toBe(true),
  );

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("allows public address %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("probeUrl", () => {
  it("refuses to probe a literal private address", async () => {
    const result = await probeUrl("http://127.0.0.1:3200/health");
    expect(result.status).toBeNull();
    expect(result.error).toBeTruthy();
  });

  it("refuses non-http schemes", async () => {
    const result = await probeUrl("file:///etc/passwd");
    expect(result.status).toBeNull();
    expect(result.error).toBeTruthy();
  });
});
