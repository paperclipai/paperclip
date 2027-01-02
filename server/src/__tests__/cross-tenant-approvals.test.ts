import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { agents, approvals, companies, companyMemberships, createDb, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { approvalRoutes } from "../routes/approvals.js";
import { errorHandler } from "../middleware/error-handler.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cross-tenant approval payload and requester isolation", () => {
  let db!: Db;
  let cleanupDb!: () => Promise<void>;
  let companyAId!: string;
  let companyBId!: string;
  let pendingAgentBId!: string;
  let activeAgentBId!: string;

  beforeAll(async () => {
    const pg = await startEmbeddedPostgresTestDatabase("paperclip-approvals-tenant-");
    db = createDb(pg.connectionString);
    cleanupDb = pg.cleanup;

    const [companyA] = await db.insert(companies).values({ name: "Tenant A", issuePrefix: "TA", status: "active" }).returning();
    const [companyB] = await db.insert(companies).values({ name: "Tenant B", issuePrefix: "TB", status: "active" }).returning();
    companyAId = companyA!.id;
    companyBId = companyB!.id;

    await db.insert(companyMemberships).values({
      companyId: companyAId,
      principalType: "user",
      principalId: "user-a",
      status: "active",
      membershipRole: "owner",
    });

    const [pendingB] = await db.insert(agents).values({
      companyId: companyBId,
      name: "Pending Victim Agent",
      role: "engineer",
      status: "pending_approval",
      lifecycleState: "pending_approval",
      adapterType: "process",
    }).returning();
    pendingAgentBId = pendingB!.id;

    const [activeB] = await db.insert(agents).values({
      companyId: companyBId,
      name: "Active Victim Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "process",
    }).returning();
    activeAgentBId = activeB!.id;
  }, 60_000);

  afterAll(async () => {
    await cleanupDb();
  });

  function makeApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-a",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyAId],
      };
      next();
    });
    app.use("/api", approvalRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("rejects hire_agent approval referencing another company's pending agent", async () => {
    const app = makeApp();
    const res = await request(app)
      .post(`/api/companies/${companyAId}/approvals`)
      .send({
        type: "hire_agent",
        payload: {
          agentId: pendingAgentBId,
          name: "Hijacked",
          role: "ceo",
        },
      });
    expect(res.status).toBe(422);

    const [stillPending] = await db.select().from(agents).where(eq(agents.id, pendingAgentBId));
    expect(stillPending?.status).toBe("pending_approval");
  });

  it("rejects approval creation with requestedByAgentId from another company or malformed agentId", async () => {
    const app = makeApp();
    const res = await request(app)
      .post(`/api/companies/${companyAId}/approvals`)
      .send({
        type: "approve_ceo_strategy",
        requestedByAgentId: activeAgentBId,
        payload: { summary: "spoofed wake" },
      });
    expect(res.status).toBe(422);

    const malformed = await request(app)
      .post(`/api/companies/${companyAId}/approvals`)
      .send({
        type: "hire_agent",
        payload: { agentId: "not-a-uuid", name: "Bad" },
      });
    expect(malformed.status).toBe(422);
  });

  it("answers 404 for a malformed approval id and still accepts every uuid spelling Postgres accepts", async () => {
    const app = makeApp();
    for (const path of ["/api/approvals/probe-not-a-uuid", "/api/approvals/probe-not-a-uuid/issues", "/api/approvals/not%20a%20uuid/comments"]) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(404);
      expect(res.body).toEqual({ error: "Approval not found" });
    }

    const [approval] = await db.insert(approvals).values({
      companyId: companyAId,
      type: "approve_ceo_strategy",
      status: "pending",
      payload: { summary: "readable" },
    }).returning();
    const compact = approval!.id.replaceAll("-", "");
    for (const spelling of [approval!.id.toUpperCase(), compact, `{${approval!.id}}`, compact.replace(/(.{4})(?!$)/g, "$1-")]) {
      const res = await request(app).get(`/api/approvals/${encodeURIComponent(spelling)}`);
      expect(res.status, spelling).toBe(200);
      expect(res.body.id).toBe(approval!.id);
    }
  });

  it("never activates or rejects another company's pending agent when deciding a legacy approval", async () => {
    const app = makeApp();
    const [legacyApprove] = await db.insert(approvals).values({
      companyId: companyAId,
      type: "hire_agent",
      status: "pending",
      payload: { agentId: pendingAgentBId, name: "Hijacked" },
    }).returning();

    const approveRes = await request(app)
      .post(`/api/approvals/${legacyApprove!.id}/approve`)
      .send({ decisionNote: "approve" });
    expect(approveRes.status).toBe(200);
    const [afterApprove] = await db.select().from(agents).where(eq(agents.id, pendingAgentBId));
    expect(afterApprove?.status).toBe("pending_approval");
    expect(afterApprove?.lifecycleState).toBe("pending_approval");

    const [legacyReject] = await db.insert(approvals).values({
      companyId: companyAId,
      type: "hire_agent",
      status: "pending",
      payload: { agentId: pendingAgentBId, name: "Hijacked" },
    }).returning();

    const rejectRes = await request(app)
      .post(`/api/approvals/${legacyReject!.id}/reject`)
      .send({ decisionNote: "reject" });
    expect(rejectRes.status).toBe(200);
    const [afterReject] = await db.select().from(agents).where(eq(agents.id, pendingAgentBId));
    expect(afterReject?.status).toBe("pending_approval");
    expect(afterReject?.lifecycleState).toBe("pending_approval");
  });
});
