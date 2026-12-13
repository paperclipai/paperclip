import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  BITBUCKET_TOOLS,
  bitbucketClient,
  bitbucketRisk,
  isBitbucketConnection,
  isCurrentBitbucketCatalogEntry,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Bitbucket REST connector", () => {
  const basicSecret = "user@example.com:ATBB_super_secret_token_999";
  const basicEncoded = Buffer.from(basicSecret, "utf8").toString("base64");
  const bearerSecret = "ATCTT3x_workspace_token_123456";

  it("registers in restConnectorFor and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "bitbucket", connectionMethodKey: "rest-api-key" } };
    expect(isBitbucketConnection(conn)).toBe(true);
    expect(
      isBitbucketConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "bitbucket", methodKey: "rest-api-key" },
      }),
    ).toBe(true);
    expect(
      isBitbucketConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "bitbucket", connectionMethodKey: "oauth-mcp" },
      }),
    ).toBe(false);
    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("bitbucket");
    expect(BITBUCKET_TOOLS).toHaveLength(10);

    for (const tool of BITBUCKET_TOOLS) {
      const risk = bitbucketRisk(tool.name);
      expect(["read", "write"]).toContain(risk);
      expect(
        isCurrentBitbucketCatalogEntry({
          toolName: tool.name,
          riskLevel: risk,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
        }),
      ).toBe(true);
    }
    expect(
      isCurrentBitbucketCatalogEntry({
        toolName: "bitbucket_list_repositories",
        riskLevel: "write",
        versionHash: "stale",
        schemaHash: null,
      }),
    ).toBe(false);
  });

  it("probes workspace repositories with Basic auth for email:token and Bearer for plain tokens", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({ url, auth: headers.get("Authorization") });
      return jsonResponse({ values: [{ slug: "paperclip-test-repo" }] });
    });

    const basicClient = bitbucketClient({ Authorization: `Bearer ${basicSecret}` }, request, "paperclip-sandbox");
    await expect(basicClient.probe()).resolves.toEqual({ workspace: "paperclip-sandbox", repositoryCountSampled: 1 });
    expect(calls[0]).toEqual({
      url: "https://api.bitbucket.org/2.0/repositories/paperclip-sandbox?pagelen=1",
      auth: `Basic ${basicEncoded}`,
    });

    const bearerClient = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, request, "paperclip-sandbox");
    await expect(bearerClient.probe()).resolves.toEqual({ workspace: "paperclip-sandbox", repositoryCountSampled: 1 });
    expect(calls[1]).toEqual({
      url: "https://api.bitbucket.org/2.0/repositories/paperclip-sandbox?pagelen=1",
      auth: `Bearer ${bearerSecret}`,
    });
  });

  it("invokes all 10 tools with exact URLs, HTTP methods, and decoded JSON request bodies", async () => {
    const seen: Array<{ url: string; method: string; body: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url, method: init.method ?? "GET", body });
      if (url.includes("/refs/branches")) {
        return jsonResponse({ values: [{ name: "main", target: { hash: "abc123", date: "2026-01-01", message: "init" } }] });
      }
      if (url.includes("/commits")) {
        return jsonResponse({ values: [{ hash: "abc123", date: "2026-01-01", message: "init", author: { raw: "Dev <d@e.com>" }, links: { html: { href: "https://bitbucket.org/c/1" } } }] });
      }
      if (url.includes("/comments")) {
        return jsonResponse({ id: 77, content: { raw: "LGTM" }, created_on: "2026-01-01", links: { html: { href: "https://bitbucket.org/pr/1#c77" } } });
      }
      if (url.includes("/pullrequests/42")) {
        return jsonResponse({ id: 42, title: "Fix bug", state: "OPEN", description: "desc", author: { display_name: "Dev" }, source: { branch: { name: "feat" } }, destination: { branch: { name: "main" } }, links: { html: { href: "https://bitbucket.org/pr/42" } } });
      }
      if (url.includes("/pullrequests") && init.method === "POST") {
        return jsonResponse({ id: 43, title: "New PR", state: "OPEN", source: { branch: { name: "feat" } }, destination: { branch: { name: "main" } }, links: { html: { href: "https://bitbucket.org/pr/43" } } });
      }
      if (url.includes("/pullrequests")) {
        return jsonResponse({ values: [{ id: 42, title: "Fix bug", state: "OPEN", source: { branch: { name: "feat" } }, destination: { branch: { name: "main" } } }] });
      }
      if (url.includes("/issues") && init.method === "POST") {
        return jsonResponse({ id: 9, title: "Bug report", state: "new", kind: "bug", priority: "critical", content: { raw: "Details" } });
      }
      if (url.includes("/issues")) {
        return jsonResponse({ values: [{ id: 9, title: "Bug report", state: "new", kind: "bug", priority: "critical", content: { raw: "Details" } }] });
      }
      if (url.endsWith("/demo-repo")) {
        return jsonResponse({ slug: "demo-repo", name: "Demo Repo", full_name: "ws/demo-repo", is_private: true, mainbranch: { name: "main" }, links: { html: { href: "https://bitbucket.org/ws/demo-repo" } } });
      }
      return jsonResponse({ values: [{ slug: "demo-repo", name: "Demo Repo", full_name: "ws/demo-repo", is_private: true }] });
    });

    const client = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, request, "ws");

    const repos = await client.invoke("bitbucket_list_repositories", { pagelen: 10, page: 2, q: "name ~ \"demo\"" });
    const repo = await client.invoke("bitbucket_get_repository", { repoSlug: "demo-repo" });
    const branches = await client.invoke("bitbucket_list_branches", { repoSlug: "demo-repo", pagelen: 5 });
    const commits = await client.invoke("bitbucket_list_commits", { repoSlug: "demo-repo", include: "main", pagelen: 5 });
    const prs = await client.invoke("bitbucket_list_pull_requests", { repoSlug: "demo-repo", state: "MERGED", pagelen: 5 });
    const pr = await client.invoke("bitbucket_get_pull_request", { repoSlug: "demo-repo", pullRequestId: 42 });
    const issues = await client.invoke("bitbucket_list_issues", { repoSlug: "demo-repo", pagelen: 5 });
    const createdPr = await client.invoke("bitbucket_create_pull_request", {
      repoSlug: "demo-repo",
      title: "New PR",
      sourceBranch: "feat",
      destinationBranch: "main",
      description: "Body",
      closeSourceBranch: true,
    });
    const comment = await client.invoke("bitbucket_add_pull_request_comment", { repoSlug: "demo-repo", pullRequestId: 42, content: "LGTM" });
    const createdIssue = await client.invoke("bitbucket_create_issue", {
      repoSlug: "demo-repo",
      title: "Bug report",
      content: "Details",
      kind: "bug",
      priority: "critical",
    });

    expect(repos).toMatchObject({ workspace: "ws", hasNext: false, repositories: [expect.objectContaining({ slug: "demo-repo", name: "Demo Repo", fullName: "ws/demo-repo", isPrivate: true })] });
    expect(repo).toMatchObject({ slug: "demo-repo", name: "Demo Repo", fullName: "ws/demo-repo", mainBranch: "main", url: "https://bitbucket.org/ws/demo-repo" });
    expect(branches).toMatchObject({ hasNext: false, branches: [expect.objectContaining({ name: "main", commitHash: "abc123", commitMessage: "init" })] });
    expect(commits).toMatchObject({ hasNext: false, commits: [expect.objectContaining({ hash: "abc123", author: "Dev <d@e.com>", url: "https://bitbucket.org/c/1" })] });
    expect(prs).toMatchObject({ hasNext: false, pullRequests: [expect.objectContaining({ id: 42, title: "Fix bug", state: "OPEN", sourceBranch: "feat", destinationBranch: "main" })] });
    expect(pr).toMatchObject({ id: 42, title: "Fix bug", state: "OPEN", description: "desc", author: "Dev", url: "https://bitbucket.org/pr/42" });
    expect(issues).toMatchObject({ hasNext: false, issues: [expect.objectContaining({ id: 9, title: "Bug report", state: "new", kind: "bug", priority: "critical", content: "Details" })] });
    expect(createdPr).toMatchObject({ id: 43, title: "New PR", state: "OPEN", sourceBranch: "feat", destinationBranch: "main", url: "https://bitbucket.org/pr/43" });
    expect(comment).toMatchObject({ id: 77, content: "LGTM", url: "https://bitbucket.org/pr/1#c77" });
    expect(createdIssue).toMatchObject({ id: 9, title: "Bug report", state: "new", kind: "bug", priority: "critical", content: "Details" });

    expect(seen).toEqual([
      { url: "https://api.bitbucket.org/2.0/repositories/ws?pagelen=10&page=2&q=name+%7E+%22demo%22", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/refs/branches?pagelen=5", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/commits?pagelen=5&include=main", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/pullrequests?state=MERGED&pagelen=5", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/pullrequests/42", method: "GET", body: undefined },
      { url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/issues?pagelen=5", method: "GET", body: undefined },
      {
        url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/pullrequests",
        method: "POST",
        body: {
          title: "New PR",
          source: { branch: { name: "feat" } },
          destination: { branch: { name: "main" } },
          description: "Body",
          close_source_branch: true,
        },
      },
      {
        url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/pullrequests/42/comments",
        method: "POST",
        body: { content: { raw: "LGTM" } },
      },
      {
        url: "https://api.bitbucket.org/2.0/repositories/ws/demo-repo/issues",
        method: "POST",
        body: { title: "Bug report", kind: "bug", priority: "critical", content: { raw: "Details" } },
      },
    ]);
  });

  it("rejects invalid arguments, path traversal, unknown keys, HTTP errors, and oversized 4 MiB responses", async () => {
    const request = vi.fn(async () => jsonResponse({ values: [] }));
    const client = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, request, "ws");

    await expect(client.invoke("bitbucket_get_repository", { repoSlug: "../other" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("bitbucket_get_repository", { repoSlug: "demo", extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("bitbucket_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidWsClient = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, request, "../bad");
    await expect(invalidWsClient.probe()).rejects.toMatchObject({ status: 422 });

    const deniedClient = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, vi.fn(async () => new Response("denied", { status: 403 })), "ws");
    await expect(deniedClient.probe()).rejects.toMatchObject({ status: 403 });

    const hugeClient = bitbucketClient(
      { Authorization: `Bearer ${bearerSecret}` },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
      "ws",
    );
    await expect(hugeClient.invoke("bitbucket_list_repositories", {})).rejects.toThrow(/4 MiB/);
  });

  it("handles paginated list responses across pages", async () => {
    const urls: string[] = [];
    const request = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes("page=2")) {
        return jsonResponse({ values: [{ slug: "repo-2", name: "Repo 2", full_name: "ws/repo-2", is_private: false }] });
      }
      return jsonResponse({
        values: [{ slug: "repo-1", name: "Repo 1", full_name: "ws/repo-1", is_private: true }],
        next: "https://api.bitbucket.org/2.0/repositories/ws?pagelen=1&page=2",
      });
    });
    const client = bitbucketClient({ Authorization: `Bearer ${bearerSecret}` }, request, "ws");

    const page1 = await client.invoke("bitbucket_list_repositories", { pagelen: 1, page: 1 });
    const page2 = await client.invoke("bitbucket_list_repositories", { pagelen: 1, page: 2 });

    expect(page1).toMatchObject({ workspace: "ws", hasNext: true, repositories: [expect.objectContaining({ slug: "repo-1" })] });
    expect(page2).toMatchObject({ workspace: "ws", hasNext: false, repositories: [expect.objectContaining({ slug: "repo-2" })] });
    expect(urls).toEqual([
      "https://api.bitbucket.org/2.0/repositories/ws?pagelen=1&page=1",
      "https://api.bitbucket.org/2.0/repositories/ws?pagelen=1&page=2",
    ]);
  });

  it("redacts raw token, token segment, and base64 Basic credential from responses", async () => {
    const request = vi.fn(async () =>
      jsonResponse({
        slug: "demo",
        name: `leak ${basicSecret} and ATBB_super_secret_token_999 and ${basicEncoded}`,
        full_name: "ws/demo",
      }),
    );
    const client = bitbucketClient({ Authorization: `Bearer ${basicSecret}` }, request, "ws");
    const result = await client.invoke("bitbucket_get_repository", { repoSlug: "demo" });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("ATBB_super_secret_token_999");
    expect(serialized).not.toContain(basicEncoded);
    expect(serialized).toContain("[REDACTED]");
  });
});
