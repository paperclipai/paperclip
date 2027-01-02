import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBaseUrl } from "../commands/auth-bootstrap-ceo.js";
import { readConfig } from "../config/store.js";

vi.mock("../config/store.js", () => ({
  readConfig: vi.fn(),
  resolveConfigPath: vi.fn(),
}));

function mockServerConfig(server: Record<string, unknown>) {
  vi.mocked(readConfig).mockReturnValue({
    auth: { baseUrlMode: "auto" },
    server: { port: 3100, ...server },
  } as unknown as ReturnType<typeof readConfig>);
}

describe("bootstrap CEO invite base URL", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", undefined);
    vi.stubEnv("PAPERCLIP_AUTH_PUBLIC_BASE_URL", undefined);
    vi.stubEnv("BETTER_AUTH_URL", undefined);
    vi.stubEnv("BETTER_AUTH_BASE_URL", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("brackets an IPv6 custom bind host", () => {
    mockServerConfig({ bind: "custom", customBindHost: "fd7a:115c:a1e0::1" });
    expect(resolveBaseUrl()).toBe("http://[fd7a:115c:a1e0::1]:3100");
  });

  it("brackets the IPv6 loopback host", () => {
    mockServerConfig({ host: "::1" });
    expect(resolveBaseUrl()).toBe("http://[::1]:3100");
  });
});
