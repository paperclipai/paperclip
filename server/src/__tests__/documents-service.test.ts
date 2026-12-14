import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  issueAttachments,
  companies,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueDocuments,
  issues,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { documentService } from "../services/documents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres document service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("documentService system issue documents", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof documentService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-documents-service-");
    db = createDb(tempDb.connectionString);
    svc = documentService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(documentRevisions);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issueAttachments);
    await db.delete(issues);
    await db.delete(assets);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function createIssueWithDocuments() {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "PAP-1600",
      title: "System document filtering",
      description: "Validate document filtering",
      status: "in_progress",
      priority: "medium",
    });

    await svc.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body: "# Plan",
      createdByUserId: "board-user",
    });
    await svc.upsertIssueDocument({
      issueId,
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      title: "Continuation Summary",
      format: "markdown",
      body: "# Handoff",
    });

    return { issueId, companyId };
  }

  async function attachmentInput() {
    const { companyId, issueId } = await createIssueWithDocuments();
    const [asset] = await db.insert(assets).values({
      companyId, provider: "local_disk", objectKey: "notes.md", contentType: "text/markdown",
      byteSize: 7, sha256: "fixture", originalFilename: "notes.md",
    }).returning();
    const [attachment] = await db.insert(issueAttachments).values({
      companyId, issueId, assetId: asset!.id,
    }).returning();
    const key = `attachment-${attachment!.id}`;
    const attachmentSource = { companyId, id: attachment!.id, assetId: asset!.id };
    const input = { issueId, key, format: "markdown" as const, body: "# Notes", baseRevisionId: null, attachmentSource };
    return input;
  }

  it("rejects a mismatched attachment key or a supplied base revision", async () => {
    const input = await attachmentInput();
    for (const change of [{ key: "another" }, { baseRevisionId: randomUUID() }]) {
      await expect(svc.upsertIssueDocument({ ...input, ...change })).rejects.toMatchObject({
        status: 422, details: { code: "invalid_attachment_creation" },
      });
    }
  });

  it("does not create a document after the source attachment is deleted", async () => {
    const input = await attachmentInput();
    await db.delete(issueAttachments).where(eq(issueAttachments.id, input.attachmentSource.id));
    await expect(svc.upsertIssueDocument(input)).rejects.toMatchObject({ status: 404, message: "Attachment not found" });
    expect(await svc.getIssueDocumentByKey(input.issueId, input.key)).toBeNull();
  });

  it("reports a busy document when the source attachment is locked", async () => {
    const input = await attachmentInput();
    await db.transaction(async tx => {
      await tx.select().from(issueAttachments).where(eq(issueAttachments.id, input.attachmentSource.id)).for("update");
      await expect(svc.upsertIssueDocument(input)).rejects.toMatchObject({
        status: 409, details: { code: "attachment_document_busy" },
      });
    });
  });

  it("binds one document to a Markdown attachment and preserves its origin on later edits", async () => {
    const input = await attachmentInput();
    const { issueId, key, attachmentSource } = input;
    const results = await Promise.allSettled([svc.upsertIssueDocument(input), svc.upsertIssueDocument(input)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const original = await svc.getIssueDocumentByKey(issueId, key, { includeAttachmentSource: true });
    expect(original).toMatchObject({ sourceAttachmentId: attachmentSource.id, body: "# Notes", latestRevisionNumber: 1 });

    await svc.upsertIssueDocument({
      issueId, key, format: "markdown", body: "# Updated", baseRevisionId: original!.latestRevisionId,
    });
    expect(await svc.getIssueDocumentByKey(issueId, key, { includeAttachmentSource: true })).toMatchObject({
      sourceAttachmentId: attachmentSource.id, body: "# Updated", latestRevisionNumber: 2,
    });
  });

  it("filters continuation summaries from default document lists and issue payload summaries", async () => {
    const { issueId } = await createIssueWithDocuments();

    const defaultDocuments = await svc.listIssueDocuments(issueId);
    expect(defaultDocuments.map((doc) => doc.key)).toEqual(["plan"]);

    const payload = await svc.getIssueDocumentPayload({ id: issueId, description: null });
    expect(payload.planDocument?.key).toBe("plan");
    expect(payload.documentSummaries.map((doc) => doc.key)).toEqual(["plan"]);
  });

  it("reads one pinned revision and never substitutes a newer or unrelated document", async () => {
    const { issueId } = await createIssueWithDocuments();
    const original = await svc.getIssueDocumentByKey(issueId, "plan");
    await svc.upsertIssueDocument({ issueId, key: "plan", format: "markdown", body: "# Newer plan", baseRevisionId: original!.latestRevisionId });
    const pinned = await svc.getIssueDocumentRevision(issueId, "plan", original!.latestRevisionId!);
    expect(pinned?.body).toBe("# Plan");
    expect(pinned?.id).toBe(original!.latestRevisionId);
    const current = await svc.getIssueDocumentByKey(issueId, "plan");
    expect(pinned).toMatchObject({ isLatest: false, latestRevisionId: current!.latestRevisionId, latestRevisionNumber: 2 });
    expect(await svc.getIssueDocumentRevision(issueId, "plan", current!.latestRevisionId!)).toMatchObject({ isLatest: true, revisionNumber: 2, body: "# Newer plan" });
    expect(await svc.getIssueDocumentRevision(issueId, "other-document", original!.latestRevisionId!)).toBeNull();
    expect(await svc.getIssueDocumentRevision(randomUUID(), "plan", original!.latestRevisionId!)).toBeNull();
    expect(await svc.getIssueDocumentRevision(issueId, "plan", randomUUID())).toBeNull();
  });

  it("keeps system documents available for includeSystem and direct fetch callers", async () => {
    const { issueId } = await createIssueWithDocuments();

    const debugDocuments = await svc.listIssueDocuments(issueId, { includeSystem: true });
    expect(debugDocuments.map((doc) => doc.key)).toEqual([
      ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      "plan",
    ]);

    const directHandoff = await svc.getIssueDocumentByKey(issueId, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY);
    expect(directHandoff).toEqual(expect.objectContaining({
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      body: "# Handoff",
    }));
  });

  it("returns each actual writer run in revision history without attributing human revisions to a run", async () => {
    const { issueId, companyId } = await createIssueWithDocuments();
    const agentId = randomUUID(), firstRunId = randomUUID(), secondRunId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Receipt writer", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values([firstRunId, secondRunId].map(id => ({ id, companyId, agentId,
      status: "succeeded", invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId } })));
    const first = await svc.upsertIssueDocument({ issueId, key: "receipt", title: "Receipt", format: "markdown",
      body: '{"total":6}', createdByAgentId: agentId, createdByRunId: firstRunId });
    const second = await svc.upsertIssueDocument({ issueId, key: "receipt", title: "Receipt", format: "markdown",
      body: '{"total":6,"currency":"USD"}', createdByAgentId: agentId, createdByRunId: secondRunId,
      baseRevisionId: first.document.latestRevisionId });
    expect(await svc.listIssueDocumentRevisions(issueId, "receipt")).toMatchObject([
      { id: second.document.latestRevisionId, revisionNumber: 2, createdByAgentId: agentId, createdByRunId: secondRunId,
        body: '{"total":6,"currency":"USD"}' },
      { id: first.document.latestRevisionId, revisionNumber: 1, createdByAgentId: agentId, createdByRunId: firstRunId,
        body: '{"total":6}' },
    ]);
    expect(await svc.listIssueDocumentRevisions(issueId, "plan")).toMatchObject([{ createdByUserId: "board-user", createdByRunId: null }]);
    expect(await svc.listIssueDocumentRevisions(randomUUID(), "receipt")).toEqual([]);
  });

  it("explains the revision guard and rejects missing or stale update revisions without changing the document", async () => {
    const { issueId } = await createIssueWithDocuments();
    const current = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const update = {
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown" as const,
      body: "# Revised plan",
    };

    await expect(svc.upsertIssueDocument(update)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("set baseRevisionId to that latestRevisionId"),
      details: { currentRevisionId: current.latestRevisionId },
    });
    expect(await svc.getIssueDocumentByKey(issueId, "plan")).toMatchObject({
      body: current.body,
      latestRevisionId: current.latestRevisionId,
    });

    const saved = await svc.upsertIssueDocument({ ...update, baseRevisionId: current.latestRevisionId });
    expect(saved.document.body).toBe(update.body);
    expect(saved.document.latestRevisionNumber).toBe(current.latestRevisionNumber + 1);
    await expect(svc.upsertIssueDocument({
      ...update,
      body: "# Stale replacement",
      baseRevisionId: current.latestRevisionId,
    })).rejects.toMatchObject({ status: 409, message: "Document was updated by someone else" });
    expect(await svc.getIssueDocumentByKey(issueId, "plan")).toMatchObject({
      body: saved.document.body,
      latestRevisionId: saved.document.latestRevisionId,
    });
  });

  it("returns the saved document from update and restore exactly as a fresh read returns it", async () => {
    const { issueId } = await createIssueWithDocuments();
    const original = (await svc.getIssueDocumentByKey(issueId, "plan"))!;

    const updated = await svc.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body: "# Second plan",
      baseRevisionId: original.latestRevisionId,
    });
    expect(updated.document).toEqual(await svc.getIssueDocumentByKey(issueId, "plan"));
    expect(updated.document).not.toHaveProperty("latestBody");

    const restored = await svc.restoreIssueDocumentRevision({
      issueId,
      key: "plan",
      revisionId: original.latestRevisionId!,
    });
    expect(restored.document.body).toBe(original.body);
    expect(restored.document).toEqual(await svc.getIssueDocumentByKey(issueId, "plan"));
    expect(restored.document).not.toHaveProperty("latestBody");
  });

  it("locks and unlocks issue documents", async () => {
    const { issueId } = await createIssueWithDocuments();

    const locked = await svc.lockIssueDocument({
      issueId,
      key: "plan",
      lockedByUserId: "board-user",
    });

    expect(locked.changed).toBe(true);
    expect(locked.document.lockedAt).toBeInstanceOf(Date);
    expect(locked.document.lockedByUserId).toBe("board-user");

    await expect(svc.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body: "# Updated plan",
      baseRevisionId: locked.document.latestRevisionId,
      createdByUserId: "board-user",
    })).rejects.toMatchObject({
      status: 409,
      message: "Document is locked",
    });

    const unlocked = await svc.unlockIssueDocument(issueId, "plan");
    expect(unlocked.changed).toBe(true);
    expect(unlocked.document.lockedAt).toBeNull();

    const updated = await svc.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body: "# Updated plan",
      baseRevisionId: unlocked.document.latestRevisionId,
      createdByUserId: "board-user",
    });

    expect(updated.created).toBe(false);
    expect(updated.document.body).toBe("# Updated plan");
  });

  it("creates a new document instead of updating a locked document when requested", async () => {
    const { issueId } = await createIssueWithDocuments();
    const locked = await svc.lockIssueDocument({
      issueId,
      key: "plan",
      lockedByUserId: "board-user",
    });

    const fallback = await svc.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body: "# Agent replacement plan",
      baseRevisionId: locked.document.latestRevisionId,
      lockedDocumentStrategy: "create_new_document",
    });

    expect(fallback.created).toBe(true);
    expect(fallback.document.key).toBe("plan-2");
    expect(fallback.document.body).toBe("# Agent replacement plan");
    expect("redirectedFromLockedDocument" in fallback ? fallback.redirectedFromLockedDocument : null)
      .toEqual({ id: locked.document.id, key: "plan" });

    const originalPlan = await svc.getIssueDocumentByKey(issueId, "plan");
    expect(originalPlan).toEqual(expect.objectContaining({
      body: "# Plan",
      lockedAt: expect.any(Date),
    }));

    const newPlan = await svc.getIssueDocumentByKey(issueId, "plan-2");
    expect(newPlan).toEqual(expect.objectContaining({
      body: "# Agent replacement plan",
      lockedAt: null,
    }));
  });
});
