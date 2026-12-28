import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "@paperclipai/db";
import type { LiveEventType } from "@paperclipai/shared";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, publishDatabaseWorkHint, signalDatabaseWork, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { deploymentNotifications } from "../services/deployment-notifications.js";
import { publishLiveEvent } from "../services/live-events.js";
import { setNativeExecutionActive } from "../services/native-runtime/native-active-runs.js";
import { registerRunStartHandover, type RunStartHandover } from "../services/run-start-handover.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let a: ReturnType<typeof createDb>, b: ReturnType<typeof createDb>;
beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("deployment-notifications-");
  a = createDb(database.connectionString); b = createDb(database.connectionString);
  enableDatabaseWorkNotifications(b);
  await a.execute(sql`create table deployment_notification_fixture (id text primary key)`);
}, 90_000);
afterAll(async () => { await a?.$client.end({ timeout: 1 }); await b?.$client.end({ timeout: 1 }); await database?.cleanup(); });
async function eventually(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!await check()) { if (Date.now() > deadline) throw new Error("Notification condition did not settle"); await delay(10); }
}
async function open(handoffMs = 120_000) {
  const errors: unknown[] = [];
  const coordinator = createDeliveryWorkCoordinator({ owner: a, canRun: () => true, onError: error => errors.push(error) });
  const bridge = deploymentNotifications(a, coordinator, { directDatabaseUrl: database.connectionString, handoffMs });
  await bridge.ready();
  return { bridge, errors, async stop() { await bridge.stop(); await coordinator.stop(); } };
}
async function listenerCount() {
  const [row] = await b.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
    where datname = current_database() and application_name = 'paperclip-deployment-notifications'`);
  return row!.count;
}

it("delivers committed hints across independent pools, without exposing an outer rollback or nested savepoint", async () => {
  const fixture = await open();
  const observed: number[] = [];
  const topic = `test-${randomUUID()}`;
  const unsubscribe = subscribeDatabaseWork(a, topic, () => {
    void a.execute(sql`select id from deployment_notification_fixture`).then(rows => observed.push(rows.length));
  });
  try {
    await b.transaction(async outer => {
      await outer.transaction(async nested => {
        await signalDatabaseWork(nested, topic);
        await nested.execute(sql`insert into deployment_notification_fixture values ('committed')`);
      });
      expect(observed).toEqual([]);
    });
    await eventually(async () => observed.length === 1);
    expect(observed).toEqual([1]);
    await expect(b.transaction(async tx => {
      await signalDatabaseWork(tx, topic);
      await tx.execute(sql`insert into deployment_notification_fixture values ('rollback')`);
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    let barrier = false;
    const stopBarrier = subscribeDatabaseWork(a, "test-barrier", () => { barrier = true; });
    await publishDatabaseWorkHint(b, "test-barrier");
    await eventually(async () => barrier); stopBarrier();
    expect(observed).toEqual([1]);
    expect(fixture.errors).toEqual([]);
  } finally { unsubscribe(); await fixture.stop(); }
});

it("reconstructs on listener reconnect and scopes live refresh hints to the company", async () => {
  const fixture = await open();
  let refreshed = 0, other = 0, reconstructed = 0;
  const companyId = randomUUID();
  const stopCompany = fixture.bridge.subscribeCompany(companyId, () => { refreshed++; });
  const stopOther = fixture.bridge.subscribeCompany(randomUUID(), () => { other++; });
  const stopQueue = subscribeDatabaseWork(a, "test-reconstruction", () => { reconstructed++; });
  try {
    await publishDatabaseWorkHint(b, `live:${companyId}`);
    await eventually(async () => refreshed === 1);
    expect(other).toBe(0);
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => reconstructed > 0);
    // Reconnect cannot know which hints were lost, so it refreshes both company
    // subscriptions and existing durable queue consumers once.
    expect(other).toBeGreaterThan(0);
  } finally { stopCompany(); stopOther(); stopQueue(); await fixture.stop(); }
});

it("disconnects at the handoff deadline, reopens for active execution and becomes quiet again", async () => {
  const fixture = await open(25), runId = randomUUID();
  const stopCompany = fixture.bridge.subscribeCompany(randomUUID(), () => {});
  try {
    expect(await listenerCount()).toBe(1);
    fixture.bridge.markReady();
    await eventually(async () => await listenerCount() === 0);
    setNativeExecutionActive(runId, true);
    await eventually(async () => await listenerCount() === 1);
    setNativeExecutionActive(runId, false);
    await eventually(async () => await listenerCount() === 0);
    expect(fixture.errors).toEqual([]);
  } finally { setNativeExecutionActive(runId, false); stopCompany(); await fixture.stop(); }
});

it("suppresses company resync on LISTEN open and reconnect outside handover, while preserving genuine hints and active-handover reconnects", async () => {
  const fixture = await open(25), runId = randomUUID(), companyId = randomUUID();
  let resyncs = 0, queueReconstructed = 0;
  let handoverActive = false;
  const handoverListeners = new Set<() => void>();
  registerRunStartHandover({
    isActive: () => handoverActive,
    subscribe: (listener: () => void) => {
      handoverListeners.add(listener);
      return () => { handoverListeners.delete(listener); };
    },
  } as unknown as RunStartHandover);
  const stopCompany = fixture.bridge.subscribeCompany(companyId, () => { resyncs++; });
  const stopQueue = subscribeDatabaseWork(a, "test-steady-reconstruction", () => { queueReconstructed++; });
  try {
    fixture.bridge.markReady();
    await eventually(async () => await listenerCount() === 0);
    resyncs = 0;
    queueReconstructed = 0;

    // Opening LISTEN for an active run on a lone controller must not force a client resync.
    setNativeExecutionActive(runId, true);
    await eventually(async () => await listenerCount() === 1 && queueReconstructed > 0);
    expect(resyncs).toBe(0);

    // Reconnecting an idle-recycled LISTEN connection outside handover must not force a client resync.
    const beforeRecycle = queueReconstructed;
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => queueReconstructed > beforeRecycle);
    expect(resyncs).toBe(0);

    // A genuine cross-controller hint still triggers a resync outside handover.
    await publishDatabaseWorkHint(b, `live:${companyId}`);
    await eventually(async () => resyncs === 1);

    // Reconnecting while a run-start handover is active still triggers a resync.
    handoverActive = true;
    for (const listener of handoverListeners) listener();
    const beforeHandoverReconnect = queueReconstructed;
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => queueReconstructed > beforeHandoverReconnect);
    expect(resyncs).toBe(2);

    // If handover ends before LISTEN reconnects, the reconnect still resyncs once
    // to recover any peer updates missed during the overlap, then suppresses again.
    handoverActive = false;
    for (const listener of handoverListeners) listener();
    const beforePostHandoverReconnect = queueReconstructed;
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => queueReconstructed > beforePostHandoverReconnect);
    expect(resyncs).toBe(3);

    const beforeQuietReconnect = queueReconstructed;
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => queueReconstructed > beforeQuietReconnect);
    expect(resyncs).toBe(3);

    // In multi-worker cohort mode, sibling controllers can publish at any time so reconnects resync.
    const previousSameHost = process.env.PAPERCLIP_MULTI_WORKER_SAME_HOST;
    process.env.PAPERCLIP_MULTI_WORKER_SAME_HOST = "1";
    try {
      const beforeCohortReconnect = queueReconstructed;
      await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
        and application_name = 'paperclip-deployment-notifications'`);
      await eventually(async () => queueReconstructed > beforeCohortReconnect);
      expect(resyncs).toBe(4);
    } finally {
      if (previousSameHost === undefined) delete process.env.PAPERCLIP_MULTI_WORKER_SAME_HOST;
      else process.env.PAPERCLIP_MULTI_WORKER_SAME_HOST = previousSameHost;
    }
    expect(fixture.errors).toEqual([]);
  } finally {
    setNativeExecutionActive(runId, false);
    registerRunStartHandover(null);
    stopCompany();
    stopQueue();
    await fixture.stop();
  }
});

it("resyncs on listener reconnect while the post-ready startup handoff window is still open", async () => {
  const fixture = await open(60_000), companyId = randomUUID();
  let resyncs = 0, queueReconstructed = 0;
  const stopCompany = fixture.bridge.subscribeCompany(companyId, () => { resyncs++; });
  const stopQueue = subscribeDatabaseWork(a, "test-active-handoff-reconstruction", () => { queueReconstructed++; });
  try {
    fixture.bridge.markReady();
    await b.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database()
      and application_name = 'paperclip-deployment-notifications'`);
    await eventually(async () => queueReconstructed > 0);
    expect(resyncs).toBeGreaterThan(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    stopCompany();
    stopQueue();
    await fixture.stop();
  }
});

it("skips live invalidation NOTIFY for per-run streaming events while preserving state-changing and unknown events", async () => {
  const fixture = await open();
  const streamingCompanyId = randomUUID();
  const statusCompanyId = randomUUID();
  const progressCompanyId = randomUUID();
  const activityCompanyId = randomUUID();
  const unknownCompanyId = randomUUID();
  const receivedTopics: string[] = [];
  const listenMeta = await b.$client.listen(DATABASE_WORK_CHANNEL, payload => {
    try {
      const parsed = JSON.parse(payload) as { topic?: unknown };
      if (typeof parsed.topic === "string") receivedTopics.push(parsed.topic);
    } catch { /* ignore malformed */ }
  });
  try {
    publishLiveEvent({ companyId: streamingCompanyId, type: "heartbeat.run.log", payload: { runId: "run-1", chunk: "line" } });
    publishLiveEvent({ companyId: streamingCompanyId, type: "heartbeat.run.event", payload: { runId: "run-1", message: "step" } });
    publishLiveEvent({ companyId: streamingCompanyId, type: "heartbeat.run.tool_progress", payload: { runId: "run-1", tool: "shell" } });
    publishLiveEvent({ companyId: streamingCompanyId, type: "heartbeat.run.activity", payload: { runId: "run-1" } });
    publishLiveEvent({ companyId: statusCompanyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "running" } });
    publishLiveEvent({ companyId: progressCompanyId, type: "heartbeat.run.progress", payload: { runId: "run-1", message: "working" } });
    publishLiveEvent({ companyId: activityCompanyId, type: "activity.logged", payload: { action: "issue.updated" } });
    publishLiveEvent({ companyId: unknownCompanyId, type: "future.custom.event" as LiveEventType, payload: {} });

    await eventually(async () =>
      receivedTopics.includes(`live:${statusCompanyId}`)
      && receivedTopics.includes(`live:${progressCompanyId}`)
      && receivedTopics.includes(`live:${activityCompanyId}`)
      && receivedTopics.includes(`live:${unknownCompanyId}`));
    expect(receivedTopics).not.toContain(`live:${streamingCompanyId}`);
    expect(fixture.errors).toEqual([]);
  } finally {
    await listenMeta.unlisten();
    await fixture.stop();
  }
});
