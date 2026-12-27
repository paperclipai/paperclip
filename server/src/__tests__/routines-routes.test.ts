import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const companyId = "22222222-2222-4222-8222-222222222222";
const agentId = "11111111-1111-4111-8111-111111111111";
const routineId = "33333333-3333-4333-8333-333333333333";
const projectId = "44444444-4444-4444-8444-444444444444";
const otherAgentId = "55555555-5555-4555-8555-555555555555";
const revisionId = "77777777-7777-4777-8777-777777777777";

const routine = {
  id: routineId,
  companyId,
  projectId,
  goalId: null,
  parentIssueId: null,
  title: "Daily routine",
  description: null,
  assigneeAgentId: agentId,
  priority: "medium",
  status: "active",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  variables: [],
  latestRevisionId: revisionId,
  latestRevisionNumber: 1,
  createdByAgentId: null,
  createdByUserId: null,
  updatedByAgentId: null,
  updatedByUserId: null,
  lastTriggeredAt: null,
  lastEnqueuedAt: null,
  createdAt: new Date("2026-03-20T00:00:00.000Z"),
  updatedAt: new Date("2026-03-20T00:00:00.000Z"),
};

const revision = {
  id: revisionId,
  companyId,
  routineId,
  revisionNumber: 1,
  title: "Daily routine",
  description: null,
  snapshot: {
    version: 1,
    routine: {
      id: routineId,
      companyId,
      projectId,
      goalId: null,
      parentIssueId: null,
      title: "Daily routine",
      description: null,
      assigneeAgentId: agentId,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
      variables: [],
    },
    triggers: [],
  },
  changeSummary: "Created routine",
  restoredFromRevisionId: null,
  createdByAgentId: null,
  createdByUserId: "board-user",
  createdByRunId: null,
  createdAt: new Date("2026-03-20T00:00:00.000Z"),
};
const pausedRoutine = {
  ...routine,
  status: "paused",
};
const trigger = {
  id: "66666666-6666-4666-8666-666666666666",
  companyId,
  routineId,
  kind: "schedule",
  label: "weekday",
  enabled: false,
  cronExpression: "0 10 * * 1-5",
  timezone: "UTC",
  nextRunAt: null,
  lastFiredAt: null,
  publicId: null,
  secretId: null,
  signingMode: null,
  replayWindowSec: null,
  lastRotatedAt: null,
  lastResult: null,
  createdByAgentId: null,
  createdByUserId: null,
  updatedByAgentId: null,
  updatedByUserId: null,
  createdAt: new Date("2026-03-20T00:00:00.000Z"),
  updatedAt: new Date("2026-03-20T00:00:00.000Z"),
};

const mockRoutineService = vi.hoisted(() => ({
  list: vi.fn(),
  listAutocomplete: vi.fn(),
  get: vi.fn(),
  getDetail: vi.fn(),
  getDescriptionDocument: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  listRevisions: vi.fn(),
  listRevisionsForRoutine: vi.fn(),
  getRevisionDiffForRoutine: vi.fn(),
  restoreRevision: vi.fn(),
  listRuns: vi.fn(),
  listRunsForRoutine: vi.fn(),
  createTrigger: vi.fn(),
  getTrigger: vi.fn(),
  updateTrigger: vi.fn(),
  deleteTrigger: vi.fn(),
  rotateTriggerPublicId: vi.fn(),
  rotateTriggerSecret: vi.fn(),
  runRoutine: vi.fn(),
  firePublicTrigger: vi.fn(),
}));

const mockAnnotationService = vi.hoisted(() => ({
  listThreadsForRoutineDocument: vi.fn(),
  getThreadForRoutineDocument: vi.fn(),
  createRoutineThread: vi.fn(),
  addRoutineComment: vi.fn(),
  updateRoutineThread: vi.fn(),
  remapOpenThreadsForRoutineDocument: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockTrackRoutineCreated = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../routes/authz.js", async () => vi.importActual("../routes/authz.js"));
  // Whether the person directed the run reads the database these tests mock away; routines-e2e covers it.
  // Here every run with a person was directed by them.
  vi.doMock("../routes/agent-person-authz.js", () => ({
    agentPersonInCompany: async (_db: unknown, req: { actor: { type: string; onBehalfOfUserId?: string; onBehalfOfMemberships?: Array<{ companyId: string; status?: string; membershipRole?: string | null }> } }, companyId: string) => {
      if (req.actor.type !== "agent" || !req.actor.onBehalfOfUserId) return null;
      const membership = req.actor.onBehalfOfMemberships?.find((item) => item.companyId === companyId && item.status === "active");
      return membership ? { userId: req.actor.onBehalfOfUserId, role: membership.membershipRole ?? null } : null;
    },
    resolveAgentRequestTrust: async () => ({ kind: "standard" as const }),
    isRoutineReadableByRequest: async () => true,
    assertAgentCanMutateRoutines: async () => undefined,
  }));

  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackRoutineCreated: mockTrackRoutineCreated,
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/routines.js", () => ({
    routineService: () => mockRoutineService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    documentAnnotationService: () => mockAnnotationService,
    logActivity: mockLogActivity,
    routineService: () => mockRoutineService,
  }));
}

async function loadRouteModules() {
  // Load the route after its mocks are installed. Concurrent importActual
  // calls through the middleware barrel can cache unmocked dependencies.
  const { errorHandler } = await import("../middleware/error-handler.js");
  const { routineRoutes } = await import("../routes/routines.js");
  return { errorHandler, routineRoutes };
}

async function createApp(actor: Record<string, unknown>) {
  const { errorHandler, routineRoutes } = await loadRouteModules();
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", routineRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("routine routes", () => {
  it("forwards the Fireflies signature and exact raw JSON to the public handler", async () => {
    const app = await createApp({ type: "none" });
    const raw = '{ "event": "meeting.summarized", "meeting_id": "meeting-1", "timestamp": 1780000000000 }';
    mockRoutineService.firePublicTrigger.mockResolvedValue({ status: "ignored", routineStarted: false });
    const res = await request(app).post("/api/routine-triggers/public/fireflies-public/fire")
      .set("Content-Type", "application/json").set("X-Hub-Signature", "sha256=fixture").send(raw);
    expect(res.status).toBe(202);
    expect(mockRoutineService.firePublicTrigger).toHaveBeenCalledWith("fireflies-public", expect.objectContaining({
      firefliesSignatureHeader: "sha256=fixture", rawBody: Buffer.from(raw), payload: JSON.parse(raw),
    }));
  });

  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/activity-log.js");
    vi.doUnmock("../services/routines.js");
    vi.doUnmock("../routes/routines.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockRoutineService.list.mockResolvedValue([routine]);
    mockRoutineService.listAutocomplete.mockResolvedValue([
      { id: routine.id, title: routine.title, status: routine.status },
    ]);
    mockRoutineService.create.mockResolvedValue(routine);
    mockRoutineService.get.mockResolvedValue(routine);
    mockRoutineService.getTrigger.mockResolvedValue(trigger);
    mockRoutineService.update.mockResolvedValue({ ...routine, assigneeAgentId: otherAgentId });
    mockRoutineService.listRevisions.mockResolvedValue([revision]);
    mockRoutineService.listRevisionsForRoutine.mockResolvedValue([revision]);
    mockRoutineService.restoreRevision.mockResolvedValue({
      routine,
      revision: { ...revision, revisionNumber: 2, restoredFromRevisionId: revision.id },
      restoredFromRevisionId: revision.id,
      restoredFromRevisionNumber: revision.revisionNumber,
      secretMaterials: [],
    });
    mockRoutineService.runRoutine.mockResolvedValue({
      id: "run-1",
      source: "manual",
      status: "issue_created",
    });
    mockAccessService.canUser.mockResolvedValue(false);
    mockLogActivity.mockResolvedValue(undefined);
    mockRoutineService.getDescriptionDocument.mockResolvedValue({
      id: "99999999-9999-4999-8999-999999999999",
      companyId,
      routineId,
      key: "description",
      title: "Routine description",
      format: "markdown",
      body: "Alpha selected text omega",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: null,
      updatedByAgentId: null,
      updatedByUserId: null,
      createdAt: new Date("2026-03-20T00:00:00.000Z"),
      updatedAt: new Date("2026-03-20T00:00:00.000Z"),
    });
    mockAnnotationService.listThreadsForRoutineDocument.mockResolvedValue([]);
    mockAnnotationService.getThreadForRoutineDocument.mockResolvedValue(null);
    const annotationThread = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      issueId: null,
      routineId,
      documentId: "99999999-9999-4999-8999-999999999999",
      documentKey: "description",
      status: "open",
      anchorState: "active",
      anchorConfidence: "exact",
      originalRevisionId: revisionId,
      originalRevisionNumber: 1,
      currentRevisionId: revisionId,
      currentRevisionNumber: 1,
      selectedText: "selected text",
      prefixText: "Alpha ",
      suffixText: " omega",
      normalizedStart: 6,
      normalizedEnd: 19,
      markdownStart: 6,
      markdownEnd: 19,
      anchorSelector: {
        quote: { exact: "selected text", prefix: "Alpha ", suffix: " omega" },
        position: { normalizedStart: 6, normalizedEnd: 19, markdownStart: 6, markdownEnd: 19 },
      },
      createdByAgentId: null,
      createdByUserId: "board-user",
      resolvedByAgentId: null,
      resolvedByUserId: null,
      resolvedAt: null,
      createdAt: new Date("2026-03-20T00:00:00.000Z"),
      updatedAt: new Date("2026-03-20T00:00:00.000Z"),
      comments: [{
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        companyId,
        threadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        issueId: null,
        routineId,
        documentId: "99999999-9999-4999-8999-999999999999",
        body: "Please review",
        authorType: "user",
        authorAgentId: null,
        authorUserId: "board-user",
        createdByRunId: null,
        issueCommentId: null,
        createdAt: new Date("2026-03-20T00:00:00.000Z"),
        updatedAt: new Date("2026-03-20T00:00:00.000Z"),
      }],
    };
    mockAnnotationService.createRoutineThread.mockResolvedValue(annotationThread);
    mockAnnotationService.addRoutineComment.mockResolvedValue({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      companyId,
      threadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      issueId: null,
      routineId,
      documentId: "99999999-9999-4999-8999-999999999999",
      body: "Reply",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "board-user",
      createdByRunId: null,
      issueCommentId: null,
      createdAt: new Date("2026-03-20T00:00:00.000Z"),
      updatedAt: new Date("2026-03-20T00:00:00.000Z"),
    });
    mockAnnotationService.updateRoutineThread.mockResolvedValue({
      ...annotationThread,
      status: "resolved",
    });
    mockAnnotationService.remapOpenThreadsForRoutineDocument.mockResolvedValue([]);
    await loadRouteModules();
  });

  it("passes project filters to the routine list service", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app)
      .get(`/api/companies/${companyId}/routines`)
      .query({ projectId });

    expect(res.status).toBe(200);
    expect(mockRoutineService.list).toHaveBeenCalledWith(companyId, { projectId });
  });

  it("returns an identical 404 body for missing and cross-tenant triggers on rotate-public-id", async () => {
    const app = await createApp({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: ["99999999-9999-7cd5-93a1-f3f01220e553"] });
    mockRoutineService.getTrigger.mockResolvedValueOnce(null);
    const missing = await request(app).post(`/api/routine-triggers/${crypto.randomUUID()}/rotate-public-id`).send({});
    expect(missing.status).toBe(404);
    const crossTenant = await request(app).post(`/api/routine-triggers/${trigger.id}/rotate-public-id`).send({});
    expect(crossTenant.status).toBe(404);
    expect(crossTenant.body).toEqual(missing.body);
    expect(mockRoutineService.rotateTriggerPublicId).not.toHaveBeenCalled();
  });

  it("rotates a public id with the board actor and audits routine-only details, never the new URL", async () => {
    mockAccessService.canUser.mockResolvedValue(true);
    const newUrl = "https://paperclip.example.com/api/routine-triggers/public/rotated-public/fire";
    mockRoutineService.rotateTriggerPublicId.mockResolvedValue({
      trigger: { ...trigger, kind: "webhook", publicId: "rotated-public" },
      secretMaterial: { webhookUrl: newUrl },
      revision: { ...revision, revisionNumber: 2, changeSummary: "Rotated webhook trigger URL" },
      previousRevisionId: revision.id,
      previousRevisionNumber: 1,
    });
    const app = await createApp({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId] });
    const res = await request(app).post(`/api/routine-triggers/${trigger.id}/rotate-public-id`).send({});
    expect(res.status).toBe(200);
    expect(mockRoutineService.rotateTriggerPublicId).toHaveBeenCalledWith(trigger.id, {
      agentId: null,
      userId: "board-user",
      runId: null,
      requester: expect.objectContaining({ type: "board" }),
    });
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        action: "routine.trigger_public_id_rotated",
        entityType: "routine_trigger",
        entityId: trigger.id,
        details: { routineId },
      }),
    );
    // R1: the new URL is a credential for signingMode none. It is revealed once in
    // the response and never lands in an audit row.
    expect(res.body.secretMaterial.webhookUrl).toBe(newUrl);
    expect(JSON.stringify(mockLogActivity.mock.calls)).not.toContain(newUrl);
    expect(JSON.stringify(mockLogActivity.mock.calls)).not.toContain("rotated-public");
  });

  it("lets the assigned agent rotate a public id and forwards its run", async () => {
    mockRoutineService.rotateTriggerPublicId.mockResolvedValue({
      trigger: { ...trigger, kind: "webhook", publicId: "agent-rotated" },
      secretMaterial: { webhookUrl: "https://paperclip.example.com/api/routine-triggers/public/agent-rotated/fire" },
      revision: { ...revision, revisionNumber: 2, changeSummary: "Rotated webhook trigger URL" },
      previousRevisionId: null,
      previousRevisionNumber: null,
    });
    const app = await createApp({ type: "agent", agentId, companyId, runId: "88888888-8888-4888-8888-888888888888" });
    const res = await request(app).post(`/api/routine-triggers/${trigger.id}/rotate-public-id`).send({});
    expect(res.status).toBe(200);
    expect(mockRoutineService.rotateTriggerPublicId).toHaveBeenCalledWith(trigger.id, {
      agentId,
      userId: null,
      runId: "88888888-8888-4888-8888-888888888888",
      requester: expect.objectContaining({ type: "agent" }),
    });
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        action: "routine.trigger_public_id_rotated",
        entityId: trigger.id,
        details: { routineId },
      }),
    );
  });

  it("lists routine revisions for a board member in newest-first service order", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/routines/${routineId}/revisions`);

    expect(res.status).toBe(200);
    expect(mockRoutineService.listRevisionsForRoutine).toHaveBeenCalledWith(routine);
    expect(res.body[0]).toMatchObject({ id: revisionId, revisionNumber: 1 });
  });

  it("forwards routine scope when listing routine runs", async () => {
    mockRoutineService.listRunsForRoutine.mockResolvedValue([]);
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/routines/${routineId}/runs?limit=15`);

    expect(res.status).toBe(200);
    expect(mockRoutineService.listRunsForRoutine).toHaveBeenCalledWith(routine, 15);
  });

  it("creates, replies to, and resolves routine description annotation threads", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const selector = {
      quote: { exact: "selected text", prefix: "Alpha ", suffix: " omega" },
      position: { normalizedStart: 6, normalizedEnd: 19, markdownStart: 6, markdownEnd: 19 },
    };

    const created = await request(app)
      .post(`/api/routines/${routineId}/description/annotations`)
      .send({
        baseRevisionId: revisionId,
        baseRevisionNumber: 1,
        selector,
        body: "Please review",
      })
      .expect(201);

    expect(created.body).toMatchObject({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      routineId,
      issueId: null,
      documentKey: "description",
    });
    expect(mockAnnotationService.createRoutineThread).toHaveBeenCalledWith(
      routineId,
      "description",
      expect.objectContaining({ body: "Please review" }),
      expect.objectContaining({ actorType: "user", userId: "board-user" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "routine.document_annotation_thread_created",
      entityType: "routine",
      entityId: routineId,
      details: expect.objectContaining({ documentKey: "description" }),
    }));

    await request(app)
      .post(`/api/routines/${routineId}/description/annotations/${created.body.id}/comments`)
      .send({ body: "Reply" })
      .expect(201);
    expect(mockAnnotationService.addRoutineComment).toHaveBeenCalledWith(
      routineId,
      "description",
      created.body.id,
      expect.objectContaining({ body: "Reply" }),
      expect.objectContaining({ actorType: "user", userId: "board-user" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "routine.document_annotation_comment_added",
      entityType: "routine",
      entityId: routineId,
    }));

    const resolved = await request(app)
      .patch(`/api/routines/${routineId}/description/annotations/${created.body.id}`)
      .send({ status: "resolved" })
      .expect(200);

    expect(resolved.body.status).toBe("resolved");
    expect(mockAnnotationService.updateRoutineThread).toHaveBeenCalledWith(
      routineId,
      "description",
      created.body.id,
      expect.objectContaining({ status: "resolved" }),
      expect.objectContaining({ actorType: "user", userId: "board-user" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "routine.document_annotation_thread_resolved",
      entityType: "routine",
      entityId: routineId,
    }));
  });

  it("blocks routine revision reads across company scope", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["99999999-9999-4999-8999-999999999999"],
    });

    const res = await request(app).get(`/api/routines/${routineId}/revisions`);

    expect(res.status).toBe(404);
    expect(mockRoutineService.listRevisionsForRoutine).not.toHaveBeenCalled();
    expect(mockRoutineService.listRevisions).not.toHaveBeenCalled();
  });

  it("returns an identical 404 body for missing and cross-tenant routine triggers", async () => {
    const crossTenantApp = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["99999999-9999-4999-8999-999999999999"],
    });
    const crossTenant = await request(crossTenantApp)
      .patch(`/api/routine-triggers/${trigger.id}`)
      .send({ kind: "cron", config: { expression: "0 9 * * *" } });

    mockRoutineService.getTrigger.mockResolvedValue(null);
    const missing = await request(crossTenantApp)
      .patch(`/api/routine-triggers/${trigger.id}`)
      .send({ kind: "cron", config: { expression: "0 9 * * *" } });

    expect(crossTenant.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(crossTenant.body).toEqual(missing.body);
    expect(mockRoutineService.updateTrigger).not.toHaveBeenCalled();
  });

  it("requires an assigned agent for routine revision history access", async () => {
    const app = await createApp({
      type: "agent",
      agentId: otherAgentId,
      companyId,
    });

    const res = await request(app).get(`/api/routines/${routineId}/revisions`);

    expect(res.status).toBe(403);
    expect(mockRoutineService.listRevisionsForRoutine).not.toHaveBeenCalled();
    expect(mockRoutineService.listRevisions).not.toHaveBeenCalled();
  });

  it("restores routine revisions with existing routine-management permissions", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: "88888888-8888-4888-8888-888888888888",
    });

    const res = await request(app).post(`/api/routines/${routineId}/revisions/${revisionId}/restore`).send({});

    expect(res.status).toBe(200);
    expect(mockRoutineService.restoreRevision).toHaveBeenCalledWith(routineId, revisionId, {
      agentId,
      userId: null,
      runId: "88888888-8888-4888-8888-888888888888",
      requester: expect.objectContaining({ type: "agent", agentId }),
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "routine.revision_restored",
      entityId: routineId,
      runId: "88888888-8888-4888-8888-888888888888",
    }));
  });

  it("requires tasks:assign permission for non-admin board routine creation", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Daily routine",
        assigneeAgentId: agentId,
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.create).not.toHaveBeenCalled();
  });

  it("hides responsibility editing from people without tasks:assign and rejects their writes", async () => {
    const app = await createApp({ type: "board", userId: "viewer", source: "session", isInstanceAdmin: false, companyIds: [companyId] });
    mockRoutineService.getDetail.mockResolvedValue(routine);
    expect((await request(app).get(`/api/routines/${routineId}`)).body.canChangeResponsibleUser).toBe(false);
    const res = await request(app).patch(`/api/routines/${routineId}`).send({ responsibleUserId: "viewer" });
    expect(res.status).toBe(403);
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });

  it.each([
    { name: "viewer", memberships: [{ companyId, membershipRole: "viewer", status: "active" }] },
    { name: "inactive member", memberships: [{ companyId, membershipRole: "operator", status: "suspended" }] },
    { name: "missing member", memberships: [] },
  ])("hides responsibility editing from a $name even with tasks:assign", async ({ memberships }) => {
    const app = await createApp({ type: "board", userId: "read-only-user", source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships });
    mockAccessService.canUser.mockResolvedValue(true);
    mockRoutineService.getDetail.mockResolvedValue(routine);

    const detail = await request(app).get(`/api/routines/${routineId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.canChangeResponsibleUser).toBe(false);
    const res = await request(app).patch(`/api/routines/${routineId}`).send({ responsibleUserId: "operator" });
    expect(res.status).toBe(403);
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });

  it.each(["granted", "instance-admin", "local"])("allows responsibility changes for a %s operator", async (kind) => {
    const app = await createApp({ type: "board", userId: "operator", source: kind === "local" ? "local_implicit" : "session", isInstanceAdmin: kind === "instance-admin", companyIds: [companyId], memberships: [{ companyId, membershipRole: kind === "granted" ? "operator" : "viewer", status: "active" }] });
    mockAccessService.canUser.mockResolvedValue(kind === "granted");
    mockRoutineService.getDetail.mockResolvedValue(routine);
    mockRoutineService.update.mockResolvedValue({ ...routine, responsibleUserId: "operator", previousResponsibleUserId: "actual-predecessor" });
    expect((await request(app).get(`/api/routines/${routineId}`)).body.canChangeResponsibleUser).toBe(true);
    const res = await request(app).patch(`/api/routines/${routineId}`).send({ responsibleUserId: "operator", baseRevisionId: revisionId });
    expect(res.status).toBe(200);
    expect(mockRoutineService.update).toHaveBeenCalledWith(routineId, expect.objectContaining({ responsibleUserId: "operator", baseRevisionId: revisionId }), expect.objectContaining({ userId: "operator" }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "routine.updated", details: expect.objectContaining({ responsibleUserId: "operator", previousResponsibleUserId: "actual-predecessor" }) }));
    expect(res.body).not.toHaveProperty("previousResponsibleUserId");
  });

  it("lets an agent change a routine the person it works for is responsible for", async () => {
    const personsRoutine = { ...routine, assigneeAgentId: otherAgentId, responsibleUserId: "person-1" };
    mockRoutineService.get.mockResolvedValue(personsRoutine);
    mockRoutineService.update.mockResolvedValue({ ...personsRoutine, title: "Weekly digest" });
    const forPerson = await createApp({
      type: "agent", agentId, companyId, onBehalfOfUserId: "person-1",
      onBehalfOfMemberships: [{ companyId, membershipRole: "member", status: "active" }],
    });
    const res = await request(forPerson).patch(`/api/routines/${routineId}`).send({ title: "Weekly digest" });
    expect(res.status).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "routine.updated", details: expect.objectContaining({ onBehalfOfUserId: "person-1" }),
    }));

    // Handing it to another agent is an assignment the person must be allowed to make.
    const handOff = await request(forPerson).patch(`/api/routines/${routineId}`).send({ assigneeAgentId: projectId });
    expect(handOff.status).toBe(403);
    mockAccessService.canUser.mockResolvedValue(true);
    expect((await request(forPerson).patch(`/api/routines/${routineId}`).send({ assigneeAgentId: projectId })).status).toBe(200);
    expect(mockAccessService.canUser).toHaveBeenCalledWith(companyId, "person-1", "tasks:assign");

    // An agent working for someone else may not.
    const forOther = await createApp({
      type: "agent", agentId, companyId, onBehalfOfUserId: "person-2",
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
    });
    expect((await request(forOther).patch(`/api/routines/${routineId}`).send({ title: "x" })).status).toBe(403);
  });

  it("prevents even the assigned agent from transferring routine responsibility", async () => {
    const app = await createApp({ type: "agent", agentId, companyId });
    mockRoutineService.getDetail.mockResolvedValue(routine);
    expect((await request(app).get(`/api/routines/${routineId}`)).body.canChangeResponsibleUser).toBe(false);
    const res = await request(app).patch(`/api/routines/${routineId}`).send({ responsibleUserId: "operator" });
    expect(res.status).toBe(403);
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });

  it("requires tasks:assign permission to retarget a routine assignee", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({
        assigneeAgentId: otherAgentId,
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });

  it("requires tasks:assign permission to reactivate a routine", async () => {
    mockRoutineService.get.mockResolvedValue(pausedRoutine);
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({
        status: "active",
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });

  it("requires tasks:assign permission to create a trigger", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .post(`/api/routines/${routineId}/triggers`)
      .send({
        kind: "schedule",
        cronExpression: "0 10 * * *",
        timezone: "UTC",
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.createTrigger).not.toHaveBeenCalled();
  });

  it("requires tasks:assign permission to update a trigger", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .patch(`/api/routine-triggers/${trigger.id}`)
      .send({
        enabled: true,
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.updateTrigger).not.toHaveBeenCalled();
  });

  it("requires tasks:assign permission to manually run a routine", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .post(`/api/routines/${routineId}/run`)
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("tasks:assign");
    expect(mockRoutineService.runRoutine).not.toHaveBeenCalled();
  });

  it("passes the board actor through when manually running a routine", async () => {
    mockAccessService.canUser.mockResolvedValue(true);
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .post(`/api/routines/${routineId}/run`)
      .send({});

    expect(res.status).toBe(202);
    expect(mockRoutineService.runRoutine).toHaveBeenCalledWith(routineId, {
      source: "manual",
    }, {
      agentId: null,
      userId: "board-user",
      runId: null,
    });
  });

  it("records an agent-started run as manual whatever source the agent sends, and keeps a board caller's source", async () => {
    const agentApp = await createApp({ type: "agent", agentId, companyId });
    const res = await request(agentApp).post(`/api/routines/${routineId}/run`).send({ source: "api" });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockRoutineService.runRoutine).toHaveBeenLastCalledWith(routineId, expect.objectContaining({ source: "manual" }), expect.objectContaining({ agentId }));
    mockAccessService.canUser.mockResolvedValue(true);
    const boardApp = await createApp({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId] });
    expect((await request(boardApp).post(`/api/routines/${routineId}/run`).send({ source: "api" })).status).toBe(202);
    expect(mockRoutineService.runRoutine).toHaveBeenLastCalledWith(routineId, expect.objectContaining({ source: "api" }), expect.objectContaining({ userId: "board-user" }));
  });

  it("allows routine creation when the board user has tasks:assign", async () => {
    mockAccessService.canUser.mockResolvedValue(true);
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Daily routine",
        assigneeAgentId: agentId,
      });

    expect(res.status).toBe(201);
    expect(mockRoutineService.create).toHaveBeenCalledWith(companyId, expect.objectContaining({
      projectId,
      title: "Daily routine",
      assigneeAgentId: agentId,
    }), {
      agentId: null,
      userId: "board-user",
      runId: null,
    });
    try {
      expect(mockTrackRoutineCreated).toHaveBeenCalledWith(expect.anything());
    } catch (error) {
      // Report mock wiring without importing modules again or changing timing.
      console.error("Routine creation telemetry mock diagnostic", {
        clientGetterCalls: mockGetTelemetryClient.mock.calls.length,
        clientGetterResults: mockGetTelemetryClient.mock.results.slice(-4).map(result => ({
          type: result.type,
          truthy: Boolean(result.value),
        })),
        trackingCalls: mockTrackRoutineCreated.mock.calls.length,
        createCalls: mockRoutineService.create.mock.calls.length,
        activityCalls: mockLogActivity.mock.calls.length,
      });
      throw error;
    }
  });

  it("uses the lightweight autocomplete projection when view=autocomplete is requested", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/routines?view=autocomplete`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: routineId, title: "Daily routine", status: "active" }]);
    expect(mockRoutineService.listAutocomplete).toHaveBeenCalledWith(companyId, { ownerUserId: undefined });
    expect(mockRoutineService.list).not.toHaveBeenCalled();
  });

  it("keeps the default full routine list when view is omitted", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/routines`);

    expect(res.status).toBe(200);
    expect(mockRoutineService.list).toHaveBeenCalledWith(companyId, { ownerUserId: undefined });
    expect(mockRoutineService.listAutocomplete).not.toHaveBeenCalled();
  });

  it("rejects unknown view values with 400", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/routines?view=unknown`);

    expect(res.status).toBe(400);
    expect(mockRoutineService.list).not.toHaveBeenCalled();
    expect(mockRoutineService.listAutocomplete).not.toHaveBeenCalled();
  });

  it("enforces company access on view=autocomplete", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["99999999-9999-4999-8999-999999999999"],
    });

    const res = await request(app).get(`/api/companies/${companyId}/routines?view=autocomplete`);

    expect(res.status).toBe(403);
    expect(mockRoutineService.listAutocomplete).not.toHaveBeenCalled();
  });

  it("returns revision diff with lookups and viewer canRestore on GET /routines/:id/revisions/:revisionId/diff", async () => {
    const baseRevisionId = "88888888-8888-4888-8888-888888888888";
    mockRoutineService.getRevisionDiffForRoutine.mockResolvedValue({
      baseRevision: null,
      targetRevision: revision,
      lookups: {
        agents: { [agentId]: "Codie" },
        projects: { [projectId]: "Paperclip" },
        secrets: {},
      },
    });
    mockAccessService.canUser.mockResolvedValue(true);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "member" }],
    });

    const res = await request(app).get(
      `/api/routines/${routineId}/revisions/${revisionId}/diff?baseRevisionId=${baseRevisionId}`,
    );

    expect(res.status).toBe(200);
    expect(mockRoutineService.getRevisionDiffForRoutine).toHaveBeenCalledWith(
      routine,
      revisionId,
      baseRevisionId,
    );
    expect(res.body.routine).toEqual({
      id: routineId,
      companyId,
      title: "Daily routine",
      status: "active",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      canRestore: true,
    });
    expect(res.body.lookups.agents[agentId]).toBe("Codie");
  });

  it("conceals revision diff with 404 across company boundaries", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["99999999-9999-4999-8999-999999999999"],
    });

    const res = await request(app).get(`/api/routines/${routineId}/revisions/${revisionId}/diff`);

    expect(res.status).toBe(404);
    expect(mockRoutineService.getRevisionDiffForRoutine).not.toHaveBeenCalled();
  });

  it("forbids unrelated company agents from reading revision diffs", async () => {
    const app = await createApp({
      type: "agent",
      agentId: "77777777-7777-4777-8777-777777777777",
      companyId,
      source: "agent_key",
      runId: "run-other",
    });

    const res = await request(app).get(`/api/routines/${routineId}/revisions/${revisionId}/diff`);

    expect(res.status).toBe(403);
    expect(mockRoutineService.getRevisionDiffForRoutine).not.toHaveBeenCalled();
  });
});
