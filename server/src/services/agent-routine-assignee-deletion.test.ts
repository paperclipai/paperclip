import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, routines } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";

describe("agent purge with assigned routines", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("agent-routine-deletion-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(status: string) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Routine deletion", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Routine worker", status: "terminated", lifecycleState: "terminated" });
    const [routine] = await db.insert(routines).values({ companyId, title: "Daily report", assigneeAgentId: agentId, status }).returning();
    return { companyId, agentId, routine: routine! };
  }

  it.each(["active", "paused", "archived"])("refuses with a conflict when a %s routine is assigned to the agent", async (status) => {
    const f = await fixture(status);
    await expect(createAgentLifecycle(db).purgeAgent(f.agentId)).rejects.toMatchObject({ status: 409, details: {
      code: "agent_routine_assignee", routines: [{ id: f.routine.id, title: "Daily report", status }],
    } });
    expect(await db.select().from(agents).where(eq(agents.id, f.agentId))).toMatchObject([{ lifecycleState: "terminated" }]);
    expect(await db.select().from(routines).where(eq(routines.id, f.routine.id))).toEqual([f.routine]);
  });

  it("purges the agent once its routines no longer name it", async () => {
    const f = await fixture("archived");
    await db.update(routines).set({ assigneeAgentId: null }).where(eq(routines.id, f.routine.id));
    expect(await createAgentLifecycle(db).purgeAgent(f.agentId)).toMatchObject({ id: f.agentId });
    expect(await db.select().from(agents).where(eq(agents.id, f.agentId))).toHaveLength(0);
    expect(await db.select().from(routines).where(eq(routines.id, f.routine.id))).toMatchObject([{ assigneeAgentId: null }]);
  });
});
