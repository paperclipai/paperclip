import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { agents, projects } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import {
  describeEmbeddedPostgres, routeApp,
  seedCompanyWithBoardAccess, useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("task bridge key creating an issue in an explicit project", () => {
  const ctx = useEmbeddedPostgres("paperclip-bridge-create-project-");

  async function fixture() {
    const a = await seedCompanyWithBoardAccess(ctx.db, "Bridge owner");
    const agentId = randomUUID(), projectId = randomUUID(), otherProjectId = randomUUID();
    await ctx.db.insert(agents).values({ id: agentId, companyId: a.companyId, name: "Bridge agent", adapterType: "process", status: "idle" });
    await ctx.db.insert(projects).values([
      { id: projectId, companyId: a.companyId, name: "In scope" },
      { id: otherProjectId, companyId: a.companyId, name: "Out of scope" },
    ]);
    const agentActor = (keyScope?: unknown) => ({
      type: "agent", source: "agent_key", agentId, companyId: a.companyId, keyId: randomUUID(), ...(keyScope ? { keyScope } : {}),
    }) as never;
    const app = (keyScope?: unknown) => routeApp(ctx.db, agentActor(keyScope), issueRoutes);
    return { companyId: a.companyId, projectId, otherProjectId, app };
  }

  it("creates the issue in a project the key is scoped to", async () => {
    const f = await fixture();
    const res = await request(f.app({ kind: "task_bridge", projectId: f.projectId }))
      .post(`/api/companies/${f.companyId}/issues`).send({ title: "Bridge task", projectId: f.projectId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ projectId: f.projectId, originKind: "task_bridge" });
  });

  it("still hides a project outside the key's scope", async () => {
    const f = await fixture();
    const res = await request(f.app({ kind: "task_bridge", projectId: f.projectId }))
      .post(`/api/companies/${f.companyId}/issues`).send({ title: "Bridge task", projectId: f.otherProjectId });
    expect(res.status).toBe(404);
  });

  it("leaves project creation for an unscoped agent key unchanged", async () => {
    const f = await fixture();
    const res = await request(f.app()).post(`/api/companies/${f.companyId}/issues`).send({ title: "Agent task", projectId: f.projectId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.originKind).not.toBe("task_bridge");
  });
});
