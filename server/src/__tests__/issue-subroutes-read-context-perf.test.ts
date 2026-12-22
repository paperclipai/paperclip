import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@paperclipai/db/schema/index";
import { expect, it, vi } from "vitest";
import {
  agents,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { documentService } from "../services/documents.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

const spyHooks = vi.hoisted(() => ({
  getReadAccessContextById: vi.fn(),
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    issueService: (db: Db) => {
      const real = actual.issueService(db);
      return {
        ...real,
        getReadAccessContextById: async (raw: string) => {
          spyHooks.getReadAccessContextById(raw);
          return real.getReadAccessContextById(raw);
        },
        getById: async (id: string) => {
          spyHooks.getById(id);
          return real.getById(id);
        },
        getByIdentifier: async (identifier: string) => {
          spyHooks.getByIdentifier(identifier);
          return real.getByIdentifier(identifier);
        },
      };
    },
  };
});

import { issueRoutes } from "../routes/issues.js";

describeEmbeddedPostgres("GET /api/issues/:id subroutes narrow read-access lookup", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-subroutes-readctx-");

  function createObservedDb() {
    const queries: string[] = [];
    const observed = drizzle(ctx.db.$client, {
      schema,
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    }) as Db;
    return { observed, queries };
  }

  function createApp(db: Db, actor: BoardActor | Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor as Express.Request["actor"];
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  it("uses getReadAccessContextById with 0 svc.getById and 0 svc.getByIdentifier calls for UUID and identifier paths", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "SubroutePerf");
    const [task] = await ctx.db
      .insert(issues)
      .values({
        companyId: company.companyId,
        title: "Large task with subroutes",
        description: "x".repeat(32_768),
        issueNumber: 123,
        identifier: "ABC-123",
      })
      .returning();

    const upsertedDoc = await documentService(ctx.db).upsertIssueDocument({
      issueId: task.id,
      key: "plan",
      format: "markdown",
      body: "Plan body",
    });
    const revisions = await documentService(ctx.db).listIssueDocumentRevisions(task.id, "plan");
    const revisionId = revisions[0]!.id;
    expect(upsertedDoc.document.key).toBe("plan");

    const [comment] = await ctx.db
      .insert(issueComments)
      .values({
        companyId: company.companyId,
        issueId: task.id,
        authorUserId: company.actor.userId,
        body: "First comment",
      })
      .returning();

    const { observed, queries } = createObservedDb();
    const app = createApp(observed, { ...company.actor, source: "session" as const });

    const subpaths = [
      "/documents",
      "/documents/plan",
      "/documents/plan/annotations",
      "/documents/plan/revisions",
      `/documents/plan/revisions/${revisionId}`,
      "/approvals",
      "/watchdog",
      "/external-objects",
      "/external-object-summary",
      "/accepted-plan-decompositions",
      `/comments/${comment.id}`,
    ];

    for (const ref of [task.id, task.identifier!]) {
      for (const subpath of subpaths) {
        queries.length = 0;
        spyHooks.getReadAccessContextById.mockClear();
        spyHooks.getById.mockClear();
        spyHooks.getByIdentifier.mockClear();

        const res = await request(app).get(`/api/issues/${ref}${subpath}`);

        expect(res.status, `${ref}${subpath}: ${JSON.stringify(res.body)}`).toBe(200);
        expect(spyHooks.getReadAccessContextById, `${ref}${subpath}`).toHaveBeenCalledTimes(1);
        expect(spyHooks.getById, `${ref}${subpath}`).not.toHaveBeenCalled();
        expect(spyHooks.getByIdentifier, `${ref}${subpath}`).not.toHaveBeenCalled();

        const issueSelects = queries.filter((q) => /select\b/i.test(q) && /\bfrom\s+"issues"/i.test(q));
        expect(issueSelects.length, `${ref}${subpath}`).toBeGreaterThanOrEqual(1);
        for (const sqlText of issueSelects) {
          expect(sqlText).not.toContain('"description"');
          expect(sqlText).not.toContain("issue_labels");
          expect(sqlText).not.toContain("chat_message_links");
          expect(sqlText).not.toContain("issue_thread_interactions");
        }
      }
    }
  });

  it("keeps 404 missing, cross-company, private ACL, and 403 low-trust denials fail-closed", async () => {
    const companyA = await seedCompanyWithBoardAccess(ctx.db, "SubrouteAclA");
    const companyB = await seedCompanyWithBoardAccess(ctx.db, "SubrouteAclB");
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId: companyA.companyId, name: "Review Agent", adapterType: "process" })
      .returning();

    const [foreignTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyB.companyId,
        title: "Foreign tenant task",
        issueNumber: 1,
        identifier: "FOR-1",
      })
      .returning();
    const [otherPersonalTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Other user dashboard",
        originKind: "responsibility_dashboard",
        originId: "other-user-id",
      })
      .returning();
    const [privateVisibilityTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Private task owned by another user",
        visibility: "private",
        createdByUserId: "other-user-id",
        responsibleUserId: "other-user-id",
      })
      .returning();
    const [lowTrustTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Low-trust issue",
        assigneeAgentId: agent.id,
        issueNumber: 2,
        identifier: "ABC-2",
      })
      .returning();
    await ctx.db
      .update(issues)
      .set({
        executionPolicy: {
          authorizationPolicy: {
            trustPreset: "low_trust_review",
            trustBoundary: {
              mode: "low_trust_review",
              companyId: companyA.companyId,
              rootIssueId: lowTrustTask.id,
            },
          },
        },
      })
      .where(eq(issues.id, lowTrustTask.id));

    spyHooks.getById.mockClear();
    spyHooks.getByIdentifier.mockClear();

    const boardApp = createApp(ctx.db, { ...companyA.actor, source: "session" as const });

    const guardedSubpaths = [
      "/documents",
      "/documents/plan",
      "/documents/plan/annotations",
      "/documents/plan/revisions",
      `/documents/plan/revisions/${randomUUID()}`,
      "/approvals",
      "/watchdog",
      "/external-objects",
      "/external-object-summary",
      "/accepted-plan-decompositions",
      `/comments/${randomUUID()}`,
    ];

    const missingUuid = randomUUID();
    for (const subpath of guardedSubpaths) {
      const missingUuidRes = await request(boardApp).get(`/api/issues/${missingUuid}${subpath}`);
      expect(missingUuidRes.status, `missing uuid ${subpath}`).toBe(404);
      expect(missingUuidRes.body).toEqual({ error: "Issue not found" });

      const missingIdentRes = await request(boardApp).get(`/api/issues/ABC-999999${subpath}`);
      expect(missingIdentRes.status, `missing ident ${subpath}`).toBe(404);

      const crossTenantRes = await request(boardApp).get(`/api/issues/${foreignTask.id}${subpath}`);
      expect(crossTenantRes.status, `cross-tenant ${subpath}`).toBe(404);

      const privateAclRes = await request(boardApp).get(`/api/issues/${otherPersonalTask.id}${subpath}`);
      expect(privateAclRes.status, `private acl ${subpath}`).toBe(404);

      const privateVisibilityRes = await request(boardApp).get(`/api/issues/${privateVisibilityTask.id}${subpath}`);
      expect(privateVisibilityRes.status, `private visibility ${subpath}`).toBe(404);
    }

    const lowTrustAgentApp = createApp(ctx.db, {
      type: "agent",
      agentId: agent.id,
      companyId: companyA.companyId,
      source: "agent_key",
    });

    for (const ref of [lowTrustTask.id, lowTrustTask.identifier!]) {
      const lowTrustApprovalsRes = await request(lowTrustAgentApp).get(`/api/issues/${ref}/approvals`);
      expect(lowTrustApprovalsRes.status, `low-trust ${ref}`).toBe(403);
      expect(lowTrustApprovalsRes.body).toEqual({
        error: "Low-trust actors cannot use this control-plane surface",
      });
    }

    expect(spyHooks.getById).not.toHaveBeenCalled();
    expect(spyHooks.getByIdentifier).not.toHaveBeenCalled();
  });
});
