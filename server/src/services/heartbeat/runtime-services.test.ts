import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { readAgentSelfHandoff } from "../../run-task-ownership.js";
import { recordAgentSelfHandoff } from "../agent-self-handoff.js";

vi.mock("../workspace-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspace-runtime.js")>()),
  persistAdapterManagedRuntimeServices: vi.fn(async () => [{ id: "svc-1", url: "http://127.0.0.1:4100" }]),
}));

const { recordHeartbeatAdapterRuntimeServices } = await import("./runtime-services.js");

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("recordHeartbeatAdapterRuntimeServices", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-runtime-services-");
    db = createDb(temporary.connectionString, { maxConnections: 2 });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  it("keeps an agent self-handoff recorded while the adapter ran", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Runtime services", issuePrefix: `R${companyId.slice(0, 6)}` });
    const [owner] = await db.insert(agents).values({ companyId, name: "Outgoing", role: "engineer", adapterType: "process", status: "active" }).returning();
    const [peer] = await db.insert(agents).values({ companyId, name: "Recipient", role: "engineer", adapterType: "process", status: "active" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Handed off", status: "in_progress", assigneeAgentId: owner!.id }).returning();
    const context: Record<string, unknown> = { issueId: issue!.id, taskId: issue!.id };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: owner!.id, invocationSource: "assignment", status: "running", runtimeMode: "legacy",
      startedAt: new Date(), contextSnapshot: context,
    }).returning();
    expect(await recordAgentSelfHandoff(db, {
      companyId, runId: run!.id, agentId: owner!.id, issueId: issue!.id, assigneeAgentId: peer!.id,
    })).toBe(true);

    await recordHeartbeatAdapterRuntimeServices(db, {
      run: { id: run!.id }, agent: { ...owner!, adapterType: "process" }, issueId: null, issueRef: null,
      executionWorkspace: {} as never, context, issuesSvc: {} as never, onLog: async () => {},
      adapterResult: { runtimeServices: [{ serviceName: "web" }] as never }, runtimeServices: [],
    });

    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(saved!.contextSnapshot).toMatchObject({ paperclipRuntimePrimaryUrl: "http://127.0.0.1:4100" });
    expect(readAgentSelfHandoff(saved!.contextSnapshot)).toEqual({ issueId: issue!.id, fromAgentId: owner!.id });
  });
});
