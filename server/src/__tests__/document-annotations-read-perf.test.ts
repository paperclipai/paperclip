import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import {
  companies,
  createDb,
  documentAnnotationCommentReactions,
  documentAnnotationComments,
  documentAnnotationThreads,
  documentRevisions,
  documents,
  issueDocuments,
  issues,
  routineDocuments,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { documentAnnotationService } from "../services/document-annotations.js";
import { documentService } from "../services/documents.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("documentAnnotationService read query budget & parity", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let annotations!: ReturnType<typeof documentAnnotationService>;
  let docs!: ReturnType<typeof documentService>;
  let capture = false;
  const capturedQueries: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-doc-annot-read-perf-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query) => {
      if (capture && /^\s*(?:select|with)\b/i.test(query)) {
        capturedQueries.push(query);
      }
    };
    annotations = documentAnnotationService(db);
    docs = documentService(db);
    await db.execute(sql`select 1`);
  }, 30_000);

  function quoteSelector(body: string, exact: string) {
    const start = body.indexOf(exact);
    if (start < 0) throw new Error(`Quote "${exact}" not found in "${body}"`);
    const end = start + exact.length;
    return {
      quote: {
        exact,
        prefix: body.slice(Math.max(0, start - 16), start),
        suffix: body.slice(end, end + 16),
      },
      position: {
        normalizedStart: start,
        normalizedEnd: end,
        markdownStart: start,
        markdownEnd: end,
      },
    };
  }

  afterEach(async () => {
    capture = false;
    capturedQueries.length = 0;
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function measureQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    capturedQueries.length = 0;
    capture = true;
    try {
      const result = await fn();
      return { result, queries: [...capturedQueries] };
    } finally {
      capture = false;
    }
  }

  async function seedIssueDocument(body = "Alpha selected text omega") {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Perf Co",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `P-${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      title: "Perf test issue",
      description: "Body",
      status: "in_progress",
      priority: "medium",
    });
    const created = await docs.upsertIssueDocument({
      issueId,
      key: "plan",
      title: "Plan",
      format: "markdown",
      body,
    });
    return { companyId, issueId, document: created.document };
  }

  async function seedRoutineDocument(body = "Routine description alpha beta gamma") {
    const companyId = randomUUID();
    const routineId = randomUUID();
    const documentId = randomUUID();
    const revisionId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Routine Co",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(routines).values({
      id: routineId,
      companyId,
      title: "Daily check",
      description: body,
      status: "active",
      priority: "medium",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
    });
    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Description",
      format: "markdown",
      latestBody: body,
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Description",
      format: "markdown",
      body,
    });
    await db.insert(routineDocuments).values({
      companyId,
      routineId,
      documentId,
      key: "description",
    });
    return {
      companyId,
      routineId,
      document: {
        id: documentId,
        latestRevisionId: revisionId,
        latestRevisionNumber: 1,
      },
    };
  }

  it("throws 404 for missing issue and routine documents in 1 DB query", async () => {
    const missingIssue = await measureQueries(async () => {
      try {
        await annotations.listThreadsForIssueDocument(randomUUID(), "plan", {
          status: "all",
          includeComments: true,
        });
        return null;
      } catch (err) {
        return err as { status?: number; message?: string };
      }
    });
    expect(missingIssue.result?.status).toBe(404);
    expect(missingIssue.result?.message).toBe("Document not found");
    expect(missingIssue.queries).toHaveLength(1);

    const missingRoutine = await measureQueries(async () => {
      try {
        await annotations.listThreadsForRoutineDocument(randomUUID(), "description", {
          status: "all",
          includeComments: true,
        });
        return null;
      } catch (err) {
        return err as { status?: number; message?: string };
      }
    });
    expect(missingRoutine.result?.status).toBe(404);
    expect(missingRoutine.result?.message).toBe("Document not found");
    expect(missingRoutine.queries).toHaveLength(1);
  });

  it("returns [] in 1 DB query for existing issue & routine documents with 0 threads or filtered-out threads", async () => {
    const { issueId, document: issueDoc } = await seedIssueDocument();
    const { routineId, document: routineDoc } = await seedRoutineDocument();

    const emptyIssue = await measureQueries(() =>
      annotations.listThreadsForIssueDocument(issueId, "plan", {
        status: "all",
        includeComments: true,
      }),
    );
    expect(emptyIssue.result).toEqual([]);
    expect(emptyIssue.queries).toHaveLength(1);

    const emptyRoutine = await measureQueries(() =>
      annotations.listThreadsForRoutineDocument(routineId, "description", {
        status: "all",
        includeComments: true,
      }),
    );
    expect(emptyRoutine.result).toEqual([]);
    expect(emptyRoutine.queries).toHaveLength(1);

    const issueThread = await annotations.createThread(
      issueId,
      "plan",
      {
        baseRevisionId: issueDoc.latestRevisionId!,
        baseRevisionNumber: issueDoc.latestRevisionNumber,
        selector: quoteSelector("Alpha selected text omega", "selected text"),
        body: "Will be resolved",
      },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );
    await annotations.updateThread(
      issueId,
      "plan",
      issueThread.id,
      { status: "resolved" },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );

    const routineThread = await annotations.createRoutineThread(
      routineId,
      "description",
      {
        baseRevisionId: routineDoc.latestRevisionId,
        baseRevisionNumber: routineDoc.latestRevisionNumber,
        selector: quoteSelector("Routine description alpha beta gamma", "alpha beta"),
        body: "Routine resolved thread",
      },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );
    await annotations.updateRoutineThread(
      routineId,
      "description",
      routineThread.id,
      { status: "resolved" },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );

    const filteredIssue = await measureQueries(() =>
      annotations.listThreadsForIssueDocument(issueId, "plan", {
        status: "open",
        includeComments: true,
      }),
    );
    expect(filteredIssue.result).toEqual([]);
    expect(filteredIssue.queries).toHaveLength(1);

    const filteredRoutine = await measureQueries(() =>
      annotations.listThreadsForRoutineDocument(routineId, "description", {
        status: "open",
        includeComments: true,
      }),
    );
    expect(filteredRoutine.result).toEqual([]);
    expect(filteredRoutine.queries).toHaveLength(1);
  });

  it("loads threads, comments, and reactions in 1 DB query with exact ordering, Date types, and reactedByMe parity", async () => {
    const issueBody = "Alpha first beta second gamma";
    const routineBody = "One first two second three";
    const { issueId, document: issueDoc } = await seedIssueDocument(issueBody);
    const { routineId, document: routineDoc } = await seedRoutineDocument(routineBody);

    const t1 = await annotations.createThread(
      issueId,
      "plan",
      {
        baseRevisionId: issueDoc.latestRevisionId!,
        baseRevisionNumber: issueDoc.latestRevisionNumber,
        selector: quoteSelector(issueBody, "first"),
        body: "Thread 1 comment 1",
      },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );
    const t1c2 = await annotations.addComment(
      issueId,
      "plan",
      t1.id,
      { body: "Thread 1 comment 2" },
      { actorType: "user", actorId: "user-2", userId: "user-2" },
    );
    const t2 = await annotations.createThread(
      issueId,
      "plan",
      {
        baseRevisionId: issueDoc.latestRevisionId!,
        baseRevisionNumber: issueDoc.latestRevisionNumber,
        selector: quoteSelector(issueBody, "second"),
        body: "Thread 2 comment 1",
      },
      { actorType: "user", actorId: "user-2", userId: "user-2" },
    );

    await annotations.setCommentReaction({
      target: { kind: "issue", issueId, key: "plan" },
      threadId: t1.id,
      commentId: t1.comments[0]!.id,
      reaction: "thumbs_up",
      present: true,
      actor: { actorType: "user", actorId: "user-2", userId: "user-2" },
    });
    await annotations.setCommentReaction({
      target: { kind: "issue", issueId, key: "plan" },
      threadId: t1.id,
      commentId: t1.comments[0]!.id,
      reaction: "done",
      present: true,
      actor: { actorType: "user", actorId: "user-1", userId: "user-1" },
    });
    await annotations.setCommentReaction({
      target: { kind: "issue", issueId, key: "plan" },
      threadId: t1.id,
      commentId: t1.comments[0]!.id,
      reaction: "thumbs_up",
      present: true,
      actor: { actorType: "user", actorId: "user-1", userId: "user-1" },
    });
    await annotations.setCommentReaction({
      target: { kind: "issue", issueId, key: "plan" },
      threadId: t1.id,
      commentId: t1.comments[0]!.id,
      reaction: "question",
      present: true,
      actor: { actorType: "user", actorId: "user-1", userId: "user-1" },
    });
    await annotations.setCommentReaction({
      target: { kind: "issue", issueId, key: "plan" },
      threadId: t1.id,
      commentId: t1.comments[0]!.id,
      reaction: "question",
      present: false,
      actor: { actorType: "user", actorId: "user-1", userId: "user-1" },
    });

    const issueRes = await measureQueries(() =>
      annotations.listThreadsForIssueDocument(issueId, "plan", {
        status: "all",
        includeComments: true,
        viewer: { actorType: "user", actorId: "user-1" },
      }),
    );
    expect(issueRes.queries).toHaveLength(1);
    expect(issueRes.result.map((t) => t.id)).toEqual([t2.id, t1.id]);

    const loadedT1 = issueRes.result.find((t) => t.id === t1.id)! as DocumentAnnotationThreadWithComments;
    expect(loadedT1.comments.map((c) => c.id)).toEqual([t1.comments[0]!.id, t1c2.id]);
    expect(loadedT1.comments[0]!.createdAt).toBeInstanceOf(Date);
    expect(loadedT1.comments[0]!.updatedAt).toBeInstanceOf(Date);
    expect(loadedT1.comments[0]!.createdAt.getTime()).toBe(t1.comments[0]!.createdAt.getTime());
    expect(loadedT1.comments[0]!.updatedAt.getTime()).toBe(t1.comments[0]!.updatedAt.getTime());
    expect("reactionRows" in loadedT1.comments[0]!).toBe(false);
    expect(loadedT1.comments[0]!.reactions).toEqual([
      {
        reaction: "done",
        count: 1,
        reactedByMe: true,
        actors: [{ actorType: "user", agentId: null, userId: "user-1" }],
      },
      {
        reaction: "thumbs_up",
        count: 2,
        reactedByMe: true,
        actors: [
          { actorType: "user", agentId: null, userId: "user-2" },
          { actorType: "user", agentId: null, userId: "user-1" },
        ],
      },
    ]);
    expect(loadedT1.comments[1]!.reactions).toEqual([]);

    const emptyCommentThreadId = randomUUID();
    await db.insert(documentAnnotationThreads).values({
      id: emptyCommentThreadId,
      companyId: t1.companyId,
      issueId,
      documentId: issueDoc.id,
      documentKey: "plan",
      status: "open",
      anchorState: "active",
      anchorConfidence: "exact",
      originalRevisionId: issueDoc.latestRevisionId!,
      originalRevisionNumber: issueDoc.latestRevisionNumber,
      currentRevisionId: issueDoc.latestRevisionId!,
      currentRevisionNumber: issueDoc.latestRevisionNumber,
      selectedText: "Alpha",
      prefixText: "",
      suffixText: " first",
      normalizedStart: 0,
      normalizedEnd: 5,
      markdownStart: 0,
      markdownEnd: 5,
      anchorSelector: quoteSelector(issueBody, "Alpha"),
      createdByUserId: "user-1",
    });

    const withEmptyThreadRes = await measureQueries(() =>
      annotations.listThreadsForIssueDocument(issueId, "plan", {
        status: "all",
        includeComments: true,
        viewer: { actorType: "user", actorId: "user-1" },
      }),
    );
    expect(withEmptyThreadRes.queries).toHaveLength(1);
    const loadedEmptyThread = withEmptyThreadRes.result.find((t) => t.id === emptyCommentThreadId)! as DocumentAnnotationThreadWithComments;
    expect(loadedEmptyThread.comments).toEqual([]);

    const issueThreadsOnly = await measureQueries(() =>
      annotations.listThreadsForIssueDocument(issueId, "plan", {
        status: "all",
        includeComments: false,
      }),
    );
    expect(issueThreadsOnly.queries).toHaveLength(1);
    expect(issueThreadsOnly.queries[0]).not.toMatch(/document_annotation_comments/i);
    expect(issueThreadsOnly.queries[0]).not.toMatch(/document_annotation_comment_reactions/i);
    expect(issueThreadsOnly.result.map((t) => t.id)).toEqual([emptyCommentThreadId, t2.id, t1.id]);
    expect("comments" in issueThreadsOnly.result[0]!).toBe(false);

    const rt = await annotations.createRoutineThread(
      routineId,
      "description",
      {
        baseRevisionId: routineDoc.latestRevisionId,
        baseRevisionNumber: routineDoc.latestRevisionNumber,
        selector: quoteSelector(routineBody, "first"),
        body: "Routine comment 1",
      },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
    );
    await annotations.setCommentReaction({
      target: { kind: "routine", routineId, key: "description" },
      threadId: rt.id,
      commentId: rt.comments[0]!.id,
      reaction: "check",
      present: true,
      actor: { actorType: "user", actorId: "user-2", userId: "user-2" },
    });

    const routineRes = await measureQueries(() =>
      annotations.listThreadsForRoutineDocument(routineId, "description", {
        status: "all",
        includeComments: true,
        viewer: { actorType: "user", actorId: "user-1" },
      }),
    );
    expect(routineRes.queries).toHaveLength(1);
    expect(routineRes.result).toHaveLength(1);
    const loadedRt = routineRes.result[0]! as DocumentAnnotationThreadWithComments;
    expect(loadedRt.comments[0]!.createdAt).toBeInstanceOf(Date);
    expect(loadedRt.comments[0]!.updatedAt).toBeInstanceOf(Date);
    expect(loadedRt.comments[0]!.reactions).toEqual([
      {
        reaction: "check",
        count: 1,
        reactedByMe: false,
        actors: [{ actorType: "user", agentId: null, userId: "user-2" }],
      },
    ]);

    const routineThreadsOnly = await measureQueries(() =>
      annotations.listThreadsForRoutineDocument(routineId, "description", {
        status: "all",
        includeComments: false,
      }),
    );
    expect(routineThreadsOnly.queries).toHaveLength(1);
    expect(routineThreadsOnly.queries[0]).not.toMatch(/document_annotation_comments/i);
    expect(routineThreadsOnly.result).toHaveLength(1);
    expect("comments" in routineThreadsOnly.result[0]!).toBe(false);

    const routineMiss = await measureQueries(() =>
      annotations.getThreadForRoutineDocument(routineId, "description", randomUUID()),
    );
    expect(routineMiss.result).toBeNull();
    expect(routineMiss.queries).toHaveLength(1);

    const routineHit = await measureQueries(() =>
      annotations.getThreadForRoutineDocument(routineId, "description", rt.id, {
        actorType: "user",
        actorId: "user-2",
      }),
    );
    expect(routineHit.queries).toHaveLength(1);
    expect(routineHit.result?.comments[0]!.createdAt).toBeInstanceOf(Date);
    expect(routineHit.result?.comments[0]!.reactions?.[0]?.reactedByMe).toBe(true);

    const issueHit = await measureQueries(() =>
      annotations.getThreadForIssueDocument(issueId, "plan", t1.id, {
        actorType: "user",
        actorId: "user-1",
      }),
    );
    expect(issueHit.queries).toHaveLength(1);
    expect(issueHit.result?.comments).toHaveLength(2);
    expect(issueHit.result?.comments[0]!.createdAt).toBeInstanceOf(Date);
    expect(issueHit.result?.comments[0]!.reactions?.[0]?.reactedByMe).toBe(true);
  });
});
