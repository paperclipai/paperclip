import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { githubBotToolsForSession } from "../../services/chat-github-tools.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: GitHub review summary fallback", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { publicationRetryFixture } = createGitHubReviewHarness(h, createGitHubHarness(h));
  const { readChatGitHubReviewsByEndpointId } = h;

  it("publishes findings without a diff location in the summary and keeps valid findings inline", async () => {
    const f = await publicationRetryFixture();
    const valid = { key: "valid", path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "correctness", body: "Valid inline finding." };
    const findings = [
      valid,
      { ...valid, key: "outside", line: 99, body: "Finding outside the available diff." },
    ];
    let completedCheck: unknown;
    f.setSupplementalProviderFetch(async (input, init) => {
      if (String(input).includes("/check-runs") && (init?.method === "POST" || init?.method === "PATCH")) {
        const body = JSON.parse(String(init.body));
        if (body.status === "completed") completedCheck = body;
      }
      return f.provider(input, init);
    });
    vi.stubGlobal("fetch", f.providerFetch);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { createToolGatewayService } = await import("../../services/tool-gateway.js");
    const gateway = createToolGatewayService(db);
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
    const tool = (await githubBotToolsForSession(db, f.session)).find(t => t.upstreamToolName === "submit_review")!;
    const request = {
      sessionToken: session.token,
      tool: tool.name,
      idempotencyKey: "summary-fallback",
      parameters: { ...f.assessment, findings },
    };
    const invalidCoverage = await gateway.executeTool({
      ...request,
      idempotencyKey: "unknown-coverage",
      parameters: {
        ...request.parameters,
        coverage: { ...f.assessment.coverage, reviewedPaths: ["src/math.ts", "private.ts"] },
      },
    }).catch(error => error);
    expect(invalidCoverage).toMatchObject({ status: 409, reasonCode: "github_review_path_not_in_pr" });
    expect(invalidCoverage.message).toContain("coverage.reviewedPaths[1]");
    expect(invalidCoverage.message).not.toContain("private.ts");
    expect(await f.action()).toBeUndefined();
    const receipt = {
      status: "processed", score: 3, conclusion: "neutral",
      receipt: { checkUrl: "https://github.com/checks/419", summaryUrl: expect.any(String) },
    };
    await expect(gateway.executeTool(request)).resolves.toMatchObject({
      status: "completed", result: { data: receipt },
    });
    await expect(gateway.executeTool(request)).resolves.toMatchObject({
      status: "completed", result: { data: receipt },
    });
    const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
    expect(review.assessment?.findings).toEqual(findings);
    expect((await f.action()).status).toBe("processed");
    expect(f.responseComments.size).toBe(1);
    expect([...f.responseComments.values()][0].body).toContain(findings[1].body);
    expect(f.inline.map(comment => comment.body)).toEqual([expect.stringContaining(valid.body)]);
    expect(completedCheck).toMatchObject({
      head_sha: f.head, status: "completed", conclusion: "neutral",
      output: { summary: expect.stringContaining(findings[1].body) },
    });
  });

  it("refuses invalid review scope and keeps summary fallback out of inline-only reviews", async () => {
    const f = await publicationRetryFixture();
    const finding = { key: "outside", path: "src/math.ts", line: 99, side: "RIGHT", severity: "error", category: "correctness", body: "Finding without a location." };
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    const configure = (expectedRevision: number, publishSummary: boolean) => f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision,
      configuration: {
        ...config.configuration,
        defaults: { ...config.configuration.defaults, publishSummary, ignoredPaths: ["secrets/**"] },
      },
    }, "owner-user");
    const enabled = await configure(config.revision, true);
    const submit = (key: string, overrides: object) =>
      f.service.execute(f.session, "submit_review", { ...f.assessment, findings: [finding], ...overrides }, key);
    await expect(submit("stale", { reviewedCommit: "a".repeat(40) }))
      .rejects.toMatchObject({ details: { reasonCode: "github_review_head_changed" } });
    await expect(submit("excluded", { findings: [{ ...finding, path: "secrets/file.ts" }] }))
      .rejects.toMatchObject({ details: { reasonCode: "github_review_path_excluded" } });
    await expect(submit("unknown", { findings: [finding, { ...finding, key: "unknown", path: "other.ts" }] }))
      .rejects.toMatchObject({
        message: expect.stringContaining("findings[1].path"),
        details: { reasonCode: "github_review_path_not_in_pr" },
      });
    await expect(submit("summary-too-long", { summary: "x".repeat(24000) }))
      .rejects.toMatchObject({
        message: expect.stringContaining("Shorten the submitted summary, the bodies of findings outside the diff, or both."),
        details: { reasonCode: "github_review_summary_too_long" },
      });
    await configure(enabled.revision, false);
    await expect(submit("inline-only", {}))
      .rejects.toMatchObject({ details: { reasonCode: "github_review_finding_line_not_in_diff" } });
    expect(await f.action()).toBeUndefined();
    expect(f.responseComments.size).toBe(0);
    expect(f.inline).toEqual([]);
    await expect(submit("inline-only-valid", { findings: [{ ...finding, line: 1 }] }))
      .resolves.toMatchObject({ status: "processed", receipt: { summaryUrl: null } });
    expect(f.responseComments.size).toBe(0);
    expect(f.inline).toHaveLength(1);
  });


  it.each([{ publishInline: false }, { minimumCommentSeverity: "error" as const }])(
    "keeps findings hidden by %j in the stored assessment only",
    async policy => {
      const f = await publicationRetryFixture();
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: config.revision,
        configuration: {
          ...config.configuration,
          defaults: { ...config.configuration.defaults, ...policy },
        },
      }, "owner-user");
      const finding = {
        key: "outside", path: "src/math.ts", line: 99, side: "RIGHT",
        severity: "warning", category: "correctness", body: "Hidden finding outside the available diff.",
      };
      const checkSummaries: string[] = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        if ((init?.method === "POST" || init?.method === "PATCH") && String(input).includes("/check-runs")) {
          const payload = JSON.parse(String(init.body));
          if (payload.status === "completed") checkSummaries.push(payload.output.summary);
        }
        return f.provider(input, init);
      });
      await expect(f.service.execute(f.session, "submit_review", { ...f.assessment, findings: [finding] }, "hidden"))
        .resolves.toMatchObject({ status: "processed" });
      const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
      expect(review.assessment?.findings).toEqual([finding]);
      expect([...f.responseComments.values()][0].body).not.toContain(finding.body);
      expect(checkSummaries).toEqual([expect.stringContaining(f.assessment.summary)]);
      expect(checkSummaries[0]).not.toContain(finding.body);
      expect(f.inline).toEqual([]);
    },
  );

  it.each([
    { initial: "error", retry: "warning", summaryLength: 100 },
    { initial: "error", retry: "warning", summaryLength: 23800 },
    { initial: "warning", retry: "error", summaryLength: 100 },
  ] as const)("keeps fallback findings within both publication policies on retry (%j)", async ({
    initial, retry, summaryLength,
  }) => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    const configure = (expectedRevision: number, minimumCommentSeverity: "error" | "warning") =>
      f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision,
        configuration: {
          ...config.configuration,
          defaults: { ...config.configuration.defaults, minimumCommentSeverity },
        },
      }, "owner-user");
    const configured = await configure(config.revision, initial);
    let summaryAttempts = 0;
    const checkSummaries: string[] = [];
    f.setSupplementalProviderFetch(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/issues/418/comments") && ++summaryAttempts === 1) {
        await configure(configured.revision, retry);
        return new Response("Temporary provider failure", { status: 503, headers: { "retry-after": "1" } });
      }
      if (url.includes("/check-runs") && (init?.method === "POST" || init?.method === "PATCH")) {
        const payload = JSON.parse(String(init.body));
        if (payload.status === "completed") checkSummaries.push(payload.output.summary);
      }
      return f.provider(input, init);
    });
    const error = {
      key: "error", path: "src/math.ts", line: 99, side: "RIGHT",
      severity: "error", category: "correctness", body: "A publishable error.",
    };
    const warning = {
      ...error, key: "warning", severity: "warning", line: 100,
      body: "A warning that must be suppressed. ".repeat(12).trim(),
    };
    const findings = [error, warning];
    const assessment = { ...f.assessment, summary: "x".repeat(summaryLength), findings };

    await expect(f.service.execute(f.session, "submit_review", assessment, "retry-policy"))
      .resolves.toMatchObject({ status: "processed" });
    expect(summaryAttempts).toBe(2);
    expect((await f.action()).status).toBe("processed");
    expect((await readChatGitHubReviewsByEndpointId(f.endpoint.id))[0].assessment?.findings).toEqual(findings);
    expect(f.inline).toEqual([]);
    expect(f.responseComments.size).toBe(1);
    expect(checkSummaries).toHaveLength(1);
    for (const body of [[...f.responseComments.values()][0].body, ...checkSummaries]) {
      expect(body).toContain(error.body);
      expect(body).not.toContain(warning.body);
    }
  }, 25_000);

  it("stops a stored publication retry when summary permission is removed", async () => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    let summaryAttempts = 0;
    f.setSupplementalProviderFetch(async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/issues/418/comments") && ++summaryAttempts === 1) {
        await f.management.saveConfiguration(f.endpoint.id, {
          expectedRevision: config.revision,
          configuration: {
            ...config.configuration,
            defaults: { ...config.configuration.defaults, publishSummary: false },
          },
        }, "owner-user");
        return new Response("Temporary provider failure", { status: 503, headers: { "retry-after": "1" } });
      }
      return f.provider(input, init);
    });
    const finding = {
      key: "outside", path: "src/math.ts", line: 99, side: "RIGHT",
      severity: "error", category: "correctness", body: "Finding outside the available diff.",
    };
    await expect(f.service.execute(f.session, "submit_review", { ...f.assessment, findings: [finding] }, "revoked"))
      .resolves.toMatchObject({ status: "cancelled", receipt: { code: "authorization_changed", retryable: false } });
    expect((await f.action()).status).toBe("cancelled");
    expect(summaryAttempts).toBe(1);
    expect(f.responseComments.size).toBe(0);
    expect(f.writes).toHaveLength(0);
  }, 25_000);
});
