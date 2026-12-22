import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import { agents, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { agentService } from "../services/agents.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

function actorRouteApp(db: Db, actor: express.Request["actor"]) {
  const app = express();
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("GET /api/companies/:companyId/org & orgForCompany lean SQL", () => {
  const ctx = useEmbeddedPostgres("agent-org-lean-sql-");

  it("excludes terminated agents in SQL, skips heavy JSONB columns, and preserves org hierarchy and actor authz", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Org Lean SQL");
    const ceoId = randomUUID();
    const mgrId = randomUUID();
    const icId = randomUUID();
    const terminatedMgrId = randomUUID();
    const orphanIcId = randomUUID();

    const heavyBlob = { largePayload: "x".repeat(4096) };

    await ctx.db.insert(agents).values([
      {
        id: ceoId,
        companyId: company.companyId,
        name: "CEO Agent",
        role: "ceo",
        status: "idle",
        adapterType: "process",
        adapterConfig: heavyBlob,
        runtimeConfig: heavyBlob,
        metadata: heavyBlob,
      },
      {
        id: mgrId,
        companyId: company.companyId,
        name: "Manager Agent",
        role: "engineer",
        status: "running",
        reportsTo: ceoId,
        adapterType: "process",
        adapterConfig: heavyBlob,
        runtimeConfig: heavyBlob,
        metadata: heavyBlob,
      },
      {
        id: icId,
        companyId: company.companyId,
        name: "IC Agent",
        role: "engineer",
        status: "idle",
        reportsTo: mgrId,
        adapterType: "process",
        adapterConfig: heavyBlob,
        runtimeConfig: heavyBlob,
        metadata: heavyBlob,
      },
      {
        id: terminatedMgrId,
        companyId: company.companyId,
        name: "Terminated Manager",
        role: "engineer",
        status: "terminated",
        reportsTo: ceoId,
        adapterType: "process",
        adapterConfig: heavyBlob,
        runtimeConfig: heavyBlob,
        metadata: heavyBlob,
      },
      {
        id: orphanIcId,
        companyId: company.companyId,
        name: "Orphan IC",
        role: "engineer",
        status: "idle",
        reportsTo: terminatedMgrId,
        adapterType: "process",
        adapterConfig: heavyBlob,
        runtimeConfig: heavyBlob,
        metadata: heavyBlob,
      },
    ]);

    const svc = agentService(ctx.db);
    const capture = await captureClientQueries(ctx.db, () =>
      svc.orgForCompany(company.companyId),
    );

    const agentQueries = capture.queries.filter((q) => q.query.includes('from "agents"'));
    expect(agentQueries).toHaveLength(1);
    const sqlText = agentQueries[0]!.query.toLowerCase();
    expect(sqlText).toContain('"agents"."status" <>');
    expect(sqlText).not.toContain("adapter_config");
    expect(sqlText).not.toContain("runtime_config");
    expect(sqlText).not.toContain("permissions");
    expect(sqlText).not.toContain("metadata");
    expect(sqlText).not.toContain("appearance");
    expect(sqlText).not.toContain("capabilities");
    expect(sqlText).not.toContain("adapter_type");
    expect(sqlText).not.toContain('"title"');
    expect(sqlText).not.toContain('"icon"');

    // Verify hierarchy returned by orgForCompany: CEO -> Manager -> IC, Orphan IC promoted to root, Terminated excluded
    const rootIds = capture.result.map((node) => node.id).sort();
    expect(rootIds).toEqual([ceoId, orphanIcId].sort());
    const ceoNode = capture.result.find((node) => node.id === ceoId) as {
      id: string;
      reports: Array<{ id: string; reports: Array<{ id: string; reports: unknown[] }> }>;
    };
    expect(ceoNode.reports).toHaveLength(1);
    expect(ceoNode.reports[0]!.id).toBe(mgrId);
    expect(ceoNode.reports[0]!.reports).toHaveLength(1);
    expect(ceoNode.reports[0]!.reports[0]!.id).toBe(icId);

    // Verify HTTP route GET /api/companies/:companyId/org returns lean nodes and enforces authz
    const unauthApp = actorRouteApp(ctx.db, { type: "none", source: "none" });
    await request(unauthApp)
      .get(`/api/companies/${company.companyId}/org`)
      .expect(401);

    const otherCompanyApp = routeApp(
      ctx.db,
      {
        type: "board",
        userId: "other-board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [randomUUID()],
        memberships: [],
      },
      (db) => agentRoutes(db),
    );
    await request(otherCompanyApp)
      .get(`/api/companies/${company.companyId}/org`)
      .expect(403);

    const boardApp = routeApp(ctx.db, company.actor, (db) => agentRoutes(db));
    const res = await request(boardApp)
      .get(`/api/companies/${company.companyId}/org`)
      .expect(200);

    const body = res.body as Array<{
      id: string;
      name: string;
      role: string;
      status: string;
      reports: Array<Record<string, unknown>>;
    }>;
    expect(body.map((n) => n.id).sort()).toEqual([ceoId, orphanIcId].sort());
    for (const node of body) {
      expect(Object.keys(node).sort()).toEqual(["id", "name", "reports", "role", "status"]);
    }
    const routeCeo = body.find((n) => n.id === ceoId)!;
    expect(routeCeo.reports).toEqual([
      {
        id: mgrId,
        name: "Manager Agent",
        role: "engineer",
        status: "running",
        reports: [
          {
            id: icId,
            name: "IC Agent",
            role: "engineer",
            status: "idle",
            reports: [],
          },
        ],
      },
    ]);
  }, 60_000);
});
