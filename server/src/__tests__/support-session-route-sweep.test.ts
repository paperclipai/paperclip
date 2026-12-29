import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentCommentary, agentRuntimeState, agents, agentTaskSessions, assets, authUsers, boardEvents, companies, companyMemberships,
  companySkills, companySkillTestRuns, companySkillVersions, createDb, documents, environmentLeases, environments, executionWorkspaces,
  feedbackExports, feedbackVotes,
  heartbeatRunEvents, heartbeatRuns, issueAttachments, issueComments, issueDocuments, issueRecoveryActions, issueRelations, issues, issueWorkProducts, projects, toolApplications, toolConnections, toolInvocations, toolMcpAppViews,
  workspaceOperations,
} from "@paperclipai/db";
import { createApp } from "../app.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const googleRunIds = vi.hoisted(() => new Set<string>());
vi.mock("../services/tool-access/connections/google-content-retention.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/tool-access/connections/google-content-retention.js")>(),
  runsThatUsedGoogleWorkspace: async (_db: unknown, _companyId: string, ids: string[]) => new Set(ids.filter((id) => googleRunIds.has(id))),
}));
// The header stands in for the marker that Cloud puts on a support session.
vi.mock("../middleware/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/auth.js")>();
  return {
    ...actual,
    actorMiddleware: (...args: Parameters<typeof actual.actorMiddleware>): express.RequestHandler => {
      const resolve = actual.actorMiddleware(...args);
      return (req, res, next) => void resolve(req, res, (error?: unknown) => {
        if (req.actor?.type === "board") {
          req.actor = { ...req.actor, source: "cloud_tenant", isInstanceAdmin: true, ...(req.get("x-test-support") ? { supportSession: true } : {}) };
        }
        next(error);
      });
    },
  };
});

const embedded = await getEmbeddedPostgresTestSupport();
const describePostgres = embedded.supported ? describe : describe.skip;

/** Text that only a run which used Google Workspace wrote down. */
const QUOTE = "Reply to the bank";

/**
 * The routes that show the owner what the fixture's runs wrote. They must stay
 * exercised, so that the coverage of this test cannot shrink unseen. Every
 * other route is only checked for server errors and for that text: an answer
 * without it does not prove that the route hides it.
 */
const EXERCISED = [
  "/api/agents/:id",
  "/api/agents/:id/runtime-state",
  "/api/agents/:id/task-sessions",
  "/api/assets/:assetId/content",
  "/api/attachments/:attachmentId/content",
  "/api/companies/:companyId/activity",
  "/api/companies/:companyId/agent-commentary",
  "/api/companies/:companyId/agent-commentary/:id",
  "/api/companies/:companyId/agents",
  "/api/companies/:companyId/attention",
  "/api/companies/:companyId/audit/agent-actions",
  "/api/companies/:companyId/events/stream",
  "/api/companies/:companyId/events/wait",
  "/api/companies/:companyId/feedback-traces",
  "/api/companies/:companyId/heartbeat-runs",
  "/api/companies/:companyId/inbox/mine",
  "/api/companies/:companyId/issues",
  "/api/companies/:companyId/issues/chat-bootstrap",
  "/api/companies/:companyId/live-runs",
  "/api/companies/:companyId/skills/:skillId/test-runs",
  "/api/companies/:companyId/skills/:skillId/test-runs/:runId",
  "/api/companies/by-prefix/:companyPrefix/inbox/mine",
  "/api/environment-leases/:leaseId",
  "/api/environments/:id/leases",
  "/api/execution-workspaces/:id/workspace-operations",
  "/api/feedback-traces/:traceId",
  "/api/heartbeat-runs/:runId",
  "/api/heartbeat-runs/:runId/events",
  "/api/heartbeat-runs/:runId/workspace-operations",
  "/api/issues/:id",
  "/api/issues/:id/activity",
  "/api/issues/:id/feedback-traces",
  "/api/issues/:id/heartbeat-context",
  "/api/issues/:id/recovery-actions",
  "/api/issues/:id/runner-goal",
  "/api/issues/:id/runs",
  "/api/issues/:issueId/active-run",
  "/api/issues/:issueId/execution",
  "/api/issues/:issueId/live-runs",
  "/api/issues/:issueId/mcp-app-views",
  "/api/issues/:issueId/tool-call-progress",
  "/api/issues/:ref/chat-bootstrap",
];

type Answer = { status: number; text: string };
type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> }; handle: unknown };

/** Every GET path that the app registered, with the prefixes of the routers it sits in. */
function registeredGetPaths(root: unknown, prefixOf: Map<unknown, string>, prefix = ""): string[] {
  return ((root as { stack?: Layer[] }).stack ?? []).flatMap((layer) => {
    if (layer.route) return layer.route.methods.get ? [layer.route.path].flat().map((path) => prefix + path) : [];
    return registeredGetPaths(layer.handle, prefixOf, prefix + (prefixOf.get(layer.handle) ?? ""));
  });
}

describePostgres("every GET route and a Paperclip support session", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let directory: string;
  let storage: ReturnType<typeof createStorageService>;
  let app: express.Express;
  let server: Server;
  let origin = "";
  const prefixOf = new Map<unknown, string>();
  const networkFetch = globalThis.fetch;
  const userId = randomUUID();
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("support-session-route-sweep-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "support-session-route-sweep-"));
    vi.stubEnv("PAPERCLIP_HOME", directory);
    // A route under test never reaches another host.
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    storage = createStorageService(createLocalDiskStorageProvider(join(directory, "storage")));
    const routers = (express.Router as unknown as { prototype: { use: (...args: unknown[]) => unknown } }).prototype;
    const use = routers.use;
    const recording = vi.spyOn(routers, "use").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === "string") for (const handler of args.slice(1)) prefixOf.set(handler, args[0] === "/" ? "" : args[0]);
      return use.apply(this, args);
    });
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: [],
      deploymentMode: "authenticated", deploymentExposure: "private", authReady: true,
      companyDeletionEnabled: false, managedPluginAutoInstall: [],
      storageService: storage,
      decisionServiceOptions: { wakeOriginAgent: async () => null },
      resolveSession: async () => ({ session: { id: "session", userId }, user: { id: userId, name: "Operator", email: `${userId}@example.test` } }) as never,
    }) as unknown as express.Express;
    recording.mockRestore();
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await seed();
  }, 120_000);

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server ? server.close(resolve) : resolve(null));
    await app?.locals.paperclipShutdown?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function seed() {
    const [company] = await db.insert(companies).values({ name: "Sweep", issuePrefix: "SWP" }).returning();
    const companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Inbox agent", role: "engineer", status: "error", errorReason: QUOTE,
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    const agentId = agent!.id;
    const [project] = await db.insert(projects).values({ companyId, name: "Inbox" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, projectId: project!.id, title: "Check the inbox", identifier: "SWP-1", issueNumber: 1,
      status: "in_progress", assigneeAgentId: agentId, responsibleUserId: userId }).returning();
    const issueId = issue!.id;
    const content = { error: QUOTE, nextAction: QUOTE, livenessReason: QUOTE, stdoutExcerpt: QUOTE, stderrExcerpt: QUOTE,
      resultJson: { summary: QUOTE, result: QUOTE, message: QUOTE, failureCause: QUOTE },
      contextSnapshot: { issueId, prompt: QUOTE, paperclipContinuationSummary: QUOTE } };
    // The failed run is the newest, so the inbox lists it too.
    const [failed, running] = await db.insert(heartbeatRuns).values([
      { companyId, agentId, issueId, scopeKind: "issue", invocationSource: "assignment", status: "failed", responsibleUserId: userId,
        startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000), ...content },
      { companyId, agentId, issueId, scopeKind: "issue", invocationSource: "assignment", status: "running", responsibleUserId: userId,
        startedAt: new Date(), createdAt: new Date(Date.now() - 1_000), ...content },
    ]).returning();
    for (const run of [failed!, running!]) {
      googleRunIds.add(run.id);
      await db.insert(heartbeatRunEvents).values([
        { companyId, agentId, runId: run.id, seq: 1, eventType: "message", stream: "stdout", message: QUOTE, payload: { text: QUOTE } },
        { companyId, agentId, runId: run.id, seq: 2, eventType: "lifecycle", message: `Bounded retry exhausted: ${QUOTE}` },
      ]);
      for (const actor of [{ actorType: "agent", actorId: agentId, agentId }, { actorType: "user", actorId: userId }]) {
        await db.insert(activityLog).values({ companyId, ...actor, runId: run.id, action: "tool_gateway.call_allowed", entityType: "issue",
          entityId: issueId, details: { tool: "gmail", argumentsSummary: { summary: QUOTE } } });
      }
    }
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId, projectId: project!.id, name: "Inbox",
      mode: "isolated_workspace", strategyType: "git_worktree" }).returning();
    const [operation] = await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: workspace!.id, heartbeatRunId: failed!.id, issueId,
      phase: "workspace_provision", status: "failed", command: QUOTE, stdoutExcerpt: QUOTE, stderrExcerpt: QUOTE }).returning();
    await db.insert(agentRuntimeState).values({ agentId, companyId, adapterType: "process", lastRunId: failed!.id, lastRunStatus: "failed",
      lastError: QUOTE, stateJson: { note: QUOTE } });
    await db.insert(agentTaskSessions).values({ companyId, agentId, adapterType: "process", taskKey: issueId, lastRunId: failed!.id,
      lastError: QUOTE, goalJson: { objective: QUOTE, status: "active", lastReason: QUOTE }, sessionParamsJson: { note: QUOTE } });
    // Saved before any run was named, and an operation that names none.
    await db.insert(agentTaskSessions).values({ companyId, agentId, adapterType: "process", taskKey: "unpublished", goalJson: { objective: QUOTE } });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: workspace!.id, phase: "workspace_provision", status: "failed", stdoutExcerpt: QUOTE });
    // What Paperclip keeps about a run elsewhere: a hand-off summary, a recovery note, an app view, a call's progress and a lease.
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "recovery", agentId, runId: failed!.id, entityType: "issue", entityId: issueId,
      action: "issue.successful_run_handoff_required", details: { sourceRunId: failed!.id, detectedProgressSummary: QUOTE } });
    const [blocked] = await db.insert(issues).values({ companyId, projectId: project!.id, title: "Answer", identifier: "SWP-2", issueNumber: 2,
      status: "blocked", assigneeAgentId: agentId, responsibleUserId: userId }).returning();
    await db.insert(issueRelations).values({ companyId, issueId, relatedIssueId: blocked!.id, type: "blocks" });
    for (const sourceIssueId of [issueId, blocked!.id]) await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId, kind: "stranded_assigned_issue", ownerType: "board", cause: "stranded_assigned_issue",
      fingerprint: "sweep", nextAction: QUOTE, resolutionNote: QUOTE, evidence: { runId: failed!.id, summary: QUOTE } });
    // This task waits on the first one. Its own run did not use Google, but its recovery note quotes one that did.
    const [waitingRun] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: blocked!.id, scopeKind: "issue", invocationSource: "assignment",
      status: "failed", responsibleUserId: userId, startedAt: new Date(Date.now() - 300_000), finishedAt: new Date(Date.now() - 240_000),
      createdAt: new Date(Date.now() - 300_000), contextSnapshot: { issueId: blocked!.id } }).returning();
    Object.assign(ids, { waitingTask: blocked!.id, waitingRun: waitingRun!.id });
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Mail", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Mail", uid: "mail", transport: "mcp_remote" }).returning();
    await db.insert(toolInvocations).values({ companyId, issueId, runId: running!.id, agentId, connectionId: connection!.id, toolName: "search",
      progress: { progress: 1, total: 2, message: QUOTE, updatedAt: new Date().toISOString() } as never });
    const [view] = await db.insert(toolMcpAppViews).values({ companyId, issueId, runId: failed!.id, connectionId: connection!.id, applicationName: "Mail",
      toolName: "search", upstreamToolName: "search", resourceUri: "ui://mail", toolInput: { query: QUOTE }, toolResult: { content: [] } }).returning();
    const feedback = { companyId, issueId, targetType: "issue_comment", targetId: randomUUID(), authorUserId: userId, vote: "down" };
    const [vote] = await db.insert(feedbackVotes).values(feedback).returning();
    const [trace] = await db.insert(feedbackExports).values({ ...feedback, feedbackVoteId: vote!.id, targetSummary: {},
      payloadSnapshot: { note: QUOTE } }).returning();
    // A skill test keeps the output and the files of its run. Its task is a separate, hidden one.
    const [skill] = await db.insert(companySkills).values({ companyId, key: "sort-mail", slug: "sort-mail", name: "Sort mail", markdown: "Sort it.",
      sourceType: "github", sourceLocator: "https://github.com/example/skills" }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1 }).returning();
    const [testTask] = await db.insert(issues).values({ companyId, title: "Skill test", identifier: "SWP-3", issueNumber: 3, status: "done",
      assigneeAgentId: agentId, responsibleUserId: userId, harnessKind: "skill_test", workMode: "skill_test", originKind: "skill_test" }).returning();
    const [testRun] = await db.insert(companySkillTestRuns).values({ companyId, skillId: skill!.id, inputSnapshot: "Sort", skillVersionId: version!.id, agentId,
      issueId: testTask!.id, status: "succeeded", outputSnapshot: QUOTE, harnessIssueDescription: "Sort", agentConfigSnapshot: {} }).returning();
    const file = await storage.putFile({ companyId, namespace: "sweep", originalFilename: "answer.txt", contentType: "text/plain", body: Buffer.from(QUOTE) });
    const [asset] = await db.insert(assets).values({ companyId, provider: file.provider, objectKey: file.objectKey, contentType: file.contentType,
      byteSize: file.byteSize, sha256: file.sha256, originalFilename: "answer.txt", createdByAgentId: agentId }).returning();
    const [attachment] = await db.insert(issueAttachments).values({ companyId, issueId: testTask!.id, assetId: asset!.id }).returning();
    const [output] = await db.insert(documents).values({ companyId, title: "Output", format: "markdown", latestBody: QUOTE, createdByAgentId: agentId }).returning();
    await db.insert(issueDocuments).values({ companyId, issueId: testTask!.id, documentId: output!.id, key: "output" });
    const [testComment] = await db.insert(issueComments).values({ companyId, issueId: testTask!.id, authorAgentId: agentId, body: QUOTE }).returning();
    await db.insert(issueWorkProducts).values({ companyId, issueId: testTask!.id, type: "artifact", provider: "paperclip", title: "Answer", status: "active", summary: QUOTE });
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: userId, action: "issue.comment_added", entityType: "issue_comment",
      entityId: testComment!.id, details: { issueId: testTask!.id, bodySnippet: QUOTE } });
    const [commentary] = await db.insert(agentCommentary).values({ companyId, agentId, runId: failed!.id, issueId, kind: "suggestion", body: QUOTE,
      idempotencyKey: "sweep", payloadHash: "sweep" }).returning();
    await db.insert(boardEvents).values({ companyId, eventType: "task.failed", issueId, identifier: "SWP-1", payload: { reason: QUOTE } });
    const [environment] = await db.insert(environments).values({ name: "Sandbox", driver: "ssh" }).returning();
    const [lease] = await db.insert(environmentLeases).values({ companyId, environmentId: environment!.id, issueId, heartbeatRunId: failed!.id, status: "failed",
      failureReason: QUOTE }).returning();
    await db.update(issues).set({ executionRunId: running!.id }).where(eq(issues.id, issueId));
    Object.assign(ids, { companies: companyId, agents: agentId, issues: issueId, projects: project!.id, users: userId,
      "heartbeat-runs": failed!.id, runs: failed!.id, "execution-workspaces": workspace!.id, "workspace-operations": operation!.id,
      "mcp-app-views": view!.id, environments: environment!.id, "environment-leases": lease!.id, "feedback-traces": trace!.id,
      skills: skill!.id, testTask: testTask!.id, testComment: testComment!.id, "test-runs": testRun!.id, attachments: attachment!.id, assets: asset!.id, "agent-commentary": commentary!.id, "by-prefix": "SWP" });
  }

  /** The path with each parameter filled from the segment before it, or null when the fixture has no such record. */
  function filled(path: string): string | null {
    const segments = path.split("/");
    const values = segments.map((segment, index) => {
      if (!segment.includes(":") && !/[*{(]/.test(segment)) return segment;
      return segment === ":companyId" ? ids.companies : /^:[A-Za-z]+$/.test(segment) ? ids[segments[index - 1]!] : undefined;
    });
    return values.every((value) => value !== undefined) ? values.join("/") : null;
  }

  /** The answers of a path, plain and with the filters that some lists need before they show every row. */
  async function read(path: string, support: boolean): Promise<Answer[]> {
    const filters = !path.startsWith("/api/companies/") ? (path.endsWith("/feedback-traces") ? ["includePayload=true"] : []) : [`companyId=${ids.companies}`, `ids=${ids.issues}`, "all=true", "actorScope=all", "includePayload=true"];
    const answers: Answer[] = [];
    // An event route answers at once only when it starts from an earlier event.
    for (const query of /\/events\/(wait|stream)$/.test(path) ? ["after=evt_0"] : ["", ...filters]) answers.push(await readOnce(`${path}?${query}`, support));
    return answers;
  }

  async function readOnce(path: string, support: boolean, attempts = 5): Promise<Answer> {
    const abort = new AbortController();
    let text = "";
    let status = 0;
    let isStream = false;
    let limit = setTimeout(() => abort.abort(), 30_000);
    try {
      const response = await networkFetch(`${origin}${path}`, { signal: abort.signal, headers: support ? { "x-test-support": "1" } : {} });
      // A busy server sheds a read; that answer proves nothing.
      if ([429, 503].includes(response.status) && attempts > 1) {
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 100));
        return await readOnce(path, support, attempts - 1);
      }
      status = response.status;
      isStream = response.headers.get("content-type")?.includes("event-stream") ?? false;
      if (isStream) {
        // An event stream never ends by itself, so keep what arrives first.
        clearTimeout(limit);
        limit = setTimeout(() => abort.abort(), 500);
      }
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) text += chunk;
    } catch (error) {
      if (!isStream) throw new Error(`No answer from ${path}`, { cause: error });
    } finally {
      clearTimeout(limit);
    }
    return { status, text };
  }

  it("shows the owner what a Google Workspace run wrote, and a support session none of it", async () => {
    const paths = [...new Set(registeredGetPaths((app as unknown as { router: unknown }).router, prefixOf))];
    // Reading the routes from the app is what makes a new route join this test.
    expect(paths.length).toBeGreaterThan(500);
    const targets = paths.flatMap((path) => {
      const target = filled(path);
      return target ? [{ path, target }] : [];
    });
    const exercised: string[] = [];
    const shownToSupport: string[] = [];
    const failed: string[] = [];
    const counts = { registered: paths.length, exercised: 0, answersWithoutRunText: 0, refusesBoth: 0, notRequested: paths.length - targets.length };
    const queue = [...targets];
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [owner, support] = [await read(next.target, false), await read(next.target, true)];
        for (const { status, text } of [...owner, ...support]) if (status >= 500) failed.push(`${next.path} ${status} ${text.slice(0, 120)}`);
        if (support.some(({ text }) => text.includes(QUOTE))) shownToSupport.push(next.path);
        if (owner.some(({ status, text }) => status < 300 && text.includes(QUOTE))) exercised.push(next.path);
        else counts[[...owner, ...support].some(({ status }) => status < 300) ? "answersWithoutRunText" : "refusesBoth"]++;
      }
    }));
    counts.exercised = exercised.length;
    process.stderr.write(`GET routes read as a support session: ${JSON.stringify(counts)}\n`);
    expect(shownToSupport.sort()).toEqual([]);
    expect(failed).toEqual([]);
    expect(EXERCISED.filter((path) => !exercised.includes(path))).toEqual([]);
  }, 180_000);

  it("hides a recovery note that is nested in another record, or sits beside a run that did not use Google", async () => {
    const detail = `/api/issues/${ids.waitingTask}`;
    for (const [path, noteOf] of [
      [detail, (body) => body.stalledDependencies[0].recoveryAction.nextAction],
      [detail, (body) => body.blockedBy[0].activeRecoveryAction.nextAction],
      [`${detail}/execution`, (body) => body.recoveryAction.nextAction],
    ] as [string, (body: any) => string][]) {
      expect(noteOf(JSON.parse((await readOnce(path, false)).text)), path).toBe(QUOTE);
      const { status, text } = await readOnce(path, true);
      expect(status).toBe(200);
      expect(noteOf(JSON.parse(text)), path).toBe("Not shown in a Paperclip support session.");
      expect(text).not.toContain(QUOTE);
    }
    expect(JSON.parse((await readOnce(`${detail}/execution`, true)).text).runId).toBe(ids.waitingRun);
  });

  it("hides a recovery note in the answer to a write", async () => {
    const write = async (support: boolean, method: string, path: string, body: object) => {
      const response = await networkFetch(`${origin}/api${path}`, { method, body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin, ...(support ? { "x-test-support": "1" } : {}) } });
      return { status: response.status, text: await response.text() };
    };
    const resolve = { outcome: "restored", sourceIssueStatus: "done" };
    const note = (answer: Answer) => JSON.parse(answer.text).recoveryAction;
    // Each note can be settled once, so each session settles its own.
    const owner = await write(false, "POST", `/issues/${ids.waitingTask}/recovery-actions/resolve`, resolve);
    const support = await write(true, "POST", `/issues/${ids.issues}/recovery-actions/resolve`, resolve);
    expect([owner.status, support.status]).toEqual([200, 200]);
    expect(note(owner).nextAction).toBe(QUOTE);
    expect(note(support)).toMatchObject({ status: "resolved", nextAction: "Not shown in a Paperclip support session." });
    expect(support.text).not.toContain(QUOTE);

    const agent = `/agents/${ids.agents}`;
    expect((await write(false, "PATCH", agent, { title: "Clerk" })).text).toContain(QUOTE);
    const renamed = await write(true, "PATCH", agent, { title: "Assistant" });
    expect(JSON.parse(renamed.text).title).toBe("Assistant");
    expect(renamed.text).not.toContain(QUOTE);
  });

  it("refuses a support session the output of a skill test, on its own pages and through its task", async () => {
    const company = `/api/companies/${ids.companies}`;
    const task = `/api/issues/${ids.testTask}`;
    const refused = [
      `${company}/skills/${ids.skills}/test-runs`, `${company}/skills/${ids.skills}/test-runs/${ids["test-runs"]}`,
      task, "/api/issues/SWP-3", `${task}/documents`, `${task}/documents/output`, `${task}/documents/output/revisions`, `${task}/comments`,
      `${task}/comments/${ids.testComment}`, `${task}/work-products`, `${task}/attachments`, `${task}/activity`, `${task}/runs`, `${task}/interactions`,
      `${task}/heartbeat-context`, `${company}/agent-commentary?q=bank`, `${company}/events/stream?after=evt_0`, `${company}/events/wait?after=evt_0`,
    ];
    for (const path of refused) {
      const support = await readOnce(path, true);
      expect(support.status, `${path} ${support.text.slice(0, 120)}`).toBe(403);
      expect(JSON.parse(support.text).code, path).toBe("support_session_restricted");
      expect((await readOnce(path, false)).status, path).toBe(200);
    }
    for (const path of [`/api/attachments/${ids.attachments}/content`, `/api/assets/${ids.assets}/content`]) {
      expect((await readOnce(path, true)).status, path).toBe(404);
      expect((await readOnce(path, false)).status, path).toBe(200);
    }
    // Lists leave the task out, and the rest of the company stays readable.
    const listed = await readOnce(`${company}/issues?ids=${ids.testTask},${ids.issues}`, true);
    expect(listed.text).not.toContain(ids.testTask);
    expect((await readOnce(`/api/issues/${ids.issues}`, true)).status).toBe(200);
  });

  it("does not open a plugin event stream for a support session", async () => {
    const path = `/api/plugins/${randomUUID()}/bridge/stream/answers?companyId=${ids.companies}`;
    expect((await readOnce(path, false)).status).not.toBe(403);
    expect((await readOnce(path, true)).status).toBe(403);
  });
});
