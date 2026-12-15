import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentTaskSessions, authUsers, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueComments,
  issues, issueThreadInteractions, routines, runIdentityContexts, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections,
  toolInvocations, toolPolicies,
} from "@paperclipai/db";
import { runInOriginScope } from "@paperclipai/db/support-session-scope";
import { createRoutineSchema } from "@paperclipai/shared";
import { and, asc, eq } from "drizzle-orm";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { routineService } from "../services/routines.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { recordSupportSessionAnswer } from "../services/run-identity.js";
import { createWorkScheduler } from "../services/work-scheduler.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { buildNativeSessionHandoff } from "../services/native-runtime/native-session-handoff.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  SUPPORT_SESSION_GOOGLE_DATA_CODE,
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

  const inSupport = <T>(work: () => T) => runInOriginScope(true, work);
  const asOwner = <T>(work: () => T) => runInOriginScope(false, work);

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

  /** Every way a person starts work, run by whoever holds the surrounding scope. */
  const starts: Array<[string, (w: Workspace) => Promise<unknown>]> = [
    ["a comment", async (w) => {
      const task = await w.task();
      const comment = await issueService(db).addComment(task.id, "Check my mail", { userId: w.ownerId });
      await w.wake(task.id, "issue_commented", { commentId: comment.id, wakeCommentId: comment.id });
    }],
    ["an assignment", async (w) => {
      const task = await w.task({ assigneeAgentId: null });
      await issueService(db).update(task.id, { assigneeAgentId: w.agentId, actorUserId: w.ownerId });
      await w.wake(task.id, "issue_assigned");
    }],
    ["a direct wakeup", (w) => heartbeat.wakeup(w.agentId, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "user", requestedByActorId: w.ownerId })],
    ["a routine run", async (w) => {
      const service = routineService(db, { heartbeat });
      const routine = await service.create(w.companyId, createRoutineSchema.parse({ title: "Daily mail", assigneeAgentId: w.agentId }), { userId: w.ownerId });
      await service.runRoutine(routine.id, { source: "manual" }, { userId: w.ownerId });
    }],
  ];

  it.each(starts)("refuses Google to an agent run started by %s, and completes the run", async (_name, start) => {
    const w = await workspace();
    await inSupport(() => start(w));
    const [turn] = await w.settledTurns(1);
    expect(turn!.mail).toBe("This work was started from a Paperclip support session, so it can't use this workspace's Google data. "
      + "The workspace owner can send a message on the task to continue with Google.");
    const run = await w.run(turn!.runId);
    expect(run.status).toBe("succeeded");
    expect(run.contextSnapshot).toMatchObject({ supportSession: true });
  });

  it.each(starts)("leaves a run the owner starts by %s unrestricted, even while a support session works", async (_name, start) => {
    const w = await workspace();
    const other = await w.task({ title: "Support looks around" });
    await inSupport(() => w.wake(other.id, "issue_assigned"));
    await w.settledTurns(1);
    await asOwner(() => start(w));
    const turns = await w.settledTurns(2);
    expect(turns[1]!.mail).toBe("mail");
    const run = await w.run(turns[1]!.runId);
    expect(run.contextSnapshot).not.toHaveProperty("supportSession");
  });

  it("keeps a support session's routine as support work when its schedule fires later, until the owner saves it", async () => {
    const w = await workspace();
    const service = routineService(db, { heartbeat });
    const routine = await inSupport(() => service.create(w.companyId,
      createRoutineSchema.parse({ title: "Daily mail", assigneeAgentId: w.agentId }), { userId: w.ownerId }));
    await asOwner(() => service.runRoutine(routine.id, { source: "api" }));
    expect((await w.settledTurns(1))[0]!.mail).toContain("support session");
    await asOwner(() => service.update(routine.id, { description: "Summarize my mail" }, { userId: w.ownerId }));
    expect((await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!.supportSession).toBe(false);
    await asOwner(() => service.runRoutine(routine.id, { source: "api" }));
    expect((await w.settledTurns(2))[1]!.mail).toBe("mail");
  });

  it("keeps a child task that support work creates as support work", async () => {
    const w = await workspace();
    const parent = await w.task();
    const readAndDelegate = agentTurn.run;
    let childId = "";
    agentTurn.run = async (input) => {
      if (!childId) {
        const child = await issueService(db).create(w.companyId, { title: "Read it for me", status: "todo", assigneeAgentId: w.agentId,
          parentId: parent.id, createdByAgentId: w.agentId });
        childId = child.id;
      }
      await readAndDelegate(input);
    };
    await inSupport(() => w.wake(parent.id, "issue_assigned"));
    await w.settledTurns(1);
    // The child's own wake arrives later, from a worker with no request behind it.
    await asOwner(() => heartbeat.wakeup(w.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: childId }, contextSnapshot: { issueId: childId, taskId: childId, wakeReason: "issue_assigned" } }));
    const turns = await w.settledTurns(2);
    expect(turns[1]).toMatchObject({ issueId: childId, mail: expect.stringContaining("support session") });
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
      await recordSupportSessionAnswer(db, { companyId: w.companyId, runId, interactionId: randomUUID() });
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
    const ask = async () => (await db.insert(issueThreadInteractions).values({ companyId: w.companyId, issueId: task.id,
      kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: [] } } as typeof issueThreadInteractions.$inferInsert).returning())[0]!;
    const answer = async (id: string) => (await db.update(issueThreadInteractions).set({ status: "answered" })
      .where(eq(issueThreadInteractions.id, id)).returning())[0]!;
    const bySupport = await asOwner(ask);
    expect((await inSupport(() => answer(bySupport.id))).supportSession).toBe(true);
    const byOwner = await inSupport(ask);
    const answered = await asOwner(() => answer(byOwner.id));
    expect(answered.supportSession).toBe(false);
    // Later bookkeeping on an answered card changes nothing.
    expect((await inSupport(() => db.update(issueThreadInteractions).set({ title: "Done" })
      .where(eq(issueThreadInteractions.id, byOwner.id)).returning()))[0]!.supportSession).toBe(false);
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

    const history = { db, companyId: w.companyId, issueId: task.id, agentId: w.agentId, before: new Date() };
    await db.update(heartbeatRuns).set({ runtimeMode: "legacy", resultJson: { summary: "The mail says hello" } }).where(eq(heartbeatRuns.id, w.turns[1]!.runId));
    await db.delete(issueComments).where(eq(issueComments.companyId, w.companyId));
    expect(await buildNativeSessionHandoff(history)).toContain("The mail says hello");
    expect(await buildNativeSessionHandoff({ ...history, withoutGoogleRuns: true }) ?? "").not.toContain("The mail says hello");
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
