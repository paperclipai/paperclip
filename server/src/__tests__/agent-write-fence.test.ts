import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb } from "@paperclipai/db";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentService } from "../services/agents.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("agent write fence", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-write-fence-");
    db = createDb(database.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Fence test", issuePrefix: "CWF" });
  }, 30_000);

  afterAll(async () => { await database?.cleanup(); });

  async function row(id: string) {
    const [current] = await db.select().from(agents).where(eq(agents.id, id));
    return current!;
  }

  function snapshot(current: Awaited<ReturnType<typeof row>>) {
    return {
      adapterType: current.adapterType,
      adapterConfig: structuredClone(current.adapterConfig),
      runtimeConfig: structuredClone(current.runtimeConfig),
      defaultEnvironmentId: current.defaultEnvironmentId,
    };
  }

  async function hireWithRevision() {
    const service = agentService(db);
    const agent = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Fenced", role: "engineer", adapterType: "process", adapterConfig: { command: "echo", model: "first" },
    });
    await service.update(agent.id, { adapterConfig: { command: "echo", model: "second" } }, { recordRevision: { source: "test" } });
    const [revision] = await service.listConfigRevisions(agent.id);
    return { service, agent, revision: revision! };
  }

  async function restrictAsBoard(id: string) {
    const current = await row(id);
    await db.update(agents)
      .set({ adapterConfig: { ...current.adapterConfig, networkScope: "none" }, updatedAt: new Date() })
      .where(eq(agents.id, id));
  }

  it("rejects an update based on a configuration that a restriction replaced", async () => {
    const { service, agent } = await hireWithRevision();
    const stale = snapshot(await row(agent.id));
    await restrictAsBoard(agent.id);

    await expect(service.update(
      agent.id,
      { adapterConfig: { ...stale.adapterConfig, model: "third" } },
      { expectedConfiguration: stale },
    )).rejects.toThrow("configuration changed while saving");

    expect((await row(agent.id)).adapterConfig).toMatchObject({ model: "second", networkScope: "none" });
  });

  it("rejects a rollback based on a configuration that a restriction replaced", async () => {
    const { service, agent, revision } = await hireWithRevision();
    await service.update(agent.id, { adapterConfig: { command: "echo", model: "third" } });
    const stale = snapshot(await row(agent.id));
    await restrictAsBoard(agent.id);

    await expect(service.rollbackConfigRevision(agent.id, revision.id, {}, { expectedConfiguration: stale }))
      .rejects.toThrow("configuration changed while saving");

    expect((await row(agent.id)).adapterConfig).toMatchObject({ model: "third", networkScope: "none" });
  });

  it("applies a rollback when the configuration is unchanged", async () => {
    const { service, agent, revision } = await hireWithRevision();
    await service.update(agent.id, { adapterConfig: { command: "echo", model: "third" } });
    const fresh = snapshot(await row(agent.id));

    await service.rollbackConfigRevision(agent.id, revision.id, {}, { expectedConfiguration: fresh });

    expect((await row(agent.id)).adapterConfig).toMatchObject({ model: "second" });
  });
});
