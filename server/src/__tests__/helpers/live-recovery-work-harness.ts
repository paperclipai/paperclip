import { randomUUID } from "node:crypto";
import { setImmediate as immediate, setTimeout as realDelay } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import {
  PRIVATE_POOL_MAX_CONNECTIONS,
  accountingDb,
  agents,
  applyPendingMigrations,
  authUsers,
  closeAccountingDb,
  closeCheckpointDb,
  closeLivenessDb,
  closeRunEventsDb,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issues,
  runEventsDb,
} from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { idleWorkSnapshot } from "../../services/task-admission.js";
import { resetTables } from "./reset-tables.js";

let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
export let db: ReturnType<typeof createDb>;
export let heartbeat: ReturnType<typeof heartbeatService>;
export let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
let draining = false;
let standby = false;

export const errors: unknown[] = [];
export const passes = new Set<Promise<unknown>>();
export const deadlines = new Map<string, () => number | null>();
export const timeline: unknown[] = [];
export const extraStops: Array<() => Promise<void>> = [];

export function setDraining(value: boolean) {
  draining = value;
}

export function setStandby(value: boolean) {
  standby = value;
}

export function setHeartbeat(value: ReturnType<typeof heartbeatService>) {
  heartbeat = value;
}

export function useLiveRecoveryWorkHarness() {
  beforeAll(async () => {
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_LIVE_RECOVERY_TEST_DATABASE_URL");
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("live-recovery-");
    else await applyPendingMigrations(external);
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    await Promise.all(Array.from({ length: 6 }, () => db.execute(sql`select pg_sleep(0.01)`)));
    const eventsDb = runEventsDb(db);
    await Promise.all(
      Array.from({ length: PRIVATE_POOL_MAX_CONNECTIONS.runEvents }, () => eventsDb.execute(sql`select pg_sleep(0.01)`)),
    );
    const accountingPoolDb = accountingDb(db);
    await Promise.all(
      Array.from({ length: PRIVATE_POOL_MAX_CONNECTIONS.accounting }, () => accountingPoolDb.execute(sql`select pg_sleep(0.01)`)),
    );
  });

  beforeEach(async () => {
    await resetTables(db, "companies");
    errors.length = 0;
    deadlines.clear();
    timeline.length = 0;
    draining = false;
    standby = false;
    heartbeat = heartbeatService(db);
    coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => !standby,
      canReconcile: () => !standby,
      onError: (error) => errors.push(error),
    });
    const register = coordinator.register.bind(coordinator);
    coordinator.register = (queue, task) => {
      deadlines.set(queue, () => task.nextRunAt?.() ?? null);
      return register(queue, {
        ...task,
        onSettled: (hints) => {
          timeline.push(["settled", queue, Date.now(), [...(hints ?? [])]]);
          task.onSettled?.(hints);
        },
        run: (signal) => {
          timeline.push(["pass", queue, Date.now()]);
          const pass = Promise.resolve(task.run(signal));
          passes.add(pass);
          void pass.then(
            () => {
              timeline.push(["finished", queue, Date.now()]);
              passes.delete(pass);
            },
            () => passes.delete(pass),
          );
          return pass;
        },
      });
    };
  });

  afterEach(async () => {
    for (const stop of extraStops.splice(0)) await stop();
    await coordinator.stop();
    await heartbeat.drainActiveRunExecutions();
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(errors).toEqual([]);
  });

  afterAll(async () => {
    if (db) {
      await closeLivenessDb(db, 1);
      await closeCheckpointDb(db, 1);
      await closeRunEventsDb(db, 1);
      await closeAccountingDb(db, 1);
    }
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });
}

export async function fixture() {
  const companyId = randomUUID();
  const actorId = "live-recovery-user";
  await db
    .insert(authUsers)
    .values({
      id: actorId,
      name: "Recovery owner",
      email: `${actorId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  await db.insert(companies).values({
    id: companyId,
    name: "Live recovery",
    issuePrefix: `LR${companyId.slice(0, 6)}`,
    requireBoardApprovalForNewAgents: false,
    defaultResponsibleUserId: actorId,
  });
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: actorId,
    status: "active",
    membershipRole: "owner",
  });
  const [agent] = await db
    .insert(agents)
    .values({
      companyId,
      name: "Recovery process",
      status: "idle",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", "console.log('live-recovery-proof')"],
        cwd: process.cwd(),
      },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    })
    .returning();
  const [issue] = await db
    .insert(issues)
    .values({ companyId, title: "Recovered work", status: "done", assigneeAgentId: agent.id })
    .returning();
  return { companyId, agent, issue, actorId };
}

export async function start(realClock = false) {
  if (!realClock && !vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  }
  const admitted = () => !draining && !standby;
  await heartbeat.registerResidualRecoveryWork(coordinator, admitted).ready;
  await heartbeat.registerActiveRunSilenceWork(coordinator, admitted).ready;
  await heartbeat.registerIssueStateRecoveryWork(coordinator, admitted, { backstopMs: 0 }).ready;
  await heartbeat.registerDeferredReceiptWork(coordinator, admitted).ready;
  await heartbeat.registerRunDispatchWork(coordinator, admitted).ready;
  await heartbeat.registerScheduledRetryCancellationWork(coordinator, admitted).ready;
}

export async function advance(ms: number) {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await vi.advanceTimersByTimeAsync(Math.min(500, until - Date.now()));
    await Promise.allSettled([...passes]);
    await immediate();
  }
}

export async function quiet() {
  await heartbeat.drainActiveRunExecutions();
  expect(
    await db
      .select()
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} in ('queued', 'running')`),
  ).toHaveLength(0);
  const quietAt = Date.now();
  if (vi.isFakeTimers()) await advance(31_000);
  else {
    await realDelay(31_000);
    await Promise.allSettled([...passes]);
  }
  console.info(
    "quiet-drain",
    JSON.stringify({
      quietAt,
      now: Date.now(),
      active: idleWorkSnapshot().active,
      next: [...deadlines].map(([q, at]) => [q, at()]),
      passes: Object.fromEntries(
        [...deadlines.keys()].map((queue) => [
          queue,
          timeline.filter((event) => Array.isArray(event) && event[0] === "pass" && event[1] === queue).length,
        ]),
      ),
      settled: timeline.filter((event) => Array.isArray(event) && event[0] === "settled"),
    }),
  );
  await vi.waitFor(() => {
    expect(
      coordinator.nextWakeAt(),
      JSON.stringify([...deadlines].map(([name, at]) => [name, at()])),
    ).toBeNull();
    expect(idleWorkSnapshot().active).toBe(0);
  });
  const queries: string[] = [];
  const eventsClient = runEventsDb(db).$client;
  const accountingClient = accountingDb(db).$client;
  const prior = db.$client.options.debug;
  const priorEvents = eventsClient.options.debug;
  const priorAccounting = accountingClient.options.debug;
  const recordQuery: NonNullable<typeof db.$client.options.debug> = (_connection, query) => {
    queries.push(query);
  };
  db.$client.options.debug = recordQuery;
  if (eventsClient !== db.$client) eventsClient.options.debug = recordQuery;
  if (accountingClient !== db.$client) accountingClient.options.debug = recordQuery;
  try {
    if (!vi.isFakeTimers()) {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    }
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await immediate();
    expect(queries).toEqual([]);
  } finally {
    db.$client.options.debug = prior;
    if (eventsClient !== db.$client) eventsClient.options.debug = priorEvents;
    if (accountingClient !== db.$client) accountingClient.options.debug = priorAccounting;
  }
}

export async function getRun(id: string) {
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];
}

export async function getLease(id: string) {
  return (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0];
}
