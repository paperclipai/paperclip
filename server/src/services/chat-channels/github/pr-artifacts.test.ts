import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER,
  githubPullRequestArtifactUrl,
  normalizeGitHubPullRequestArtifact,
  parsePublishGitHubArtifactInput,
  parseReadGitHubArtifactsInput,
  publishGitHubPullRequestArtifact,
  readGitHubPullRequestArtifacts,
  resolveGitHubArtifactBodyFromAttachment,
  sanitizeGitHubPullRequestArtifactBody,
} from "./pr-artifacts.js";

const HEAD_SHA = "a".repeat(40);

describe("GitHub PR artifacts helpers", () => {
  it("validates publish_artifact inputs and rejects traversal, NUL, and blank bodies", () => {
    const valid = parsePublishGitHubArtifactInput({
      name: "storie-visual-diff",
      format: "html",
      body: "<h1>Visual diff</h1>",
      reviewedCommit: HEAD_SHA,
      idempotencyKey: "artifact-1",
    });
    expect(valid.name).toBe("storie-visual-diff");
    expect(GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER[valid.format]).toBe("embedded_html");

    for (const badName of ["../secret", "dir/file", "a\\b", ".", "..", "   ", "bad\u0000name"]) {
      expect(() =>
        parsePublishGitHubArtifactInput({
          name: badName,
          format: "markdown",
          body: "ok",
          reviewedCommit: HEAD_SHA,
          idempotencyKey: "k",
        }),
      ).toThrow();
    }

    for (const badBody of ["   \n\t ", "hello\u0000world"]) {
      expect(() =>
        parsePublishGitHubArtifactInput({
          name: "valid-name",
          format: "markdown",
          body: badBody,
          reviewedCommit: HEAD_SHA,
          idempotencyKey: "k",
        }),
      ).toThrow();
    }
  });

  it("validates read_artifacts list and single-artifact parameters", () => {
    expect(parseReadGitHubArtifactsInput({})).toEqual({ page: 1 });
    expect(parseReadGitHubArtifactsInput({ commitOid: "current", page: 2 })).toEqual({
      commitOid: "current",
      page: 2,
    });
    expect(parseReadGitHubArtifactsInput({ number: 4 })).toEqual({ number: 4, page: 1 });
    expect(() => parseReadGitHubArtifactsInput({ commitOid: "not-a-sha" })).toThrow();
    expect(() => parseReadGitHubArtifactsInput({ number: 0 })).toThrow();
  });

  it("preserves embedded data:image URIs in HTML artifacts while redacting secrets, hidden blocks, and token-bearing URLs", () => {
    const html = [
      '<html><body><img src="data:image/jpeg;base64,/9j/4AAQSkZJRg==" />',
      "<thinking>internal chain of thought</thinking>",
      "<p>password: super-secret-value</p><h2>Findings</h2><p>No issues</p>",
      "<p>password: `alpha>bravo-charlie`</p>",
      "<p>password: <code>inline-code-secret</code></p>",
      '<p>password: <a href="https://example.com/p?tok=1">anchor-secret</a></p>',
      "<p>api_key = <strong>inline-strong-key</strong></p>",
      "<h2>Thinking</h2><h3>Sub</h3><p>scratch reasoning</p><h2>Visible</h2><p>kept</p>",
      "<p>api_key: my-api-key-12345</p>",
      "<p>leaked: ghp_123456789012345678901234567890123456</p>",
      '<a href="postgres://user:pass@host:5432/db">db-link</a>',
      "<!-- <b>markup</b> password: comment-secret -->",
      "<div data-token=ghp_123456789012345678901234567890123456>ok</div>",
      '<a href="https://example.com/report?sig=secret-token#frag">link</a>',
      '<a href="data:text/html;base64,PHNjcmlwdD4=">bad-data</a></body></html>',
    ].join("\n");
    const sanitized = sanitizeGitHubPullRequestArtifactBody("html", html);
    expect(sanitized).toContain('src="data:image/jpeg;base64,/9j/4AAQSkZJRg=="');
    expect(sanitized).toContain("<p>password: [REDACTED]</p><h2>Findings</h2><p>No issues</p>");
    expect(sanitized).toContain("<p>password: [REDACTED]</p>");
    expect(sanitized).not.toContain("bravo-charlie");
    expect(sanitized).toContain("<p>password: <code>[REDACTED]</code></p>");
    expect(sanitized).toContain('<p>password: <a href="https://example.com/p">[REDACTED]</a></p>');
    expect(sanitized).toContain("<p>api_key = <strong>[REDACTED]</strong></p>");
    expect(sanitized).not.toContain("inline-code-secret");
    expect(sanitized).not.toContain("anchor-secret");
    expect(sanitized).not.toContain("inline-strong-key");
    expect(sanitized).not.toContain("scratch reasoning");
    expect(sanitized).not.toContain("<h3>Sub</h3>");
    expect(sanitized).toContain("<h2>Visible</h2><p>kept</p>");
    expect(sanitized).toContain('<a href="[REDACTED]">db-link</a>');
    expect(sanitized).not.toContain("comment-secret");
    expect(sanitized).not.toContain("<!--");
    expect(sanitized).not.toContain("ghp_123456789012345678901234567890123456");
    expect(sanitized).toContain(">ok</div>");
    expect(sanitized).not.toContain("internal chain of thought");
    expect(sanitized).not.toContain("super-secret-value");
    expect(sanitized).not.toContain("my-api-key-12345");
    expect(sanitized).not.toContain("ghp_123456789012345678901234567890123456");
    expect(sanitized).not.toContain("postgres://user:pass@host:5432/db");
    expect(sanitized).not.toContain("sig=secret-token");
    expect(sanitized).toContain("https://example.com/report");
    expect(sanitized).not.toContain("data:text/html");
    expect(sanitized).toContain("[REDACTED]");
  });

  it("rejects Markdown artifacts over 1,000,000 chars synchronously", () => {
    expect(() =>
      parsePublishGitHubArtifactInput({
        name: "oversized-md",
        format: "markdown",
        body: "a".repeat(1_000_001),
        reviewedCommit: HEAD_SHA,
        idempotencyKey: "k-big",
      }),
    ).toThrow(/1000000/);
  });

  it("projects Markdown artifacts through external chat sanitization", () => {
    const md = "# Summary\n<thinking>hidden</thinking>\nToken: sk-proj-abcdefghijklmnopqrstuvwxyz";
    const sanitized = sanitizeGitHubPullRequestArtifactBody("markdown", md);
    expect(sanitized).toContain("# Summary");
    expect(sanitized).not.toContain("hidden");
    expect(sanitized).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz");
  });

  it("normalizes artifacts and synthesizes GitHub artifact URLs when omitted", () => {
    const normalized = normalizeGitHubPullRequestArtifact(
      {
        id: 901,
        number: 4,
        type: "embedded_html",
        name: "storie-visual-diff",
        body: "<p>diff</p>",
        commit_oid: HEAD_SHA,
        creator: { id: 1, login: "storie-visual-review[bot]" },
      },
      "paperclipai/paperclip",
      42,
    );
    expect(normalized).toMatchObject({
      id: "901",
      number: 4,
      name: "storie-visual-diff",
      format: "html",
      providerType: "embedded_html",
      commitOid: HEAD_SHA,
      url: githubPullRequestArtifactUrl("paperclipai/paperclip", 42, 4),
      creator: "storie-visual-review[bot]",
    });
  });

  it("lists, reads with versions, and publishes artifacts via the GitHub REST contract", async () => {
    const request = vi.fn();

    request.mockResolvedValueOnce([
      {
        id: 11,
        number: 1,
        type: "generic",
        name: "feynman-review",
        body: "# Review",
        commit_oid: HEAD_SHA,
        creator: { login: "feynman[bot]" },
      },
    ]);
    const listResult = await readGitHubPullRequestArtifacts(
      { request },
      {
        repository: "paperclipai/paperclip",
        pullNumber: 77,
        headSha: HEAD_SHA,
        input: { commitOid: "current", page: 1 },
      },
    );
    expect(request).toHaveBeenLastCalledWith(
      "/pulls/77/artifacts?per_page=100&page=1&commit_oid=current",
    );
    expect(listResult.untrusted).toBe(true);
    expect(listResult.items).toHaveLength(1);
    expect(listResult.items?.[0]?.format).toBe("markdown");

    request.mockResolvedValueOnce({
      artifact: {
        id: 12,
        number: 2,
        type: "embedded_html",
        name: "storie-visual-diff",
        body: "<main>ok</main>",
        commit_oid: HEAD_SHA,
      },
      versions: [
        { version: 2, name: "storie-visual-diff", body: "<main>ok</main>", commit_oid: HEAD_SHA, actor: { login: "storie[bot]" } },
      ],
      has_next_page: false,
    });
    const singleResult = await readGitHubPullRequestArtifacts(
      { request },
      {
        repository: "paperclipai/paperclip",
        pullNumber: 77,
        headSha: HEAD_SHA,
        input: { number: 2, page: 1 },
      },
    );
    expect(request).toHaveBeenLastCalledWith("/pulls/77/artifacts/2?per_page=100&page=1");
    expect(singleResult.artifact?.format).toBe("html");
    expect(singleResult.versions).toHaveLength(1);

    request.mockResolvedValueOnce({
      id: 13,
      number: 3,
      type: "embedded_html",
      name: "storie visual diff",
      body: "<main>diff</main>",
      commit_oid: HEAD_SHA,
    });
    const published = await publishGitHubPullRequestArtifact(
      { request },
      {
        repository: "paperclipai/paperclip",
        pullNumber: 77,
        input: {
          name: "storie visual diff",
          format: "html",
          body: "<main>diff</main>",
          reviewedCommit: HEAD_SHA,
          idempotencyKey: "k1",
        },
      },
    );
    expect(request).toHaveBeenLastCalledWith(
      "/pulls/77/artifacts/storie%20visual%20diff",
      {
        method: "PUT",
        body: {
          type: "embedded_html",
          body: "<main>diff</main>",
          commit_oid: HEAD_SHA,
        },
      },
    );
    expect(published).toEqual({
      id: "13",
      number: 3,
      name: "storie visual diff",
      format: "html",
      commitOid: HEAD_SHA,
      url: "https://github.com/paperclipai/paperclip/pull/77/artifacts/3",
    });
  });

  it("requires exactly one of body or attachmentId and resolves UTF-8 task attachments safely", async () => {
    const attachmentId = "11111111-1111-4111-8111-111111111111";
    expect(() =>
      parsePublishGitHubArtifactInput({
        name: "storie-visual-diff",
        format: "html",
        reviewedCommit: HEAD_SHA,
        idempotencyKey: "k-none",
      }),
    ).toThrow(/exactly one of body or attachmentId/);
    expect(() =>
      parsePublishGitHubArtifactInput({
        name: "storie-visual-diff",
        format: "html",
        body: "<h1>Hi</h1>",
        attachmentId,
        reviewedCommit: HEAD_SHA,
        idempotencyKey: "k-both",
      }),
    ).toThrow(/exactly one of body or attachmentId/);

    const parsed = parsePublishGitHubArtifactInput({
      name: "storie-visual-diff",
      format: "html",
      attachmentId,
      reviewedCommit: HEAD_SHA,
      idempotencyKey: "k-att",
    });
    expect(parsed.attachmentId).toBe(attachmentId);

    const htmlBytes = Buffer.from('<main><img src="data:image/jpeg;base64,/9j/4AAQ==" /></main>', "utf8");
    const sha256 = createHash("sha256").update(htmlBytes).digest("hex");
    const fakeDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: async () => [
              {
                asset: {
                  objectKey: "company/file.html",
                  byteSize: htmlBytes.length,
                  sha256,
                },
              },
            ],
          }),
        }),
      }),
    } as never;
    const fakeStorage = {
      getObject: async () => ({ stream: Readable.from([htmlBytes]) }),
    } as never;

    const resolved = await resolveGitHubArtifactBodyFromAttachment(
      fakeDb,
      {
        companyId: "c1",
        issueId: "i1",
        attachmentId,
        format: "html",
      },
      fakeStorage,
    );
    expect(resolved).toBe(htmlBytes.toString("utf8"));

    const tamperedStorage = {
      getObject: async () => ({ stream: Readable.from([Buffer.from("tampered", "utf8")]) }),
    } as never;
    await expect(
      resolveGitHubArtifactBodyFromAttachment(
        fakeDb,
        { companyId: "c1", issueId: "i1", attachmentId, format: "html" },
        tamperedStorage,
      ),
    ).rejects.toThrow(/changed before publication/);

    const emptyDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: async () => [],
          }),
        }),
      }),
    } as never;
    await expect(
      resolveGitHubArtifactBodyFromAttachment(
        emptyDb,
        { companyId: "c1", issueId: "i1", attachmentId, format: "html" },
        fakeStorage,
      ),
    ).rejects.toThrow(/must belong to this task/);

    let destroyed = false;
    const stalledStream = new Readable({ read() {} });
    const origDestroy = stalledStream.destroy.bind(stalledStream);
    stalledStream.destroy = ((err?: Error) => {
      destroyed = true;
      return origDestroy(err);
    }) as typeof stalledStream.destroy;
    const stalledStorage = {
      getObject: async () => ({ stream: stalledStream }),
    } as never;
    await expect(
      resolveGitHubArtifactBodyFromAttachment(
        fakeDb,
        { companyId: "c1", issueId: "i1", attachmentId, format: "html", timeoutMs: 40 },
        stalledStorage,
      ),
    ).rejects.toThrow(/timed out/);
    expect(destroyed).toBe(true);
  });
});
