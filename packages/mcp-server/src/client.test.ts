import { afterEach, describe, expect, it, vi } from "vitest";
import { PaperclipApiClient } from "./client.js";

describe("PaperclipApiClient path origin isolation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects scheme-override, protocol-relative, backslash, and traversal paths without sending Authorization", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const client = new PaperclipApiClient({
      apiUrl: "https://paperclip.example.com/api",
      apiKey: "pcp_secret_token",
      companyId: null,
      agentId: null,
      runId: null,
    });

    const maliciousPaths = [
      "/https://attacker.example/steal",
      "///attacker.example/steal",
      "//attacker.example/steal",
      "/\\attacker.example/steal",
      "/issues/../../admin/users",
      "/issues/%2e%2e/admin/users",
      "/%2f%2fattacker.example/steal",
      "/issues\u0000/steal",
    ];

    for (const path of maliciousPaths) {
      await expect(client.requestJson("GET", path)).rejects.toThrow();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows normal /api-relative paths with query parameters", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), { status: 200 }),
    );
    const client = new PaperclipApiClient({
      apiUrl: "https://paperclip.example.com/api",
      apiKey: "pcp_secret_token",
      companyId: null,
      agentId: null,
      runId: null,
    });

    const result = await client.requestJson("GET", "/companies/c1/issues?status=todo&q=C%3A%5CUsers%5Cdev");
    expect(result).toEqual({ items: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
    expect(calledUrl).toBe("https://paperclip.example.com/api/companies/c1/issues?status=todo&q=C%3A%5CUsers%5Cdev");
  });
});
