import express, { type Request } from "express";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueDocuments,
  issues,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY, LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { wikiRoutes } from "../routes/wiki.js";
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
    await db.delete(activityLog);
    await db.delete(companyMemberships);
    await db.delete(documentRevisions);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issues);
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
      identifier: `T${companyId.slice(0, 6)}-1600`,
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

  function wikiClient(actor: Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", wikiRoutes(db));
    app.use(errorHandler);
    return request(app);
  }

  it("allows the note keeper and board to edit while enforcing company scope and revision checks", async () => {
    const { companyId } = await createIssueWithDocuments();
    const otherCompany = await createIssueWithDocuments();
    const keeperId = randomUUID(), peerId = randomUUID(), outsiderId = randomUUID();
    await db.insert(agents).values([
      { id: keeperId, companyId, name: "Bach" },
      { id: peerId, companyId, name: "Peer" },
      { id: outsiderId, companyId: otherCompany.companyId, name: "Outsider" },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: "board-user", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: "viewer", membershipRole: "viewer" },
    ]);
    const path = `/api/companies/${companyId}/wiki`;
    const agent = (agentId: string, scope = companyId) => wikiClient({ type: "agent", agentId, companyId: scope, source: "agent_key" });
    const board = wikiClient({ type: "board", userId: "board-user", companyIds: [companyId], source: "session" });
    const viewer = wikiClient({
      type: "board", userId: "viewer", companyIds: [companyId], source: "session",
      memberships: [{ companyId, status: "active", membershipRole: "viewer" }],
    });
    const keeper = agent(keeperId);
    const peer = agent(peerId);
    const outsider = agent(outsiderId, otherCompany.companyId);

    await peer.post(path).send({ title: "Private draft", section: "agent_notes", keeperAgentId: keeperId }).expect(403);
    await keeper.post(path).send({ title: "Wrong keeper", keeperAgentId: outsiderId }).expect(400);
    const created = (await keeper.post(path).send({
      title: "Runbook notes", section: "agent_notes", body: "# First draft",
    }).expect(201)).body;
    const notes = `${path}/${created.slug}`;
    expect(created).toMatchObject({ slug: "runbook-notes", latestRevisionNumber: 1, keeper: { id: keeperId, name: "Bach" } });
    await outsider.get(notes).expect(403);
    await outsider.get(`/api/companies/${otherCompany.companyId}/wiki/${created.id}`).expect(404);
    await peer.get(notes).expect(200).expect(({ body }) => expect(body.canWrite).toBe(false));
    await viewer.get(notes).expect(200).expect(({ body }) => expect(body.canWrite).toBe(false));

    const edit = { body: "# Release protocol", baseRevisionId: created.latestRevisionId };
    await peer.patch(notes).send(edit).expect(403);
    await viewer.patch(notes).send(edit).expect(403);
    await peer.patch(`${notes}/move`).send({ parentPageId: null, sortOrder: 0 }).expect(403);
    await peer.delete(notes).expect(403);
    await keeper.patch(`${notes}/keeper`).send({ keeperAgentId: peerId }).expect(403);
    const revised = (await keeper.patch(notes).send(edit).expect(200)).body;
    await board.patch(notes).send(edit).expect(409);
    const updated = (await board.patch(notes).send({ title: "Release notes", baseRevisionId: revised.latestRevisionId }).expect(200)).body;
    expect(updated).toMatchObject({ latestRevisionNumber: 3, body: edit.body, updatedByUserId: "board-user" });
    await peer.get(path).query({ q: "release protocol" }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject([{ id: created.id }]));
    const revisions = () => db.select().from(documentRevisions)
      .where(eq(documentRevisions.documentId, created.documentId)).orderBy(asc(documentRevisions.revisionNumber));
    expect(await revisions()).toMatchObject([
      { title: "Runbook notes", body: "# First draft", createdByAgentId: keeperId },
      { title: "Runbook notes", body: edit.body, createdByAgentId: keeperId },
      { title: "Release notes", body: edit.body, createdByUserId: "board-user" },
    ]);
    await db.update(documents).set({ lockedAt: new Date() }).where(eq(documents.id, created.documentId));
    await board.patch(notes).send({ body: "Locked", baseRevisionId: updated.latestRevisionId }).expect(409);
    await board.delete(notes).expect(204);
    await keeper.get(notes).expect(404);
    expect(await revisions()).toHaveLength(3);
    expect((await db.select().from(activityLog).where(eq(activityLog.entityId, created.id))).map((row) => row.action))
      .toEqual(expect.arrayContaining(["wiki_page.created", "wiki_page.updated", "wiki_page.archived"]));
  });

  it("moves pages in sibling order and rejects cross-company, cross-section and cyclic parents", async () => {
    const { companyId } = await createIssueWithDocuments();
    const otherCompany = await createIssueWithDocuments();
    const board = wikiClient({ type: "board", userId: "board-user", source: "local_implicit" });
    const path = `/api/companies/${companyId}/wiki`;
    const parent = (await board.post(path).send({ title: "Operations" }).expect(201)).body;
    const child = (await board.post(path).send({ title: "Operations", parentPageId: parent.id }).expect(201)).body;
    const sibling = (await board.post(path).send({ title: "Growth" }).expect(201)).body;
    const foreign = (await board.post(`/api/companies/${otherCompany.companyId}/wiki`).send({ title: "Private" }).expect(201)).body;
    expect(child.slug).toBe("operations-2");
    await board.post(path).send({ title: "Notes", section: "agent_notes", parentPageId: parent.id }).expect(400);
    await board.post(path).send({ title: "Other", parentPageId: foreign.id }).expect(400);
    await board.patch(`${path}/${parent.id}/move`).send({ parentPageId: child.id, sortOrder: 0 }).expect(400);
    await board.delete(`${path}/${parent.id}`).expect(409);
    await board.patch(`${path}/${child.id}/move`).send({ parentPageId: null, sortOrder: 1 }).expect(200);
    await board.get(path).expect(200).expect(({ body }) => {
      expect(body.map((item: { id: string; parentPageId: string | null }) => [item.id, item.parentPageId]))
        .toEqual([[parent.id, null], [child.id, null], [sibling.id, null]]);
    });
  });

  it("honors the company-wide authorization boundary for scoped and low-trust callers", async () => {
    const { companyId, issueId } = await createIssueWithDocuments();
    const agentId = randomUUID(), restrictedId = randomUUID();
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Standard" },
      {
        id: restrictedId, companyId, name: "Restricted",
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: [randomUUID()] } },
        },
      },
    ]);
    const path = `/api/companies/${companyId}/wiki`;
    const board = wikiClient({ type: "board", source: "local_implicit" });
    const page = (await board.post(path).send({ title: "Operations" }).expect(201)).body;
    const callers: Request["actor"][] = [
      { type: "agent", source: "agent_key", companyId, agentId, keyId: randomUUID(), keyScope: { kind: "task_bridge", parentIssueId: issueId } },
      { type: "agent", source: "agent_jwt", companyId, agentId, keyScope: { kind: "skill_test", issueId } },
      { type: "agent", source: "agent_key", companyId, agentId: restrictedId },
    ];
    for (const actor of callers) {
      const client = wikiClient(actor);
      await client.get(path).expect(403);
      await client.get(`${path}/${page.id}`).expect(403);
      await client.get(path).query({ q: "Operations" }).expect(403);
      await client.post(path).send({ title: "New page" }).expect(403);
    }
  });

  it("requires run write authority before committing Wiki changes", async () => {
    const { companyId } = await createIssueWithDocuments();
    const agentId = randomUUID(), stoppedId = randomUUID(), replacedId = randomUUID(), runningId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer" });
    await db.insert(heartbeatRuns).values([
      { id: stoppedId, companyId, agentId, status: "cancelled", invocationSource: "assignment" },
      { id: replacedId, companyId, agentId, status: "failed", invocationSource: "assignment",
        resultJson: { freshContinuationSupersededAt: new Date().toISOString() } },
      { id: runningId, companyId, agentId, status: "running", invocationSource: "assignment" },
    ]);
    const path = `/api/companies/${companyId}/wiki`;
    const agent = (runId: string) => wikiClient({ type: "agent", source: "agent_jwt", companyId, agentId, runId });
    const active = agent(runningId);
    const page = (await active.post(path).send({ title: "Operations" }).expect(201)).body;
    for (const runId of [stoppedId, replacedId, randomUUID()]) {
      const client = agent(runId);
      await client.post(path).send({ title: "New page" }).expect(403);
      await client.patch(`${path}/${page.id}`).send({
        body: "Draft from a run without write authority", baseRevisionId: page.latestRevisionId,
      }).expect(403);
    }
    await active.get(`${path}/${page.id}`).expect(200)
      .expect(({ body }) => expect(body.latestRevisionNumber).toBe(1));
  });
});
