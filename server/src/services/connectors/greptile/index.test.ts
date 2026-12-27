import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  GREPTILE_API_URL,
  GREPTILE_METHOD,
  GREPTILE_TOOLS,
  greptileClient,
  greptileRisk,
  isCurrentGreptileCatalogEntry,
  isGreptileConnection,
  type GreptileRequest,
} from "./index.js";

const KEY = "greptile_test_key_123";
const HEADERS = { Authorization: `Bearer ${KEY}` };
const BASE = "0123456789abcdef0123456789abcdef01234567";
const HEAD = "fedcba9876543210fedcba9876543210fedcba98";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const connection = {
  transport: "rest_api",
  config: { sourceTemplateKey: "greptile", connectionMethodKey: GREPTILE_METHOD, url: GREPTILE_API_URL },
};

describe("Greptile REST connector", () => {
  it("registers in REST_CONNECTORS with reviewed tools and risks", () => {
    expect(isGreptileConnection(connection)).toBe(true);
    expect(isGreptileConnection({ transport: "mcp_remote", config: connection.config })).toBe(false);
    expect(
      isGreptileConnection({
        transport: "rest_api",
        config: { ...connection.config, url: "https://evil.example/v1" },
      }),
    ).toBe(false);
    expect(
      isGreptileConnection({ transport: "rest_api", config: { ...connection.config, connectionMethodKey: "mcp-api-key" } }),
    ).toBe(false);

    const registered = restConnectorFor(connection as never);
    expect(registered?.sourceTemplateKey).toBe("greptile");
    expect(GREPTILE_TOOLS.map((tool) => tool.name)).toEqual([
      "greptile_whoami",
      "greptile_list_repositories",
      "greptile_get_repository",
      "greptile_create_code_review",
      "greptile_get_code_review",
      "greptile_list_code_reviews",
      "greptile_list_findings",
    ]);
    for (const tool of GREPTILE_TOOLS) {
      const risk = greptileRisk(tool.name);
      expect(risk).toBe(tool.name === "greptile_create_code_review" ? "write" : "read");
      expect(tool.annotations.readOnlyHint).toBe(risk === "read");
    }
    expect(greptileRisk("greptile_unknown")).toBe("write");
    expect(
      isCurrentGreptileCatalogEntry({ toolName: "greptile_whoami", versionHash: "stale", schemaHash: null, riskLevel: "read" }),
    ).toBe(false);
  });

  it("probes and invokes every tool with exact URLs, methods, Bearer auth, and bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockReq: GreptileRequest = async (url, init) => {
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const path = new URL(url).pathname;
      if (path === "/v1/whoami") {
        return jsonResponse({
          id: "4812",
          email: "alex@example.com",
          organizations: [{ organization: { id: "org-1", name: "Acme", slug: "acme" }, role: "ADMIN" }],
        });
      }
      if (path === "/v1/repositories") {
        return jsonResponse({ items: [{ id: "104829", name: "acme/api" }], nextCursor: null });
      }
      if (path === "/v1/repositories/104829") return jsonResponse({ id: "104829", name: "acme/api" });
      if (path === "/v1/code-reviews" && init.method === "POST") {
        return jsonResponse({ id: "rev-1", status: "PENDING" }, 201);
      }
      if (path === "/v1/code-reviews/rev-1") {
        return jsonResponse({ id: "rev-1", status: "REVIEWING_FILES", result: null }, 200, { "Retry-After": "45" });
      }
      if (path === "/v1/code-reviews/rev-2") {
        return jsonResponse({ id: "rev-2", status: "COMPLETED", result: { findings: [] } });
      }
      if (path === "/v1/code-reviews") return jsonResponse({ items: [{ id: "rev-1" }], nextCursor: "c2" });
      if (path === "/v1/findings") return jsonResponse({ items: [{ id: "f1" }, { id: "f2" }], nextCursor: null });
      return jsonResponse({ title: "unexpected" }, 404);
    };
    const client = greptileClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({ ok: true, organization: "Acme", role: "ADMIN" });
    expect(await client.invoke("greptile_whoami", {})).toMatchObject({ id: "4812" });
    expect(
      await client.invoke("greptile_list_repositories", { remoteUrl: "github.com/acme/api", pageSize: 10 }),
    ).toEqual({ count: 1, repositories: [{ id: "104829", name: "acme/api" }], nextCursor: null });
    expect(await client.invoke("greptile_get_repository", { id: "104829" })).toMatchObject({ name: "acme/api" });
    expect(
      await client.invoke("greptile_create_code_review", {
        repositoryId: "104829",
        changeType: "MERGE_REQUEST",
        mergeRequestKey: "42",
        tier: "PLUS",
        instructions: "Focus on retries.",
      }),
    ).toEqual({ id: "rev-1", status: "PENDING", nextCheckAfterSeconds: 30 });
    expect(
      await client.invoke("greptile_create_code_review", {
        repositoryId: "104829",
        changeType: "COMMITS",
        baseCommitKey: BASE,
        headCommitKey: HEAD,
        sourceBranch: "feat/x",
        targetBranch: "main",
      }),
    ).toMatchObject({ id: "rev-1" });
    expect(
      await client.invoke("greptile_create_code_review", {
        repositoryId: "104829",
        changeType: "DIFF",
        diff: "diff --git a/x b/x\n",
        commitKeys: [BASE, HEAD],
        sourceBranch: "feat/x",
        targetBranch: "main",
      }),
    ).toMatchObject({ id: "rev-1" });
    expect(await client.invoke("greptile_get_code_review", { id: "rev-1" })).toMatchObject({
      status: "REVIEWING_FILES",
      nextCheckAfterSeconds: 45,
    });
    expect(await client.invoke("greptile_get_code_review", { id: "rev-2" })).toMatchObject({
      status: "COMPLETED",
      nextCheckAfterSeconds: null,
    });
    expect(
      await client.invoke("greptile_list_code_reviews", { repositoryId: "104829", status: "COMPLETED" }),
    ).toMatchObject({ count: 1, nextCursor: "c2" });
    expect(await client.invoke("greptile_list_findings", { reviewId: "rev-1" })).toMatchObject({ count: 2 });

    for (const request of captured) expect(request.auth).toBe(`Bearer ${KEY}`);
    expect(captured.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET https://api.greptile.com/v1/whoami",
      "GET https://api.greptile.com/v1/whoami",
      "GET https://api.greptile.com/v1/repositories?remoteUrl=github.com%2Facme%2Fapi&pageSize=10",
      "GET https://api.greptile.com/v1/repositories/104829",
      "POST https://api.greptile.com/v1/code-reviews",
      "POST https://api.greptile.com/v1/code-reviews",
      "POST https://api.greptile.com/v1/code-reviews",
      "GET https://api.greptile.com/v1/code-reviews/rev-1",
      "GET https://api.greptile.com/v1/code-reviews/rev-2",
      "GET https://api.greptile.com/v1/code-reviews?repositoryId=104829&status=COMPLETED",
      "GET https://api.greptile.com/v1/findings?reviewId=rev-1",
    ]);
    expect(captured[4]!.body).toEqual({
      repositoryId: "104829",
      changeType: "MERGE_REQUEST",
      mergeRequestKey: "42",
      tier: "PLUS",
      instructions: "Focus on retries.",
    });
    expect(captured[6]!.body).toMatchObject({ changeType: "DIFF", commitKeys: [BASE, HEAD] });
  });

  it("rejects missing credentials, traversal ids, and invalid review shapes without upstream requests", async () => {
    let calls = 0;
    const noop: GreptileRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    expect(() => greptileClient({}, noop)).toThrow(/Reconnect Greptile/);

    const client = greptileClient(HEADERS, noop);
    const rejected: Array<[string, unknown]> = [
      ["greptile_unknown", {}],
      ["greptile_get_repository", { id: "../members" }],
      ["greptile_get_code_review", { id: "rev-1?x=1" }],
      ["greptile_whoami", { extra: true }],
      ["greptile_list_repositories", { pageSize: 101 }],
      ["greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST" }],
      ["greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST", mergeRequestKey: "4", diff: "x" }],
      [
        "greptile_create_code_review",
        { repositoryId: "1", changeType: "COMMITS", baseCommitKey: BASE, headCommitKey: HEAD, sourceBranch: "a", targetBranch: "b", post: true },
      ],
      [
        "greptile_create_code_review",
        { repositoryId: "1", changeType: "COMMITS", baseCommitKey: "NOT-HEX", headCommitKey: HEAD, sourceBranch: "a", targetBranch: "b" },
      ],
      [
        "greptile_create_code_review",
        {
          repositoryId: "1",
          changeType: "DIFF",
          diff: "x".repeat(3_000_001),
          commitKeys: [BASE],
          sourceBranch: "a",
          targetBranch: "b",
        },
      ],
      ["greptile_list_findings", {}],
      ["greptile_list_findings", { reviewId: "r1", repositoryId: "1" }],
      ["greptile_list_findings", { mergeRequestKey: "4" }],
    ];
    for (const [name, args] of rejected) {
      await expect(client.invoke(name, args)).rejects.toMatchObject({ status: name === "greptile_unknown" ? 404 : 422 });
    }
    expect(calls).toBe(0);
  });

  it("maps provider errors, redacts the key, and reports unknown review outcomes", async () => {
    for (const [status, code] of [
      [401, "greptile_unauthorized"],
      [403, "greptile_forbidden"],
      [404, "greptile_not_found"],
      [429, "greptile_rate_limited"],
    ] as const) {
      const client = greptileClient(HEADERS, async () => jsonResponse({ title: `leak ${KEY}` }, status));
      const error = (await client
        .invoke("greptile_get_repository", { id: "1" })
        .catch((caught: unknown) => caught)) as { message?: unknown };
      expect(error).toMatchObject({ status, details: { code } });
      expect(String(error.message)).not.toContain(KEY);
    }

    const closed = greptileClient(HEADERS, async () => jsonResponse({ title: "Merge request not open" }, 422));
    await expect(
      closed.invoke("greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST", mergeRequestKey: "4" }),
    ).rejects.toMatchObject({ status: 422, details: { code: "greptile_unprocessable" } });

    const noId = greptileClient(HEADERS, async () => jsonResponse({ status: "PENDING" }, 201));
    await expect(
      noId.invoke("greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST", mergeRequestKey: "4" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "greptile_outcome_unknown" } });

    const serverError = greptileClient(HEADERS, async () => jsonResponse({}, 500));
    await expect(
      serverError.invoke("greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST", mergeRequestKey: "4" }),
    ).rejects.toMatchObject({ details: { code: "greptile_outcome_unknown" } });

    const leaky = greptileClient(HEADERS, async () => jsonResponse({ id: "1", name: `repo ${KEY}` }));
    expect(JSON.stringify(await leaky.invoke("greptile_get_repository", { id: "1" }))).not.toContain(KEY);

    const notAList = greptileClient(HEADERS, async () => jsonResponse({ items: "nope" }));
    await expect(notAList.invoke("greptile_list_repositories", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "greptile_invalid_response" },
    });

    const timedOutCreate = greptileClient(HEADERS, async () => jsonResponse({}), AbortSignal.timeout(30_000), Date.now() - 1);
    await expect(
      timedOutCreate.invoke("greptile_create_code_review", { repositoryId: "1", changeType: "MERGE_REQUEST", mergeRequestKey: "4" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "greptile_outcome_unknown" } });

    const expired = greptileClient(HEADERS, async () => jsonResponse({}), AbortSignal.timeout(30_000), Date.now() - 1);
    await expect(expired.probe()).rejects.toMatchObject({ status: 504, details: { code: "greptile_deadline_exceeded" } });
  });
});
