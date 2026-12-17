import { randomUUID } from "node:crypto";
import { trace, type Span } from "@opentelemetry/api";
import { and, asc, eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  chatActions,
  chatDeliveries,
  chatEndpoints,
  chatGitHubReviews,
  companySkills,
  companies,
  heartbeatRuns,
  issueComments,
  issues,
  toolCatalogEntries,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
// Opt-in private physical candidate; normal CI uses the staged pinned package.
vi.mock("@chat-adapter/telegram", async (importOriginal) => {
  const candidate = process.env.PAPERCLIP_TELEGRAM_STOP_ADAPTER_MODULE;
  return candidate ? import(/* @vite-ignore */ candidate) : importOriginal();
});
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { githubAutomaticReviewEvent } from "../../services/chat-github-events.js";
import { githubResponseCommentService } from "../../services/chat-github-response-comments.js";
import { githubBotToolsForSession } from "../../services/chat-github-tools.js";
import { formatAssignedToolGatewayError } from "../../services/native-runtime/assigned-mcp-tools.js";
import { ToolGatewayHttpError } from "../../services/tool-gateway.js";
import { resolveRunScopedMentionedSkillKeys } from "../../services/heartbeat/run-preparation.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { conflict } from "../../errors.js";
import { registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github review publications", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const rev = createGitHubReviewHarness(h, gh);
  const {
    seedCompany,
    readChatConversationsByEndpointId,
    readIssueCommentsByIssueId,
    readChatActionsById,
    readChatGitHubReviewsByEndpointId,
    chatWakeContext,
    deliverMessage,
  } = h;
  const {
    reviewBotFixture,
    subscribedGitHubFixture,
    addPeerGitHubBot,
    toolReplyFixture,
    publicationRetryFixture,
  } = rev;

  describe("GitHub agent review publications", () => {
    it.each([
      ["closed", "e", "already merged or closed, so no review is needed", "finish the task as done"],
      ["closed", "f", "already merged or closed, so no review is needed", "finish the task as done"],
      ["open", "e", "this review is no longer needed", "finish the task as done"],
      ["received", "e", "a newer automatic review request for that commit was received", "leave the task open while Paperclip processes that request"],
    ] as const)("tells a superseded automatic review to stop without waiting on a person: %s, requested head %s",
      async (state, requestedHead, reason, ending) => {
      const f = await toolReplyFixture("github:paperclipai/paperclip:418");
      const [delivery] = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, f.endpoint.id));
      const context = githubAutomaticReviewEvent({ action: "opened", repository: { id: 97531, full_name: "paperclipai/paperclip" },
        sender: { id: 42, login: "octocat" }, pull_request: { number: 418, title: "Review", body: "", draft: false,
          base: { sha: "a".repeat(40), ref: "master" }, head: { sha: requestedHead.repeat(40) }, user: { id: 42, login: "octocat" }, labels: [] } },
      randomUUID())!;
      await db.update(chatDeliveries).set({ normalizedEvent: { ...delivery.normalizedEvent, githubAutomatic: { context } } })
        .where(eq(chatDeliveries.id, delivery.id));
      if (state === "received") await db.insert(chatDeliveries).values({ companyId: delivery.companyId, endpointId: delivery.endpointId,
        conversationId: delivery.conversationId, providerEventId: `newer-${randomUUID()}`, deduplicationKey: `newer-${randomUUID()}`,
        eventKind: delivery.eventKind, state: "received", createdAt: new Date(delivery.createdAt.getTime() + 60_000),
        normalizedEvent: { ...delivery.normalizedEvent, githubAutomatic: { context: { ...context, headSha: "f".repeat(40) } } } });
      f.setSupplementalProviderFetch(async input => String(input).endsWith("/pulls/418")
        ? Response.json({ number: 418, title: "Fix", body: null, state: state === "received" ? "open" : state, draft: false, head: { sha: "f".repeat(40) },
          base: { sha: "a".repeat(40), ref: "master" }, user: { id: 42, login: "octocat", type: "User" }, labels: [] })
        : undefined);
      const stop = vi.fn();
      const error = await githubChatReviewService(db, f.providerFetch, stop).execute(f.session, "read_pull_request", { section: "metadata" })
        .then(() => null, (caught: unknown) => caught as { message: string; details?: Record<string, unknown> });
      expect(error?.message).toContain(reason);
      expect(error?.message).toContain(ending);
      if (state === "received") expect(error?.message).not.toContain("finish the task as done");
      if (requestedHead === "f") expect(error?.message).not.toContain("older pull request head");
      expect(error?.message).not.toContain("An authorized person can request");
      expect(error?.details).toMatchObject({ reasonCode: "github_review_superseded", pullRequestClosed: state === "closed",
        newerReviewQueued: false });
      expect(stop).not.toHaveBeenCalled();
    });

    it.each(["dispatch", "retry"] as const)("stops the stale run and preserves the replacement wake (%s)", async outcome => {
      const f = await toolReplyFixture("github:paperclipai/paperclip:418");
      const [delivery] = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, f.endpoint.id));
      const currentHead = "f".repeat(40);
      const context = githubAutomaticReviewEvent({ action: "opened", repository: { id: 97531, full_name: "paperclipai/paperclip" },
        sender: { id: 42, login: "octocat" }, pull_request: { number: 418, title: "Review", body: "", draft: false,
          base: { sha: "a".repeat(40), ref: "master" }, head: { sha: "e".repeat(40) }, user: { id: 42, login: "octocat" }, labels: [] } },
      randomUUID())!;
      await db.update(chatDeliveries).set({ normalizedEvent: { ...delivery.normalizedEvent, githubAutomatic: { context } } })
        .where(eq(chatDeliveries.id, delivery.id));
      const heartbeat = heartbeatService(db);
      const adapterType = `github-review-stop-test-${randomUUID()}`;
      const execute = vi.fn(async (_input: { runId: string }) => ({
        exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Checked the replacement head",
      }));
      registerServerAdapter({ type: adapterType, supportsLocalAgentJwt: false, execute,
        testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }) });
      vi.stubEnv("PAPERCLIP_API_URL", "https://paperclip.example.test");
      onTestFinished(async () => {
        await heartbeat.drainActiveRunExecutions();
        unregisterServerAdapter(adapterType);
        vi.unstubAllEnvs();
      });
      await db.update(companies).set({ defaultResponsibleUserId: "owner-user" }).where(eq(companies.id, f.companyId));
      await db.update(agents).set({ adapterType, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } })
        .where(eq(agents.id, f.assignedAgentId));
      await db.update(heartbeatRuns).set({ runtimeMode: "legacy", startedAt: new Date(),
        // With no retained stop proof, the release path must leave the
        // replacement for the inbound owner to reconsider.
        resultJson: outcome === "dispatch" ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } : null })
        .where(eq(heartbeatRuns.id, f.run.id));
      await db.update(issues).set({ status: "in_progress", executionRunId: f.run.id,
        executionAgentNameKey: "maya", executionLockedAt: new Date() }).where(eq(issues.id, f.session.issueId));
      // Select the independent wake path used when an automatic replacement
      // queues behind a native turn. The fixture uses a local fake adapter.
      f.wakeup.mockImplementation((agentId, options) => heartbeat.wakeup(agentId, { ...options, allowRunCoalescing: false }));
      const pull = { number: 418, title: "Review", body: "", state: "open", draft: false,
        base: { sha: "a".repeat(40), ref: "master" }, head: { sha: currentHead }, user: { id: 42, login: "octocat" }, labels: [] };
      f.setSupplementalProviderFetch(async input => String(input).endsWith("/pulls/418")
        ? Response.json(pull)
        : undefined);
      const request = gh.signedGitHubWebhookRequest({ event: "pull_request", delivery: randomUUID(), webhookSecret: f.webhookSecret,
        payload: { action: "synchronize", installation: { id: 2468 },
          repository: { id: 97531, full_name: "paperclipai/paperclip", name: "paperclip", owner: { id: 1357, login: "paperclipai" } },
          sender: { id: 42, login: "octocat" }, pull_request: pull } });
      expect((await f.service.handleWebhook(f.endpoint.publicId, "github", request)).status).toBe(202);
      const readWake = async () => (await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, f.assignedAgentId))).find(row => row.status === "deferred_issue_execution");
      await expect.poll(readWake, { timeout: 10_000 }).toMatchObject({ status: "deferred_issue_execution", runId: null });
      const wake = (await readWake())!;
      for (const stop of [
        vi.fn(async () => { throw conflict("Provider Stop is pending", { code: "native_stop_pending" }); }),
        vi.fn(async () => null),
      ]) {
        const review = githubChatReviewService(db, f.providerFetch, stop);
        await expect(review.execute(f.session, "read_pull_request", { section: "metadata" }))
          .rejects.toMatchObject({ details: { reasonCode: "github_review_superseded", newerReviewQueued: true } });
        expect(stop).toHaveBeenCalledExactlyOnceWith(f.run.id);
        expect(await readWake()).toMatchObject({ id: wake.id, status: "deferred_issue_execution", runId: null });
      }
      const requestAnotherModelStep = vi.fn();
      if (outcome === "retry") {
        f.wakeup.mockImplementation(async () => { throw conflict("Wake owner busy", { code: "wake_owner_busy" }); });
      }
      const stopSupersededRun = vi.fn((runId: string) => heartbeat.cancelRun(runId, "Replacement review queued", {
        expectedStatus: "running", errorCode: "github_review_superseded", suppressImmediateRecovery: true,
      }));
      const service = githubChatReviewService(db, f.providerFetch, stopSupersededRun);
      const readReview = () => service.execute(f.session, "read_pull_request", { section: "metadata" });
      await expect(readReview().catch(async error => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
        if (run.status === "running") requestAnotherModelStep();
        throw error;
      })).rejects.toMatchObject({ details: { reasonCode: "github_review_superseded", newerReviewQueued: true } });
      expect(requestAnotherModelStep).not.toHaveBeenCalled();
      expect(stopSupersededRun).toHaveBeenCalledExactlyOnceWith(f.run.id);
      await expect(readReview()).rejects.toThrow("no longer authorized");
      expect(stopSupersededRun).toHaveBeenCalledTimes(1);
      const replacementRuns = async () => (await db.select().from(heartbeatRuns)
        .where(eq(heartbeatRuns.wakeupRequestId, wake.id))).map(run => run.status);
      if (outcome === "retry") {
        const saved = await readWake();
        expect(saved).toMatchObject({ id: wake.id, status: "deferred_issue_execution", runId: null, error: "wake_owner_busy",
          payload: { chatResume: { attempts: 1, reason: "wake_owner_busy" } } });
        expect(Date.parse(String((saved?.payload?.chatResume as { nextAttemptAt: string }).nextAttemptAt))).toBeGreaterThan(Date.now());
        expect(await replacementRuns()).toEqual([]);
        expect(execute).not.toHaveBeenCalled();
      } else {
        await expect.poll(replacementRuns, { timeout: 30_000 }).toEqual(["succeeded"]);
        expect(execute).toHaveBeenCalledTimes(1);
      }
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.session.issueId));
      expect(["done", "cancelled"]).not.toContain(issue.status);
    }, 60_000);

    it("loads only the current configured instruction skills, never provider links or another company", async () => {
      const f = await reviewBotFixture();
      const other = await seedCompany();
      const skill = async (name: string, companyId = f.companyId) => db.insert(companySkills).values({
        companyId, key: `company/${companyId}/${name}`, slug: name, name, markdown: `# ${name}`,
      }).returning().then((rows) => rows[0]);
      const common = await skill("common");
      const mention = await skill("mention");
      const next = await skill("next");
      const injected = await skill("injected");
      const foreign = await skill("foreign", other.companyId);
      // Use the production link format, including the slash picker identity.
      const { buildSkillMentionHref } = await import("@paperclipai/shared");
      const ref = (s: typeof common) => `[/skill](${buildSkillMentionHref(s.id, s.slug)})`;
      const saved = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, { expectedRevision: saved.revision, configuration: {
        ...saved.configuration, defaults: { ...saved.configuration.defaults,
          instructions: `Use ${ref(common)}.`,
          prompts: { ...saved.configuration.defaults.prompts, mention: `Use ${ref(mention)}.`, opened: ref(injected) },
        },
      } }, "owner-user");
      const thread = makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:issue:419" }).thread;
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
        trigger: "mention", message: makeMessage({ id: "41901", text: `@${f.endpoint.botUsername} ${ref(injected)}`, userId: "42", userName: "octocat", mentioned: true }) });
      const [conversation] = await readChatConversationsByEndpointId(f.endpoint.id);
      const [comment] = await readIssueCommentsByIssueId(conversation.issueId!);
      const args = { db, companyId: f.companyId, issueId: conversation.issueId!, commentIds: [comment.id] };
      expect(await resolveRunScopedMentionedSkillKeys(args)).toEqual([common.key, mention.key]);
      expect(comment.body).toContain(ref(common));
      expect(comment.body).toContain(ref(mention));
      expect(comment.body).toContain(ref(injected)); // Present as untrusted context, never assigned.
      expect(await resolveRunScopedMentionedSkillKeys({ ...args, companyId: other.companyId })).toEqual([]);
      const changed = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, { expectedRevision: changed.revision, configuration: {
        ...changed.configuration, defaults: { ...changed.configuration.defaults, instructions: ref(next),
          prompts: { ...changed.configuration.defaults.prompts, comment: "Answer briefly." },
        },
      } }, "owner-user");
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
        trigger: "subscribed_message", message: makeMessage({ id: "41902", text: ref(injected), userId: "42", userName: "octocat" }) });
      const all = await readIssueCommentsByIssueId(conversation.issueId!).orderBy(asc(issueComments.createdAt));
      expect(all).toHaveLength(2);
      expect(await resolveRunScopedMentionedSkillKeys({ ...args, commentIds: [all[1].id] })).toEqual([next.key]);
      // A later event must not change the snapshot for a queued older wake.
      expect(await resolveRunScopedMentionedSkillKeys(args)).toEqual([common.key, mention.key]);
      expect(await resolveRunScopedMentionedSkillKeys({ ...args, commentIds: all.map((c) => c.id) })).toEqual(expect.arrayContaining([common.key, mention.key, next.key]));
      expect(await resolveRunScopedMentionedSkillKeys({ ...args, commentIds: [] })).toEqual([next.key]);
      const invalid = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, { expectedRevision: invalid.revision, configuration: {
        ...invalid.configuration, defaults: { ...invalid.configuration.defaults, instructions: ref(foreign) },
      } }, "owner-user");
      // Instructions are captured on admission; changing configuration must
      // not change the already admitted wake above.
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
        trigger: "subscribed_message", message: makeMessage({ id: "41903", text: "Check again", userId: "42", userName: "octocat" }) });
      await expect(resolveRunScopedMentionedSkillKeys({ ...args, commentIds: [] })).rejects.toThrow("referenced skill is unavailable");
    });

    it.each([
      "github:paperclipai/paperclip:issue:419",
      "github:paperclipai/paperclip:419",
      "github:paperclipai/paperclip:419:rc:41899",
    ])("suppresses subscribed GitHub comments for another connected bot in %s", async threadId => {
      const f = await subscribedGitHubFixture(threadId);
      await addPeerGitHubBot(f);
      const wakeCount = f.wakeup.mock.calls.length;
      const reactionsBefore = [...(f.runtime.endpoints.get(f.endpoint.id)?.reactions ?? [])];
      const message = makeMessage({ id: "41902", text: "@GONZO[bot] tell me a joke", userId: "42", userName: "octocat" });
      const send = () => deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread: f.thread, trigger: "subscribed_message", message });
      await send(); await send();
      const rows = await db.select().from(chatDeliveries).where(and(eq(chatDeliveries.endpointId, f.endpoint.id), eq(chatDeliveries.providerEventId, `${threadId}:41902`)));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: "filtered", principalId: null, redactedError: "GitHub message explicitly addresses a different recipient" });
      expect(rows[0].normalizedEvent).toHaveProperty("filtering.contentRetained", false);
      expect(JSON.stringify(rows[0].normalizedEvent)).not.toContain("tell me a joke");
      expect(await readIssueCommentsByIssueId(f.conversation.issueId!)).toHaveLength(1);
      expect(f.wakeup).toHaveBeenCalledTimes(wakeCount);
      expect(f.runtime.endpoints.get(f.endpoint.id)?.reactions).toEqual(reactionsBefore);
      expect(f.responseWrites).toHaveLength(0);
      expect(await f.service.listActivity(f.endpoint.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "filtered", detail: "GitHub message explicitly addresses a different recipient" }),
      ]));
    });

    it("admits a GitHub request explicitly addressed to both connected bots", async () => {
      const f = await subscribedGitHubFixture();
      await addPeerGitHubBot(f);
      const wakeCount = f.wakeup.mock.calls.length;
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread: f.thread,
        trigger: "mention", message: makeMessage({ id: "41902", text: `@gonzo @${f.endpoint.botUsername} both help`, userId: "42", userName: "octocat", mentioned: true }) });
      expect(await readIssueCommentsByIssueId(f.conversation.issueId!)).toHaveLength(2);
      expect(f.wakeup).toHaveBeenCalledTimes(wakeCount + 1);
    });

    it("returns snapshot finding categories and publishes only accepted categories", async () => {
      const categories = ["custom-reliability"];
      const f = await publicationRetryFixture(categories);
      const begin = await f.service.execute(f.session, "begin_review", { reviewedCommit: f.head });
      expect(begin).toMatchObject({ findingCategories: categories });
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, { expectedRevision: config.revision,
        configuration: { ...config.configuration, defaults: { ...config.configuration.defaults, findingCategories: ["new-category"] } },
      }, "owner-user");
      expect(await f.service.execute(f.session, "begin_review", { reviewedCommit: f.head }))
        .toMatchObject({ findingCategories: categories });
      const finding = { key: "one", path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "invented", body: "Concrete issue" };
      await expect(f.service.execute(f.session, "submit_review", { ...f.assessment, findings: [finding] }, "bad-category"))
        .rejects.toThrow('Accepted finding categories: ["custom-reliability"]');
      expect(await f.action()).toBeUndefined();
      const result = await f.service.execute(f.session, "submit_review", { ...f.assessment,
        findings: [{ ...finding, category: categories[0] }],
      }, "accepted-category");
      expect(result).toMatchObject({ status: "processed" });
      const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
      expect(review.assessment?.findings[0].category).toBe(categories[0]);
      expect((await f.action()).status).toBe("processed");
      expect(await chatHistoryActionBlocks(db, (await f.action()).id)).toBe(false);
      expect(f.responseComments.size).toBe(1);
    });

    it("publishes one score heading when a newly configured bot submits a formatted summary", async () => {
      const f = await publicationRetryFixture();
      await db.update(chatEndpoints).set({ botDisplayName: "Fresh Review Bot" }).where(eq(chatEndpoints.id, f.endpoint.id));
      const submit = (await githubBotToolsForSession(db, f.session)).find(tool => tool.upstreamToolName === "submit_review")!;
      expect(submit.parametersSchema).toMatchObject({ properties: {
        summary: { description: expect.stringContaining("Review body only") },
        rationale: { description: expect.stringContaining("Do not repeat the summary") },
      } });
      const assessment = { ...f.assessment, summary: "## Fresh Review Bot — 2/5\n\n## Fresh Review Bot — 3/5\n\nAdvisory review\n\n### Findings\n\nKeep this section." };
      const result = await f.service.execute(f.session, "submit_review", assessment, "formatted-summary");
      expect(result).toMatchObject({ status: "processed", score: 3 });
      const body = [...f.responseComments.values()][0].body;
      expect(body).toMatch(/^## Fresh Review Bot — 3\/5\n\nAdvisory review/);
      expect(body.match(/^## Fresh Review Bot — /gm)).toHaveLength(1);
      expect(body).toContain("### Findings\n\nKeep this section.");
      expect(body).toContain(f.assessment.rationale);
      expect(body).toContain(`Reviewed commit: \`${f.head}\``);
      expect(f.responseComments.size).toBe(1);
      const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
      expect(review.assessment?.summary).toBe(assessment.summary);
    });

    it("rejects an oversized coverage note and publishes one at the advertised limit", async () => {
      const f = await publicationRetryFixture();
      vi.stubGlobal("fetch", f.providerFetch);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { createToolGatewayService } = await import("../../services/tool-gateway.js");
      const gateway = createToolGatewayService(db);
      const session = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
      const tool = (await githubBotToolsForSession(db, f.session)).find(tool => tool.upstreamToolName === "submit_review")!;
      expect(tool.parametersSchema).toMatchObject({ properties: {
        coverage: { properties: { limitations: { items: { maxLength: 256 } } } },
      } });

      const limitation = "Runtime verification was limited to the affected module. ".repeat(5).slice(0, 256);
      const submit = (note: string, idempotencyKey: string) => gateway.executeTool({
        sessionToken: session.token, tool: tool.name, idempotencyKey,
        parameters: { ...f.assessment, coverage: { ...f.assessment.coverage, limitations: [note] } },
      });
      await expect(submit(`${limitation}x`, "oversized-coverage")).rejects.toThrow(/coverage\.limitations\.0:.*256/);
      expect(await f.action()).toBeUndefined();

      await expect(submit(limitation, "valid-coverage")).resolves.toMatchObject({
        status: "completed", result: { data: { status: "processed", score: 3 } },
      });
      const [review] = await readChatGitHubReviewsByEndpointId(f.endpoint.id);
      expect(review.assessment?.coverage.limitations).toEqual([limitation]);
      expect((await f.action()).status).toBe("processed");
      expect([...f.responseComments.values()][0].body).toContain(limitation);
    });

    it("surfaces stable 4xx reason codes for submit_review coverage/validation refusals without exposing 5xx upstream errors", async () => {
      const f = await publicationRetryFixture();
      let failPullReadWith502 = false;
      const wrappedFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (failPullReadWith502 && url.includes("/pulls/")) {
          return new Response("upstream internal secret detail", { status: 502 });
        }
        if (url.includes("/files?")) {
          return Response.json([
            { filename: "src/math.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1,1 +1,2 @@\n+export const x = 1;" },
            { filename: "server/backend.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+export const y = 2;" },
          ]);
        }
        return f.providerFetch(input, init);
      };
      vi.stubGlobal("fetch", wrappedFetch);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { createToolGatewayService } = await import("../../services/tool-gateway.js");
      const gateway = createToolGatewayService(db);
      const session = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
      const tool = (await githubBotToolsForSession(db, f.session)).find(t => t.upstreamToolName === "submit_review")!;

      // 1. Complete assessment omitting a changed file -> 409 github_review_coverage_incomplete, prefixed for ACPX.
      const incompleteKey = randomUUID();
      const coverageError = await gateway.executeTool({
        sessionToken: session.token,
        tool: tool.name,
        idempotencyKey: incompleteKey,
        parameters: {
          ...f.assessment,
          complete: true,
          coverage: {
            reviewedPaths: ["src/math.ts"],
            omittedPaths: ["server/backend.ts"],
            limitations: ["Backend file out of scope."],
          },
        },
      }).catch((err) => err);
      expect(coverageError).toBeInstanceOf(ToolGatewayHttpError);
      expect(coverageError).toMatchObject({
        status: 409,
        reasonCode: "github_review_coverage_incomplete",
      });
      expect(coverageError.message).toContain("A complete assessment must cover every non-excluded changed file");
      const formattedCoverage = formatAssignedToolGatewayError(coverageError) as ToolGatewayHttpError;
      expect(formattedCoverage).toBeInstanceOf(ToolGatewayHttpError);
      expect(formattedCoverage.message).toMatch(/^github_review_coverage_incomplete: /);
      const [coverageInvocation] = await db
        .select()
        .from(toolInvocations)
        .where(and(eq(toolInvocations.companyId, f.companyId), eq(toolInvocations.idempotencyKey, incompleteKey)));
      expect(coverageInvocation).toMatchObject({ status: "failed", errorCode: "github_review_coverage_incomplete" });

      // 2. Schema validation failure -> 400 github_review_assessment_invalid, prefixed for ACPX.
      const invalidKey = randomUUID();
      const validationError = await gateway.executeTool({
        sessionToken: session.token,
        tool: tool.name,
        idempotencyKey: invalidKey,
        parameters: { ...f.assessment, score: 99 },
      }).catch((err) => err);
      expect(validationError).toBeInstanceOf(ToolGatewayHttpError);
      expect(validationError).toMatchObject({
        status: 400,
        reasonCode: "github_review_assessment_invalid",
      });
      const formattedValidation = formatAssignedToolGatewayError(validationError) as ToolGatewayHttpError;
      expect(formattedValidation.message).toMatch(/^github_review_assessment_invalid: /);

      // 3. Safety regression: 502 upstream response never leaks raw upstream body, and 5xx gateway errors stay unprefixed.
      failPullReadWith502 = true;
      const upstreamError = await gateway.executeTool({
        sessionToken: session.token,
        tool: tool.name,
        idempotencyKey: randomUUID(),
        parameters: f.assessment,
      }).catch((err) => err);
      failPullReadWith502 = false;
      expect(upstreamError).toBeInstanceOf(ToolGatewayHttpError);
      expect(upstreamError).toMatchObject({
        status: 422,
        reasonCode: "github_bot_operation_failed",
        details: { providerStatus: 502, retryable: true },
      });
      const formattedUpstream = formatAssignedToolGatewayError(upstreamError) as ToolGatewayHttpError;
      expect(formattedUpstream.message).not.toContain("upstream internal secret detail");
      const serverError = new ToolGatewayHttpError(502, "Internal upstream failure", "github_operation_rejected");
      expect(formatAssignedToolGatewayError(serverError)).toBe(serverError);

      // 4. Sibling success path: once coverage.reviewedPaths covers all changed files, submission succeeds.
      await expect(gateway.executeTool({
        sessionToken: session.token,
        tool: tool.name,
        idempotencyKey: randomUUID(),
        parameters: {
          ...f.assessment,
          coverage: { reviewedPaths: ["src/math.ts", "server/backend.ts"], omittedPaths: [], limitations: [] },
        },
      })).resolves.toMatchObject({
        status: "completed",
        result: { data: { status: "processed", score: 3 } },
      });
    });

    it("serves updated canonical submit_review guidance during discovery for pre-existing catalog entries without mutating permissions or quarantine", async () => {
      const f = await publicationRetryFixture();
      const [existing] = await db
        .select()
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.connectionId, f.endpoint.connectionId),
            eq(toolCatalogEntries.name, "github_bot:submit_review"),
          ),
        );
      expect(existing).toBeDefined();

      // Simulate an already-configured bot whose stored catalog entry predates this change.
      const reviewedSchema = { type: "object", properties: { reviewedCommit: { type: "string" } } };
      await db
        .update(toolCatalogEntries)
        .set({
          description: "Legacy submit_review description without complete: true guidance.",
          inputSchema: reviewedSchema,
        })
        .where(eq(toolCatalogEntries.id, existing!.id));

      const discovered = (await githubBotToolsForSession(db, f.session)).find(
        (tool) => tool.upstreamToolName === "submit_review",
      );
      expect(discovered).toBeDefined();
      expect(discovered!.catalogEntryId).toBe(existing!.id);
      expect(discovered!.description).toContain("complete: true");
      expect(discovered!.description).toContain("coverage.omittedPaths must be empty");
      expect(discovered!.description).toContain("complete: false");
      // Keep parametersSchema pinned to the reviewed catalog entry so it matches stored schemaHash.
      expect(discovered!.parametersSchema).toEqual(reviewedSchema);

      // Discovery must remain read-only on the catalog entry and respect quarantine.
      const [afterDiscovery] = await db
        .select()
        .from(toolCatalogEntries)
        .where(eq(toolCatalogEntries.id, existing!.id));
      expect(afterDiscovery!.status).toBe(existing!.status);
      expect(afterDiscovery!.reviewedByUserId).toBe(existing!.reviewedByUserId);
      expect(afterDiscovery!.quarantinedAt).toBeNull();

      await db
        .update(toolCatalogEntries)
        .set({ quarantinedAt: new Date() })
        .where(eq(toolCatalogEntries.id, existing!.id));
      const quarantinedDiscovery = (await githubBotToolsForSession(db, f.session)).find(
        (tool) => tool.upstreamToolName === "submit_review",
      );
      expect(quarantinedDiscovery).toBeUndefined();
    });

    it.each(["same_head", "new_head"] as const)("reuses one main GitHub PR comment across review requests: %s", async headCase => {
      const f = await publicationRetryFixture();
      await f.service.execute(f.session, "submit_review", f.assessment, "first-review");
      const originalId = [...f.responseComments.keys()][0];
      // Restart after a provider write whose shared receipt was lost. The
      // App-owned marker, rather than process memory, must recover the target.
      await db.update(chatActions).set({ result: null }).where(and(eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, "github_pr_response_comment")));
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
      const thread = makeThread({ channelId: "paperclipai/paperclip", id: f.conversation.externalThreadId }).thread;
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
        trigger: "mention", message: makeMessage({ id: "41802", text: "Review again", userId: "42", userName: "octocat", mentioned: true }) });
      await githubResponseCommentService(db, f.providerFetch).processPending();
      const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
          endpointId: f.endpoint.id, issueId: f.conversation.issueId, provider: "github", providerMessageId: "41802",
        }) }).returning();
      const session = { ...f.session, runId: next.id };
      const currentHead = headCase === "new_head" ? "c".repeat(40) : f.head;
      f.setSupplementalProviderFetch(async (input, init) => String(input).endsWith("/pulls/418")
        ? Response.json({ number: 418, state: "open", draft: false, head: { sha: currentHead },
          base: { sha: "a".repeat(40), ref: "master" }, user: { id: 42, login: "octocat", type: "User" }, labels: [] })
        : f.provider(input, init));
      await f.service.execute(session, "begin_review", { reviewedCommit: currentHead });
      await f.service.execute(session, "submit_review", { ...f.assessment, reviewedCommit: currentHead, summary: "Second assessment" }, "second-review");
      expect([...f.responseComments.keys()]).toEqual([originalId]);
      expect(f.responseComments.get(originalId)?.body).toContain("Second assessment");
      expect(f.responseWrites.filter(write => write.method === "POST")).toHaveLength(1);
    });

    it("ignores a review request addressed to an external GitHub bot", async () => {
      const f = await subscribedGitHubFixture("github:paperclipai/paperclip:419");
      const wakeCount = f.wakeup.mock.calls.length;
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread: f.thread,
        trigger: "subscribed_message", message: makeMessage({ id: "41902", text: "@greptile review", userId: "42", userName: "octocat" }) });
      const [delivery] = await db.select().from(chatDeliveries).where(and(eq(chatDeliveries.endpointId, f.endpoint.id),
        eq(chatDeliveries.providerEventId, `${f.thread.id}:41902`)));
      expect(delivery.state).toBe("filtered");
      expect(f.wakeup).toHaveBeenCalledTimes(wakeCount);
      expect(await readIssueCommentsByIssueId(f.conversation.issueId!)).toHaveLength(1);
      expect(f.responseWrites).toHaveLength(0);
    });

    it("reconciles a GitHub working comment when execution stops without a publication", async () => {
      const f = await toolReplyFixture("github:paperclipai/paperclip:418");
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "execution_finalization_deadline_exceeded",
        updatedAt: new Date(Date.now() - 31 * 60_000) }).where(eq(heartbeatRuns.id, f.run.id));
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.conversation.issueId!));
      await githubResponseCommentService(db, f.providerFetch).processPending();
      expect(f.responseComments.size).toBe(1);
      expect([...f.responseComments.values()][0].body).toContain("stopped before completing");
      const thread = makeThread({ channelId: "paperclipai/paperclip", id: f.conversation.externalThreadId }).thread;
      await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
        trigger: "mention", message: makeMessage({ id: "41802", text: "Review again", userId: "42", userName: "octocat", mentioned: true }) });
      await githubResponseCommentService(db, f.providerFetch).processPending();
      expect(f.responseComments.size).toBe(1);
      expect([...f.responseComments.values()][0].body).toContain("paused");
    });

    it("replaces an older stopped notice when a score-only review and formal approval publish", async () => {
      const f = await publicationRetryFixture();
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: config.revision,
        configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
          publishSummary: false, publishInline: false, allowApprove: true, ratingThreshold: 3 } },
      }, "owner-user");
      const reviews: Array<{ id: number; html_url: string; body: string }> = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.includes("/pulls/418/reviews?") && (!init?.method || init.method === "GET")) return Response.json(reviews);
        if (url.endsWith("/pulls/418/reviews") && init?.method === "POST") {
          const item = { id: 901, html_url: "https://github.com/paperclipai/paperclip/pull/418#pullrequestreview-901",
            body: JSON.parse(String(init.body)).body };
          reviews.push(item);
          return Response.json(item);
        }
        return f.provider(input, init);
      });
      await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(heartbeatRuns.id, f.run.id));
      const responses = githubResponseCommentService(db, f.providerFetch);
      await responses.processPending();
      const [mainId] = [...f.responseComments.keys()];
      expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
      const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
          endpointId: f.endpoint.id, issueId: f.conversation.issueId!, provider: "github", providerMessageId: "41801",
        }) }).returning();
      const session = { ...f.session, runId: next.id };
      await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
      await f.service.execute(session, "submit_review", f.assessment, "score-only-review");
      await f.service.execute(session, "formal_review", { body: "Approved", event: "APPROVE",
        reviewedCommit: f.head, idempotencyKey: "approve-review" });
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, next.id));
      for (let pass = 0; pass < 3; pass++) await responses.processPending();
      expect([...f.responseComments.keys()]).toEqual([mainId]);
      expect(f.responseComments.get(mainId)?.body).toContain("This request has been handled.");
      expect(f.responseComments.get(mainId)?.body).not.toContain("stopped before completing");
    });

    it("replaces an older stopped notice when an inline-only review publishes without a summary", async () => {
      const f = await publicationRetryFixture();
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: config.revision,
        configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
          publishSummary: false, minimumCommentSeverity: "warning" } },
      }, "owner-user");
      await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(heartbeatRuns.id, f.run.id));
      const responses = githubResponseCommentService(db, f.providerFetch);
      await responses.processPending();
      const [mainId] = [...f.responseComments.keys()];
      expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
      const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
          endpointId: f.endpoint.id, issueId: f.conversation.issueId!, provider: "github", providerMessageId: "41801",
        }) }).returning();
      const session = { ...f.session, runId: next.id };
      await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
      await f.service.execute(session, "submit_review", { ...f.assessment, findings: [{ key: "stopped-note",
        path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "correctness",
        body: "Fix the calculation" }] }, "inline-only-review");
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, next.id));
      for (let pass = 0; pass < 3; pass++) await responses.processPending();
      expect(f.inline).toHaveLength(1);
      expect([...f.responseComments.keys()]).toEqual([mainId]);
      expect(f.responseComments.get(mainId)?.body).toContain("Review complete. See the [review finding]");
      expect(f.responseComments.get(mainId)?.body).not.toContain("stopped before completing");
    });

    it.each(["interrupted", "cancelled"] as const)(
      "records the kind of a %s run's stopped notice with its versionAt", async status => {
      const f = await toolReplyFixture("github:paperclipai/paperclip:418");
      await db.update(heartbeatRuns).set({ status, updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(heartbeatRuns.id, f.run.id));
      await githubResponseCommentService(db, f.providerFetch).processPending();
      const [main] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, "github_pr_response_comment")));
      const [request] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, "github_response_comment")));
      const expected = { final: true, code: status === "cancelled" ? "run_cancelled" : "run_stopped" };
      expect(main!.result).toMatchObject(expected);
      expect(request!.result).toMatchObject({ ...expected, versionAt: main!.result?.versionAt });
    });

    it.each(["score-only", "inline"] as const)(
      "preserves a final answer when a later %s review publishes without a summary", async mode => {
      const f = await publicationRetryFixture();
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: config.revision,
        configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
          publishSummary: false, minimumCommentSeverity: "warning" } },
      }, "owner-user");
      await f.service.execute(f.session, "comment", { body: "Final answer", idempotencyKey: "final-answer" });
      const [mainId] = [...f.responseComments.keys()];
      expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
      const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
          endpointId: f.endpoint.id, issueId: f.conversation.issueId!, provider: "github", providerMessageId: "41801",
        }) }).returning();
      const session = { ...f.session, runId: next.id };
      await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
      await f.service.execute(session, "submit_review", mode === "inline"
        ? { ...f.assessment, findings: [{ key: "final-answer-note", path: "src/math.ts", line: 1, side: "RIGHT",
            severity: "error", category: "correctness", body: "Fix the calculation" }] }
        : f.assessment, "later-review");
      expect(f.inline).toHaveLength(mode === "inline" ? 1 : 0);
      expect([...f.responseComments.keys()]).toEqual([mainId]);
      expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
      expect(f.responseComments.get(mainId)?.body).not.toContain("This request has been handled.");
      expect(f.responseComments.get(mainId)?.body).not.toContain("Review complete.");
    });

    it.each(["score-only", "inline"] as const)(
      "preserves a stopped notice newer than the review action for a %s review", async mode => {
      const f = await publicationRetryFixture();
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: config.revision,
        configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
          publishSummary: false, minimumCommentSeverity: "warning" } },
      }, "owner-user");
      await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(heartbeatRuns.id, f.run.id));
      await githubResponseCommentService(db, f.providerFetch).processPending();
      const [mainId] = [...f.responseComments.keys()];
      expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
      const future = new Date(Date.now() + 60_000).toISOString();
      for (const kind of ["github_pr_response_comment", "github_response_comment"]) {
        const [row] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
          eq(chatActions.kind, kind)));
        await db.update(chatActions).set({ result: { ...row!.result, versionAt: future } }).where(eq(chatActions.id, row!.id));
      }
      const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
        status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
          endpointId: f.endpoint.id, issueId: f.conversation.issueId!, provider: "github", providerMessageId: "41801",
        }) }).returning();
      const session = { ...f.session, runId: next.id };
      await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
      await f.service.execute(session, "submit_review", mode === "inline"
        ? { ...f.assessment, findings: [{ key: "newer-notice-note", path: "src/math.ts", line: 1, side: "RIGHT",
            severity: "error", category: "correctness", body: "Fix the calculation" }] }
        : f.assessment, "later-review");
      expect([...f.responseComments.keys()]).toEqual([mainId]);
      expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
      expect(f.responseComments.get(mainId)?.body).not.toContain("This request has been handled.");
      expect(f.responseComments.get(mainId)?.body).not.toContain("Review complete.");
    });

    it("traces the delayed GitHub check write separately from its durable receipt", async () => {
      const f = await publicationRetryFixture();
      const active = new Set<string>();
      const completed: string[] = [];
      const writePhases: string[][] = [];
      const originalGetTracer = trace.getTracer.bind(trace);
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318");
      const tracer = vi.spyOn(trace, "getTracer").mockImplementation((name, version) => {
        const original = originalGetTracer(name, version);
        if (name !== "paperclip.github-publication") return original;
        return {
          ...original,
          startActiveSpan: (spanName: string, _options: unknown, work: (span: Span) => unknown) => {
            active.add(spanName);
            return work({ end: () => {
              active.delete(spanName);
              completed.push(spanName);
            } } as Span);
          },
        } as typeof original;
      });
      onTestFinished(() => { tracer.mockRestore(); vi.unstubAllEnvs(); });
      const checkWrite = Promise.withResolvers<void>();
      f.setSupplementalProviderFetch(async (input, init) => {
        if (init?.method === "POST" && String(input).endsWith("/check-runs")) {
          writePhases.push([...active]);
          queueMicrotask(checkWrite.resolve);
          await checkWrite.promise;
          writePhases.push([...active]);
        }
        return f.provider(input, init);
      });
      const result = await f.service.execute(f.session, "submit_review", f.assessment, "timed-check-write");
      expect(result).toMatchObject({ status: "processed", receipt: { checkUrl: expect.any(String), summaryUrl: expect.any(String) } });
      if (!("receipt" in result)) throw new Error("Expected a review publication receipt");
      expect((await f.action()).result).toEqual(result.receipt);
      expect(writePhases).toEqual(Array.from({ length: 2 }, () => [
        "github.publication.attempt", "github.publication.provider.write",
      ]));
      expect(completed).toEqual(expect.arrayContaining([
        "github.publication.preflight.scope",
        "github.publication.preflight.token",
        "github.publication.preflight.pull",
        "github.publication.preflight.review",
        "github.publication.preflight.files",
      ]));
      expect(completed).toContain("github.publication.stage");
      expect(completed).toContain("github.publication.lease.claim");
      expect(completed).toContain("github.publication.provider.read");
      expect(completed.indexOf("github.publication.receipt.commit")).toBeGreaterThan(completed.lastIndexOf("github.publication.provider.write"));
      expect(completed.indexOf("github.publication.receipt.read")).toBeGreaterThan(completed.indexOf("github.publication.receipt.commit"));
      expect(active.size).toBe(0);
    });

    it("recovers lost inline and check responses without duplicate GitHub publications", async () => {
      const f = await publicationRetryFixture();
      const lost = new Set<string>();
      f.setSupplementalProviderFetch(async (input, init) => {
        const response = await f.provider(input, init);
        if (init?.method === "POST" && /\/(?:pulls\/\d+\/comments|check-runs)$/.test(String(input)) && !lost.has(String(input))) {
          lost.add(String(input));
          throw new Error("Provider accepted the write but the response was lost");
        }
        return response;
      });
      const result = await f.service.execute(f.session, "submit_review", { ...f.assessment,
        findings: [{ key: "note", path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "correctness", body: "Example finding" }],
      }, "lost-receipts");
      expect(result).toMatchObject({ status: "processed", score: 3, conclusion: "neutral" });
      expect(f.inline).toHaveLength(1);
      expect(f.checks).toHaveLength(1);
      expect(f.writes.filter(write => write.method === "POST")).toHaveLength(2);
      expect(f.responseComments.size).toBe(1);
      expect((await f.action()).status).toBe("processed");
    }, 25_000);

    it.each([503, 429])("automatically retries a transient GitHub review publication (HTTP %s)", async providerStatus => {
      const f = await toolReplyFixture("github:paperclipai/paperclip:418", true);
      const head = "b".repeat(40);
      let summaryAttempts = 0;
      const checks: Record<string, unknown>[] = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/pulls/418")) return Response.json({ number: 418, state: "open", draft: false,
          head: { sha: head }, base: { sha: "a".repeat(40), ref: "master" }, user: { id: 42, login: "octocat", type: "User" }, labels: [] });
        if (url.includes("/files?")) return Response.json([{ filename: "src/math.ts", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }]);
        if (url.includes("/check-runs?")) return Response.json({ check_runs: [] });
        if (url.includes("/check-runs") && init?.method) {
          checks.push(JSON.parse(String(init.body)));
          return Response.json({ id: 419, html_url: "https://github.com/checks/419" });
        }
        if (url.endsWith("/issues/418/comments") && init?.method === "POST" && ++summaryAttempts === 1)
          return new Response("Temporary provider failure", { status: providerStatus, headers: { "retry-after": "1" } });
        return undefined;
      });
      vi.stubGlobal("fetch", f.providerFetch);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { createToolGatewayService } = await import("../../services/tool-gateway.js");
      const gateway = createToolGatewayService(db);
      const session = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
      const tool = (await githubBotToolsForSession(db, f.session)).find(tool => tool.upstreamToolName === "submit_review")!;
      await githubChatReviewService(db, f.providerFetch).execute(f.session, "begin_review", { reviewedCommit: head });
      const assessment = { reviewedCommit: head, score: 3, complete: true, summary: "Advisory review", rationale: "Reviewed the file",
        coverage: { reviewedPaths: ["src/math.ts"], omittedPaths: [], limitations: [] }, findings: [] };
      const idempotencyKey = randomUUID();
      const result = await gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: assessment, idempotencyKey });
      expect(result).toMatchObject({ status: "completed", result: { data: { status: "processed", score: 3, conclusion: "neutral" } } });
      expect(summaryAttempts).toBe(2);
      expect(f.responseComments.size).toBe(1);
      expect(checks).toEqual([expect.objectContaining({ conclusion: "neutral", status: "completed" })]);
      const replay = await gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: assessment, idempotencyKey });
      expect(replay).toMatchObject({ result: { data: { status: "processed", score: 3, conclusion: "neutral" } } });
      expect(summaryAttempts).toBe(2);
      const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id), eq(chatActions.kind, "github_review_publication")));
      expect(action).toMatchObject({ status: "processed" });
      expect((await readChatGitHubReviewsByEndpointId(f.endpoint.id))).toHaveLength(1);
      await expect(gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: { ...assessment, score: 5 }, idempotencyKey }))
        .rejects.toMatchObject({ status: 409, reasonCode: "github_idempotency_conflict" });
      await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Revoke review publication", policyType: "block", priority: 0,
        selectors: { catalogEntryId: tool.catalogEntryId! },
      });
      await expect(gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: assessment, idempotencyKey })).rejects.toThrow();
      expect(summaryAttempts).toBe(2);
    }, 25_000);

    it("publishes GitHub check runs under the configured custom checkName", async () => {
      const f = await publicationRetryFixture();
      await db.update(chatGitHubReviews).set({
        policySnapshot: sql`jsonb_set(${chatGitHubReviews.policySnapshot}, '{checkName}', '"Nuclear Review"'::jsonb)`,
      }).where(eq(chatGitHubReviews.endpointId, f.endpoint.id));
      const checkQueries: string[] = [];
      const checkBodies: Record<string, unknown>[] = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.includes("/check-runs?")) checkQueries.push(url);
        if (url.endsWith("/check-runs") && init?.method === "POST")
          checkBodies.push(JSON.parse(String(init.body)));
        return f.provider(input, init);
      });
      const result = await f.service.execute(f.session, "submit_review", f.assessment, "custom-check-name");
      expect(result).toMatchObject({ status: "processed", score: 3, conclusion: "neutral" });
      expect(checkBodies).toEqual([expect.objectContaining({ name: "Nuclear Review", status: "completed" })]);
      expect(checkQueries.some(url => url.includes("check_name=Nuclear%20Review"))).toBe(true);
    });

    it("completes an existing in_progress check by external_id even if checkName was renamed mid-review", async () => {
      const f = await publicationRetryFixture();
      await db.update(chatGitHubReviews).set({
        policySnapshot: sql`jsonb_set(${chatGitHubReviews.policySnapshot}, '{checkName}', '"Renamed Review"'::jsonb)`,
      }).where(eq(chatGitHubReviews.endpointId, f.endpoint.id));
      const externalId = `${f.endpoint.id}:418:${f.assessment.reviewedCommit}`;
      const patched: Array<{ path: string; body: Record<string, unknown> }> = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.includes("/check-runs?check_name=")) return Response.json({ check_runs: [] });
        if (url.includes("/check-runs?per_page=100")) {
          return Response.json({
            check_runs: [
              {
                id: 776,
                name: "Older Completed Review",
                status: "completed",
                external_id: externalId,
                app: { id: Number(f.endpoint.botExternalId) },
              },
              {
                id: 777,
                name: "Original Review",
                status: "in_progress",
                external_id: externalId,
                app: { id: Number(f.endpoint.botExternalId) },
              },
            ],
          });
        }
        if (url.endsWith("/check-runs/777") && init?.method === "PATCH") {
          patched.push({ path: url, body: JSON.parse(String(init.body)) });
          return Response.json({ id: 777, html_url: "https://github.com/checks/777" });
        }
        return f.provider(input, init);
      });
      const result = await f.service.execute(f.session, "submit_review", f.assessment, "renamed-check-completion");
      expect(result).toMatchObject({ status: "processed", score: 3, conclusion: "neutral" });
      expect(patched).toEqual([
        expect.objectContaining({
          body: expect.objectContaining({ name: "Original Review", status: "completed", conclusion: "neutral" }),
        }),
      ]);
    });

    it("backfills read_artifacts and publish_artifact on discovery and executes both against the bound PR", async () => {
      const f = await publicationRetryFixture();
      // Simulate an existing bot configured before artifact tools existed.
      await db.delete(toolCatalogEntries).where(
        and(
          eq(toolCatalogEntries.companyId, f.companyId),
          sql`${toolCatalogEntries.name} IN ('github_bot:read_artifacts', 'github_bot:publish_artifact')`,
        ),
      );
      const discovered = await githubBotToolsForSession(db, f.session);
      expect(discovered.map((t) => t.upstreamToolName)).toEqual(
        expect.arrayContaining(["read_artifacts", "publish_artifact"]),
      );

      const artifacts = new Map<
        string,
        { id: number; number: number; type: string; name: string; body: string; commit_oid: string }
      >();
      let putCount = 0;
      let failOrderedOnce = true;
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "PUT" && url.pathname.endsWith("/pulls/418/artifacts/ordered-report") && failOrderedOnce) {
          failOrderedOnce = false;
          return Response.json({ message: "Service Unavailable" }, { status: 503, headers: { "retry-after": "60" } });
        }
        if (method === "PUT" && /\/pulls\/418\/artifacts\/[^/]+$/.test(url.pathname)) {
          putCount++;
          const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
          const payload = JSON.parse(String(init?.body)) as {
            type: string;
            body: string;
            commit_oid: string;
          };
          const existing = artifacts.get(name);
          const number = existing?.number ?? artifacts.size + 1;
          const saved = {
            id: 900 + number,
            number,
            type: payload.type,
            name,
            body: payload.body,
            commit_oid: payload.commit_oid,
          };
          artifacts.set(name, saved);
          return Response.json(saved, { status: existing ? 200 : 201 });
        }
        if (method === "GET" && url.pathname.endsWith("/pulls/418/artifacts")) {
          return Response.json([...artifacts.values()]);
        }
        if (method === "GET" && /\/pulls\/418\/artifacts\/\d+$/.test(url.pathname)) {
          const num = Number(url.pathname.split("/").at(-1));
          const found = [...artifacts.values()].find((a) => a.number === num);
          if (!found) return Response.json({ message: "Not Found" }, { status: 404 });
          return Response.json({
            artifact: found,
            versions: [{ version: 1, name: found.name, body: found.body, commit_oid: found.commit_oid }],
            has_next_page: false,
          });
        }
        return f.provider(input, init);
      });

      // Stale commit must be rejected before staging.
      await expect(
        f.service.execute(
          f.session,
          "publish_artifact",
          {
            name: "storie-visual-diff",
            format: "html",
            body: "<h1>Diff</h1>",
            reviewedCommit: "0".repeat(40),
            idempotencyKey: "stale-artifact",
          },
          "inv-stale",
        ),
      ).rejects.toThrow(/PR head changed/);
      expect(putCount).toBe(0);

      const htmlInput = {
        name: "storie-visual-diff",
        format: "html" as const,
        body: '<img src="data:image/jpeg;base64,/9j/4AAQ==" /><p>ghp_123456789012345678901234567890123456</p>',
        reviewedCommit: f.assessment.reviewedCommit,
        idempotencyKey: "visual-diff-v1",
      };
      const published = await f.service.execute(f.session, "publish_artifact", htmlInput, "inv-artifact-1");
      expect(published).toMatchObject({
        status: "processed",
        receipt: {
          id: "901",
          number: 1,
          name: "storie-visual-diff",
          format: "html",
          commitOid: f.assessment.reviewedCommit,
          url: "https://github.com/paperclipai/paperclip/pull/418/artifacts/1",
        },
      });
      expect(putCount).toBe(1);
      expect(artifacts.get("storie-visual-diff")?.type).toBe("embedded_html");
      expect(artifacts.get("storie-visual-diff")?.body).toContain('src="data:image/jpeg;base64,/9j/4AAQ=="');
      expect(artifacts.get("storie-visual-diff")?.body).not.toContain("ghp_123456789012345678901234567890123456");

      // Idempotent replay by invocationId returns the durable receipt without re-writing.
      const replayed = await f.service.execute(f.session, "publish_artifact", htmlInput, "inv-artifact-1");
      expect(replayed).toEqual(published);
      expect(putCount).toBe(1);

      // List and read single artifact.
      const listed = await f.service.execute(f.session, "read_artifacts", { commitOid: "current" });
      expect(listed).toMatchObject({
        untrusted: true,
        reviewedCommit: f.assessment.reviewedCommit,
        items: [
          expect.objectContaining({
            number: 1,
            name: "storie-visual-diff",
            format: "html",
            url: "https://github.com/paperclipai/paperclip/pull/418/artifacts/1",
          }),
        ],
      });
      const single = await f.service.execute(f.session, "read_artifacts", { number: 1 });
      expect(single).toMatchObject({
        untrusted: true,
        artifact: expect.objectContaining({ number: 1, name: "storie-visual-diff", format: "html" }),
        versions: [expect.objectContaining({ version: 1, name: "storie-visual-diff" })],
      });

      // Published artifact action settles cleanly in idle-history proof.
      const [artifactAction] = await db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, f.companyId),
            eq(chatActions.kind, "github_review_publication"),
            sql`${chatActions.payload}->>'operation' = 'publish_artifact'`,
          ),
        );
      expect(artifactAction).toBeDefined();
      expect(await chatHistoryActionBlocks(db, artifactAction!.id)).toBe(false);

      // A retrying older publication for the same artifact name must not overwrite a newer report.
      const olderAttempt = await f.service.execute(
        f.session,
        "publish_artifact",
        {
          name: "ordered-report",
          format: "markdown",
          body: "older body",
          reviewedCommit: f.assessment.reviewedCommit,
          idempotencyKey: "ordered-v1",
        },
        "inv-ordered-1",
      );
      expect(olderAttempt).toMatchObject({ status: "failed", receipt: { retryable: true } });

      const newerAttempt = await f.service.execute(
        f.session,
        "publish_artifact",
        {
          name: "ordered-report",
          format: "markdown",
          body: "newer body",
          reviewedCommit: f.assessment.reviewedCommit,
          idempotencyKey: "ordered-v2",
        },
        "inv-ordered-2",
      );
      expect(newerAttempt).toMatchObject({ status: "processed" });

      // Force the older failed action due now and run processPending; it must cancel instead of overwriting.
      const [olderAction] = await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, f.companyId),
            eq(chatActions.kind, "github_review_publication"),
            sql`${chatActions.payload}->>'invocationId' = 'inv-ordered-1'`,
          ),
        );
      await db
        .update(chatActions)
        .set({ result: { ...olderAction!.result, retryAt: new Date(0).toISOString() } })
        .where(eq(chatActions.id, olderAction!.id));
      await f.service.processPending();
      const [afterRetry] = await db.select().from(chatActions).where(eq(chatActions.id, olderAction!.id));
      expect(afterRetry?.status).toBe("cancelled");
      expect(artifacts.get("ordered-report")?.body).toBe("newer body");
    });
  });
});
