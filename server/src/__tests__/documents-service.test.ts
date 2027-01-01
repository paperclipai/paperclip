import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueDocuments,
  issues,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { documentLiveRooms } from "../services/document-live-rooms.js";
import type { DocumentLiveMember } from "../realtime/document-live-room.js";
import { mergeDocumentBodies } from "../services/document-merge.js";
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

  async function waitForLockWaiter(count = 1) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const rows = await db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (Number(rows[0]?.waiting ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`expected ${count} writer(s) to wait for a row lock`);
  }

  /**
   * Tracks the writes and lock holds a concurrency test starts. `settle()`
   * releases every hold and waits for every write, so a failing step never
   * leaves a transaction holding a row lock into `afterEach`.
   */
  function concurrentWrites() {
    const started: Promise<unknown>[] = [];
    const releases: Array<() => void> = [];
    return {
      track<T>(write: Promise<T>) {
        write.catch(() => undefined);
        started.push(write);
        return write;
      },
      hold() {
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        releases.push(release);
        return { released, release };
      },
      async settle() {
        for (const release of releases) release();
        await Promise.allSettled(started);
      },
    };
  }

  /**
   * Starts an agent document update whose transaction holds the issue row lock
   * until the hold is released, so a second writer can read the same revision
   * head and then wait behind it — the interleaving behind PAPERCLIP-BACKEND-CZ.
   */
  async function startHeldAgentUpdate(
    writes: ReturnType<typeof concurrentWrites>,
    input: { issueId: string; agentId: string; baseRevisionId: string; body: string },
  ) {
    const { released, release } = writes.hold();
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    const write = writes.track(svc.upsertIssueDocument({
      issueId: input.issueId, key: "plan", title: "Plan", format: "markdown", body: input.body,
      baseRevisionId: input.baseRevisionId, createdByAgentId: input.agentId,
      beforeLockedWrite: async (tx) => {
        await tx.execute(sql`select id from issues where id = ${input.issueId} for update`);
        markLocked();
        await released;
      },
    }));
    await Promise.race([
      locked,
      write.then(() => { throw new Error("the held update finished before it locked the issue row"); }),
    ]);
    return { write, release };
  }

  async function createAgent(companyId: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Concurrent writer", role: "engineer", adapterType: "process" });
    return agentId;
  }

  it("returns a 409 instead of a duplicate revision when two writers update from the same base revision", async () => {
    const { issueId, companyId } = await createIssueWithDocuments();
    const agentId = await createAgent(companyId);
    const base = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const writes = concurrentWrites();

    try {
      const first = await startHeldAgentUpdate(writes, { issueId, agentId, baseRevisionId: base.latestRevisionId!, body: "# First writer" });
      const second = writes.track(svc.upsertIssueDocument({
        issueId, key: "plan", title: "Plan", format: "markdown", body: "# Second writer",
        baseRevisionId: base.latestRevisionId, createdByAgentId: agentId,
      }));
      await waitForLockWaiter();
      first.release();

      const [firstResult, secondResult] = await Promise.allSettled([first.write, second]);
      expect(firstResult).toMatchObject({ status: "fulfilled", value: { document: { latestRevisionNumber: 2 } } });
      expect(secondResult).toMatchObject({
        status: "rejected",
        reason: { status: 409, message: "Document was updated by someone else" },
      });
    } finally {
      await writes.settle();
    }
    expect(await svc.getIssueDocumentByKey(issueId, "plan")).toMatchObject({ body: "# First writer", latestRevisionNumber: 2 });
    expect((await svc.listIssueDocumentRevisions(issueId, "plan")).map((revision) => revision.revisionNumber)).toEqual([2, 1]);
  });

  it("merges an agent's change into a document that people have open, and only then", async () => {
    const { issueId, companyId } = await createIssueWithDocuments();
    const agentId = await createAgent(companyId);
    const plan = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const write = (body: string, baseRevisionId: string | null, by: object) =>
      svc.upsertIssueDocument({ issueId, key: "plan", title: "Plan", format: "markdown", body, baseRevisionId, ...by });
    const people = { createdByUserId: "board-user" };
    const agent = { createdByAgentId: agentId, mergesIntoOpenDocument: true };
    const base = (await write("# Plan\n\nFirst\n\nLast", plan.latestRevisionId, people)).document;
    const typed = (await write("# Plan\n\nFirst line typed\n\nLast", base.latestRevisionId, people)).document;
    const changed = "# Plan\n\nFirst\n\nLast\n\nAdded by the agent";
    const refusal = { status: 409, message: "Document was updated by someone else" };
    await expect(write(changed, base.latestRevisionId, agent)).rejects.toMatchObject(refusal);

    const states: { epoch: string }[] = [];
    const { room, release } = documentLiveRooms.open(companyId, plan.id, () => () => undefined);
    const window: DocumentLiveMember = {
      peer: { id: "window", userId: "board-user", name: "Ann", imageUrl: null, color: 0, mode: "editing" },
      schema: "1", canWrite: true, at: null, isWaiting: true, selection: null, lastStepAt: 0, close: () => undefined,
      send: (text) => {
        const message = JSON.parse(text);
        if (message.type === "state") states.push(message);
      },
    };
    room.join(window);
    await expect(write(changed, base.latestRevisionId, people)).rejects.toMatchObject(refusal);
    await expect(write("# Plan\n\nRewritten\n\nLast", base.latestRevisionId, agent)).rejects.toMatchObject(refusal);
    expect(await write(changed, base.latestRevisionId, agent)).toMatchObject({
      hasMergedEdits: true,
      document: { body: "# Plan\n\nFirst line typed\n\nLast\n\nAdded by the agent", latestRevisionNumber: typed.latestRevisionNumber + 1 },
    });
    const rename = (title: string, body: string, by: object) => svc.upsertIssueDocument({
      issueId, key: "plan", title, format: "markdown", body, baseRevisionId: typed.latestRevisionId, ...by,
    });
    await expect(rename("Agent plan", `${typed.body}\n\nAdded by the agent`, agent)).resolves.toMatchObject({ document: { title: "Agent plan" } });
    await expect(rename("Another plan", typed.body, agent)).rejects.toMatchObject(refusal);
    room.seed(
      window,
      { at: null, lineage: [], doc: {}, steps: [], clientIds: [], merges: [], savedVersion: null },
      { id: typed.latestRevisionId!, number: typed.latestRevisionNumber, body: typed.body },
    );
    const live = { epoch: states.at(-1)!.epoch, version: 0 };
    const windowId = randomUUID();
    const latest = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const autosaved = (await write("# Plan\n\nTyped", latest.latestRevisionId, { ...people, live })).document;
    const lastWords = (includesLive: object) => write("# Plan\n\nTyped to the end", latest.latestRevisionId, { ...people, includesLive: { ...includesLive, windowId } });
    await expect(lastWords({ ...live, epoch: randomUUID() })).rejects.toMatchObject(refusal);
    expect((await lastWords(live)).document).toMatchObject({ body: "# Plan\n\nTyped to the end", latestRevisionNumber: autosaved.latestRevisionNumber + 1 });
    await expect(lastWords(live)).rejects.toMatchObject(refusal);
    room.closeAll("done");
    release();
  });

  it.each([
    ["a\nb\nc", "a\nB\nc", "a\nb\nc\nd", "a\nB\nc\nd"],
    ["a\nb\nc", "a\nb\nc\nmine", "a\nb\nc\ntheirs", "a\nb\nc\ntheirs\nmine"],
    ["a\nb\nc", "a\nc", "a\nb\nc\nd", "a\nc\nd"],
    ["a\nb\nc\nd\ne", "A\nb\nc\nd\nE", "a\nb\nC\nd\ne", "A\nb\nC\nd\nE"],
    ["a\nb\nc", "a\nx\nc", "a\nx\nc", "a\nx\nc"],
    ["a\nb\nc", "a\nx\nc", "a\ny\nc", null],
    ["a\nb\nc\nd", "a\nd", "a\nb\nnew\nc\nd", null],
    ["- todo\n- done", "- todo\n- todo", "- done\n- deleted", null],
    ["- todo\n- done", "- now\n- done", "- new\n- todo", null],
    ["a\nb", "a\nB", "A\nb", "A\nB"],
  ])("merges two changes of %j line by line", (base, own, latest, merged) => {
    expect(mergeDocumentBodies(base, own, latest)).toBe(merged);
  });

  it("numbers a restore after a concurrent update instead of colliding with its revision", async () => {
    const { issueId, companyId } = await createIssueWithDocuments();
    const agentId = await createAgent(companyId);
    const original = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const second = await svc.upsertIssueDocument({
      issueId, key: "plan", title: "Plan", format: "markdown", body: "# Second plan", baseRevisionId: original.latestRevisionId,
    });
    const writes = concurrentWrites();

    try {
      const update = await startHeldAgentUpdate(writes, {
        issueId, agentId, baseRevisionId: second.document.latestRevisionId!, body: "# Third plan",
      });
      const restore = writes.track(svc.restoreIssueDocumentRevision({
        issueId, key: "plan", revisionId: original.latestRevisionId!, createdByAgentId: agentId,
      }));
      await waitForLockWaiter();
      update.release();

      const [updateResult, restoreResult] = await Promise.allSettled([update.write, restore]);
      expect(updateResult).toMatchObject({ status: "fulfilled", value: { document: { latestRevisionNumber: 3 } } });
      expect(restoreResult).toMatchObject({ status: "fulfilled", value: { document: { body: "# Plan", latestRevisionNumber: 4 } } });
    } finally {
      await writes.settle();
    }
    expect(await svc.getIssueDocumentByKey(issueId, "plan")).toMatchObject({ body: "# Plan", latestRevisionNumber: 4 });
  });

  it("does not deadlock an agent update against an agent locking the same document", async () => {
    const { issueId, companyId } = await createIssueWithDocuments();
    const agentId = await createAgent(companyId);
    const base = (await svc.getIssueDocumentByKey(issueId, "plan"))!;
    const writes = concurrentWrites();

    try {
      const { released, release } = writes.hold();
      let markHeld!: () => void;
      const held = new Promise<void>((resolve) => { markHeld = resolve; });
      const agentHold = writes.track(db.transaction(async (tx) => {
        await tx.execute(sql`select id from agents where id = ${agentId} for update`);
        markHeld();
        await released;
      }));
      await Promise.race([held, agentHold]);

      // The lock request takes the issue row, then waits for the agent row.
      const lock = writes.track(svc.lockIssueDocument({ issueId, key: "plan", lockedByAgentId: agentId }));
      await waitForLockWaiter(1);
      // The update must wait for the issue row before it takes the document row.
      const update = writes.track(svc.upsertIssueDocument({
        issueId, key: "plan", title: "Plan", format: "markdown", body: "# Agent update",
        baseRevisionId: base.latestRevisionId, createdByAgentId: agentId,
      }));
      await waitForLockWaiter(2);
      release();
      await agentHold;

      const [lockResult, updateResult] = await Promise.allSettled([lock, update]);
      expect(lockResult).toMatchObject({ status: "fulfilled", value: { changed: true } });
      expect(updateResult).toMatchObject({ status: "rejected", reason: { status: 409, message: "Document is locked" } });
    } finally {
      await writes.settle();
    }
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
