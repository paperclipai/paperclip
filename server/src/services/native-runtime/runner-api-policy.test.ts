import { describe, expect, it, vi } from "vitest";
import { runnerApiRestriction } from "./runner-api-policy.js";
import { executeRunnerApi, validateRunnerApiCall, type RunnerApiIo } from "./runner-api-client.js";

// Keep the real HTTP client and policy. Replace only OpenAPI catalog loading.
vi.mock("./runner-api-catalog.js", () => ({
  runnerApiOperation: (operationId: string) => {
    const [method, path] = operationId.split(" ");
    return { operationId, method, path, transport: "rest", allowedModes: ["standard"], parameters: [...path.matchAll(/\{([^}]+)\}/g)].map(match => ({ in: "path", name: match[1], required: true })), responses: {}, description: "" };
  },
}));
const context = { companyId: "company-a", issueId: "issue-a", issueIdentifier: "TEST-1", runId: "run-a", workMode: "standard" };
function transport() {
  const fetcher = vi.fn(async () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } }));
  const readFile = vi.fn(async () => ({ bytes: Buffer.from("fixture"), filename: "fixture.json", contentType: "application/json" }));
  const saveResponse = vi.fn(async () => ({ artifactId: "fixture" }));
  const beforeDispatch = vi.fn(async () => {});
  const io: RunnerApiIo = { apiUrl: "https://example.invalid", token: "fixture-only-token", fetch: fetcher, readFile, saveResponse, beforeDispatch };
  return { fetcher, readFile, saveResponse, beforeDispatch, io };
}
function params(operationId: string) { return Object.fromEntries([...operationId.matchAll(/\{([^}]+)\}/g)].map(m => [m[1], m[1] === "companyId" ? context.companyId : "fixture-id"])); }

describe("runner API policy", () => {
  it.each([
    "POST /api/agents/me/secrets/{key}/value",
    "GET /api/companies/{companyId}/secrets/{id}",
    "POST /api/companies/{companyId}/secret-proposals",
    "GET /api/companies/{companyId}/export",
    "POST /api/tool-gateway/sessions",
    "POST /api/agents/{id}/wakeup",
    "POST /api/approvals/{id}/approve",
    "POST /api/issues/{id}/checkout",
    "POST /api/issues/{id}/interactions/{interactionId}/accept",
    "PATCH /api/routines/{id}",
  ])("denies %s before transport, file reads, artifacts or receipt reuse", async operationId => {
    const t = transport();
    const input = { operationId, pathParams: params(operationId) };
    expect(() => validateRunnerApiCall(input, context)).toThrow("call_api");
    await expect(executeRunnerApi(input, context, t.io)).rejects.toThrow();
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.readFile).not.toHaveBeenCalled();
    expect(t.saveResponse).not.toHaveBeenCalled();
    expect(t.beforeDispatch).not.toHaveBeenCalled();
  });
  it.each([
    { operationId: "PATCH /api/issues/{id}", body: { status: "done" } },
    { operationId: "PATCH /api/issues/{id}", body: { assigneeAgentId: "other" } },
    { operationId: "PATCH /api/agents/{id}", body: { runtimeState: {} } },
    { operationId: "POST /api/issues/{id}/comments", body: { body: "hello", resume: true } },
    { operationId: "PATCH /api/issues/{id}", body: '{"status":"done"}' },
    { operationId: "PATCH /api/issues/{id}", files: [{ path: "payload.json" }] },
    { operationId: "PATCH /api/issues/{id}", body: { title: "hello" }, contentType: "text/plain" },
    { operationId: "DELETE /api/issues/{id}", pathParams: { id: " TEST-1 " } },
  ])("denies hidden lifecycle mutation $operationId", async input => {
    const t = transport();
    await expect(executeRunnerApi({ ...input, pathParams: input.pathParams ?? { id: context.issueId } }, context, t.io)).rejects.toThrow();
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.readFile).not.toHaveBeenCalled();
    expect(t.saveResponse).not.toHaveBeenCalled();
  });
  it.each([
    { operationId: "GET /api/agents/me/secrets" },
    { operationId: "GET /api/companies/{companyId}/secrets/catalog" },
    { operationId: "PATCH /api/issues/{id}", body: { title: "New title" } },
    { operationId: "POST /api/issues/{id}/comments", body: { body: "hello" } },
  ])("allows ordinary metadata and edits: $operationId", async input => {
    const t = transport();
    await expect(executeRunnerApi({ ...input, pathParams: params(input.operationId) }, context, t.io)).resolves.toMatchObject({ ok: true });
    expect(t.fetcher).toHaveBeenCalledOnce();
  });
  it("keeps company boundaries and delegates only the named same-task recovery routes", () => {
    expect(() => validateRunnerApiCall({ operationId: "GET /api/companies/{companyId}/projects", pathParams: { companyId: "foreign" } }, context)).toThrow("another company");
    expect(runnerApiRestriction("POST", "/api/issues/{id}/interactions/{interactionId}/resolve-from-comment")).toBeNull();
    expect(runnerApiRestriction("POST", "/api/issues/{id}/interactions/{interactionId}/resume")).toBeNull();
    expect(runnerApiRestriction("POST", "/api/issues/{id}/resume")).not.toBeNull();
  });
});
