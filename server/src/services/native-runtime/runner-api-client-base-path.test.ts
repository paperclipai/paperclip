import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runnerApiOperation } from "./runner-api-catalog.js";
import { runnerApiUrl } from "./runner-api-client.js";

const context = {
  companyId: "company-a",
  issueId: "issue-a",
  issueIdentifier: "API-1",
  runId: "run-a",
  workMode: "standard",
};
const projects = "GET /api/companies/{companyId}/projects";

describe("runnerApiUrl under a base path", () => {
  beforeEach(() => { vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("puts the base path in front of the operation path", () => {
    const url = runnerApiUrl(runnerApiOperation(projects), { operationId: projects }, context, "https://paperclip.test");

    expect(url.origin).toBe("https://paperclip.test");
    expect(url.pathname).toBe("/_paperclip/api/companies/company-a/projects");
  });

  it("does not add the base path twice when the configured API URL already carries it", () => {
    const url = runnerApiUrl(runnerApiOperation(projects), { operationId: projects }, context, "https://paperclip.test/_paperclip/api");

    expect(url.pathname).toBe("/_paperclip/api/companies/company-a/projects");
  });

  it.each([
    ["walks out of the base path", "/../outside/api/companies/{companyId}/projects"],
    ["lands under the base path but outside its API", "//evil.test/api/companies/{companyId}/projects"],
  ])("rejects an operation path that %s", (_label, path) => {
    const operation = { ...runnerApiOperation(projects), path };

    expect(() => runnerApiUrl(operation, { operationId: projects }, context, "https://paperclip.test")).toThrow("Invalid API path");
  });
});
