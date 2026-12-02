import { afterEach, describe, expect, it, vi } from "vitest";

import { buildRuntimeApiCandidateUrls, choosePrimaryRuntimeApiUrl } from "../runtime-api.js";

describe("runtime API URLs under a base path", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("appends the base path to an explicit public URL", () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");

    expect(choosePrimaryRuntimeApiUrl({
      authPublicBaseUrl: "https://example.com/_paperclip/",
      allowedHostnames: [],
      bindHost: "0.0.0.0",
      port: 3100,
    })).toBe("https://example.com/_paperclip");
  });

  it("appends the base path to a loopback URL", () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");

    expect(choosePrimaryRuntimeApiUrl({
      allowedHostnames: [],
      bindHost: "127.0.0.1",
      port: 3100,
    })).toBe("http://127.0.0.1:3100/_paperclip");
  });

  it("appends the base path to every fallback candidate", () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");

    const candidates = buildRuntimeApiCandidateUrls({
      authPublicBaseUrl: "https://example.com",
      allowedHostnames: ["paperclip.internal"],
      bindHost: "127.0.0.1",
      port: 3100,
      networkInterfacesMap: {},
    });

    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.endsWith("/_paperclip")).toBe(true);
    }
  });

  it("changes nothing at the site root", () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", undefined);

    expect(choosePrimaryRuntimeApiUrl({
      allowedHostnames: [],
      bindHost: "127.0.0.1",
      port: 3100,
    })).toBe("http://127.0.0.1:3100");
  });
});
