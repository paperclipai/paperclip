import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const otherIssueId = "33333333-3333-4333-8333-333333333333";
const attachmentId = "44444444-4444-4444-8444-444444444444";
const assetId = "55555555-5555-4555-8555-555555555555";
const attachmentKey = `attachment-${attachmentId}`;

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getAttachmentById: vi.fn(),
  listReviewAttention: vi.fn(),
}));
const mockDocumentService = vi.hoisted(() => ({
  getIssueDocumentByKey: vi.fn(),
  upsertIssueDocument: vi.fn(),
}));
const mockSyncDocumentSafely = vi.hoisted(() => vi.fn(async () => undefined));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

const markdownAttachment = {
  id: attachmentId,
  companyId,
  issueId,
  issueCommentId: null,
  assetId,
  provider: "local_disk",
  objectKey: "notes.md",
  contentType: "text/markdown",
  byteSize: 7,
  sha256: "fixture",
  originalFilename: "notes.md",
  createdByAgentId: null,
  createdByUserId: "board-user",
  createdAt: new Date("2026-05-14T12:00:00.000Z"),
  updatedAt: new Date("2026-05-14T12:00:00.000Z"),
};

const createdDocument = {
  id: "document-1",
  companyId,
  issueId,
  key: attachmentKey,
  sourceAttachmentId: attachmentId,
  title: "Notes",
  format: "markdown",
  body: "# Notes",
  latestRevisionId: "66666666-6666-4666-8666-666666666666",
  latestRevisionNumber: 1,
  createdByAgentId: null,
  createdByUserId: "board-user",
  updatedByAgentId: null,
  updatedByUserId: "board-user",
  createdAt: new Date("2026-05-14T12:01:00.000Z"),
  updatedAt: new Date("2026-05-14T12:01:00.000Z"),
};

function attachmentCreation(overrides: Record<string, unknown> = {}) {
  return {
    title: "Notes",
    format: "markdown",
    body: "# Notes",
    sourceAttachmentId: attachmentId,
    baseRevisionId: null,
    ...overrides,
  };
}

function registerModuleMocks() {
  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => ({ syncDocumentSafely: mockSyncDocumentSafely }),
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => ({
      canUser: vi.fn(),
      decide: vi.fn(async (input: { action?: string }) => ({
        allowed: true,
        action: input.action,
        reason: "allow_test",
        explanation: "Allowed by test mock.",
      })),
      hasPermission: vi.fn(async () => false),
    }),
    agentService: () => ({ getById: vi.fn(), list: vi.fn(async () => []) }),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    companyService: () => ({ getById: vi.fn(async () => ({ id: companyId })) }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: vi.fn(async () => []) }),
    documentService: () => mockDocumentService,
    environmentService: () => ({}),
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({}),
    goalService: () => ({}),
    heartbeatService: () => ({
      wakeup: vi.fn(async () => undefined),
      reportRunActivity: vi.fn(async () => undefined),
    }),
    instanceSettingsService: () => ({
      get: vi.fn(async () => ({ id: "settings", general: {} })),
      getExperimental: vi.fn(async () => ({})),
      getGeneral: vi.fn(async () => ({})),
      listCompanyIds: vi.fn(async () => [companyId]),
    }),
    issueApprovalService: () => ({}),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueReferenceService: () => ({
      diffIssueReferenceSummary: vi.fn(() => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      })),
      emptySummary: vi.fn(() => ({ outbound: [], inbound: [] })),
      listIssueReferenceSummary: vi.fn(async () => ({ outbound: [], inbound: [] })),
      syncComment: vi.fn(async () => undefined),
      syncDocument: vi.fn(async () => undefined),
      syncIssue: vi.fn(async () => undefined),
    }),
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => ({
      expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
      expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    }),
    logActivity: mockLogActivity,
    projectService: () => ({}),
    routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
    workProductService: () => ({}),
  }));
}

async function createApp() {
  const [{ issueRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes({} as any, {} as any));
  app.use(errorHandler);
  return app;
}

async function putDocument(key: string, body: unknown) {
  return request(await createApp()).put(`/api/issues/${issueId}/documents/${key}`).send(body as object);
}

describe("issue attachment document creation route", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockIssueService.getById.mockResolvedValue({
      id: issueId,
      companyId,
      title: "Attachment documents",
      status: "in_progress",
      assigneeAgentId: null,
    });
    mockIssueService.getAttachmentById.mockResolvedValue(markdownAttachment);
    mockIssueService.listReviewAttention.mockResolvedValue(new Map());
    mockDocumentService.upsertIssueDocument.mockResolvedValue({ created: true, document: createdDocument });
    await Promise.all([
      vi.importActual("../routes/issues.js"),
      vi.importActual("../middleware/index.js"),
    ]);
  });

  it("creates the document from a Markdown attachment and returns 201 with its source", async () => {
    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation() });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ key: attachmentKey, sourceAttachmentId: attachmentId, latestRevisionNumber: 1 });
    expect(mockIssueService.getAttachmentById).toHaveBeenCalledWith(attachmentId);
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalledWith(expect.objectContaining({
      attachmentSource: { id: attachmentId, assetId, companyId },
      issueId,
      key: attachmentKey,
      format: "markdown",
      body: "# Notes",
      baseRevisionId: null,
    }));
    expect(mockSyncDocumentSafely).toHaveBeenCalledWith(createdDocument.id);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.document_created",
    }));
  });

  it("saves an attachment's literal escape sequences unchanged", async () => {
    const body = String.raw`Use \n for a newline and \r\n on Windows.`;
    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation({ body }) });

    expect(res.status).toBe(201);
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalledWith(expect.objectContaining({ body }));
  });

  it("returns 422 when the document key does not match the source attachment", async () => {
    const res = await putDocument("attachment-77777777-7777-4777-8777-777777777777", {
      attachmentCreation: attachmentCreation(),
    });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ details: { code: "invalid_attachment_creation" } });
    expect(mockIssueService.getAttachmentById).not.toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it("returns 422 when the draft contains a NUL character", async () => {
    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation({ body: "# Notes\u0000" }) });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Markdown draft contains NUL");
    expect(mockIssueService.getAttachmentById).not.toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it.each([
    ["is missing", null],
    ["belongs to another task", { ...markdownAttachment, issueId: otherIssueId }],
    ["belongs to another company", { ...markdownAttachment, companyId: otherIssueId }],
  ])("returns 404 when the attachment %s", async (_label, attachment) => {
    mockIssueService.getAttachmentById.mockResolvedValue(attachment);

    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation() });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Attachment not found");
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it("returns 415 when the attachment is not Markdown", async () => {
    mockIssueService.getAttachmentById.mockResolvedValue({
      ...markdownAttachment,
      contentType: "text/html",
      originalFilename: "notes.html",
    });

    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation() });

    expect(res.status).toBe(415);
    expect(res.body.error).toBe("Attachment is not Markdown");
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it("returns 413 when the attachment exceeds the Markdown size limit", async () => {
    mockIssueService.getAttachmentById.mockResolvedValue({ ...markdownAttachment, byteSize: 512 * 1024 + 1 });

    const res = await putDocument(attachmentKey, { attachmentCreation: attachmentCreation() });

    expect(res.status).toBe(413);
    expect(res.body.error).toBe("Attachment or draft exceeds the Markdown size limit");
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it("rejects a plain document upsert that carries sourceAttachmentId", async () => {
    const res = await putDocument(attachmentKey, {
      title: "Notes",
      format: "markdown",
      body: "# Notes",
      sourceAttachmentId: attachmentId,
      baseRevisionId: null,
    });

    expect(res.status).toBe(400);
    expect(mockIssueService.getAttachmentById).not.toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });
});
