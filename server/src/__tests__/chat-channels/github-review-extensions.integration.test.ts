import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  chatActions,
  chatGitHubConfigurations,
  companies,
  heartbeatRuns,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolCatalogEntries,
} from "@paperclipai/db";
import {
  MAX_GITHUB_REVIEW_EXTENSION_CHARS,
  type GitHubReviewAssessment,
  type GitHubReviewExtensionRequest,
  type GitHubReviewExtensionResult,
} from "@paperclipai/shared";
import { githubReviewExtensionLink, githubReviewExtensionService, type GitHubReviewExtensionWorkers } from "../../services/chat-channels/github/review-extensions.js";
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { githubBotToolsForSession } from "../../services/chat-github-tools.js";
import { PluginWorkerUnavailableError } from "../../services/plugin-worker-unavailable-error.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github review extensions", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const { publicationRetryFixture } = createGitHubReviewHarness(h, gh);
  const { readChatGitHubReviewsByEndpointId, chatWakeContext } = h;

  const extensionKey = "acme.walkthrough";
  const extensionPath = "src/math.ts";

  async function extensionFixture() {
    const f = await publicationRetryFixture();
    const [plugin] = await db.insert(plugins).values({
      pluginKey: extensionKey, packageName: "@acme/walkthrough", version: "1.0.0", categories: ["automation"], status: "ready", installOrder: 1,
      manifestJson: { id: extensionKey, apiVersion: 1, version: "1.0.0", displayName: "Walkthrough", description: "Fixture", author: "Acme",
        categories: ["automation"], capabilities: ["github.reviews.extend"], entrypoints: { worker: "dist/worker.js" } },
    }).returning();
    onTestFinished(async () => { await db.delete(plugins).where(eq(plugins.id, plugin.id)); });
    await db.insert(pluginConfig).values({ pluginId: plugin.id, companyId: f.companyId, configJson: {} });
    const respond = vi.fn(async (request: GitHubReviewExtensionRequest): Promise<GitHubReviewExtensionResult> => {
      if (request.phase === "instructions") return { instructions: "Send { note }" };
      if (request.phase === "publish") return { link: { label: "Open walkthrough", url: `https://viewer.example.test/${request.headSha}` } };
      const input = request.input as { note?: string } | undefined;
      return input?.note ? { value: { note: input.note, patch: request.files[0].patch } } : { rejected: "The note is missing." };
    });
    const worker = { running: true };
    const timeouts: Record<string, number> = {};
    const workers = {
      isRunning: () => worker.running,
      getWorker: () => ({ supportedMethods: ["extendGitHubReview"] }),
      call: (_pluginId: string, _method: string, request: GitHubReviewExtensionRequest, timeoutMs: number) => {
        timeouts[request.phase] = timeoutMs;
        return respond(request);
      },
    } as unknown as GitHubReviewExtensionWorkers;
    const service = githubChatReviewService(db, f.providerFetch, undefined, workers);
    const submit = (session = f.session, assessment: Record<string, unknown> = f.assessment, extensions: unknown = { [extensionKey]: { note: "Sum" } }, id?: string) =>
      service.execute(session, "submit_review", { ...assessment, extensions }, id);
    const phases = () => respond.mock.calls.map(([request]) => request.phase);
    const summary = () => [...f.responseComments.values()][0]?.body;
    return { f, plugin, respond, worker, workers, timeouts, service, submit, phases, summary };
  }

  it("stores the plugin's validated value and links it from the one review summary", async () => {
    const { f, service, submit, respond, summary, timeouts } = await extensionFixture();
    const tool = (await githubBotToolsForSession(db, f.session)).find(item => item.upstreamToolName === "submit_review");
    expect(tool?.parametersSchema).toHaveProperty("properties.extensions");
    expect(await service.execute(f.session, "begin_review", { reviewedCommit: f.head }))
      .toMatchObject({ extensionInstructions: { [extensionKey]: "Send { note }" } });
    const finding = { key: "sum", path: extensionPath, line: 1, side: "RIGHT", severity: "error", category: "correctness", body: "Private finding text" };
    expect(await submit(f.session, { ...f.assessment, findings: [finding] }, { [extensionKey]: { note: "Sum", extra: "dropped" }, "other.plugin": { any: 1 } }))
      .toMatchObject({ status: "processed", score: 3 });
    const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
    expect(review.assessment?.extensions).toEqual({ [extensionKey]: { note: "Sum", patch: "@@ -1 +1 @@\n-old\n+new" } });
    expect(f.responseComments.size).toBe(1);
    expect(summary()).toContain(f.assessment.summary);
    expect(summary()).toContain(`[Open walkthrough](https://viewer.example.test/${f.head})`);
    expect(respond.mock.calls.at(-1)?.[0]).toMatchObject({ phase: "publish", companyId: f.companyId, pullNumber: 418 });
    expect(JSON.stringify(respond.mock.calls)).not.toContain("Private finding text");
    expect((await f.action()).payload.parameters).not.toHaveProperty("extensions");
    const shown = [await f.management.review(f.endpoint.id, review.id), ...await f.management.reviews(f.endpoint.id)];
    expect(shown.map(row => row.assessment?.summary)).toEqual([f.assessment.summary, f.assessment.summary]);
    for (const row of shown) expect(row.assessment).not.toHaveProperty("extensions");
    const metadata = await service.execute(f.session, "read_pull_request", { section: "metadata" });
    expect(metadata).toMatchObject({ previousAssessment: { reviewedCommit: f.head, assessment: { summary: f.assessment.summary } } });
    expect(metadata).not.toHaveProperty("previousAssessment.assessment.extensions");
    expect(timeouts).toEqual({ instructions: 2_000, prepare: 5_000, publish: 10_000 });
  });

  it("asks the agent to correct a rejected extension and accepts the correction", async () => {
    const { f, submit, summary } = await extensionFixture();
    await expect(submit(f.session, f.assessment, {})).rejects.toMatchObject({
      status: 400, message: expect.stringMatching(/acme\.walkthrough.*The note is missing\.[\s\S]*Send \{ note \}/),
    });
    expect(summary() ?? "").not.toContain(f.assessment.summary);
    expect(await submit()).toMatchObject({ status: "processed" });
    expect(summary()).toContain("[Open walkthrough]");
  });

  it.each(["prepare", "publish"] as const)("publishes the review without a link when the plugin fails in %s", async phase => {
    const { f, submit, respond, summary } = await extensionFixture();
    const answer = respond.getMockImplementation()!;
    respond.mockImplementation(async request => { if (request.phase === phase) throw new Error("plugin failure"); return answer(request); });
    expect(await submit()).toMatchObject({ status: "processed", score: 3 });
    expect(summary()).toContain(f.assessment.summary);
    expect(summary()).not.toContain("viewer.example.test");
  });

  it.each([
    ["stops", (worker: { running: boolean }) => { worker.running = false; }, true],
    ["starts", (worker: { running: boolean }) => { worker.running = true; }, false],
  ] as const)("accepts an identical resubmission after the plugin %s", async (_name, change, initiallyRunning) => {
    const { f, submit, worker } = await extensionFixture();
    worker.running = initiallyRunning;
    await submit();
    change(worker);
    expect(await submit()).toMatchObject({ status: "processed" });
    const [review, ...others] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
    expect(others).toEqual([]);
    expect(Boolean(review.assessment?.extensions)).toBe(initiallyRunning);
  });

  it("keeps the first accepted extension when the same review is resubmitted with another", async () => {
    const { f, submit, phases } = await extensionFixture();
    await submit();
    expect(await submit(f.session, f.assessment, { [extensionKey]: { note: "Rewritten" } })).toMatchObject({ status: "processed" });
    expect(phases().filter(phase => phase === "prepare")).toHaveLength(1);
    const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
    expect(review.assessment?.extensions).toMatchObject({ [extensionKey]: { note: "Sum" } });
  });

  const nested = () => { let value: unknown = 1; for (let depth = 0; depth < 20_000; depth++) value = [value]; return value; };
  it.each([
    ["too large", () => "x".repeat(MAX_GITHUB_REVIEW_EXTENSION_CHARS), false],
    ["with a NUL character", () => "a\u0000b", false],
    ["with half a surrogate pair", () => "a\ud83d", false],
    ["nested too deeply", nested, false],
    ["that only spells an escape", () => "\\u0000 😀", true],
  ])("publishes the review when a plugin returns a value %s (stored: %s)", async (_name, value, stored) => {
    const { f, submit, respond } = await extensionFixture();
    const answer = respond.getMockImplementation()!;
    respond.mockImplementation(async request => request.phase === "prepare" ? { value: value() } : answer(request));
    expect(await submit()).toMatchObject({ status: "processed" });
    const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
    expect(review.assessment?.extensions).toEqual(stored ? { [extensionKey]: value() } : undefined);
  });

  it("sends paths without patches when the diff is too large", async () => {
    const { f, submit, respond } = await extensionFixture();
    f.setSupplementalProviderFetch(async (input, init) => String(input).includes("/files?")
      ? Response.json([{ filename: extensionPath, patch: `@@ -1 +1 @@\n+${"x".repeat(4_000_000)}` }])
      : f.provider(input, init));
    await submit();
    expect(respond.mock.calls.map(([request]) => request).find(request => request.phase === "prepare"))
      .toMatchObject({ patchesOmitted: true, files: [{ path: extensionPath, patch: undefined }] });
  });

  it("stops waiting for a plugin that never starts", async () => {
    const { f, service, submit, respond, summary } = await extensionFixture();
    const answer = respond.getMockImplementation()!;
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    respond.mockImplementation(async request => {
      if (request.phase !== "publish") return answer(request);
      vi.setSystemTime(Date.now() + 60_000);
      throw new PluginWorkerUnavailableError({ pluginId: "fixture", workerStatus: "crashed", message: "down" });
    });
    expect(await submit()).toMatchObject({ status: "failed", receipt: { retryable: true } });
    for (const status of ["failed", "processed"]) {
      const action = await f.action();
      await db.update(chatActions).set({ result: { ...action.result, retryAt: new Date(0).toISOString() } }).where(eq(chatActions.id, action.id));
      await service.processPending();
      expect((await f.action()).status).toBe(status);
    }
    expect(summary()).toContain(f.assessment.summary);
    expect(summary()).not.toContain("viewer.example.test");
  });

  it("never calls a plugin for an inline reply", async () => {
    const { f, workers, phases } = await extensionFixture();
    const source = { endpoint: f.endpoint, repository: "acme/app", repositoryId: "1", number: 418, replyId: "55",
      policy: { publishSummary: true, publishInline: true, minimumCommentSeverity: "info" as const } };
    const extensions = githubReviewExtensionService(db, workers);
    const assessment = { ...f.assessment, extensions: { [extensionKey]: { note: "Sum" } } } as GitHubReviewAssessment;
    expect(await extensions.instructions(source, f.head)).toEqual({});
    expect(await extensions.prepare(source, assessment, new Map())).toBeUndefined();
    expect(await extensions.publish(source, assessment, {}, 0)).toEqual({ links: {} });
    expect(phases()).toEqual([]);
    expect(await extensions.instructions({ ...source, replyId: null }, f.head)).toHaveProperty("extensionInstructions");
  });

  it("waits for a starting plugin, then keeps its link when a later step is retried without the plugin", async () => {
    const { f, plugin, service, submit, respond, summary } = await extensionFixture();
    const answer = respond.getMockImplementation()!;
    let starting = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    respond.mockImplementation(async request => {
      if (request.phase !== "publish" || !starting) return answer(request);
      vi.setSystemTime(Date.now() + 60_000);
      throw new PluginWorkerUnavailableError({ pluginId: "fixture", workerStatus: null, message: "starting" });
    });
    const retryNow = async () => {
      const action = await f.action();
      await db.update(chatActions).set({ result: { ...action.result, retryAt: new Date(0).toISOString() } }).where(eq(chatActions.id, action.id));
      await service.processPending();
      return f.action();
    };
    expect(await submit()).toMatchObject({ status: "failed", receipt: { retryable: true } });
    expect(summary() ?? "").not.toContain(f.assessment.summary);
    starting = false;
    let failCheck = true;
    f.setSupplementalProviderFetch(async (input, init) => {
      if (failCheck && String(input).includes("/check-runs") && init?.method) return new Response("{}", { status: 503 });
      return f.provider(input, init);
    });
    expect((await retryNow()).result).toMatchObject({ retryable: true, extensionLinks: { [extensionKey]: { label: "Open walkthrough" } } });
    expect(summary()).toContain("[Open walkthrough]");
    await db.update(plugins).set({ status: "error" }).where(eq(plugins.id, plugin.id));
    failCheck = false;
    expect((await retryNow()).status).toBe("processed");
    expect(summary()).toContain("[Open walkthrough]");
  });

  it.each([
    ["only another company saved a configuration", async ({ plugin }: Awaited<ReturnType<typeof extensionFixture>>) => {
      const [other] = await db.insert(companies).values({ name: "Other", issuePrefix: `O${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
      await db.update(pluginConfig).set({ companyId: other.id }).where(eq(pluginConfig.pluginId, plugin.id));
    }],
    ["the plugin is not ready", async ({ plugin }: Awaited<ReturnType<typeof extensionFixture>>) => {
      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, plugin.id));
    }],
    ["summaries are off", async ({ f }: Awaited<ReturnType<typeof extensionFixture>>) => {
      const [saved] = await db.select().from(chatGitHubConfigurations).where(eq(chatGitHubConfigurations.endpointId, f.endpoint.id));
      const off = { publishSummary: false };
      await db.update(chatGitHubConfigurations).set({ configuration: { ...saved.configuration,
        defaults: { ...saved.configuration.defaults, ...off },
        repositories: Object.fromEntries(Object.entries(saved.configuration.repositories).map(([id, policy]) => [id, { ...policy, ...off }])),
      } }).where(eq(chatGitHubConfigurations.endpointId, f.endpoint.id));
    }],
    ["the company disabled the plugin", async ({ plugin, f }: Awaited<ReturnType<typeof extensionFixture>>) => {
      await db.insert(pluginCompanySettings).values({ pluginId: plugin.id, companyId: f.companyId, enabled: false });
    }],
    ["the plugin lacks the capability", async ({ plugin }: Awaited<ReturnType<typeof extensionFixture>>) => {
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson, capabilities: [] } }).where(eq(plugins.id, plugin.id));
    }],
    ["the reviewed tool schema predates extensions", async ({ f }: Awaited<ReturnType<typeof extensionFixture>>) => {
      await db.update(toolCatalogEntries).set({ inputSchema: { type: "object", properties: {} } })
        .where(and(eq(toolCatalogEntries.connectionId, f.endpoint.connectionId), eq(toolCatalogEntries.name, "github_bot:submit_review")));
    }],
    ["the review is incomplete", async ({ f }: Awaited<ReturnType<typeof extensionFixture>>) => { f.assessment.complete = false; }],
  ])("never sends a diff to the plugin when %s", async (_name, arrange) => {
    const fixture = await extensionFixture();
    await arrange(fixture);
    expect(await fixture.submit(fixture.f.session, fixture.f.assessment, {})).toMatchObject({ status: "processed" });
    expect(fixture.phases()).toEqual([]);
  });

  it("refreshes the extension and the same summary when a fix moves the head", async () => {
    const { f, service, submit, summary, respond } = await extensionFixture();
    await submit();
    const [commentId] = f.responseComments.keys();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));

    const head = "c".repeat(40);
    const delivery = randomUUID();
    const user = { id: 42, login: "octocat", type: "User" };
    const pull = { number: 418, title: "Addition", body: "", state: "open", draft: false, user, labels: [],
      base: { sha: "a".repeat(40), ref: "master" }, head: { sha: head } };
    f.setSupplementalProviderFetch(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/pulls/418")) return Response.json(pull);
      if (url.includes("/files?")) return Response.json([{ filename: extensionPath, patch: "@@ -1 +4 @@\n-old\n+fixed" }]);
      return f.provider(input, init);
    });
    const response = await f.channelService.handleWebhook(f.endpoint.publicId, "github", gh.signedGitHubWebhookRequest({
      event: "pull_request", delivery, webhookSecret: f.webhookSecret,
      payload: { action: "synchronize", before: f.head, after: head, installation: { id: 2468 }, sender: user,
        repository: { id: 97531, full_name: "paperclipai/paperclip", name: "paperclip", owner: { id: 1357, login: "paperclipai" } }, pull_request: pull },
    }));
    expect(response.status).toBe(202);
    await expect.poll(async () => (await readChatGitHubReviewsByEndpointId(f.endpoint.id)).map(r => r.headSha)).toContain(head);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
      status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
        endpointId: f.endpoint.id, issueId: f.conversation.issueId, provider: "github", providerMessageId: `pr-event:${delivery}`,
      }) }).returning();
    const session = { ...f.session, runId: run.id };
    const metadata = await service.execute(session, "read_pull_request", { section: "metadata" });
    expect(metadata).toMatchObject({ previousAssessment: { reviewedCommit: f.head, assessment: { summary: f.assessment.summary } } });
    expect(metadata).not.toHaveProperty("previousAssessment.assessment.extensions");
    await service.execute(session, "begin_review", { reviewedCommit: head });
    const updated = { ...f.assessment, reviewedCommit: head, score: 5, summary: "Overflow fixed" };
    await expect(submit(session, updated, {})).rejects.toThrow("Resubmit this review");
    expect(summary()).not.toContain(updated.summary);
    await submit(session, updated, { [extensionKey]: { note: "Guarded" } });
    expect(respond.mock.calls.at(-1)?.[0]).toMatchObject({ phase: "publish", headSha: head, value: { note: "Guarded", patch: "@@ -1 +4 @@\n-old\n+fixed" } });
    expect([...f.responseComments.keys()]).toEqual([commentId]);
    expect(summary()).toContain(`https://viewer.example.test/${head}`);
    expect(summary()).not.toContain(f.head);
  });

  it.each([
    { label: "Open", url: "https://h.example/a)**APPROVED**[x](https://evil.example/y" },
    { label: "Open](https://evil.example)", url: "https://h.example/a" },
    { label: "@team", url: "https://h.example/a" },
    { label: "Open", url: "http://h.example/a" },
    { label: "Open", url: "https://user:pass@h.example/a" },
    { label: "Open", url: "https://h.example/a?token=1" },
    { label: "Open", url: "https://localhost/a" },
    { label: "Open", url: "https://h.example/a#token" },
    { label: "x".repeat(61), url: "https://h.example/a" },
    { label: "Debug", url: "https://h.example/a" },
    { label: "Open" },
  ])("refuses an unsafe extension link: $label $url", link => {
    expect(githubReviewExtensionLink(link)).toBeNull();
  });
});
