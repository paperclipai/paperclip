import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import {
  assets,
  authUsers,
  issueAttachments,
  issueComments,
  issues,
  projects,
  recordAttachments,
  recordDatabases,
  records,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("comment referenced attachment batched authorization", () => {
  const ctx = useEmbeddedPostgres("comment-ref-attachments-");

  function appFor(userId: string) {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(ctx.db, {
      deploymentMode: "authenticated",
      resolveSession: async () => ({
        session: { id: `session-${userId}`, userId },
        user: { id: userId, name: "Reader", email: `${userId}@example.test` },
      }),
    }));
    app.use(authorizationReadScope);
    app.use("/api", issueRoutes(ctx.db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function seedIssueWithImageAttachment(params: {
    companyId: string;
    projectId: string | null;
    createdByUserId: string;
    title: string;
    filename: string;
    visibility?: "open" | "private";
  }) {
    const [issue] = await ctx.db.insert(issues).values({
      companyId: params.companyId,
      projectId: params.projectId,
      title: params.title,
      status: "done",
      visibility: params.visibility ?? "open",
      createdByUserId: params.createdByUserId,
    }).returning();
    const [asset] = await ctx.db.insert(assets).values({
      companyId: params.companyId,
      provider: "local_disk",
      objectKey: `test/${randomUUID()}/${params.filename}`,
      contentType: "image/png",
      byteSize: 2048,
      sha256: "a".repeat(64),
      originalFilename: params.filename,
      createdByUserId: params.createdByUserId,
    }).returning();
    const [attachment] = await ctx.db.insert(issueAttachments).values({
      companyId: params.companyId,
      issueId: issue!.id,
      assetId: asset!.id,
    }).returning();
    return { issue: issue!, asset: asset!, attachment: attachment! };
  }

  it("batches cross-task attachment authorization in constant DB statements and omits private task attachments", async () => {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    const meter = meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/comment-ref-attachments`);
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "RefAttach");
      const otherUserId = `other-${randomUUID()}`;
      const now = new Date();
      await ctx.db.insert(authUsers).values([
        {
          id: company.userId,
          name: "Reader",
          email: `${company.userId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: otherUserId,
          name: "Other",
          email: `${otherUserId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const [project] = await ctx.db.insert(projects).values({
        companyId: company.companyId,
        name: "RefAttach project",
      }).returning();

      const externalReadable = [];
      for (let i = 0; i < 6; i += 1) {
        externalReadable.push(
          await seedIssueWithImageAttachment({
            companyId: company.companyId,
            projectId: project!.id,
            createdByUserId: company.userId,
            title: `External task ${i + 1}`,
            filename: `screen-${i + 1}.png`,
          }),
        );
      }
      const externalPrivate = await seedIssueWithImageAttachment({
        companyId: company.companyId,
        projectId: null,
        createdByUserId: otherUserId,
        title: "Private external task",
        filename: "secret.png",
        visibility: "private",
      });

      const [chatIssueOne, chatIssueMany] = await ctx.db.insert(issues).values([
        {
          companyId: company.companyId,
          projectId: project!.id,
          title: "Chat issue (1 external task)",
          status: "in_progress",
          createdByUserId: company.userId,
        },
        {
          companyId: company.companyId,
          projectId: project!.id,
          title: "Chat issue (7 external tasks)",
          status: "in_progress",
          createdByUserId: company.userId,
        },
      ]).returning();

      await ctx.db.insert(issueComments).values([
        {
          companyId: company.companyId,
          issueId: chatIssueOne!.id,
          authorUserId: company.userId,
          body: `[single screenshot](/api/attachments/${externalReadable[0]!.attachment.id}/content)`,
        },
        {
          companyId: company.companyId,
          issueId: chatIssueMany!.id,
          authorUserId: company.userId,
          body: [
            ...externalReadable.map(
              (entry, idx) => `[screenshot ${idx + 1}](/api/attachments/${entry.attachment.id}/content)`,
            ),
            `[private screenshot](/api/attachments/${externalPrivate.attachment.id}/content)`,
          ].join("\n"),
        },
      ]);

      const app = appFor(company.userId);
      // Warm membership cache so we measure only the comment + referenced-attachment read path.
      await request(app).get(`/api/issues/${chatIssueOne!.id}/comments`).expect(200);

      const beforeOne = meter.read();
      const resOne = await request(app).get(`/api/issues/${chatIssueOne!.id}/comments`).expect(200);
      const afterOne = meter.read();
      const oneStatements = afterOne.statements - beforeOne.statements;

      const beforeMany = meter.read();
      const resMany = await request(app).get(`/api/issues/${chatIssueMany!.id}/comments`).expect(200);
      const afterMany = meter.read();
      const manyStatements = afterMany.statements - beforeMany.statements;

      expect(resOne.body).toHaveLength(1);
      expect(resOne.body[0]?.referencedAttachments).toHaveLength(1);
      expect(resOne.body[0]?.referencedAttachments[0]).toMatchObject({
        id: externalReadable[0]!.attachment.id,
        contentType: "image/png",
        originalFilename: "screen-1.png",
        contentPath: `/api/attachments/${externalReadable[0]!.attachment.id}/content`,
      });

      expect(resMany.body).toHaveLength(1);
      const resolvedIds = (resMany.body[0]?.referencedAttachments ?? []).map((entry: { id: string }) => entry.id);
      expect(resolvedIds).toEqual(externalReadable.map((entry) => entry.attachment.id));
      expect(resolvedIds).not.toContain(externalPrivate.attachment.id);

      // Prove the statement meter is active and that linking attachments from 7 distinct
      // external tasks does not add per-task authorization queries.
      expect(oneStatements).toBeGreaterThan(0);
      expect(manyStatements).toBeGreaterThan(0);
      expect(manyStatements).toBeLessThanOrEqual(oneStatements);
    } finally {
      meter.uninstall();
    }
  }, 60_000);

  it("resolves readable record /api/assets/<id>/content videos and images while omitting restricted database assets", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "RefRecordMedia");
    const otherUserId = `other-${randomUUID()}`;
    const now = new Date();
    await ctx.db.insert(authUsers).values([
      {
        id: company.userId,
        name: "Reader",
        email: `${company.userId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherUserId,
        name: "Other",
        email: `${otherUserId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const [project] = await ctx.db.insert(projects).values({
      companyId: company.companyId,
      name: "Marketing",
    }).returning();

    const [openDb, restrictedDb] = await ctx.db.insert(recordDatabases).values([
      {
        companyId: company.companyId,
        name: "Campaign Clips",
        path: "marketing/campaign-clips",
        accessMode: "company_open",
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        name: "Restricted Clips",
        path: "marketing/restricted-clips",
        accessMode: "restricted",
        createdByUserId: otherUserId,
      },
    ]).returning();

    const [openRecord, restrictedRecord] = await ctx.db.insert(records).values([
      {
        companyId: company.companyId,
        databaseId: openDb!.id,
        title: "Databases Shared Workspace Square Social Clip (1:1)",
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        databaseId: restrictedDb!.id,
        title: "Private Clip",
        createdByUserId: otherUserId,
      },
    ]).returning();

    const [videoAsset, pngAsset, restrictedAsset] = await ctx.db.insert(assets).values([
      {
        companyId: company.companyId,
        provider: "local_disk",
        objectKey: `${company.companyId}/records/${openRecord!.id}/variation-1.mp4`,
        contentType: "video/mp4",
        byteSize: 4_200_000,
        sha256: "1".repeat(64),
        originalFilename: "variation-1.mp4",
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        provider: "local_disk",
        objectKey: `${company.companyId}/records/${openRecord!.id}/keyframe-sheet.png`,
        contentType: "image/png",
        byteSize: 320_000,
        sha256: "2".repeat(64),
        originalFilename: "keyframe-sheet.png",
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        provider: "local_disk",
        objectKey: `${company.companyId}/records/${restrictedRecord!.id}/secret.mp4`,
        contentType: "video/mp4",
        byteSize: 1_000_000,
        sha256: "3".repeat(64),
        originalFilename: "secret.mp4",
        createdByUserId: otherUserId,
      },
    ]).returning();

    await ctx.db.insert(recordAttachments).values([
      {
        companyId: company.companyId,
        databaseId: openDb!.id,
        recordId: openRecord!.id,
        assetId: videoAsset!.id,
        position: 0,
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        databaseId: openDb!.id,
        recordId: openRecord!.id,
        assetId: pngAsset!.id,
        position: 1,
        createdByUserId: company.userId,
      },
      {
        companyId: company.companyId,
        databaseId: restrictedDb!.id,
        recordId: restrictedRecord!.id,
        assetId: restrictedAsset!.id,
        position: 0,
        createdByUserId: otherUserId,
      },
    ]);

    const [chatIssue] = await ctx.db.insert(issues).values({
      companyId: company.companyId,
      projectId: project!.id,
      title: "Marketing chat",
      status: "in_progress",
      createdByUserId: company.userId,
    }).returning();

    const [comment] = await ctx.db.insert(issueComments).values({
      companyId: company.companyId,
      issueId: chatIssue!.id,
      authorUserId: company.userId,
      body: [
        `- [Variation 1 — Mental-Model First (MP4)](/api/assets/${videoAsset!.id}/content)`,
        `- [Keyframe comparison sheet (PNG)](/api/assets/${pngAsset!.id}/content)`,
        `- [Private clip](/api/assets/${restrictedAsset!.id}/content)`,
      ].join("\n"),
    }).returning();

    const app = appFor(company.userId);
    const listRes = await request(app).get(`/api/issues/${chatIssue!.id}/comments`).expect(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0]?.referencedAttachments).toEqual([
      {
        id: videoAsset!.id,
        contentType: "video/mp4",
        byteSize: 4_200_000,
        originalFilename: "variation-1.mp4",
        contentPath: `/api/assets/${videoAsset!.id}/content`,
        openPath: `/api/assets/${videoAsset!.id}/content`,
        downloadPath: `/api/assets/${videoAsset!.id}/content?download=1`,
      },
      {
        id: pngAsset!.id,
        contentType: "image/png",
        byteSize: 320_000,
        originalFilename: "keyframe-sheet.png",
        contentPath: `/api/assets/${pngAsset!.id}/content`,
        openPath: `/api/assets/${pngAsset!.id}/content`,
        downloadPath: `/api/assets/${pngAsset!.id}/content?download=1`,
      },
    ]);

    const singleRes = await request(app)
      .get(`/api/issues/${chatIssue!.id}/comments/${comment!.id}`)
      .expect(200);
    expect(singleRes.body?.referencedAttachments).toEqual(listRes.body[0]?.referencedAttachments);
  }, 60_000);

  it("batches cross-task /api/assets/<id>/content authorization in constant DB statements and omits private task assets", async () => {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    const meter = meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/comment-ref-attachments`);
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "RefAssetBatch");
      const otherUserId = `other-${randomUUID()}`;
      const now = new Date();
      await ctx.db.insert(authUsers).values([
        {
          id: company.userId,
          name: "Reader",
          email: `${company.userId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: otherUserId,
          name: "Other",
          email: `${otherUserId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const [project] = await ctx.db.insert(projects).values({
        companyId: company.companyId,
        name: "RefAssetBatch project",
      }).returning();

      const externalReadable = [];
      for (let i = 0; i < 6; i += 1) {
        externalReadable.push(
          await seedIssueWithImageAttachment({
            companyId: company.companyId,
            projectId: project!.id,
            createdByUserId: company.userId,
            title: `Asset task ${i + 1}`,
            filename: `asset-${i + 1}.png`,
          }),
        );
      }
      const externalPrivate = await seedIssueWithImageAttachment({
        companyId: company.companyId,
        projectId: null,
        createdByUserId: otherUserId,
        title: "Private asset task",
        filename: "secret-asset.png",
        visibility: "private",
      });

      const [chatIssueOne, chatIssueMany] = await ctx.db.insert(issues).values([
        {
          companyId: company.companyId,
          projectId: project!.id,
          title: "Chat issue (1 external asset)",
          status: "in_progress",
          createdByUserId: company.userId,
        },
        {
          companyId: company.companyId,
          projectId: project!.id,
          title: "Chat issue (7 external assets)",
          status: "in_progress",
          createdByUserId: company.userId,
        },
      ]).returning();

      await ctx.db.insert(issueComments).values([
        {
          companyId: company.companyId,
          issueId: chatIssueOne!.id,
          authorUserId: company.userId,
          body: `[single asset](/api/assets/${externalReadable[0]!.asset.id}/content)`,
        },
        {
          companyId: company.companyId,
          issueId: chatIssueMany!.id,
          authorUserId: company.userId,
          body: [
            ...externalReadable.map(
              (entry, idx) => `[asset ${idx + 1}](/api/assets/${entry.asset.id}/content)`,
            ),
            `[private asset](/api/assets/${externalPrivate.asset.id}/content)`,
          ].join("\n"),
        },
      ]);

      const app = appFor(company.userId);
      // Warm membership cache so we measure only the comment + referenced-asset read path.
      await request(app).get(`/api/issues/${chatIssueOne!.id}/comments`).expect(200);

      const beforeOne = meter.read();
      const resOne = await request(app).get(`/api/issues/${chatIssueOne!.id}/comments`).expect(200);
      const afterOne = meter.read();
      const oneStatements = afterOne.statements - beforeOne.statements;

      const beforeMany = meter.read();
      const resMany = await request(app).get(`/api/issues/${chatIssueMany!.id}/comments`).expect(200);
      const afterMany = meter.read();
      const manyStatements = afterMany.statements - beforeMany.statements;

      expect(resOne.body).toHaveLength(1);
      expect(resOne.body[0]?.referencedAttachments).toHaveLength(1);
      expect(resOne.body[0]?.referencedAttachments[0]).toMatchObject({
        id: externalReadable[0]!.asset.id,
        contentType: "image/png",
        originalFilename: "asset-1.png",
        contentPath: `/api/assets/${externalReadable[0]!.asset.id}/content`,
      });

      expect(resMany.body).toHaveLength(1);
      const resolvedIds = (resMany.body[0]?.referencedAttachments ?? []).map((entry: { id: string }) => entry.id);
      expect(resolvedIds).toEqual(externalReadable.map((entry) => entry.asset.id));
      expect(resolvedIds).not.toContain(externalPrivate.asset.id);

      // Linking /api/assets/<id>/content URLs from 7 distinct tasks must not add per-task queries.
      expect(oneStatements).toBeGreaterThan(0);
      expect(manyStatements).toBeGreaterThan(0);
      expect(manyStatements).toBeLessThanOrEqual(oneStatements);
    } finally {
      meter.uninstall();
    }
  }, 60_000);
});
