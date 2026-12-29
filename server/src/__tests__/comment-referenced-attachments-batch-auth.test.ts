import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import { assets, authUsers, issueAttachments, issueComments, issues, projects } from "@paperclipai/db";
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
    return { issue: issue!, attachment: attachment! };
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
});
