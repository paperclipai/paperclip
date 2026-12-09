import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agents, companies, heartbeatRuns } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishLiveEvent } from "../live-events.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { deliverExecutionStatuses } from "../execution-status-delivery.js";
import { callbacks, runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../local-service-supervisor.js")>(),
  terminateLocalService: vi.fn(async () => undefined),
}));
vi.mock("../run-secret-redaction.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../run-secret-redaction.js")>();
  return { ...mod, createRunSecretRedactionRegistry: vi.fn(mod.createRunSecretRedactionRegistry) };
});

function runStatusPublishes() {
  return vi.mocked(publishLiveEvent).mock.calls.filter(call => call[0]?.type === "heartbeat.run.status");
}

describe.skipIf(!runControlPostgresSupport.supported)("heartbeat.run.status delivery", () => {
  let db: Db;
  const { fixture } = setupRunControlDatabase("paperclip-heartbeat-run-status-delivery", value => { db = value; });

  beforeEach(async () => {
    vi.mocked(publishLiveEvent).mockReset();
    const mod = await vi.importActual<typeof import("../run-secret-redaction.js")>("../run-secret-redaction.js");
    vi.mocked(createRunSecretRedactionRegistry).mockImplementation(mod.createRunSecretRedactionRegistry);
  });

  async function runningRun() {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
    }).returning();
    return run;
  }

  it("publishes a terminal status exactly once across the immediate publish and one sweep tick", async () => {
    const run = await runningRun();
    const deps = callbacks(db);
    await deps.setRunStatus(run.id, "cancelled");
    expect(runStatusPublishes()).toHaveLength(1);
    expect(runStatusPublishes()[0]?.[0]?.payload).toMatchObject({
      runId: run.id,
      status: "cancelled",
      deliveryId: expect.any(String),
    });
    const [row] = await db
      .select({ deliveryId: heartbeatRuns.executionStatusDeliveryId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run.id));
    expect(row.deliveryId).toBeNull();
    await expect(deliverExecutionStatuses(db, { publish: publishLiveEvent as never }))
      .resolves.toMatchObject({ delivered: 0 });
    expect(runStatusPublishes()).toHaveLength(1);
  });

  it("redelivers a genuinely pending status with the same fields as the immediate publish", async () => {
    const { company, agent } = await fixture();
    const deliveryId = randomUUID();
    const finishedAt = new Date("2020-06-01T00:00:00Z");
    await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "failed", runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(), errorCode: "adapter_failed", finishedAt,
      error: 'Failed query: update heartbeat_runs set status = $1\nparams: ["leaked_param_value"]',
      executionStatusDeliveryId: deliveryId,
    });
    await expect(deliverExecutionStatuses(db, { publish: publishLiveEvent as never }))
      .resolves.toMatchObject({ scanned: 1, delivered: 1 });
    const [call] = runStatusPublishes();
    expect(call?.[0]?.payload).toMatchObject({
      errorCode: "adapter_failed",
      finishedAt: finishedAt.toISOString(),
      deliveryId,
    });
    expect(call?.[0]?.payload?.error).toBe("Database query failed");
  });

  it("keeps a company's deliveries pending when its secret registry cannot be prepared", async () => {
    const bad = await fixture();
    const [goodCompany] = await db.insert(companies).values({ name: "Run control B", issuePrefix: "RB" }).returning();
    const [goodAgent] = await db.insert(agents).values({ companyId: goodCompany.id, name: "Controlled agent B", adapterType: "codex_local" }).returning();
    const good = { company: goodCompany, agent: goodAgent };
    const badDeliveryId = randomUUID();
    const goodDeliveryId = randomUUID();
    const [badRun] = await db.insert(heartbeatRuns).values({
      companyId: bad.company.id, agentId: bad.agent.id, status: "failed", runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(), errorCode: "adapter_failed",
      executionStatusDeliveryId: badDeliveryId,
    }).returning();
    const [goodRun] = await db.insert(heartbeatRuns).values({
      companyId: good.company.id, agentId: good.agent.id, status: "failed", runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(), errorCode: "adapter_failed",
      executionStatusDeliveryId: goodDeliveryId,
    }).returning();
    const mod = await vi.importActual<typeof import("../run-secret-redaction.js")>("../run-secret-redaction.js");
    vi.mocked(createRunSecretRedactionRegistry).mockImplementation((dbArg) => {
      const real = mod.createRunSecretRedactionRegistry(dbArg);
      return {
        ...real,
        prepareRedactorForRuns: async (...args: Parameters<typeof real.prepareRedactorForRuns>) => {
          if (args[0] === bad.company.id) throw new Error("decrypt failed");
          return real.prepareRedactorForRuns(...args);
        },
      };
    });
    await expect(deliverExecutionStatuses(db, { publish: publishLiveEvent as never }))
      .resolves.toMatchObject({ scanned: 2, delivered: 1 });
    const [row] = await db
      .select({ deliveryId: heartbeatRuns.executionStatusDeliveryId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, badRun.id));
    expect(row.deliveryId).toBe(badDeliveryId);
    expect(runStatusPublishes()).toHaveLength(1);
    expect(runStatusPublishes()[0]?.[0]?.payload).toMatchObject({
      runId: goodRun.id,
      deliveryId: goodDeliveryId,
    });
  });

  it("keeps a newer pending delivery written after the immediate publish", async () => {
    const run = await runningRun();
    const deps = callbacks(db);
    const newer = randomUUID();
    let swap: Promise<unknown> | null = null;
    vi.mocked(publishLiveEvent).mockImplementation((input) => {
      if (!swap && input?.type === "heartbeat.run.status") {
        swap = db.transaction(async (tx) => {
          await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, run.id))
            .for("update");
          await tx.execute(sql`select pg_sleep(0.1)`);
          await tx
            .update(heartbeatRuns)
            .set({ executionStatusDeliveryId: newer })
            .where(eq(heartbeatRuns.id, run.id));
        });
      }
      return undefined as never;
    });
    await deps.setRunStatus(run.id, "cancelled");
    await swap;
    const [row] = await db
      .select({ deliveryId: heartbeatRuns.executionStatusDeliveryId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run.id));
    expect(row.deliveryId).toBe(newer);
    await expect(deliverExecutionStatuses(db, { publish: publishLiveEvent as never }))
      .resolves.toMatchObject({ delivered: 1 });
    expect(runStatusPublishes().at(-1)?.[0]?.payload).toMatchObject({ deliveryId: newer });
  });
});
