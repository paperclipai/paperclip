import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  resourceLifecycleEvents,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("paperclip_connector_runtime_update trigger lock mode on agents", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const applicationId = randomUUID();
  const connectionId = randomUUID();
  const secondConnectionId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("agent-runtime-trigger-lock-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Trigger Lock Co", issuePrefix: "TLC" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Active Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      status: "running",
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: "google-workspace-closed-beta",
      name: "Google Workspace Paperclip Closed Beta",
      type: "mcp_http",
      status: "draft",
    });
    for (const id of [connectionId, secondConnectionId]) {
      await db.insert(toolConnections).values({
        id,
        companyId,
        applicationId,
        name: `Google Workspace Paperclip Closed Beta ${id.slice(0, 6)}`,
        uid: `app-gallery:google-workspace-closed-beta:${id}`,
        connectionKind: "managed",
        connectionPurpose: "tool",
        ownership: "customer",
        transport: "mcp_remote",
        authKind: "oauth",
        credentialSource: "paperclip_vault",
        credentialPolicy: "shared",
        status: "draft",
        enabled: false,
        config: { sourceTemplateKey: "google-workspace-closed-beta" },
        transportConfig: {},
        credentialRefs: [],
        credentialSecretRefs: [],
      });
    }
  }, 90_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("does not deadlock when UPDATE tool_connections runs concurrently with an agent heartbeat UPDATE and records a new agent_runtime event", async () => {
    const beforeEvents = await db
      .select({ id: resourceLifecycleEvents.id })
      .from(resourceLifecycleEvents)
      .where(
        and(
          eq(resourceLifecycleEvents.companyId, companyId),
          eq(resourceLifecycleEvents.resourceType, "agent_runtime"),
          eq(resourceLifecycleEvents.resourceId, agentId),
        ),
      );
    const maxBeforeId = beforeEvents.reduce((max, row) => (row.id > max ? row.id : max), 0);

    let releaseAgentTx!: () => void;
    const agentLocked = new Promise<void>((resolve) => {
      releaseAgentTx = resolve;
    });
    let releaseConnLock!: () => void;
    const connLocked = new Promise<void>((resolve) => {
      releaseConnLock = resolve;
    });

    // Tx B: simulates a concurrent agent run/heartbeat updating non-key columns on `agents`
    // (which acquires FOR NO KEY UPDATE on `agents`), then reading/locking `tool_connections`.
    const agentTx = db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '200ms'`);
      await tx
        .update(agents)
        .set({ lastHeartbeatAt: new Date() })
        .where(eq(agents.id, agentId));
      releaseAgentTx();
      await connLocked;
      await tx
        .select({ id: toolConnections.id })
        .from(toolConnections)
        .where(eq(toolConnections.id, connectionId))
        .for("update");
    });

    // Tx A: simulates completeOAuthCallback locking `tool_connections` FOR UPDATE,
    // then running UPDATE tool_connections (which fires paperclip_connector_runtime_update
    // -> paperclip_invalidate_connector_company -> FOR KEY SHARE + advisory lock on `agents`).
    const oauthTx = db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '200ms'`);
      await tx
        .select({ id: toolConnections.id })
        .from(toolConnections)
        .where(eq(toolConnections.id, connectionId))
        .for("update");
      releaseConnLock();
      await agentLocked;
      await tx
        .update(toolConnections)
        .set({ status: "active", enabled: true, updatedAt: new Date() })
        .where(eq(toolConnections.id, connectionId));
    });

    await Promise.all([agentTx, oauthTx]);

    const newEvents = await db
      .select({ id: resourceLifecycleEvents.id })
      .from(resourceLifecycleEvents)
      .where(
        and(
          eq(resourceLifecycleEvents.companyId, companyId),
          eq(resourceLifecycleEvents.resourceType, "agent_runtime"),
          eq(resourceLifecycleEvents.resourceId, agentId),
          gt(resourceLifecycleEvents.id, maxBeforeId),
        ),
      );
    expect(newEvents.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("serializes concurrent runtime invalidations for the same agent so a higher event ID cannot commit before a lower one", async () => {
    const runtimeEventScope = and(
      eq(resourceLifecycleEvents.companyId, companyId),
      eq(resourceLifecycleEvents.resourceType, "agent_runtime"),
      eq(resourceLifecycleEvents.resourceId, agentId),
    );
    const beforeEvents = await db
      .select({ id: resourceLifecycleEvents.id })
      .from(resourceLifecycleEvents)
      .where(runtimeEventScope);
    const maxBeforeId = beforeEvents.reduce((max, row) => (row.id > max ? row.id : max), 0);
    const attempt = randomUUID();

    let markFirstInserted!: () => void;
    const firstInserted = new Promise<void>((resolve) => {
      markFirstInserted = resolve;
    });
    let allowFirstCommit!: () => void;
    const firstCanCommit = new Promise<void>((resolve) => {
      allowFirstCommit = resolve;
    });
    let tx2Pid: number | null = null;
    let tx2Settled = false;

    const tx1 = db.transaction(async (tx) => {
      await tx
        .update(toolConnections)
        .set({ name: `Concurrent Update 1 ${attempt}`, updatedAt: new Date() })
        .where(eq(toolConnections.id, connectionId));
      const [own] = await tx
        .select({ id: resourceLifecycleEvents.id })
        .from(resourceLifecycleEvents)
        .where(and(runtimeEventScope, gt(resourceLifecycleEvents.id, maxBeforeId)));
      markFirstInserted();
      await firstCanCommit;
      return own?.id ?? null;
    });
    const tx2 = firstInserted.then(() =>
      db.transaction(async (tx) => {
        const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        tx2Pid = Number(row!.pid);
        await tx
          .update(toolConnections)
          .set({ name: `Concurrent Update 2 ${attempt}`, updatedAt: new Date() })
          .where(eq(toolConnections.id, secondConnectionId));
        const own = await tx
          .select({ id: resourceLifecycleEvents.id })
          .from(resourceLifecycleEvents)
          .where(and(runtimeEventScope, gt(resourceLifecycleEvents.id, maxBeforeId)));
        return own.map((event) => event.id);
      }),
    ).finally(() => {
      tx2Settled = true;
    });
    tx1.catch(() => markFirstInserted());
    const bothSettled = Promise.allSettled([tx1, tx2]);

    try {
      await firstInserted;
      let tx2BlockedOnAdvisory = false;
      for (let poll = 0; poll < 500 && !tx2BlockedOnAdvisory && !tx2Settled; poll++) {
        if (tx2Pid !== null) {
          const [activity] = await db.execute<{ wait_event_type: string | null; wait_event: string | null }>(
            sql`SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = ${tx2Pid}`,
          );
          if (activity?.wait_event_type === "Lock" && activity?.wait_event === "advisory") {
            tx2BlockedOnAdvisory = true;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(tx2BlockedOnAdvisory).toBe(true);
      expect(tx2Settled).toBe(false);
      const visibleWhileFirstOpen = await db
        .select({ id: resourceLifecycleEvents.id })
        .from(resourceLifecycleEvents)
        .where(and(runtimeEventScope, gt(resourceLifecycleEvents.id, maxBeforeId)));
      expect(visibleWhileFirstOpen).toEqual([]);
    } finally {
      allowFirstCommit();
      await bothSettled;
    }

    const [firstEventId, secondTxEventIds] = await Promise.all([tx1, tx2]);

    expect(firstEventId).not.toBeNull();
    expect(secondTxEventIds).toContain(firstEventId);
    expect(secondTxEventIds.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...secondTxEventIds)).toBeGreaterThan(firstEventId!);
    const committedEvents = await db
      .select({ id: resourceLifecycleEvents.id })
      .from(resourceLifecycleEvents)
      .where(and(runtimeEventScope, gt(resourceLifecycleEvents.id, maxBeforeId)));
    expect(committedEvents.map((event) => event.id).sort((a, b) => a - b)).toEqual(
      [...secondTxEventIds].sort((a, b) => a - b),
    );
  }, 30_000);
});
