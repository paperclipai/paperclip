import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerWikiCommands } from "../commands/client/wiki.js";

it("gets a page by slug in the selected company and prints its Markdown and revision", async () => {
  const companyId = "c15bca05-5533-441b-98b6-6d48d21807d8";
  const page = { slug: "operations", body: "# Operations", latestRevisionId: "revision-1" };
  const fetchMock = vi.fn(async () => Response.json(page));
  vi.stubGlobal("fetch", fetchMock);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const program = new Command().exitOverride();
    registerWikiCommands(program);
    await program.parseAsync([
      "wiki", "get", "operations", "--company-id", companyId, "--json",
      "--api-base", "http://localhost:3100", "--api-key", "agent-token",
    ], { from: "user" });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost:3100/api/companies/${companyId}/wiki/operations`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(JSON.parse(output.mock.calls.join("\n"))).toEqual(page);
  } finally {
    output.mockRestore();
    vi.unstubAllGlobals();
  }
});
