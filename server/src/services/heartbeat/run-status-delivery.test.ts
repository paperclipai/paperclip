import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishLiveEvent } from "../live-events.js";
import {
  acknowledgeExecutionStatusDelivery,
  deliverExecutionStatuses,
} from "../execution-status-delivery.js";
import { callbacks, runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../local-service-supervisor.js")>(),
  terminateLocalService: vi.fn(async () => undefined),
}));

function runStatusPublishes() {
  return vi.mocked(publishLiveEvent).mock.calls.filter(call => call[0]?.type === "heartbeat.run.status");
}

describe.skipIf(!runControlPostgresSupport.supported)("heartbeat.run.status delivery", () => {
  let db: Db;
  const { fixture } = setupRunControlDatabase("paperclip-heartbeat-run-status-delivery", value => { db = value; });

  beforeEach(() => { vi.mocked(publishLiveEvent).mockReset(); });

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
    const [row] = await db
      .select({ deliveryId: heartbeatRuns.executionStatusDeliveryId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run.id));
    expect(row.deliveryId).toBeNull();
    await expect(deliverExecutionStatuses(db, { publish: publishLiveEvent as never }))
      .resolves.toMatchObject({ delivered: 0 });
    expect(runStatusPublishes()).toHaveLength(1);
  });

  it("redelivers a genuinely pending status with errorCode for toast suppression", async () => {
    const { company, agent } = await fixture();
    const deliveryId = randomUUID();
    const finishedAt = new Date("2020-06-01T00:00:00Z");
    await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "failed", runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(), errorCode: "adapter_failed", finishedAt,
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
    expect(call?.[0]?.payload).not.toHaveProperty("error");
    expect(call?.[0]?.payload).not.toHaveProperty("finalText");
  });

  it("does not clear a newer delivery id with a stale acknowledgement", async () => {
    const run = await runningRun();
    const older = randomUUID();
    const newer = randomUUID();
    await db.update(heartbeatRuns)
      .set({ executionStatusDeliveryId: older })
      .where(eq(heartbeatRuns.id, run.id));
    await db.update(heartbeatRuns)
      .set({ executionStatusDeliveryId: newer })
      .where(eq(heartbeatRuns.id, run.id));
    await acknowledgeExecutionStatusDelivery(db, {
      id: run.id,
      companyId: run.companyId,
      executionStatusDeliveryId: older,
    });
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
