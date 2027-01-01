import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  assets,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  documents,
  goals,
  heartbeatRuns,
  issueAccessGrants,
  issueAttachments,
  issueDocuments,
  issues,
  issueWorkProducts,
  nativeRunFinalizations,
  nativeRunResults,
  projectAccessMembers,
  projectContextItems,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";
import { listConversationsForPicker } from "../services/agent-chat-read-state.js";
import { canActorReadAssetContent, filterActorReadableAssetIds } from "../services/asset-content-access.js";
import { companyArtifactsService } from "../services/company-artifacts.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { attachProjectContextInTransaction } from "../services/project-context.js";
import type { StorageService } from "../storage/types.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureTransactionQueries, explainGenericPlan } from "./helpers/query-plan.js";

function createMemoryStorage(): StorageService {
  const blobs = new Map<string, { buffer: Buffer; contentType: string }>();
  return {
    provider: "local_disk",
    async putFile(input) {
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(input.body)) {
        chunks.push(input.body);
      } else {
        for await (const chunk of input.body) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }
      const buffer = Buffer.concat(chunks);
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      const objectKey = `${input.companyId}/${input.namespace}/${sha256}-${input.originalFilename ?? "file"}`;
      blobs.set(objectKey, { buffer, contentType: input.contentType });
      return {
        provider: "local_disk",
        objectKey,
        contentType: input.contentType,
        byteSize: buffer.byteLength,
        sha256,
        originalFilename: input.originalFilename,
      };
    },
    async getObject(_companyId, objectKey) {
      const entry = blobs.get(objectKey);
      if (!entry) throw new Error(`Missing object ${objectKey}`);
      return {
        stream: Readable.from([entry.buffer]),
        contentType: entry.contentType,
        contentLength: entry.buffer.byteLength,
      };
    },
    async headObject(_companyId, objectKey) {
      const entry = blobs.get(objectKey);
      return { exists: Boolean(entry), contentLength: entry?.buffer.byteLength, contentType: entry?.contentType };
    },
    async deleteObject(_companyId, objectKey) {
      blobs.delete(objectKey);
    },
  };
}

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("project context routes & access", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let storage: StorageService;
  let companyId: string;
  let otherCompanyId: string;
  const userId = "user-alice";
  const otherUserId = "user-bob";

  function createApp(actorUserId = userId, isAdmin = false) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: actorUserId,
        companyIds: [companyId, otherCompanyId],
        source: "session",
        isInstanceAdmin: isAdmin,
      };
      next();
    });
    app.use("/api", projectRoutes(db, storage));
    app.use(errorHandler);
    return app;
  }

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-project-context-");
    db = createDb(temp.connectionString);
    storage = createMemoryStorage();
    const [co] = await db.insert(companies).values({ name: "Context Co", issuePrefix: "CTX" }).returning();
    const [other] = await db.insert(companies).values({ name: "Other Co", issuePrefix: "OTH" }).returning();
    companyId = co.id;
    otherCompanyId = other.id;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" },
      { companyId, principalType: "user", principalId: otherUserId, membershipRole: "member", status: "active" },
      { companyId: otherCompanyId, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" },
    ]);
  }, 20_000);

  afterAll(async () => {
    await temp?.cleanup();
  });

  it("uploads draft files/folders, attaches files, chats, and artifacts on project create, and enforces access", async () => {
    const app = createApp(userId);

    // Seed a board issue (chat/task) + a document artifact + a work product artifact + an attachment artifact
    const [chatIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "API latency audit",
        identifier: "CTX-1",
        status: "todo",
        priority: "medium",
        scope: "board",
      })
      .returning();

    const [doc] = await db
      .insert(documents)
      .values({
        companyId,
        title: "Architecture Spec",
        format: "markdown",
        latestBody: "# Spec",
      })
      .returning();

    await db.insert(issueDocuments).values({
      companyId,
      issueId: chatIssue.id,
      documentId: doc.id,
      key: "spec",
    });

    const [wp] = await db
      .insert(issueWorkProducts)
      .values({
        companyId,
        issueId: chatIssue.id,
        type: "artifact",
        provider: "paperclip",
        title: "Latency report",
        status: "ready",
      })
      .returning();

    const [attAsset] = await db
      .insert(assets)
      .values({
        companyId,
        provider: "local_disk",
        objectKey: `${companyId}/assets/issues/${chatIssue.id}/trace.txt`,
        contentType: "text/plain",
        byteSize: 12,
        sha256: "a".repeat(64),
        originalFilename: "trace.txt",
        createdByUserId: userId,
      })
      .returning();

    const [issueAtt] = await db
      .insert(issueAttachments)
      .values({
        companyId,
        issueId: chatIssue.id,
        assetId: attAsset.id,
      })
      .returning();

    // 1. Upload draft single file and folder file
    const singleUploadRes = await request(app)
      .post(`/api/companies/${companyId}/project-context/uploads`)
      .field("relativePath", "notes.md")
      .attach("file", Buffer.from("# Project notes\n"), { filename: "notes.md", contentType: "text/markdown" });
    expect(singleUploadRes.status).toBe(201);
    expect(singleUploadRes.body.assetId).toBeTruthy();

    const folderUploadRes = await request(app)
      .post(`/api/companies/${companyId}/project-context/uploads`)
      .field("relativePath", "design-docs/wireframe.md")
      .attach("file", Buffer.from("wireframe content"), { filename: "wireframe.md", contentType: "text/markdown" });
    expect(folderUploadRes.status).toBe(201);

    // Draft asset is readable by uploader, NOT by another non-admin user before binding
    const [draftAsset] = await db
      .select()
      .from(assets)
      .where(eq(assets.id, singleUploadRes.body.assetId));
    expect(
      await canActorReadAssetContent(db, { type: "board", userId, source: "session", companyIds: [companyId] }, draftAsset!),
    ).toBe(true);
    expect(
      await canActorReadAssetContent(db, { type: "board", userId: otherUserId, source: "session", companyIds: [companyId] }, draftAsset!),
    ).toBe(false);

    // 2. Create project with icon, color, description, and full context
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({
        name: "API Performance",
        description: "Reduce p95 latency under 200ms",
        icon: "sparkles",
        color: "#ec4899",
        context: {
          fileUploads: [
            { assetId: singleUploadRes.body.assetId, relativePath: "notes.md", title: "notes.md" },
            { assetId: folderUploadRes.body.assetId, relativePath: "design-docs/wireframe.md", title: "wireframe.md" },
          ],
          chatIssueIds: [chatIssue.id],
          artifacts: [
            { source: "document", sourceId: doc.id, issueId: chatIssue.id, title: "Architecture Spec", mediaKind: "document", href: "/CTX/issues/CTX-1#document-spec" },
            { source: "work_product", sourceId: wp.id, issueId: chatIssue.id, title: "Latency report" },
            { source: "attachment", sourceId: issueAtt.id, issueId: chatIssue.id, title: "trace.txt" },
          ],
        },
      });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.id as string;
    expect(createRes.body.icon).toBe("sparkles");
    expect(createRes.body.color).toBe("#ec4899");
    expect(createRes.body.description).toBe("Reduce p95 latency under 200ms");

    // Linked unassigned board issue should have been associated with the new project
    const [movedIssue] = await db.select().from(issues).where(eq(issues.id, chatIssue.id));
    expect(movedIssue?.projectId).toBe(projectId);

    // 3. Read project context back
    const listRes = await request(app).get(`/api/projects/${projectId}/context`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(6);
    expect(listRes.body.filter((i: { kind: string }) => i.kind === "file")).toHaveLength(2);
    expect(listRes.body.find((i: { relativePath: string | null }) => i.relativePath === "design-docs/wireframe.md")).toBeTruthy();
    expect(listRes.body.filter((i: { kind: string }) => i.kind === "chat")).toHaveLength(1);
    const listedArtifacts = listRes.body.filter(
      (i: { kind: string }) => i.kind === "artifact",
    ) as Array<{ artifactSource: string; artifactSourceId: string; href: string | null }>;
    expect(listedArtifacts).toHaveLength(3);
    expect(listedArtifacts.find((a) => a.artifactSource === "document")?.href).toBe(
      "/CTX/issues/CTX-1#document-spec",
    );
    expect(listedArtifacts.find((a) => a.artifactSource === "work_product")?.href).toBe(
      `/issues/CTX-1#work-product-${wp.id}`,
    );
    expect(listedArtifacts.find((a) => a.artifactSource === "attachment")?.href).toBe(
      `/issues/CTX-1#attachment-${issueAtt.id}`,
    );

    // Omitting href on a document artifact also synthesizes a canonical navigable link
    const [docNoHref] = await db
      .insert(documents)
      .values({
        companyId,
        title: "Runbook",
        format: "markdown",
        latestBody: "# Runbook",
        latestRevisionNumber: 1,
      })
      .returning();
    await db.insert(issueDocuments).values({
      companyId,
      issueId: chatIssue.id,
      documentId: docNoHref!.id,
      key: "runbook",
    });
    const noHrefRes = await request(app)
      .post(`/api/projects/${projectId}/context/links`)
      .send({
        artifacts: [{ source: "document", sourceId: docNoHref!.id, issueId: chatIssue.id }],
      });
    expect(noHrefRes.status).toBe(200);
    const savedDocNoHref = (
      noHrefRes.body as Array<{ artifactSource: string; artifactSourceId: string; href: string | null }>
    ).find((item) => item.artifactSource === "document" && item.artifactSourceId === docNoHref!.id);
    expect(savedDocNoHref?.href).toBe("/issues/CTX-1#document-runbook");

    // Once bound to an open project, company member bob can read the bound asset
    expect(
      await canActorReadAssetContent(db, { type: "board", userId: otherUserId, source: "session", companyIds: [companyId] }, draftAsset!),
    ).toBe(true);

    // 4. Upload a file directly to the existing project
    const directRes = await request(app)
      .post(`/api/projects/${projectId}/context/files`)
      .field("relativePath", "bench.txt")
      .attach("file", Buffer.from("p95=180ms"), { filename: "bench.txt", contentType: "text/plain" });
    expect(directRes.status).toBe(201);
    expect(directRes.body.title).toBe("bench.txt");

    // 5. Reject non-UUID itemId cleanly with 404, then delete a real item
    const badDel = await request(app).delete(`/api/projects/${projectId}/context/not-a-uuid`);
    expect(badDel.status).toBe(404);

    const delRes = await request(app).delete(`/api/projects/${projectId}/context/${directRes.body.id}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ id: directRes.body.id, removed: true });

    // 6. Production PaperclipRunnerToolAuthority delivers authorized projectContext in get_task_context
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Context Worker",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        invocationSource: "assignment",
        runtimeMode: "native",
        nativeIssueId: chatIssue.id,
        status: "running",
        contextSnapshot: { issueId: chatIssue.id },
      })
      .returning();

    await db
      .update(issues)
      .set({ assigneeAgentId: agent.id, executionRunId: run.id })
      .where(eq(issues.id, chatIssue.id));

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId: agent.id,
      issueId: chatIssue.id,
      runId: run.id,
    });
    const ctxResult = (await authority.execute({
      callId: "call-project-ctx",
      tool: "get_task_context",
      arguments: {},
    })) as { projectContext?: Array<{ kind: string; title: string; relativePath?: string }> };
    expect(Array.isArray(ctxResult.projectContext)).toBe(true);
    expect(ctxResult.projectContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "file", title: "notes.md" }),
        expect.objectContaining({ kind: "file", relativePath: "design-docs/wireframe.md" }),
        expect.objectContaining({ kind: "chat", title: "API latency audit" }),
        expect.objectContaining({ kind: "artifact", title: "Architecture Spec" }),
      ]),
    );

    // 7. Private project hides its bound assets from non-members
    await db.update(projects).set({ visibility: "private", privacyOwnerUserId: userId }).where(eq(projects.id, projectId));
    expect(
      await canActorReadAssetContent(db, { type: "board", userId: otherUserId, source: "session", companyIds: [companyId] }, draftAsset!),
    ).toBe(false);
  });

  it("reconciles goalId and writes issue.updated activity when moving a projectless task into a project with its own goal", async () => {
    const app = createApp();
    const [companyGoal] = await db
      .insert(goals)
      .values({
        companyId,
        title: "Company Default Goal",
        level: "company",
        status: "active",
      })
      .returning();
    const [projectGoal] = await db
      .insert(goals)
      .values({
        companyId,
        title: "Dedicated Project Goal",
        level: "team",
        status: "active",
      })
      .returning();
    const [unassignedTask] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Orphan board task",
        status: "todo",
        priority: "medium",
        scope: "board",
        goalId: companyGoal.id,
        issueNumber: 99,
        identifier: "CTX-99",
      })
      .returning();

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({
        name: "Goal-Scoped Project",
        goalIds: [projectGoal.id],
        context: {
          chatIssueIds: [unassignedTask.id],
        },
      });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.id as string;

    const [moved] = await db.select().from(issues).where(eq(issues.id, unassignedTask.id));
    expect(moved?.projectId).toBe(projectId);
    expect(moved?.goalId).toBe(projectGoal.id);

    const moveActivities = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, unassignedTask.id),
          eq(activityLog.action, "issue.updated"),
        ),
      );
    expect(moveActivities).toHaveLength(1);
    expect(moveActivities[0]?.details).toMatchObject({
      projectId,
      goalId: projectGoal.id,
      source: "project_context_attach",
    });
  });

  it("returns bounded lean chat picker pages filtered by search query", async () => {
    const [agentA] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Alpha Agent",
        role: "engineer",
        status: "active",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();
    const [agentB] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Beta Agent",
        role: "engineer",
        status: "active",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    await db.insert(issues).values([
      {
        companyId,
        title: "Older architecture thread",
        status: "todo",
        priority: "medium",
        scope: "chat",
        assigneeAgentId: agentA.id,
        conversationAgentId: agentA.id,
        conversationUserId: userId,
        conversationState: "active",
        issueNumber: 101,
        identifier: "CTX-101",
      },
      {
        companyId,
        title: "Recent deploy check",
        status: "todo",
        priority: "medium",
        scope: "chat",
        assigneeAgentId: agentB.id,
        conversationAgentId: agentB.id,
        conversationUserId: userId,
        conversationState: "active",
        issueNumber: 102,
        identifier: "CTX-102",
      },
    ]);

    const readCondition = sql<boolean>`${issues.companyId} = ${companyId}`;
    const firstPage = await listConversationsForPicker(db, {
      companyId,
      userId,
      readCondition,
      limit: 1,
      offset: 0,
    });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.hasMore).toBe(true);

    const searchRes = await listConversationsForPicker(db, {
      companyId,
      userId,
      readCondition,
      q: "architecture",
      limit: 10,
      offset: 0,
    });
    expect(searchRes.items).toHaveLength(1);
    expect(searchRes.items[0]?.title).toBe("Older architecture thread");
    expect(searchRes.hasMore).toBe(false);
  });

  it("enforces single-project ownership under concurrent draft asset attachments and pages context results", async () => {
    const app = createApp();
    const uploadRes = await request(app)
      .post(`/api/companies/${companyId}/project-context/uploads`)
      .field("relativePath", "shared-draft.txt")
      .attach("file", Buffer.from("draft bytes"), { filename: "shared-draft.txt", contentType: "text/plain" });
    expect(uploadRes.status).toBe(201);
    const assetId = uploadRes.body.assetId as string;

    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/companies/${companyId}/projects`)
        .send({
          name: "Concurrent Owner A",
          context: { fileUploads: [{ assetId, relativePath: "shared-draft.txt", title: "shared-draft.txt" }] },
        }),
      request(app)
        .post(`/api/companies/${companyId}/projects`)
        .send({
          name: "Concurrent Owner B",
          context: { fileUploads: [{ assetId, relativePath: "shared-draft.txt", title: "shared-draft.txt" }] },
        }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 403]);

    const bindings = await db
      .select()
      .from(projectContextItems)
      .where(eq(projectContextItems.assetId, assetId));
    expect(bindings).toHaveLength(1);

    // Paged context endpoint returns bounded slices with nextOffset
    const winnerProjectId = (resA.status === 201 ? resA.body.id : resB.body.id) as string;
    for (let i = 1; i <= 2; i += 1) {
      const f = await request(app)
        .post(`/api/projects/${winnerProjectId}/context/files`)
        .field("relativePath", `folder/file-${i}.txt`)
        .attach("file", Buffer.from(`body-${i}`), { filename: `file-${i}.txt`, contentType: "text/plain" });
      expect(f.status).toBe(201);
    }

    const page1 = await request(app).get(`/api/projects/${winnerProjectId}/context?view=paged&limit=2&offset=0`);
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.nextOffset).toBe(2);

    const page2 = await request(app).get(`/api/projects/${winnerProjectId}/context?view=paged&limit=2&offset=2`);
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.nextOffset).toBeNull();
  });

  it("revokes cached full-context snapshot pages when access to a projectContext linked task is revoked", async () => {
    const app = createApp();
    const [linkedTask] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Linked Sensitive Spec Thread",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        issueNumber: 201,
        identifier: "CTX-201",
      })
      .returning();

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({
        name: "Snapshot Revocation Project",
        context: {
          chatIssueIds: [linkedTask.id],
        },
      });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.id as string;

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Paging Worker",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [activeIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        title: "Active Large Context Task",
        description: "x".repeat(40_000),
        status: "in_progress",
        priority: "medium",
        scope: "board",
        visibility: "open",
        assigneeAgentId: agent.id,
        issueNumber: 202,
        identifier: "CTX-202",
      })
      .returning();

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        invocationSource: "assignment",
        runtimeMode: "native",
        nativeIssueId: activeIssue.id,
        status: "running",
        contextSnapshot: { issueId: activeIssue.id },
      })
      .returning();

    await db
      .update(issues)
      .set({ executionRunId: run.id })
      .where(eq(issues.id, activeIssue.id));

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId: agent.id,
      issueId: activeIssue.id,
      runId: run.id,
    });

    const firstPage = (await authority.execute({
      callId: "call-full-page-0",
      tool: "get_task_context",
      arguments: { view: "full", offset: 0 },
    })) as { contextDigest?: string; nextOffset?: number | null };
    expect(typeof firstPage.contextDigest).toBe("string");
    expect(typeof firstPage.nextOffset).toBe("number");

    // Revoke agent access to the linked project-context task by making it private
    await db
      .update(issues)
      .set({ visibility: "private", privacyRootIssueId: linkedTask.id })
      .where(eq(issues.id, linkedTask.id));

    await expect(
      authority.execute({
        callId: "call-full-page-1",
        tool: "get_task_context",
        arguments: {
          view: "full",
          offset: firstPage.nextOffset,
          contextDigest: firstPage.contextDigest,
        },
      }),
    ).rejects.toThrow(/no longer accessible/i);
  });

  it("skips unreadable private tasks when paging, removes entire folders server-side, and returns a single item on >200 file uploads", async () => {
    const app = createApp();
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "Paged & Folder Project" });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.id as string;

    // Seed 2 private tasks owned by userId before readable files
    const privateIssues = await db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Hidden Private Task 1",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "private",
          createdByUserId: userId,
          issueNumber: 301,
          identifier: "CTX-301",
        },
        {
          companyId,
          title: "Hidden Private Task 2",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "private",
          createdByUserId: userId,
          issueNumber: 302,
          identifier: "CTX-302",
        },
      ])
      .returning();

    await db.insert(projectContextItems).values(
      privateIssues.map((issue) => ({
        companyId,
        projectId,
        kind: "chat",
        title: issue.title,
        issueId: issue.id,
      })),
    );

    // Upload 2 files in "specs/", seed a private task in between, upload the remaining files,
    // then seed 2 trailing private tasks after all visible files.
    const uploadFile = async (rel: string) => {
      const up = await request(app)
        .post(`/api/projects/${projectId}/context/files`)
        .field("relativePath", rel)
        .attach("file", Buffer.from(`content:${rel}`), {
          filename: rel.split("/").pop()!,
          contentType: "text/markdown",
        });
      expect(up.status).toBe(201);
      expect(Array.isArray(up.body)).toBe(false);
      expect(up.body.relativePath).toBe(rel);
    };

    await uploadFile("specs/a.md");
    await uploadFile("specs/b.md");

    const [middlePrivateIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Hidden Private Task Middle",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "private",
        createdByUserId: userId,
        issueNumber: 303,
        identifier: "CTX-303",
      })
      .returning();
    await db.insert(projectContextItems).values({
      companyId,
      projectId,
      kind: "chat",
      title: middlePrivateIssue!.title,
      issueId: middlePrivateIssue!.id,
    });

    await uploadFile("specs/sub/c.md");
    await uploadFile("keep/readme.md");

    const trailingPrivateIssues = await db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Hidden Private Task Tail 1",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "private",
          createdByUserId: userId,
          issueNumber: 304,
          identifier: "CTX-304",
        },
        {
          companyId,
          title: "Hidden Private Task Tail 2",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "private",
          createdByUserId: userId,
          issueNumber: 305,
          identifier: "CTX-305",
        },
      ])
      .returning();
    await db.insert(projectContextItems).values(
      trailingPrivateIssues.map((issue) => ({
        companyId,
        projectId,
        kind: "chat",
        title: issue.title,
        issueId: issue.id,
      })),
    );

    // Non-admin company member (otherUserId) who cannot read userId's private tasks
    // gets only visible items and pagination metadata (nextOffset / hasMore) derived strictly
    // from authorized items — never exposing hidden private item counts or trailing private items.
    const memberApp = createApp(otherUserId, false);
    const pagedRes = await request(memberApp).get(`/api/projects/${projectId}/context?view=paged&limit=2&offset=0`);
    expect(pagedRes.status).toBe(200);
    expect(pagedRes.body.items).toHaveLength(2);
    expect(pagedRes.body.items.map((item: { relativePath: string }) => item.relativePath)).toEqual([
      "specs/a.md",
      "specs/b.md",
    ]);
    expect(pagedRes.body.hasMore).toBe(true);
    expect(pagedRes.body.nextOffset).toBe(2);

    const pagedRes2 = await request(memberApp).get(
      `/api/projects/${projectId}/context?view=paged&limit=2&offset=${pagedRes.body.nextOffset}`,
    );
    expect(pagedRes2.status).toBe(200);
    expect(pagedRes2.body.items.map((item: { relativePath: string }) => item.relativePath)).toEqual([
      "specs/sub/c.md",
      "keep/readme.md",
    ]);
    expect(pagedRes2.body.hasMore).toBe(false);
    expect(pagedRes2.body.nextOffset).toBeNull();

    // Walking 1 item at a time also produces contiguous authorized offsets 1, 2, 3, null.
    const singleOffsets: Array<number | null> = [];
    const singlePaths: string[] = [];
    let walkOffset: number | null = 0;
    while (walkOffset !== null) {
      const step = await request(memberApp).get(
        `/api/projects/${projectId}/context?view=paged&limit=1&offset=${walkOffset}`,
      );
      expect(step.status).toBe(200);
      expect(step.body.items).toHaveLength(1);
      singlePaths.push(step.body.items[0].relativePath);
      singleOffsets.push(step.body.nextOffset);
      walkOffset = step.body.hasMore ? step.body.nextOffset : null;
    }
    expect(singlePaths).toEqual(["specs/a.md", "specs/b.md", "specs/sub/c.md", "keep/readme.md"]);
    expect(singleOffsets).toEqual([1, 2, 3, null]);

    // Remove the entire "specs" folder server-side (all 3 files, regardless of loaded page size)
    const delFolderRes = await request(app).delete(`/api/projects/${projectId}/context/folders?folder=specs`);
    expect(delFolderRes.status).toBe(200);
    expect(delFolderRes.body).toEqual({ folder: "specs", removed: true, deletedCount: 3 });

    const remainingRes = await request(app).get(`/api/projects/${projectId}/context`);
    expect(remainingRes.status).toBe(200);
    expect(remainingRes.body.filter((item: { kind: string }) => item.kind === "file")).toHaveLength(1);
    expect(remainingRes.body.find((item: { kind: string }) => item.kind === "file")?.relativePath).toBe(
      "keep/readme.md",
    );

    // Seed >200 context items and verify uploading file #202 still returns a single ProjectContextItem object
    const extraTasks = await db
      .insert(issues)
      .values(
        Array.from({ length: 205 }, (_, index) => ({
          companyId,
          title: `Bulk Context Task ${index + 1}`,
          status: "todo" as const,
          priority: "medium" as const,
          scope: "board" as const,
          visibility: "open" as const,
          issueNumber: 400 + index,
          identifier: `CTX-${400 + index}`,
        })),
      )
      .returning();
    await db.insert(projectContextItems).values(
      extraTasks.map((issue) => ({
        companyId,
        projectId,
        kind: "chat",
        title: issue.title,
        issueId: issue.id,
      })),
    );

    const upload206 = await request(app)
      .post(`/api/projects/${projectId}/context/files`)
      .field("relativePath", "after-200.md")
      .attach("file", Buffer.from("past page 1"), {
        filename: "after-200.md",
        contentType: "text/markdown",
      });
    expect(upload206.status).toBe(201);
    expect(Array.isArray(upload206.body)).toBe(false);
    expect(upload206.body.kind).toBe("file");
    expect(upload206.body.relativePath).toBe("after-200.md");
  });

  it("bounds multi-file attachment lock statements and waits independently of file count via meterDatabaseStatements", async () => {
    const app = createApp();
    const createProjectRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "Metered Batch Lock Project" });
    expect(createProjectRes.status).toBe(201);
    const projectId = createProjectRes.body.id as string;

    async function uploadDraftBatch(count: number, prefix: string) {
      const uploads: Array<{ assetId: string; relativePath: string; title: string }> = [];
      for (let i = 0; i < count; i += 1) {
        const res = await request(app)
          .post(`/api/companies/${companyId}/project-context/uploads`)
          .field("relativePath", `${prefix}/file-${i + 1}.txt`)
          .attach("file", Buffer.from(`payload-${prefix}-${i + 1}`), {
            filename: `file-${i + 1}.txt`,
            contentType: "text/plain",
          });
        expect(res.status).toBe(201);
        uploads.push({
          assetId: res.body.assetId as string,
          relativePath: `${prefix}/file-${i + 1}.txt`,
          title: `file-${i + 1}.txt`,
        });
      }
      return uploads;
    }

    const smallBatch = await uploadDraftBatch(2, "small");
    const largeBatch = await uploadDraftBatch(16, "large");

    const meteredDb = createDb(temp.connectionString);
    const meter = meterDatabaseStatements(meteredDb, temp.connectionString);
    const actor = {
      type: "board" as const,
      userId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };

    try {
      async function measureAttach(
        fileUploads: Array<{ assetId: string; relativePath: string; title: string }>,
      ) {
        const before = meter.read();
        meter.startLog();
        await meteredDb.transaction(async (tx) => {
          await attachProjectContextInTransaction(tx as unknown as typeof meteredDb, {
            companyId,
            projectId,
            actor,
            createdByUserId: userId,
            createdByAgentId: null,
            context: { fileUploads },
          });
        });
        const recorded = meter.stopLog();
        const after = meter.read();
        return {
          statements: after.statements - before.statements,
          waits: after.waits - before.waits,
          lockStatements: recorded.filter((entry) => entry.sql.includes("pg_advisory_xact_lock")),
        };
      }

      const small = await measureAttach(smallBatch);
      const large = await measureAttach(largeBatch);

      // Single batched lock statement regardless of file count (2 vs 16 files)
      expect(small.lockStatements).toHaveLength(1);
      expect(large.lockStatements).toHaveLength(1);
      expect(large.statements).toBe(small.statements);
      expect(large.waits).toBe(small.waits);
      expect(large.statements).toBeLessThanOrEqual(10);
      expect(large.waits).toBeLessThanOrEqual(8);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  });

  it("denies reading project context assets after the owning project is deleted", async () => {
    const app = createApp();
    const adminApp = createApp(userId, true);
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "Private Ephemeral Project" });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.id as string;

    // Upload a file directly to the project (objectKey: <companyId>/assets/projects/<projectId>/...)
    const uploadRes = await request(app)
      .post(`/api/projects/${projectId}/context/files`)
      .field("relativePath", "secret/plan.md")
      .attach("file", Buffer.from("top secret project plan"), {
        filename: "plan.md",
        contentType: "text/markdown",
      });
    expect(uploadRes.status).toBe(201);
    const assetId = uploadRes.body.assetId as string;

    // Mark the project private (non-members cannot read it; owner is an access member)
    await db
      .update(projects)
      .set({ visibility: "private", privacyOwnerUserId: userId })
      .where(eq(projects.id, projectId));
    await db.insert(projectAccessMembers).values({
      companyId,
      projectId,
      subjectType: "user",
      subjectId: userId,
    });

    const [assetRow] = await db
      .select()
      .from(assets)
      .where(eq(assets.id, assetId));
    expect(assetRow).toBeTruthy();

    const otherMemberActor = {
      type: "board" as const,
      userId: otherUserId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };

    // Denied while the project is private
    expect(await canActorReadAssetContent(db, otherMemberActor, assetRow!)).toBe(false);
    expect(
      (await filterActorReadableAssetIds(db, otherMemberActor, companyId, [assetRow!])).size,
    ).toBe(0);

    // Delete the project -> asset MUST remain unreadable (fail-closed) in both single and batch paths
    const delRes = await request(adminApp).delete(`/api/projects/${projectId}`);
    expect(delRes.status).toBe(200);

    expect(await canActorReadAssetContent(db, otherMemberActor, assetRow!)).toBe(false);
    expect(
      (await filterActorReadableAssetIds(db, otherMemberActor, companyId, [assetRow!])).size,
    ).toBe(0);
  });

  it("returns lean artifact picker rows without hydrating document bodies or reading stored text files", async () => {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Artifact Picker Agent",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [task] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Lean Artifact Picker Task",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        issueNumber: 901,
        identifier: "CTX-901",
      })
      .returning();

    const [doc] = await db
      .insert(documents)
      .values({
        companyId,
        title: "Lean Picker Doc",
        format: "markdown",
        latestBody: "HUGE UNUSED DOCUMENT BODY ".repeat(100),
        createdByAgentId: agent.id,
      })
      .returning();
    await db.insert(issueDocuments).values({
      companyId,
      issueId: task.id,
      documentId: doc.id,
      key: "lean-picker-doc",
    });

    const stored = await storage.putFile({
      companyId,
      namespace: `assets/issues/${task.id}`,
      originalFilename: "lean-notes.txt",
      contentType: "text/plain",
      body: Buffer.from("should never be read by listPicker"),
    });
    const [asset] = await db
      .insert(assets)
      .values({
        companyId,
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: agent.id,
      })
      .returning();
    await db.insert(issueAttachments).values({
      companyId,
      issueId: task.id,
      assetId: asset.id,
    });

    let getObjectCalls = 0;
    const spyStorage: StorageService = {
      ...storage,
      async getObject(cid, key) {
        getObjectCalls += 1;
        return storage.getObject(cid, key);
      },
    };

    // Positive control: full artifact list reads stored text files and hydrates document previews
    const fullResult = await companyArtifactsService(db, spyStorage).list(companyId, {
      q: "Lean",
      limit: 10,
    });
    expect(getObjectCalls).toBeGreaterThan(0);
    expect(
      fullResult.artifacts.find((item) => item.title === "Lean Picker Doc")?.previewText,
    ).toContain("HUGE UNUSED DOCUMENT BODY");
    expect(
      fullResult.artifacts.find((item) => item.title === "lean-notes.txt")?.previewText,
    ).toContain("should never be read by listPicker");

    // Reset counter and verify lean listPicker skips storage reads and preview hydration
    getObjectCalls = 0;
    const pickerResult = await companyArtifactsService(db, spyStorage).listPicker(companyId, {
      q: "Lean",
      limit: 10,
    });

    expect(getObjectCalls).toBe(0);
    expect(pickerResult.items.map((item) => item.title)).toEqual(
      expect.arrayContaining(["Lean Picker Doc", "lean-notes.txt"]),
    );
    for (const item of pickerResult.items) {
      expect(Object.keys(item).sort()).toEqual([
        "href",
        "id",
        "issue",
        "mediaKind",
        "source",
        "title",
        "updatedAt",
      ]);
    }
  });

  it("does not apply private-project visibility when a concurrent project attach loses the move race", async () => {
    const app = createApp();
    const [openProject] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Concurrent Open Project",
        status: "in_progress",
        visibility: "open",
      })
      .returning();
    const privateProjectRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "Concurrent Private Project", visibility: "private" });
    expect(privateProjectRes.status).toBe(201);
    const privateProject = privateProjectRes.body as { id: string };

    const [parentTask] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Race Target Board Task",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        issueNumber: 902,
        identifier: "CTX-902",
      })
      .returning();
    const [childTask] = await db
      .insert(issues)
      .values({
        companyId,
        parentId: parentTask.id,
        title: "Race Target Child Task",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        issueNumber: 903,
        identifier: "CTX-903",
      })
      .returning();

    let signalLockHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalLockHeld = resolve;
    });
    let releaseWinner!: () => void;
    const winnerCanCommit = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });

    const winnerTx = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0))`,
      );
      signalLockHeld();
      await winnerCanCommit;
      await tx
        .update(issues)
        .set({ projectId: openProject.id, updatedAt: new Date() })
        .where(and(eq(issues.id, parentTask.id), eq(issues.companyId, companyId)));
    });

    await lockHeld;

    // Trigger supertest eagerly (.then) so the HTTP request starts and blocks on the advisory lock.
    const privateAttachPromise = request(app)
      .post(`/api/projects/${privateProject.id}/context/links`)
      .send({ chatIssueIds: [parentTask.id] })
      .then((res) => res);

    let waiterObserved = false;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [{ waiting }] = (await db.execute(
          sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
        )) as unknown as Array<{ waiting: number }>;
        if (Number(waiting) >= 1) {
          waiterObserved = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      releaseWinner();
    }
    const [, privateAttachRes] = await Promise.all([winnerTx, privateAttachPromise]);
    expect(waiterObserved).toBe(true);
    expect(privateAttachRes.status).toBe(200);

    const [afterParent] = await db
      .select({
        projectId: issues.projectId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
      })
      .from(issues)
      .where(eq(issues.id, parentTask.id));
    const [afterChild] = await db
      .select({
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
      })
      .from(issues)
      .where(eq(issues.id, childTask.id));

    expect(afterParent).toEqual({
      projectId: openProject.id,
      visibility: "open",
      privacyRootIssueId: null,
    });
    expect(afterChild).toEqual({
      visibility: "open",
      privacyRootIssueId: null,
    });
    const skippedMoveActivities = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityId, parentTask.id),
          eq(activityLog.action, "issue.updated"),
        ),
      );
    expect(skippedMoveActivities).toHaveLength(0);
  });

  let nextBatchIssueNumber = 10_000;

  it("batches multi-task project assignment in constant SQL statements while preserving goals, privacy cascade, grants, and activity", async () => {
    const [batchGoal] = await db
      .insert(goals)
      .values({
        companyId,
        title: "Batched Context Goal",
        status: "active",
        level: "team",
      })
      .returning();

    const makePrivateProject = async (name: string) => {
      const [proj] = await db
        .insert(projects)
        .values({
          companyId,
          name,
          status: "in_progress",
          goalId: batchGoal.id,
          visibility: "private",
          privacyOwnerUserId: userId,
        })
        .returning();
      return proj!;
    };

    const seedBoardTasks = async (count: number, startNumber: number) => {
      const inserted = await db
        .insert(issues)
        .values(
          Array.from({ length: count }, (_, index) => ({
            companyId,
            title: `Batched Task ${startNumber + index}`,
            status: "todo" as const,
            priority: "medium" as const,
            scope: "board" as const,
            visibility: "open" as const,
            assigneeUserId: otherUserId,
            issueNumber: startNumber + index,
            identifier: `CTX-${startNumber + index}`,
          })),
        )
        .returning();
      // Add one open child subtask per root task so descendant privacy cascade is also exercised at scale.
      const children = await db
        .insert(issues)
        .values(
          inserted.map((parent, index) => ({
            companyId,
            parentId: parent.id,
            title: `Batched Child ${startNumber + index}`,
            status: "todo" as const,
            priority: "medium" as const,
            scope: "board" as const,
            visibility: "open" as const,
            assigneeUserId: otherUserId,
            issueNumber: startNumber + count + index,
            identifier: `CTX-${startNumber + count + index}`,
          })),
        )
        .returning();
      return { roots: inserted, children };
    };

    const [smallProject, largeProject] = await Promise.all([
      makePrivateProject("Small Batched Task Project"),
      makePrivateProject("Large Batched Task Project"),
    ]);
    const smallStart = nextBatchIssueNumber;
    nextBatchIssueNumber += 2 * 2;
    const largeStart = nextBatchIssueNumber;
    nextBatchIssueNumber += 16 * 2;
    const smallBatch = await seedBoardTasks(2, smallStart);
    const largeBatch = await seedBoardTasks(16, largeStart);

    const actor = {
      type: "board" as const,
      userId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };

    const meteredDb = createDb(temp!.connectionString);
    const meter = meterDatabaseStatements(meteredDb, temp!.connectionString);
    try {
      const measureAttach = async (projectId: string, issueIds: string[]) => {
        const before = meter.read();
        await meteredDb.transaction(async (tx) => {
          await attachProjectContextInTransaction(tx as unknown as ReturnType<typeof createDb>, {
            companyId,
            projectId,
            actor,
            createdByUserId: userId,
            createdByAgentId: null,
            actorInfo: { actorType: "user", actorId: userId, agentId: null, runId: null },
            context: { chatIssueIds: issueIds },
          });
        });
        const after = meter.read();
        return {
          statements: after.statements - before.statements,
          waits: after.waits - before.waits,
        };
      };

      const small = await measureAttach(
        smallProject.id,
        smallBatch.roots.map((r) => r.id),
      );
      const large = await measureAttach(
        largeProject.id,
        largeBatch.roots.map((r) => r.id),
      );

      // Constant statement and wait count whether attaching 2 or 16 tasks (zero N+1 loops).
      expect(large.statements).toBe(small.statements);
      expect(large.waits).toBe(small.waits);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }

    // Verify every task in the 16-task batch inherited projectId, goalId, private visibility,
    // descendant privacy cascade, assignment access grants, and issue.updated activity logs.
    const movedRoots = await db
      .select({
        id: issues.id,
        projectId: issues.projectId,
        goalId: issues.goalId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
      })
      .from(issues)
      .where(eq(issues.projectId, largeProject.id));
    expect(movedRoots).toHaveLength(16);
    for (const root of movedRoots) {
      expect(root.goalId).toBe(batchGoal.id);
      expect(root.visibility).toBe("private");
      expect(root.privacyRootIssueId).toBe(root.id);
    }

    const childIds = largeBatch.children.map((c) => c.id);
    const cascadedChildren = await db
      .select({
        id: issues.id,
        parentId: issues.parentId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
      })
      .from(issues)
      .where(sql`${issues.id} = ANY(${sql.param(childIds)}::uuid[])`);
    expect(cascadedChildren).toHaveLength(16);
    for (const child of cascadedChildren) {
      expect(child.visibility).toBe("private");
      expect(child.privacyRootIssueId).toBe(child.parentId);
    }

    const allLargeIssueIds = [...largeBatch.roots.map((r) => r.id), ...childIds];
    const grants = await db
      .select({ issueId: issueAccessGrants.issueId, subjectId: issueAccessGrants.subjectId })
      .from(issueAccessGrants)
      .where(sql`${issueAccessGrants.issueId} = ANY(${sql.param(allLargeIssueIds)}::uuid[])`);
    expect(grants).toHaveLength(32);

    const movedActivities = await db
      .select({ entityId: activityLog.entityId })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "issue.updated"),
          sql`${activityLog.entityId} = ANY(${sql.param(largeBatch.roots.map((r) => r.id))}::text[])`,
        ),
      );
    expect(movedActivities).toHaveLength(16);
  });

  it("preserves workspace binding when batched project attach includes tasks with pending workspace recovery holds", async () => {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Recovery Hold Agent",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [project] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Workspace Recovery Hold Project",
        status: "in_progress",
        visibility: "open",
      })
      .returning();

    const [defaultWorkspace] = await db
      .insert(projectWorkspaces)
      .values({
        companyId,
        projectId: project.id,
        name: "Primary Repo",
        repoUrl: "https://github.com/paperclipai/paperclip",
        isPrimary: true,
      })
      .returning();

    const [normalTask, failedFinalizeTask, unfinalizedResultTask] = await db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Normal Ready Task",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "open",
          issueNumber: 1301,
          identifier: "CTX-1301",
        },
        {
          companyId,
          title: "Pending Finalize Op Task",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "open",
          issueNumber: 1302,
          identifier: "CTX-1302",
        },
        {
          companyId,
          title: "Unfinalized Accepted Result Task",
          status: "todo",
          priority: "medium",
          scope: "board",
          visibility: "open",
          issueNumber: 1303,
          identifier: "CTX-1303",
        },
      ])
      .returning();

    const [contract] = await db
      .insert(completionContracts)
      .values({
        companyId,
        issueId: unfinalizedResultTask.id,
        revision: 1,
        schemaVersion: "v1",
        policyVersion: "v1",
        risk: "low",
        completionAuthority: "agent",
        incompleteCriteriaPolicy: "continue",
        contractJson: {},
        canonicalSha256: "a".repeat(64),
        createdByActorType: "system",
        createdByActorId: "test",
      })
      .returning();

    const [failedFinalizeRun, unfinalizedResultRun] = await db
      .insert(heartbeatRuns)
      .values([
        {
          companyId,
          agentId: agent.id,
          invocationSource: "on_demand",
          status: "succeeded",
          runtimeMode: "native",
          issueId: failedFinalizeTask.id,
          nativeIssueId: failedFinalizeTask.id,
          finishedAt: new Date(),
        },
        {
          companyId,
          agentId: agent.id,
          invocationSource: "on_demand",
          status: "failed",
          runtimeMode: "native",
          issueId: unfinalizedResultTask.id,
          nativeIssueId: unfinalizedResultTask.id,
          completionContractId: contract.id,
          finishedAt: new Date(),
        },
      ])
      .returning();

    const [acceptedResult] = await db
      .insert(nativeRunResults)
      .values({
        companyId,
        issueId: unfinalizedResultTask.id,
        runId: unfinalizedResultRun.id,
        completionContractId: contract.id,
        serverFingerprint: "fp-test-unfinalized",
        schemaStatus: "valid",
        resultJson: { reportedWorkDisposition: "done" },
        canonicalSha256: "b".repeat(64),
      })
      .returning();

    await db.insert(nativeRunFinalizations).values([
      {
        companyId,
        issueId: failedFinalizeTask.id,
        runId: failedFinalizeRun.id,
        phase: "committed",
      },
      {
        companyId,
        issueId: unfinalizedResultTask.id,
        runId: unfinalizedResultRun.id,
        phase: "terminal_failure",
        resultId: acceptedResult.id,
      },
    ]);

    await db.insert(workspaceOperations).values({
      companyId,
      heartbeatRunId: failedFinalizeRun.id,
      phase: "workspace_finalize",
      command: "workspace_finalize",
      status: "failed",
    });

    const app = createApp();
    const attachRes = await request(app)
      .post(`/api/projects/${project.id}/context/links`)
      .send({
        chatIssueIds: [normalTask.id, failedFinalizeTask.id, unfinalizedResultTask.id],
      });
    expect(attachRes.status).toBe(200);

    const afterRows = await db
      .select({
        id: issues.id,
        projectId: issues.projectId,
        projectWorkspaceId: issues.projectWorkspaceId,
        workspaceBindingRevision: issues.workspaceBindingRevision,
      })
      .from(issues)
      .where(
        sql`${issues.id} = ANY(${sql.param([normalTask.id, failedFinalizeTask.id, unfinalizedResultTask.id])}::uuid[])`,
      );
    const byId = new Map(afterRows.map((row) => [row.id, row]));

    // Normal task receives the project's default workspace binding.
    expect(byId.get(normalTask.id)).toEqual({
      id: normalTask.id,
      projectId: project.id,
      projectWorkspaceId: defaultWorkspace.id,
      workspaceBindingRevision: 1,
    });
    // Both recovery-held tasks move to the project but preserve their workspace binding untouched.
    expect(byId.get(failedFinalizeTask.id)).toEqual({
      id: failedFinalizeTask.id,
      projectId: project.id,
      projectWorkspaceId: null,
      workspaceBindingRevision: 0,
    });
    expect(byId.get(unfinalizedResultTask.id)).toEqual({
      id: unfinalizedResultTask.id,
      projectId: project.id,
      projectWorkspaceId: null,
      workspaceBindingRevision: 0,
    });
  });

  it("handles two concurrent project context attachments to the same projectless task without deadlocking", async () => {
    const app = createApp();

    const [openProjectRes, privateProjectRes] = await Promise.all([
      request(app)
        .post(`/api/companies/${companyId}/projects`)
        .send({ name: "Dual Race Open Project", visibility: "open" }),
      request(app)
        .post(`/api/companies/${companyId}/projects`)
        .send({ name: "Dual Race Private Project", visibility: "private" }),
    ]);
    expect(openProjectRes.status).toBe(201);
    expect(privateProjectRes.status).toBe(201);
    const openProject = openProjectRes.body as { id: string };
    const privateProject = privateProjectRes.body as { id: string };

    const [task] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Concurrent Dual Attach Task",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        issueNumber: 1350,
        identifier: "CTX-1350",
      })
      .returning();

    let signalHold!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalHold = resolve;
    });
    let releaseHold!: () => void;
    const holdCanRelease = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });

    const holderTx = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0))`,
      );
      signalHold();
      await holdCanRelease;
    });

    await lockHeld;

    const reqA = request(app)
      .post(`/api/projects/${openProject.id}/context/links`)
      .send({ chatIssueIds: [task.id] })
      .then((res) => res);
    const reqB = request(app)
      .post(`/api/projects/${privateProject.id}/context/links`)
      .send({ chatIssueIds: [task.id] })
      .then((res) => res);

    let bothQueued = false;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [{ waiting }] = (await db.execute(
          sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
        )) as unknown as Array<{ waiting: number }>;
        if (Number(waiting) >= 2) {
          bothQueued = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      releaseHold();
    }

    const [, resA, resB] = await Promise.all([holderTx, reqA, reqB]);
    expect(bothQueued).toBe(true);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const [afterTask] = await db
      .select({
        projectId: issues.projectId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
      })
      .from(issues)
      .where(eq(issues.id, task.id));
    expect([openProject.id, privateProject.id]).toContain(afterTask?.projectId);
    if (afterTask?.projectId === openProject.id) {
      expect(afterTask.visibility).toBe("open");
      expect(afterTask.privacyRootIssueId).toBeNull();
    } else {
      expect(afterTask?.visibility).toBe("private");
      expect(afterTask?.privacyRootIssueId).toBe(task.id);
    }

    const linkedRows = await db
      .select({ projectId: projectContextItems.projectId })
      .from(projectContextItems)
      .where(and(eq(projectContextItems.companyId, companyId), eq(projectContextItems.issueId, task.id)));
    expect(linkedRows.map((row) => row.projectId).sort()).toEqual(
      [openProject.id, privateProject.id].sort(),
    );
  });

  it("rejects moving a projectless board task when an agent_jwt run is already finished", async () => {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Finished Run Agent",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [finishedRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        invocationSource: "on_demand",
        status: "succeeded",
        runtimeMode: "native",
        finishedAt: new Date(),
      })
      .returning();

    const [project] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Finished Run Target Project",
        status: "in_progress",
        visibility: "open",
      })
      .returning();

    const [task] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Finished Run Guarded Task",
        status: "todo",
        priority: "medium",
        scope: "board",
        visibility: "open",
        assigneeAgentId: agent.id,
        issueNumber: 1360,
        identifier: "CTX-1360",
      })
      .returning();

    await expect(
      db.transaction(async (tx) => {
        await attachProjectContextInTransaction(tx as unknown as ReturnType<typeof createDb>, {
          companyId,
          projectId: project.id,
          actor: {
            type: "agent",
            agentId: agent.id,
            companyId,
            runId: finishedRun.id,
            source: "agent_jwt",
          },
          createdByUserId: null,
          createdByAgentId: agent.id,
          actorInfo: {
            actorType: "agent",
            actorId: agent.id,
            agentId: agent.id,
            runId: finishedRun.id,
            actorSource: "agent_jwt",
          },
          context: { chatIssueIds: [task.id] },
        });
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: "This run is no longer active",
    });

    const [afterTask] = await db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(eq(issues.id, task.id));
    expect(afterTask?.projectId).toBeNull();

    const linkedRows = await db
      .select({ id: projectContextItems.id })
      .from(projectContextItems)
      .where(
        and(
          eq(projectContextItems.companyId, companyId),
          eq(projectContextItems.projectId, project.id),
          eq(projectContextItems.issueId, task.id),
        ),
      );
    expect(linkedRows).toHaveLength(0);
  });

  it("uses the partial activity_log idempotency index and avoids redundant hydration on project creation", async () => {
    // Seed enough activity_log rows for this company so Postgres picks an index
    // scan when a matching index exists instead of scanning the whole table.
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details)
      select
        ${companyId}::uuid,
        'user',
        ${userId},
        'issue.updated',
        'issue',
        gen_random_uuid()::text,
        jsonb_build_object('noise', g)
      from generate_series(1, 2500) as g
    `);
    await db.execute(sql`analyze activity_log`);

    const meteredDb = createDb(temp.connectionString);
    const meter = meterDatabaseStatements(meteredDb, temp.connectionString);
    const meteredApp = express();
    meteredApp.use(express.json());
    meteredApp.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId, otherCompanyId],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    meteredApp.use("/api", projectRoutes(meteredDb, storage));
    meteredApp.use(errorHandler);

    const idempotencyKey = `fast-create-${Date.now()}`;

    let statementsUsed = 0;
    let waitsUsed = 0;
    let createdProjectId = "";
    try {
      const before = meter.read();
      const createdRes = await request(meteredApp)
        .post(`/api/companies/${companyId}/projects`)
        .send({
          idempotencyKey,
          name: "Founders Fast",
          status: "planned",
          repositoryIds: [],
        })
        .expect(201);
      const after = meter.read();
      statementsUsed = after.statements - before.statements;
      waitsUsed = after.waits - before.waits;
      createdProjectId = createdRes.body.id;

      expect(createdRes.body).toMatchObject({
        name: "Founders Fast",
        urlKey: "founders-fast",
        goalIds: [],
        goals: [],
        workspaces: [],
        primaryWorkspace: null,
        managedByPlugin: null,
      });
      expect(createdRes.body.workspaceProvider).toBeDefined();
      expect(createdRes.body.codebase).toBeDefined();
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 5 });
    }

    // Replaying the exact same idempotency key returns 200 with the same project,
    // and the actual receipt-lookup query uses the partial index under a generic prepared plan.
    const { queries: replayQueries } = await captureTransactionQueries(db, async (wrappedDb) => {
      const replayApp = express();
      replayApp.use(express.json());
      replayApp.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId,
          companyIds: [companyId, otherCompanyId],
          source: "session",
          isInstanceAdmin: false,
        };
        next();
      });
      replayApp.use("/api", projectRoutes(wrappedDb, storage));
      replayApp.use(errorHandler);

      const replayRes = await request(replayApp)
        .post(`/api/companies/${companyId}/projects`)
        .send({
          idempotencyKey,
          name: "Founders Fast",
          status: "planned",
          repositoryIds: [],
        })
        .expect(200);
      expect(replayRes.body.id).toBe(createdProjectId);
    });

    const receiptQuery = replayQueries.find(
      (q) => /from\s+"activity_log"/i.test(q.query) && q.query.includes("idempotencyKey"),
    );
    expect(receiptQuery).toBeDefined();

    const planNodes = await explainGenericPlan(db, receiptQuery!);
    const seqScans = planNodes.filter(
      (node) => node.type === "Seq Scan" && node.relation === "activity_log",
    );
    const idempotencyIndexScans = planNodes.filter(
      (node) =>
        (node.type === "Index Scan" || node.type === "Bitmap Index Scan") &&
        node.index === "activity_log_company_action_idempotency_key_idx",
    );
    expect(seqScans).toHaveLength(0);
    expect(idempotencyIndexScans.length).toBeGreaterThan(0);

    // Creating a project with repositoryIds: [] should not repeat hydration or
    // re-query workspace providers multiple times, and should overlap independent reads.
    expect(statementsUsed).toBeLessThanOrEqual(22);
    expect(waitsUsed).toBeLessThanOrEqual(20);
  });
});
