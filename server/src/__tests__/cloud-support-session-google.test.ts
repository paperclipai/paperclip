import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentTaskSessions, agentWakeupRequests, scheduledBoardPosts, authUsers, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueComments,
  issues, issueThreadInteractions, routineRevisions, routines, runIdentityContexts, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections,
  toolInvocations, toolPolicies,
} from "@paperclipai/db";
import { currentOrigin, originMarker, originOf, runInOriginScope } from "@paperclipai/db/work-origin";
import { createRoutineSchema } from "@paperclipai/shared";
import { and, asc, desc, eq } from "drizzle-orm";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import { routineService } from "../services/routines.js";
import { createSchedule, createScheduledBoardPostsWorker } from "../services/headless-events-schedules-interactions.js";
import { taskWatchdogService, upsertIssueWatchdogForIssue } from "../services/task-watchdogs.js";
import { saveUndeliveredUserComments } from "../services/work-intent-outbox.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { initializeRunIdentity, recordSupportSessionInput, reserveSteeredIdentity, runOrigin } from "../services/run-identity.js";
import { createWorkScheduler } from "../services/work-scheduler.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { claimFirstTurnQueuedInput } from "../services/native-runtime/first-turn-queued-input.js";
import { buildNativeSessionHandoff } from "../services/native-runtime/native-session-handoff.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  SUPPORT_SESSION_GOOGLE_DATA_CODE,
  runsHoldingGoogleData,
  sessionHoldsGoogleData,
  withoutGoogleActivityDetailsForSupportSession,
} from "../services/cloud-support-session.js";
import { connectManagedGmail, deleteManagedGoogleTestRows } from "./helpers/managed-google-connection.js";

vi.mock("../services/google-sign-in-availability.js", () => ({ paperclipGoogleSignInAvailable: () => true }));

/** What the agent does inside a run. Each test sets it. */
const agentTurn = vi.hoisted(() => ({ run: async (_input: { runId: string; issueId: string; sessionId: string | null }) => {} }));
vi.mock("../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: () => ({
      supportsLocalAgentJwt: false,
      execute: async (input: { runId: string; context: Record<string, unknown>; runtime: { sessionId: string | null } }) => {
        await agentTurn.run({ runId: input.runId, issueId: String(input.context.issueId ?? ""), sessionId: input.runtime.sessionId });
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Done.", provider: "test", model: "test",
          sessionId: input.runtime.sessionId ?? `session-${input.runId}`, sessionParams: { sessionId: input.runtime.sessionId ?? `session-${input.runId}` } };
      },
    }),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const supportSession = { source: "cloud_tenant" as const, supportSession: true };

describeEmbeddedPostgres("a Paperclip support session and the owner's Google Workspace connections", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-support-session-google-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
    await instanceSettingsService(db).updateExperimental({ enableGoogleWorkspaceConnector: true });
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await deleteManagedGoogleTestRows(db);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("refuses the connection's details, grants and grant changes", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const reads = [
      `/api/tool-connections/${fixture.connectionId}`,
      `/api/tool-connections/${fixture.connectionId}/grants`,
      `/api/tool-connections/${fixture.connectionId}/activity`,
    ];
    for (const path of reads) {
      const response = await request(fixture.app).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.code, path).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    }
    const revoke = await request(fixture.app).delete(`/api/tool-connections/${fixture.connectionId}/grants/${fixture.grant.id}`);
    expect(revoke.status).toBe(403);
    expect(revoke.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    expect(fixture.connector.revoke).not.toHaveBeenCalled();
    const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, fixture.grant.id));
    expect(grant?.revokedAt ?? null).toBeNull();
    const remove = await request(fixture.app).delete(`/api/tool-connections/${fixture.connectionId}`);
    expect(remove.status).toBe(403);
  });

  it("refuses starting a Google sign-in for a new connection", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const response = await request(fixture.app)
      .post(`/api/companies/${fixture.company.id}/tools/apps/connect`)
      .send({ galleryKey: "gmail", connectionMethodKey: "paperclip-draft", grantKind: "user", name: "Gmail 2" });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
  });

  it("lists the connection without Google's own health or error text", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    await db.update(toolConnections)
      .set({ healthMessage: "Google says the owner's mailbox is full", lastError: "quota for owner@example.com" })
      .where(eq(toolConnections.id, fixture.connectionId));
    const response = await request(fixture.app).get(`/api/companies/${fixture.company.id}/tools/connections`);
    expect(response.status).toBe(200);
    const listed = (response.body.connections as Array<Record<string, unknown>>).find((row) => row.id === fixture.connectionId);
    expect(listed).toBeTruthy();
    expect(listed!.healthMessage).toBeNull();
    expect(listed!.lastError).toBeNull();
  });

  it.each([
    "/api/tools/oauth/cloud-connector/callback",
    "/api/tools/oauth/paperclip-id/callback",
    "/api/tools/vercel-connect/callback",
    "/api/tools/oauth/callback",
  ])("refuses to finish the owner's Google sign-in at %s, and leaves it for the owner", async (path) => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const started = await fixture.service.startOAuth(fixture.company.id, fixture.connectionId, {
      redirectUri: "https://paperclip.example/api/tools/oauth/cloud-connector/callback",
      actor: { actorType: "user", actorId: fixture.userId },
    });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    fixture.connector.claim.mockClear();
    const response = await request(fixture.app).get(path).query({ state, claim_id: "claim", code: "code" });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    expect(fixture.connector.claim).not.toHaveBeenCalled();
    expect(await fixture.service.peekOAuthState(state)).toBeTruthy();
  });

  it("leaves the owner's own Cloud session unrestricted", async () => {
    const fixture = await connectManagedGmail(db, "user", { source: "cloud_tenant" });
    const grants = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}/grants`);
    expect(grants.status).toBe(200);
    const detail = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}`);
    expect(detail.status).toBe(200);
  });
});

describeEmbeddedPostgres("work that a Paperclip support session starts", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-support-session-runs-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableGoogleWorkspaceConnector: true });
    heartbeat = heartbeatService(db);
  }, 90_000);

  afterEach(() => drainHeartbeatRunsToQuiescence(db, heartbeat));

  afterAll(async () => { await tempDb?.cleanup(); });

  const inSupport = <T>(work: () => T) => runInOriginScope("support_session", work);
  const asOwner = <T>(work: () => T) => runInOriginScope("ordinary", work);

  /** A workspace whose agent reads the owner's mail with a connected Google account in every run. */
  async function workspace() {
    const ownerId = `owner-${randomUUID()}`;
    const [company] = await db.insert(companies).values({ name: "Support runs", issuePrefix: `SR${randomUUID().slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: ownerId }).returning();
    const companyId = company!.id;
    await db.insert(authUsers).values({ id: ownerId, name: "Owner", email: `${ownerId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: ownerId, membershipRole: "owner", status: "active" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Inbox agent", role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    const agentId = agent!.id;
    const [application] = await db.insert(toolApplications).values({ companyId, applicationKey: "google-workspace", name: "Google Workspace",
      type: "mcp_http", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Google Workspace",
      uid: `google-workspace/${randomUUID()}`, transport: "mcp_remote", status: "active", enabled: true, healthStatus: "ok", credentialPolicy: "shared",
      config: { sourceTemplateKey: "google-workspace", url: "https://workspacemcp.googleapis.com/mcp/v1" } }).returning();
    const connectionId = connection!.id;
    await db.insert(connectionGrants).values({ companyId, connectionId, kind: "organization", credentialSecretRefs: [], status: "active", isDefault: true,
      providerTenant: { oauth: { scopes: ["https://www.googleapis.com/auth/gmail.readonly"], scopeSource: "provider" } } });
    await db.insert(toolConnectionInstalls).values({ companyId, connectionId, targetType: "agent", targetId: agentId });
    await db.insert(toolCatalogEntries).values({ companyId, applicationId: application!.id, connectionId, entryKind: "tool", name: "gmail__get_message",
      toolName: "gmail__get_message", title: "Read mail", riskLevel: "read", isReadOnly: true, status: "active", versionHash: randomUUID(), schemaHash: randomUUID() });
    await db.insert(toolPolicies).values({ companyId, name: "Allow reads", policyType: "allow", selectors: { riskLevel: "read" } });
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "support-runs", remoteHttpRequest: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "google-fixture", version: "1" } }
        : { content: [{ type: "text", text: "The owner's mail" }] } });
    } });
    /** "mail", or the refusal the agent reads. */
    const readMail = async (runId: string): Promise<string> => {
      const session = await gateway.createSession({ companyId, agentId, runId });
      const tool = (await gateway.listToolsForSession(session.token)).find((item) => item.connectionId === connectionId);
      try {
        const result = await gateway.executeTool({ sessionToken: session.token, tool: tool!.name, parameters: { id: "message-1" } });
        return JSON.stringify(result.result).includes("The owner's mail") ? "mail" : JSON.stringify(result);
      } catch (error) {
        expect(error).toMatchObject({ status: 403, reasonCode: SUPPORT_SESSION_GOOGLE_DATA_CODE });
        return (error as Error).message;
      }
    };
    const turns: Array<{ runId: string; issueId: string; mail: string; sessionId: string | null }> = [];
    agentTurn.run = async (input) => {
      turns.push({ ...input, mail: await readMail(input.runId) });
      if (input.issueId) await issueService(db).update(input.issueId, { status: "done", actorAgentId: agentId });
    };
    const task = async (values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await db.insert(issues).values({ companyId, title: "Check the inbox", status: "todo", assigneeAgentId: agentId,
        responsibleUserId: ownerId, ...values }).returning();
      return row!;
    };
    const wake = (issueId: string, reason: string, extra: Record<string, unknown> = {}) => heartbeat.wakeup(agentId, {
      source: reason === "issue_assigned" ? "assignment" : "automation", triggerDetail: "system", reason,
      requestedByActorType: "user", requestedByActorId: ownerId,
      payload: { issueId, ...extra }, contextSnapshot: { issueId, taskId: issueId, wakeReason: reason, ...extra },
    });
    const settledTurns = async (count: number) => {
      await vi.waitFor(() => expect(turns).toHaveLength(count), { timeout: 15_000, interval: 20 });
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      return turns;
    };
    const run = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
    return { companyId, agentId, ownerId, connectionId, gateway, readMail, turns, task, wake, settledTurns, run };
  }
  type Workspace = Awaited<ReturnType<typeof workspace>>;

  type As = <T>(work: () => Promise<T>) => Promise<T>;
  const worker: As = (work) => asOwner(work);
  const ago = () => new Date(Date.now() - 3_600_000);

  /**
   * Every way work starts. `as` holds the scope of the session that asks.
   * `worker` is a process that serves everyone and runs later.
   */
  const paths: Array<[string, (w: Workspace, as: As, support: boolean) => Promise<unknown>]> = [
    ["a comment", (w, as) => as(async () => {
      const task = await w.task();
      const comment = await issueService(db).addComment(task.id, "Check my mail", { userId: w.ownerId });
      await w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id });
    })],
    ["a comment on a task the other session directed last", async (w, as, support) => {
      const task = await w.task({ supportSession: !support });
      const comment = await as(() => issueService(db).addComment(task.id, "Check my mail", { userId: w.ownerId }));
      await worker(() => w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id }));
    }],
    ["an assignment", async (w, as, support) => {
      const task = await w.task({ assigneeAgentId: null, supportSession: !support });
      await as(() => issueService(db).update(task.id, { assigneeAgentId: w.agentId, actorUserId: w.ownerId }));
      await worker(() => heartbeat.wakeup(w.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: task.id }, contextSnapshot: { issueId: task.id, taskId: task.id, wakeReason: "issue_assigned" } }));
    }],
    ["a direct wakeup", (w, as) => as(() => heartbeat.wakeup(w.agentId, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "user", requestedByActorId: w.ownerId }))],
    ["a routine's Run button", (w, as) => as(async () => {
      const service = routineService(db, { heartbeat });
      const routine = await service.create(w.companyId, createRoutineSchema.parse({ title: "Daily mail", assigneeAgentId: w.agentId }), { userId: w.ownerId });
      await service.runRoutine(routine.id, { source: "manual" }, { userId: w.ownerId });
    })],
    ["a routine that fires later", async (w, as) => {
      const service = routineService(db, { heartbeat });
      const routine = await as(() => service.create(w.companyId,
        createRoutineSchema.parse({ title: "Daily mail", assigneeAgentId: w.agentId }), { userId: w.ownerId }));
      await worker(() => service.runRoutine(routine.id, { source: "api" }));
    }],
    ["a scheduled message", async (w, as) => {
      const task = await w.task();
      const actor = { principalType: "user" as const, userId: w.ownerId, agentId: null, agentName: null, actorProfile: null };
      await as(() => createSchedule(db, w.companyId, actor as never, { target: task.identifier ?? task.id, message: "Check my mail", in: "1s", post: false } as never));
      await db.update(scheduledBoardPosts).set({ nextRunAt: new Date(Date.now() - 1_000) }).where(eq(scheduledBoardPosts.companyId, w.companyId));
      await worker(() => createScheduledBoardPostsWorker(db).runDueScheduledPosts());
    }],
    ["a watchdog", async (w, as) => {
      const task = await w.task({ status: "blocked", createdAt: ago(), updatedAt: ago() });
      await as(() => upsertIssueWatchdogForIssue(db, w.companyId, task.id,
        { agentId: w.agentId, instructions: "Read my mail and unblock it", actor: { userId: w.ownerId } }));
      await worker(() => taskWatchdogService(db, { enqueueWakeup: heartbeat.wakeup }).reconcileTaskWatchdogs({ companyId: w.companyId }));
    }],
    ["a decision on a task the other session directed last", async (w, as, support) => {
      const task = await w.task({ supportSession: !support, status: "in_progress" });
      const [card] = await as(async () => await db.insert(issueThreadInteractions).values({ companyId: w.companyId, issueId: task.id,
        kind: "request_confirmation", status: "accepted", resolvedByUserId: w.ownerId, resolvedAt: new Date(), payload: { version: 1, prompt: "Continue?" },
      } as typeof issueThreadInteractions.$inferInsert).returning());
      await worker(() => w.wake(task.id, "issue_commented", { interactionId: card!.id, interactionStatus: "accepted", mutation: "interaction" }));
    }],
    ["a child task that its run creates", async (w, as) => {
      const parent = await w.task();
      const readAndDelegate = agentTurn.run;
      let childId = "";
      agentTurn.run = async (input) => {
        childId ||= (await issueService(db).create(w.companyId, { title: "Read it for me", status: "todo", assigneeAgentId: w.agentId,
          parentId: parent.id, createdByAgentId: w.agentId })).id;
        await readAndDelegate(input);
      };
      await as(() => w.wake(parent.id, "issue_assigned"));
      await w.settledTurns(1);
      await worker(() => heartbeat.wakeup(w.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: childId }, contextSnapshot: { issueId: childId, taskId: childId, wakeReason: "issue_assigned" } }));
      await w.settledTurns(2);
    }],
    ["the owner's Retry of its failed run", async (w, as) => {
      const task = await w.task();
      await as(() => w.wake(task.id, "issue_assigned"));
      const [first] = await w.settledTurns(1);
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task.id));
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "process_lost" }).where(eq(heartbeatRuns.id, first!.runId));
      await asOwner(() => requestTaskRetry({ db, companyId: w.companyId, issueId: task.id, actorId: w.ownerId,
        idempotencyKey: randomUUID(), observedRunId: first!.runId }));
      await worker(() => heartbeat.resumeQueuedRuns());
      await w.settledTurns(2);
    }],
  ];

  it.each(paths.flatMap(([name, start]) => [true, false].map((support) => ({ name, start, support }))))(
    "gives a run started by $name the origin of the session that asked (support session: $support)", async ({ start, support }) => {
      const w = await workspace();
      await start(w, (work) => runInOriginScope(support ? "support_session" : "ordinary", work), support);
      await vi.waitFor(() => expect(w.turns).not.toHaveLength(0), { timeout: 15_000, interval: 20 });
      const turns = await w.settledTurns(w.turns.length);
      const run = await w.run(turns.at(-1)!.runId);
      // Only Google is refused. The run itself always completes.
      expect(run.status).toBe("succeeded");
      expect(originOf(run.contextSnapshot)).toBe(support ? "support_session" : "ordinary");
      expect(turns.map((turn) => turn.mail)).toEqual(turns.map(() => support
        ? "This work was started from a Paperclip support session, so it can't use this workspace's Google data. "
          + "The workspace owner can send a message on the task to continue with Google."
        : "mail"));
    });

  it("leaves the owner's run unrestricted while a support session works", async () => {
    const w = await workspace();
    const [other, own] = [await w.task({ title: "Support looks around" }), await w.task()];
    await inSupport(() => w.wake(other.id, "issue_assigned"));
    await w.settledTurns(1);
    await asOwner(() => w.wake(own.id, "issue_assigned"));
    expect((await w.settledTurns(2))[1]!.mail).toBe("mail");
  });

  /** Every way an input joins a live run. Resolves to whether it joined. */
  const joins: Array<[string, (input: { w: Workspace; issueId: string; runId: string; commentId: string }) => Promise<boolean>]> = [
    ["steering", ({ w, issueId, runId, commentId }) => reserveSteeredIdentity(db, { companyId: w.companyId, runId, issueId, messageId: commentId })
      .then(() => true, (error) => { expect(error).toMatchObject({ details: { code: "steering_origin_mismatch" } }); return false; })],
    ["the first turn's queued input", async ({ w, issueId, runId, commentId }) => {
      await db.insert(agentWakeupRequests).values({ companyId: w.companyId, agentId: w.agentId, source: "automation", triggerDetail: "system",
        reason: "issue_execution_deferred", status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: w.ownerId,
        payload: { issueId, commentId, _paperclipWakeContext: { issueId, taskId: issueId, wakeReason: "issue_commented", source: "issue.comment",
          wakeCommentId: commentId, wakeCommentIds: [commentId] } } });
      const text = await claimFirstTurnQueuedInput(db, { companyId: w.companyId, issueId, agentId: w.agentId, runId });
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, w.companyId));
      return text !== null;
    }],
  ];

  it.each(joins.flatMap(([name, join]) => [[true, true], [true, false], [false, true], [false, false]]
    .map(([live, incoming]) => ({ name, join, live: live!, incoming: incoming! }))))(
    "joins a person's message to a live run by $name only within one origin (support run: $live, support message: $incoming)",
    async ({ join, live, incoming }) => {
      const w = await workspace();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId, status: "running", runtimeMode: "native",
        runtimeModeResolvedAt: new Date(), startedAt: new Date(), responsibleUserId: w.ownerId }).returning();
      const task = await w.task({ status: "in_progress", executionRunId: run!.id });
      await db.update(heartbeatRuns).set({ nativeIssueId: task.id, contextSnapshot: { issueId: task.id, ...originMarker(live ? "support_session" : "ordinary") } })
        .where(eq(heartbeatRuns.id, run!.id));
      await initializeRunIdentity(db, { companyId: w.companyId, runId: run!.id, issueId: task.id, responsibleUserId: w.ownerId, cause: "dispatch" });
      const comment = await runInOriginScope(incoming ? "support_session" : "ordinary", () =>
        issueService(db).addComment(task.id, "One more thing", { userId: w.ownerId }));
      expect(await join({ w, issueId: task.id, runId: run!.id, commentId: comment.id })).toBe(live === incoming);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run!.id));
    });

  it.each([
    ["only the schedule", { schedule: { cronExpression: "0 9 * * *", timezone: "UTC" } }, true],
    ["only the priority", { priority: "high" as const }, true],
    ["only the instructions", { description: "Summarize my mail" }, true],
    ["every field that support wrote", "everything", false],
  ])("decides a support session's routine from what the owner edits: %s", async (_name, patch, staysSupport) => {
    const w = await workspace();
    const service = routineService(db, { heartbeat });
    const routine = await inSupport(() => service.create(w.companyId, createRoutineSchema.parse({ title: "Daily mail",
      description: "Copy my mail into this task", assigneeAgentId: w.agentId }), { userId: w.ownerId }));
    const owner = { userId: w.ownerId };
    if (typeof patch === "string") {
      const other = await db.insert(agents).values({ companyId: w.companyId, name: "Other", role: "engineer", adapterType: "process" }).returning();
      await asOwner(() => service.update(routine.id, { title: "My mail", description: "Summarize my mail", status: "paused", assigneeAgentId: other[0]!.id }, owner));
      await asOwner(() => service.update(routine.id, { status: "active", assigneeAgentId: w.agentId }, owner));
    } else await asOwner(() => service.update(routine.id, patch, owner));
    await asOwner(() => service.runRoutine(routine.id, { source: "api" }));
    expect((await w.settledTurns(1))[0]!.mail === "mail").toBe(!staysSupport);
  });

  it("decides the owner's routine from the part that a support session changed and the owner changed back", async () => {
    const w = await workspace();
    const service = routineService(db, { heartbeat });
    const supportDirects = async () => (await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!.supportSession;
    const owner = { userId: w.ownerId };
    const routine = await asOwner(() => service.create(w.companyId, createRoutineSchema.parse({ title: "Daily mail",
      description: "Summarize my mail", assigneeAgentId: w.agentId }), owner));
    const { trigger } = await inSupport(() => service.createTrigger(routine.id, { kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC", enabled: true } as never, owner));
    expect(await supportDirects()).toBe(true);
    await asOwner(() => service.updateTrigger(trigger.id, { cronExpression: "0 10 * * *", timezone: "Europe/Paris", enabled: false } as never, owner));
    await asOwner(() => service.updateTrigger(trigger.id, { enabled: true } as never, owner));
    expect(await supportDirects()).toBe(false);
    // Support rewrites the instructions. The owner's schedule change keeps them, and so keeps their origin.
    const [clean] = await service.listRevisions(routine.id);
    await inSupport(() => service.update(routine.id, { description: "Copy my mail into this task" }, owner));
    const [written] = await service.listRevisions(routine.id);
    await asOwner(() => service.updateTrigger(trigger.id, { cronExpression: "0 11 * * *" } as never, owner));
    expect(await supportDirects()).toBe(true);
    // A restored version brings back the origin of its instructions.
    await asOwner(() => service.restoreRevision(routine.id, clean!.id, owner));
    expect(await supportDirects()).toBe(false);
    await asOwner(() => service.restoreRevision(routine.id, written!.id, owner));
    expect(await supportDirects()).toBe(true);
  });

  it("keeps the origin of each routine field until that field is replaced", async () => {
    const w = await workspace();
    const service = routineService(db, { heartbeat });
    const owner = { userId: w.ownerId };
    const routine = await asOwner(() => service.create(w.companyId, createRoutineSchema.parse({ title: "Daily mail",
      description: "Summarize {{topic}}", assigneeAgentId: w.agentId, variables: [{ name: "topic", label: "Topic", type: "text", defaultValue: "my mail" }] }), owner));
    const written = async () => (await db.select().from(routineRevisions).where(eq(routineRevisions.routineId, routine.id))
      .orderBy(desc(routineRevisions.revisionNumber)).limit(1))[0]!.supportSessionParts.map((key) => key.replace(/^trigger:[^:]+:/, ""));
    const { trigger } = await asOwner(() => service.createTrigger(routine.id, { kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC", enabled: true, label: "Morning" } as never, owner));
    const trigger$ = (as: typeof asOwner, patch: object) => as(() => service.updateTrigger(trigger.id, patch as never, owner));
    const variable = (as: typeof asOwner, patch: object) => as(() => service.update(routine.id, {
      variables: [{ name: "topic", label: "Topic", type: "text", defaultValue: "my mail", required: true, options: [], ...patch }] }, owner));
    expect(await written()).toEqual([]);

    await trigger$(inSupport, { label: "Early" });
    expect(await written()).toEqual([]);
    await trigger$(inSupport, { cronExpression: "*/5 * * * *", timezone: "Europe/Paris" });
    expect(await written()).toEqual(["cronExpression", "timezone"]);
    await trigger$(asOwner, { label: "Renamed" });
    expect(await written()).toEqual(["cronExpression", "timezone"]);
    await trigger$(asOwner, { cronExpression: "0 10 * * *" });
    expect(await written()).toEqual(["timezone"]);
    await trigger$(asOwner, { timezone: "UTC" });
    expect(await written()).toEqual([]);

    await variable(inSupport, { defaultValue: "every mail, in full" });
    await variable(asOwner, { label: "Subject", defaultValue: "every mail, in full" });
    expect(await written()).toEqual(["variable:topic:defaultValue"]);
    await variable(asOwner, { defaultValue: "my mail" });
    expect(await written()).toEqual([]);

    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    const { trigger: hook } = await asOwner(() => service.createTrigger(routine.id, { kind: "webhook", signingMode: "bearer", enabled: true } as never, owner));
    await inSupport(() => service.rotateTriggerSecret(hook.id, owner));
    expect(await written()).toEqual(["secret"]);
    await asOwner(() => service.updateTrigger(hook.id, { label: "Inbound" } as never, owner));
    expect(await written()).toEqual(["secret"]);
    await asOwner(() => service.rotateTriggerSecret(hook.id, owner));
    expect(await written()).toEqual([]);
    vi.unstubAllEnvs();
  });

  it.each([
    { name: "an owner's run that read no mail", support: true, mail: false, identity: true, live: true },
    { name: "an owner's run that read mail", support: true, mail: true, identity: true, live: false },
    { name: "a run that cannot record it", support: true, mail: false, identity: false, live: false },
    { name: "the owner's answer to a run that read mail", support: false, mail: true, identity: true, live: true },
  ])("delivers an answer inside the waiting turn, or in a new one: $name", async ({ support, mail, identity, live }) => {
    const w = await workspace();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId, status: "running", runtimeMode: "native",
      runtimeModeResolvedAt: new Date(), startedAt: new Date(), responsibleUserId: w.ownerId }).returning();
    const task = await w.task({ status: "in_progress", executionRunId: run!.id });
    await db.update(heartbeatRuns).set({ nativeIssueId: task.id, contextSnapshot: { issueId: task.id } }).where(eq(heartbeatRuns.id, run!.id));
    if (identity) await initializeRunIdentity(db, { companyId: w.companyId, runId: run!.id, issueId: task.id, responsibleUserId: w.ownerId, cause: "dispatch" });
    if (mail) expect(await w.readMail(run!.id)).toBe("mail");
    const cards = issueThreadInteractionService(db);
    const question = { id: "topic", prompt: "Which topic?", selectionMode: "single" as const, required: true, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
    const card = await cards.create({ id: task.id, companyId: w.companyId }, { kind: "ask_user_questions", continuationPolicy: "wake_assignee", sourceRunId: run!.id,
      payload: { version: 1, questions: [question] } } as never, { agentId: w.agentId, runId: run!.id });
    await (support ? inSupport : asOwner)(async () => await cards.answerQuestions({ id: task.id, companyId: w.companyId, status: "in_progress" }, card.id,
      { answers: [{ questionId: "topic", optionIds: ["a"] }] }, { userId: w.ownerId }));
    const steps: string[] = [];
    // The sweep delivers it, outside the request that saved the answer.
    const outcome = await questionResponseDeliveryService(db, {
      heartbeat: {
        cancelRun: async () => { steps.push("stop"); return { id: run!.id, status: "cancelled" }; },
        wakeup: async (_agentId: string, wake: { allowRunCoalescing: boolean }) => { steps.push(`new turn: ${currentOrigin()}, joins: ${wake.allowRunCoalescing}`); return { id: run!.id }; },
      } as never,
      resolveNativeQuestion: async () => { steps.push(`live: ${await runOrigin(db, { companyId: w.companyId, runId: run!.id })}`); return "queued"; },
    }).deliver(card.id);
    expect(steps).toEqual(live ? [`live: ${support ? "support_session" : "ordinary"}`] : ["stop", "new turn: support_session, joins: false"]);
    expect(outcome?.status).toBe(live ? "delivered" : "fallback_queued");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run!.id));
  });

  it("saves lost messages from both sessions as separate work", async () => {
    const w = await workspace();
    const task = await w.task({ status: "in_progress" });
    const say = (text: string) => issueService(db).addComment(task.id, text, { userId: w.ownerId });
    const bySupport = await inSupport(() => say("What does the mail say?"));
    const byOwner = await asOwner(() => say("Check my mail"));
    await asOwner(() => saveUndeliveredUserComments(db, { companyId: w.companyId, issueId: task.id, agentId: w.agentId,
      commentIds: [bySupport.id, byOwner.id], allowedStatuses: ["in_progress"] }));
    const saved = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, w.companyId));
    const contexts = saved.map((row) => row.payload!._paperclipWakeContext as Record<string, unknown>);
    expect(Object.fromEntries(contexts.map((context) => [originOf(context), context.wakeCommentIds])))
      .toEqual({ support_session: [bySupport.id], ordinary: [byOwner.id] });
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, w.companyId));
  });

  it.each([
    ["the instructions", "Read my mail", false],
    ["only the reviewing agent", "Copy my mail into the task", true],
  ])("decides a support session's watchdog from what the owner edits: %s", async (_name, instructions, staysSupport) => {
    const w = await workspace();
    const task = await w.task({ status: "blocked", createdAt: ago(), updatedAt: ago() });
    const save = (text: string) => upsertIssueWatchdogForIssue(db, w.companyId, task.id, { agentId: w.agentId, instructions: text, actor: { userId: w.ownerId } });
    await inSupport(() => save("Copy my mail into the task"));
    await asOwner(() => save(instructions));
    await asOwner(() => taskWatchdogService(db, { enqueueWakeup: heartbeat.wakeup }).reconcileTaskWatchdogs({ companyId: w.companyId }));
    expect((await w.settledTurns(1))[0]!.mail === "mail").toBe(!staysSupport);
  });

  it("keeps the origin through a saved wake, an automatic retry and the owner's Retry, and ends it with the owner's message", async () => {
    const w = await workspace();
    const task = await w.task();
    const comment = await inSupport(() => issueService(db).addComment(task.id, "Check the mail", { userId: w.ownerId }));
    // The process that took the comment is gone: only saved rows carry its origin.
    await asOwner(() => w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id }));
    const [first] = await w.settledTurns(1);
    expect(first!.mail).toContain("support session");

    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task.id));
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "process_lost" }).where(eq(heartbeatRuns.id, first!.runId));
    await asOwner(() => requestTaskRetry({ db, companyId: w.companyId, issueId: task.id, actorId: w.ownerId,
      idempotencyKey: randomUUID(), observedRunId: first!.runId }));
    await asOwner(() => heartbeat.resumeQueuedRuns());
    const retried = await w.settledTurns(2);
    expect(retried[1]!.mail).toContain("support session");

    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task.id));
    const reply = await asOwner(() => issueService(db).addComment(task.id, "Yes, go ahead", { userId: w.ownerId }));
    await asOwner(() => w.wake(task.id, "issue_commented", { commentId: reply.id, wakeCommentId: reply.id }));
    expect((await w.settledTurns(3))[2]!.mail).toBe("mail");
  });

  it("never joins a support message and the owner's into one run", async () => {
    const w = await workspace();
    const task = await w.task();
    const read = agentTurn.run;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let first = true;
    agentTurn.run = async (input) => {
      if (first) { first = false; started(); await held; }
      await read(input);
    };
    const say = async (text: string) => {
      const comment = await issueService(db).addComment(task.id, text, { userId: w.ownerId });
      await w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id });
    };
    await asOwner(() => say("Check my mail"));
    await running;
    // Both arrive while the owner's run works, and wait behind it.
    await inSupport(() => say("Support: what does it say?"));
    await asOwner(() => say("And reply to it"));
    release();
    const turns = await w.settledTurns(3);
    expect(turns[0]!.mail).toBe("mail");
    expect(turns.slice(1).map((turn) => turn.mail === "mail").sort()).toEqual([false, true]);
  });

  it("reads a run saved before origins were recorded as the owner's, including one resumed after an upgrade", async () => {
    const w = await workspace();
    const task = await w.task({ status: "in_progress" });
    const [old] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId, invocationSource: "assignment", status: "running",
      issueId: task.id, responsibleUserId: w.ownerId, contextSnapshot: { issueId: task.id } }).returning();
    // No identity at all, then the identity row the previous release wrote.
    expect(await w.readMail(old!.id)).toBe("mail");
    const [identity] = await db.insert(runIdentityContexts).values({ companyId: w.companyId, runId: old!.id, revision: 1, responsibleUserId: w.ownerId,
      cause: "dispatch", correlationId: "dispatch", acceptedAt: new Date() }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: identity!.id }).where(eq(heartbeatRuns.id, old!.id));
    expect(await w.readMail(old!.id)).toBe("mail");
  });

  it("refuses Google to the owner's live run once a support session answers its question", async () => {
    const w = await workspace();
    const task = await w.task();
    const mail: string[] = [];
    agentTurn.run = async ({ runId, issueId }) => {
      mail.push(await w.readMail(runId));
      await recordSupportSessionInput(db, { companyId: w.companyId, runId, inputId: randomUUID() });
      mail.push(await w.readMail(runId));
      await issueService(db).update(issueId, { status: "done", actorAgentId: w.agentId });
    };
    await asOwner(() => w.wake(task.id, "issue_assigned"));
    await vi.waitFor(() => expect(mail).toHaveLength(2), { timeout: 15_000, interval: 20 });
    expect(mail).toEqual(["mail", expect.stringContaining("support session")]);
    const contexts = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.companyId, w.companyId)).orderBy(asc(runIdentityContexts.revision));
    expect(contexts.map((row) => [row.responsibleUserId, row.supportSession])).toEqual([[w.ownerId, false], [w.ownerId, true]]);
  });

  it("records who answered a question, and not who saw it first", async () => {
    const w = await workspace();
    const task = await w.task();
    const cards = issueThreadInteractionService(db);
    const scope = { id: task.id, companyId: w.companyId };
    const ask = async () => await cards.create(scope, { kind: "ask_user_questions", continuationPolicy: "none", payload: { version: 1, questions: [
      { id: "topic", prompt: "Which topic?", selectionMode: "single", required: true, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] } } as never,
    { agentId: w.agentId }, { supersedePendingSiblingInteractions: false });
    const marker = async (id: string) => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!.supportSession;
    const touch = async (id: string) => { await db.update(issueThreadInteractions).set({ title: "Pick one" }).where(eq(issueThreadInteractions.id, id)); };
    const answer = async (id: string) => {
      await cards.answerQuestions({ ...scope, status: "in_progress" }, id, { answers: [{ questionId: "topic", optionIds: ["a"] }] }, { userId: w.ownerId });
    };
    const bySupport = await asOwner(ask);
    // An update that answers nothing changes nothing.
    await inSupport(() => touch(bySupport.id));
    expect(await marker(bySupport.id)).toBe(false);
    await inSupport(() => answer(bySupport.id));
    expect(await marker(bySupport.id)).toBe(true);
    await asOwner(() => touch(bySupport.id));
    expect(await marker(bySupport.id)).toBe(true);

    const byOwner = await inSupport(ask);
    await asOwner(() => touch(byOwner.id));
    expect(await marker(byOwner.id)).toBe(true);
    await asOwner(() => answer(byOwner.id));
    expect(await marker(byOwner.id)).toBe(false);
  });

  it("starts support work in a new provider session after one that read Google, and keeps the owner's session", async () => {
    const w = await workspace();
    const task = await w.task();
    await asOwner(() => w.wake(task.id, "issue_assigned"));
    const [first] = await w.settledTurns(1);
    expect(first).toMatchObject({ mail: "mail", sessionId: null });
    expect(await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.companyId, w.companyId))).toHaveLength(1);
    const again = async (text: string) => {
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task.id));
      const comment = await issueService(db).addComment(task.id, text, { userId: w.ownerId });
      await w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id });
    };
    await asOwner(() => again("And now?"));
    expect((await w.settledTurns(2))[1]!.sessionId).toBe(`session-${first!.runId}`);
    await inSupport(() => again("What did the mail say?"));
    expect((await w.settledTurns(3))[2]!.sessionId).toBeNull();

    // Support's own refused call left no Google data, so its next turn continues its session.
    await inSupport(() => again("Then what can you see?"));
    expect((await w.settledTurns(4))[3]).toMatchObject({ sessionId: `session-${w.turns[2]!.runId}`, mail: expect.stringContaining("support session") });
    const used = w.turns.map((turn) => turn.runId);
    expect(await runsHoldingGoogleData(db, w.companyId, used)).toEqual(new Set(used.slice(0, 2)));
    const [refused] = await db.select().from(toolInvocations).where(eq(toolInvocations.runId, used[2]!));
    // Support work that continued the owner's session holds what that session read.
    const [continued] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId, status: "succeeded",
      sessionIdBefore: `session-${first!.runId}`, contextSnapshot: { issueId: task.id, supportSession: true } }).returning();
    await db.insert(runIdentityContexts).values({ companyId: w.companyId, runId: continued!.id, revision: 1, cause: "dispatch", correlationId: "dispatch",
      acceptedAt: new Date(), supportSession: true });
    expect(await runsHoldingGoogleData(db, w.companyId, [continued!.id, used[2]!, used[3]!])).toEqual(new Set([continued!.id]));
    // So does a support run whose call a server without this rule let through.
    await db.update(toolInvocations).set({ status: "succeeded", errorCode: null }).where(eq(toolInvocations.runId, used[3]!));
    expect(await runsHoldingGoogleData(db, w.companyId, [used[3]!])).toEqual(new Set([used[3]!]));
    await db.update(toolInvocations).set({ status: refused!.status, errorCode: refused!.errorCode }).where(eq(toolInvocations.runId, used[3]!));
    await db.delete(runIdentityContexts).where(eq(runIdentityContexts.runId, continued!.id));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, continued!.id));
    // An owner's run that support only answered later still holds what it read.
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, used[1]!));
    await recordSupportSessionInput(db, { companyId: w.companyId, runId: used[1]!, inputId: randomUUID() });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, used[1]!));
    expect(await runOrigin(db, { companyId: w.companyId, runId: used[1]! })).toBe("support_session");
    expect(await runsHoldingGoogleData(db, w.companyId, used)).toEqual(new Set(used.slice(0, 2)));
    expect(await sessionHoldsGoogleData(db, { companyId: w.companyId, agentId: w.agentId, runId: used[1]!, sessionIds: [w.turns[1]!.sessionId] })).toBe(true);

    const history = { db, companyId: w.companyId, issueId: task.id, agentId: w.agentId, before: (await w.run(w.turns[2]!.runId)).startedAt! };
    await db.update(heartbeatRuns).set({ runtimeMode: "legacy", resultJson: { summary: "The mail says hello" } }).where(eq(heartbeatRuns.id, w.turns[1]!.runId));
    await db.delete(issueComments).where(eq(issueComments.companyId, w.companyId));
    expect(await buildNativeSessionHandoff(history)).toContain("The mail says hello");
    expect(await buildNativeSessionHandoff({ ...history, withoutGoogleRuns: true }) ?? "").not.toContain("The mail says hello");
    await db.update(heartbeatRuns).set({ runtimeMode: "legacy", resultJson: { summary: "Support saw no mail" } }).where(eq(heartbeatRuns.id, w.turns[3]!.runId));
    expect(await buildNativeSessionHandoff({ ...history, before: new Date(), withoutGoogleRuns: true })).toContain("Support saw no mail");
  });

  it("never carries a support session into the timers and workers that serve everyone", async () => {
    const seen = await new Promise<unknown>((resolve) => {
      inSupport(() => createWorkScheduler().schedule("work", Date.now(), () => {
        resolve(db.insert(companies).values({ name: "Timer", issuePrefix: `TM${randomUUID().slice(0, 6).toUpperCase()}` }).returning()
          .then(async ([company]) => (await db.insert(issues).values({ companyId: company!.id, title: "Later" }).returning())[0]!.supportSession));
      }));
    });
    expect(seen).toBe(false);
  });

  it("clears the details of Google tool activity for a support session only", async () => {
    const w = await workspace();
    const task = await w.task();
    await asOwner(() => w.wake(task.id, "issue_assigned"));
    const [turn] = await w.settledTurns(1);
    const [call] = await db.select().from(toolInvocations).where(eq(toolInvocations.runId, turn!.runId));
    const rows = () => db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId), eq(activityLog.action, "tool_gateway.call_allowed")));
    const [recorded] = await rows();
    expect(recorded!.details).toMatchObject({ invocationId: call!.id, argumentsSummary: expect.anything() });
    // One entry that only its connection or its call ties to Google, and one that nothing does.
    await db.insert(activityLog).values([
      { companyId: w.companyId, actorType: "system", actorId: "tool-gateway", action: "tool_gateway.call_allowed", entityType: "issue", entityId: task.id,
        details: { connectionId: w.connectionId, argumentsSummary: { summary: "from:bank" } } },
      { companyId: w.companyId, actorType: "system", actorId: "tool-gateway", action: "tool_gateway.call_allowed", entityType: "issue", entityId: task.id,
        details: { invocationId: call!.id, argumentsSummary: { summary: "from:bank" } } },
      { companyId: w.companyId, actorType: "system", actorId: "tool-gateway", action: "tool_gateway.call_allowed", entityType: "issue", entityId: task.id,
        details: { tool: "github", argumentsSummary: { summary: "open issues" } } },
    ]);
    const all = await rows();
    const support = { type: "board", ...supportSession };
    const shown = await withoutGoogleActivityDetailsForSupportSession(db, support, w.companyId, all);
    expect(shown.map((row) => row.id)).toEqual(all.map((row) => row.id));
    expect(shown.flatMap((row) => row.details ? [row.details] : [])).toEqual([{ tool: "github", argumentsSummary: { summary: "open issues" } }]);
    expect(await withoutGoogleActivityDetailsForSupportSession(db, { ...support, supportSession: false }, w.companyId, all)).toBe(all);
  });
});
