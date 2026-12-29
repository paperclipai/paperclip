import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  externalObjectMentions,
  externalObjects,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  plugins,
  type Db,
} from "@paperclipai/db";
import * as schema from "@paperclipai/db/schema/index";
import { eq, sql } from "drizzle-orm";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import {
  buildIssuePluginChatEmbedsEventsQuery,
  clearDeclaredAgentSlotActivationsCache,
  DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS,
  preloadDeclaredAgentSlotActivations,
  readIssuePluginChatEmbeds,
} from "../services/plugin-task-panels.js";
import { externalObjectService } from "../services/external-objects.js";

describe("plugin-chat-embeds and external-objects performance regressions", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: Db;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("perf-embeds-extobj-");
    db = createDb(temporary.connectionString);
  }, 120_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  function createObservedDb() {
    const queries: string[] = [];
    const observed = drizzle(db.$client, {
      schema,
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    }) as Db;
    return { observed, queries };
  }

  it("projects only manifest slots, short-circuits warm 0-plugin chat-embed reads in 0 DB queries, and folds active reads into a single CTE query", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Embeds Perf Co",
      issuePrefix: "EMB",
    });
    const [agentA] = await db
      .insert(agents)
      .values({ companyId, name: "Agent A", adapterType: "process" })
      .returning();
    const [agentB] = await db
      .insert(agents)
      .values({ companyId, name: "Agent B", adapterType: "process" })
      .returning();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Embed perf task" });

    const { observed, queries } = createObservedDb();
    const cacheTtlMs = DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS;

    expect(cacheTtlMs).toBeGreaterThanOrEqual(60_000);

    // Cold read with 0 chatEmbed plugins: 1 lean plugins query projecting only ->'ui'->'slots'
    queries.length = 0;
    const coldEmpty = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(coldEmpty).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("manifest_json");
    expect(queries[0]).toContain("->'ui'->'slots'");
    expect(queries[0]).not.toMatch(/"plugins"\."manifest_json"(?!\s*->)/);

    // Warm read with 0 chatEmbed plugins: 0 DB queries!
    queries.length = 0;
    const warmEmpty = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(warmEmpty).toEqual([]);
    expect(queries).toHaveLength(0);

    // Install a chatEmbed plugin and seed runs across issueId + contextSnapshot->>'issueId'
    const pluginKey = `example.chat-embed-perf-${randomUUID().slice(0, 8)}`;
    await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        ui: {
          slots: [
            {
              type: "detailTab",
              id: "desktop",
              entityTypes: ["agent"],
              chatEmbed: {
                availabilityPath: "/agents/:entityId/desktop/availability",
                activation: { namespace: "example.perf", activityKey: "desktop.used" },
                preferInline: true,
              },
            },
          ],
        },
      } as never,
    });
    const [run1] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId: agentA.id, scopeKind: "issue", issueId, status: "succeeded" })
      .returning();
    const [run2] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agentB.id,
        scopeKind: "issue",
        contextSnapshot: { issueId },
        status: "running",
      })
      .returning();

    await db.insert(heartbeatRunEvents).values([
      {
        companyId,
        agentId: agentA.id,
        runId: run1.id,
        seq: 2,
        eventType: "runtime.activity.recorded",
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: "runtime.activity.recorded",
            payload: { namespace: "example.perf", activityKey: "desktop.used" },
          },
        },
      },
      {
        companyId,
        agentId: agentB.id,
        runId: run2.id,
        seq: 5,
        eventType: "runtime.activity.recorded",
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: "runtime.activity.recorded",
            payload: { namespace: "example.perf", activityKey: "desktop.used" },
          },
        },
      },
    ]);

    // Clear cache so the newly installed plugin is picked up
    clearDeclaredAgentSlotActivationsCache(observed);

    // Cold read with active plugin: 1 plugins query + 1 single CTE query (not 2 separate run + event queries)
    queries.length = 0;
    const coldPopulated = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });

    expect(coldPopulated.map(({ runId, agentId, pluginKey: pk, slotId, lastSeq }) => ({
      runId,
      agentId,
      pluginKey: pk,
      slotId,
      lastSeq,
    }))).toEqual([
      { runId: run1.id, agentId: agentA.id, pluginKey, slotId: "desktop", lastSeq: 2 },
      { runId: run2.id, agentId: agentB.id, pluginKey, slotId: "desktop", lastSeq: 5 },
    ]);
    expect(queries).toHaveLength(3);
    expect(queries[1]).toContain('"heartbeat_runs"');
    expect(queries[2]).toContain('"heartbeat_run_events"');

    queries.length = 0;
    const warmPopulated = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(warmPopulated).toHaveLength(2);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain('"heartbeat_runs"');
    expect(queries[1]).toContain('"heartbeat_run_events"');

    clearDeclaredAgentSlotActivationsCache(observed);
    queries.length = 0;
    const [_, coalescedPopulated] = await Promise.all([
      preloadDeclaredAgentSlotActivations(observed, "chatEmbed", cacheTtlMs),
      readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs }),
    ]);
    expect(coalescedPopulated).toHaveLength(2);
    expect(queries.filter((q) => q.includes("->'ui'->'slots'"))).toHaveLength(1);

    const emptyIssueId = randomUUID();
    await db.insert(issues).values({ id: emptyIssueId, companyId, title: "Zero-run issue" });
    queries.length = 0;
    expect(await readIssuePluginChatEmbeds(observed, companyId, emptyIssueId, { cacheTtlMs })).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('"heartbeat_runs"');

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      clearDeclaredAgentSlotActivationsCache(observed);
      expect(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).toHaveLength(2);

      await db.update(plugins).set({ status: "uninstalled" }).where(eq(plugins.pluginKey, pluginKey));

      nowSpy.mockReturnValue(baseNow + cacheTtlMs - 1);
      queries.length = 0;
      expect(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).toHaveLength(2);
      expect(queries).toHaveLength(2);
      expect(queries[0]).toContain('"heartbeat_runs"');

      // Past TTL -> re-queries plugins and observes the uninstall (0 CTE queries)
      nowSpy.mockReturnValue(baseNow + cacheTtlMs + 1);
      queries.length = 0;
      expect(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).toEqual([]);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("->'ui'->'slots'");
    } finally {
      nowSpy.mockRestore();
      clearDeclaredAgentSlotActivationsCache(observed);
    }
  });

  it("reads external-objects.listForIssue with lean issue projection, single joined data query, and exact disabled/404 precedence", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "External Objects Perf Co",
      issuePrefix: "EXT",
    });
    const issueWithMentionsId = randomUUID();
    const issueWithoutMentionsId = randomUUID();
    const missingIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: issueWithMentionsId,
        companyId,
        title: "Huge title ".repeat(10),
        description: "Huge description ".repeat(500),
      },
      {
        id: issueWithoutMentionsId,
        companyId,
        title: "Empty mentions issue",
      },
    ]);

    const objectId = randomUUID();
    await db.insert(externalObjects).values({
      id: objectId,
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "owner/repo#42",
      sanitizedCanonicalUrl: "https://github.com/owner/repo/pull/42",
      canonicalIdentityHash: `hash-${objectId}`,
      displayKey: "#42",
      displayTitle: "Perf PR",
      statusKey: "open",
      statusLabel: "Open",
      statusCategory: "open",
      statusTone: "info",
      liveness: "fresh",
      isTerminal: false,
      refreshToken: randomUUID(),
    });
    await db.insert(externalObjectMentions).values({
      companyId,
      sourceIssueId: issueWithMentionsId,
      sourceKind: "description",
      objectId,
      sanitizedDisplayUrl: "https://github.com/owner/repo/pull/42",
      canonicalIdentityHash: `hash-${objectId}`,
      providerKey: "github",
      objectType: "pull_request",
      confidence: "exact",
    });

    const { observed, queries } = createObservedDb();

    // 1. Static enabled: false -> 0 DB queries
    const staticDisabledSvc = externalObjectService(observed, { github: false, enabled: false });
    queries.length = 0;
    expect(await staticDisabledSvc.listForIssue(missingIssueId)).toEqual([]);
    expect(queries).toHaveLength(0);

    // 2. Async enabled: () => false on missing issue -> returns [] (does NOT throw 404)
    const asyncDisabledSvc = externalObjectService(observed, {
      github: false,
      enabled: async () => false,
    });
    expect(await asyncDisabledSvc.listForIssue(missingIssueId)).toEqual([]);

    // 3. Enabled on missing issue -> throws 404
    const enabledSvc = externalObjectService(observed, {
      github: false,
      enabled: async () => true,
    });
    await expect(enabledSvc.listForIssue(missingIssueId)).rejects.toMatchObject({ status: 404 });

    // 4. Enabled on issue without mentions -> 1 single lean query, returns []
    queries.length = 0;
    expect(await enabledSvc.listForIssue(issueWithoutMentionsId)).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('"issues"."title"');
    expect(queries[0]).not.toContain('"issues"."description"');

    // 5. Enabled on issue with mentions -> 1 single lean query, returns grouped object without refreshToken
    queries.length = 0;
    const groups = await enabledSvc.listForIssue(issueWithMentionsId);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('"issues"."title"');
    expect(queries[0]).not.toContain('"issues"."description"');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.mentionCount).toBe(1);
    expect(groups[0]?.object?.id).toBe(objectId);
    expect(groups[0]?.object).not.toHaveProperty("refreshToken");
  });

  it("uses per-run index probing via LATERAL and skips cached settled runs on warm multi-run chat-embed reads with exact parity", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "MultiRun Embeds Co",
      issuePrefix: "MRE",
    });
    const [agent] = await db
      .insert(agents)
      .values({ companyId, name: "MultiRun Agent", adapterType: "process" })
      .returning();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Multi-run target" },
      { id: otherIssueId, companyId, title: "Other task noise" },
    ]);

    const pluginKey = `example.multi-run-${randomUUID().slice(0, 8)}`;
    await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        ui: {
          slots: [
            {
              type: "detailTab",
              id: "desktop",
              entityTypes: ["agent"],
              chatEmbed: {
                availabilityPath: "/agents/:entityId/desktop/availability",
                activation: { namespace: "example.multirun", activityKey: "desktop.used" },
                preferInline: true,
              },
            },
          ],
        },
      } as never,
    });

    const settledRuns = await db
      .insert(heartbeatRuns)
      .values(
        Array.from({ length: 16 }, () => ({
          companyId,
          agentId: agent.id,
          scopeKind: "issue" as const,
          issueId,
          status: "succeeded",
          finishedAt: new Date("2026-01-01T00:00:00.000Z"),
        })),
      )
      .returning({ id: heartbeatRuns.id });
    const [activeRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        scopeKind: "issue",
        issueId,
        status: "running",
      })
      .returning({ id: heartbeatRuns.id });
    const noiseRuns = await db
      .insert(heartbeatRuns)
      .values(
        Array.from({ length: 24 }, () => ({
          companyId,
          agentId: agent.id,
          scopeKind: "issue" as const,
          issueId: otherIssueId,
          status: "succeeded",
          finishedAt: new Date("2026-01-01T00:00:00.000Z"),
        })),
      )
      .returning({ id: heartbeatRuns.id });

    const eventRows: Array<typeof heartbeatRunEvents.$inferInsert> = [];
    for (const [idx, run] of settledRuns.entries()) {
      for (let seq = 1; seq <= 30; seq++) {
        eventRows.push({
          companyId,
          agentId: agent.id,
          runId: run.id,
          seq,
          eventType: idx < 2 && seq === 30 ? "runtime.activity.recorded" : "item.delta",
          payload: idx < 2 && seq === 30
            ? {
                prpEvent: {
                  sourceKind: "runner",
                  eventType: "runtime.activity.recorded",
                  payload: { namespace: "example.multirun", activityKey: "desktop.used" },
                },
              }
            : { delta: "x".repeat(64) },
        });
      }
    }
    for (const run of noiseRuns) {
      for (let seq = 1; seq <= 30; seq++) {
        eventRows.push({
          companyId,
          agentId: agent.id,
          runId: run.id,
          seq,
          eventType: "item.delta",
          payload: { delta: "n".repeat(64) },
        });
      }
    }
    for (let i = 0; i < eventRows.length; i += 500) {
      await db.insert(heartbeatRunEvents).values(eventRows.slice(i, i + 500));
    }
    await db.execute(sql`ANALYZE heartbeat_runs`);
    await db.execute(sql`ANALYZE heartbeat_run_events`);

    const { observed, queries } = createObservedDb();
    clearDeclaredAgentSlotActivationsCache(observed);
    const cacheTtlMs = DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS;

    const uncachedBaseline = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs: 0 });
    expect(uncachedBaseline).toHaveLength(2);

    clearDeclaredAgentSlotActivationsCache(observed);
    queries.length = 0;
    const coldCached = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(coldCached).toEqual(uncachedBaseline);
    expect(queries.filter((q) => q.includes('"heartbeat_run_events"'))).toHaveLength(1);

    const explainSql = buildIssuePluginChatEmbedsEventsQuery(
      companyId,
      [...settledRuns, activeRun].map((run) => ({ id: run.id, agentId: agent.id })),
      [{ namespace: "example.multirun", activityKey: "desktop.used" }],
    );
    const explainRows = await db.execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN (ANALYZE, BUFFERS) ${explainSql}`,
    );
    const planText = explainRows.map((row) => Object.values(row)[0]).join("\n");
    expect(planText).toMatch(/Index Scan|Bitmap Index Scan/i);
    expect(planText).not.toMatch(/Seq Scan on heartbeat_run_events/i);

    queries.length = 0;
    const warmCached = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(warmCached).toEqual(uncachedBaseline);
    expect(queries.filter((q) => q.includes('"heartbeat_run_events"'))).toHaveLength(1);

    await db.insert(heartbeatRunEvents).values({
      companyId,
      agentId: agent.id,
      runId: activeRun.id,
      seq: 1,
      eventType: "runtime.activity.recorded",
      payload: {
        prpEvent: {
          sourceKind: "runner",
          eventType: "runtime.activity.recorded",
          payload: { namespace: "example.multirun", activityKey: "desktop.used" },
        },
      },
    });

    queries.length = 0;
    const warmAfterActiveEvent = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    const freshAfterActiveEvent = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs: 0 });
    expect(warmAfterActiveEvent).toEqual(freshAfterActiveEvent);
    expect(warmAfterActiveEvent.map((e) => e.runId)).toContain(activeRun.id);

    const deletedRunId = settledRuns[0]!.id;
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, deletedRunId));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, deletedRunId));
    const warmAfterDelete = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(warmAfterDelete.map((e) => e.runId)).not.toContain(deletedRunId);
    expect(warmAfterDelete).toEqual(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs: 0 }));

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      clearDeclaredAgentSlotActivationsCache(observed);
      const lateTargetRunId = settledRuns[3]!.id;
      expect((await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).map((e) => e.runId)).not.toContain(lateTargetRunId);

      await db.insert(heartbeatRunEvents).values({
        companyId,
        agentId: agent.id,
        runId: lateTargetRunId,
        seq: 31,
        eventType: "runtime.activity.recorded",
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: "runtime.activity.recorded",
            payload: { namespace: "example.multirun", activityKey: "desktop.used" },
          },
        },
      });

      nowSpy.mockReturnValue(baseNow + cacheTtlMs - 1_000);
      expect((await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).map((e) => e.runId)).not.toContain(lateTargetRunId);

      nowSpy.mockReturnValue(baseNow + cacheTtlMs + 1);
      const afterExpiry = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
      expect(afterExpiry.map((e) => e.runId)).toContain(lateTargetRunId);
    } finally {
      nowSpy.mockRestore();
    }

    const largeIssueId = randomUUID();
    await db.insert(issues).values({ id: largeIssueId, companyId, title: "Over 1500 settled runs" });
    for (let batchStart = 0; batchStart < 1500; batchStart += 500) {
      await db.insert(heartbeatRuns).values(
        Array.from({ length: 500 }, () => ({
          companyId,
          agentId: agent.id,
          scopeKind: "issue" as const,
          issueId: largeIssueId,
          status: "succeeded",
          finishedAt: new Date("2026-01-01T00:00:00.000Z"),
        })),
      );
    }
    clearDeclaredAgentSlotActivationsCache(observed);
    queries.length = 0;
    expect(await readIssuePluginChatEmbeds(observed, companyId, largeIssueId, { cacheTtlMs })).toEqual([]);
    expect(queries.filter((q) => q.includes('"heartbeat_run_events"'))).toHaveLength(1);
    expect(queries.filter((q) => q.includes('"heartbeat_runs"') || q.includes('"heartbeat_run_events"'))).toHaveLength(2);

    queries.length = 0;
    expect(await readIssuePluginChatEmbeds(observed, companyId, largeIssueId, { cacheTtlMs })).toEqual([]);
    expect(queries.filter((q) => q.includes('"heartbeat_run_events"'))).toHaveLength(0);

    clearDeclaredAgentSlotActivationsCache(observed);
  });

  it("preserves PostgreSQL microsecond ordering across same-millisecond cross-run events for both fresh and cached settled runs", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Microsecond Order Co",
      issuePrefix: "MIC",
    });
    const [agentA] = await db
      .insert(agents)
      .values({ companyId, name: "Agent A", adapterType: "process" })
      .returning();
    const [agentB] = await db
      .insert(agents)
      .values({ companyId, name: "Agent B", adapterType: "process" })
      .returning();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Same-ms ordering" });

    const pluginKey = `example.microsecond-${randomUUID().slice(0, 8)}`;
    await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        ui: {
          slots: [
            {
              type: "detailTab",
              id: "desktop",
              entityTypes: ["agent"],
              chatEmbed: {
                availabilityPath: "/agents/:entityId/desktop/availability",
                activation: { namespace: "example.micro", activityKey: "desktop.used" },
                preferInline: true,
              },
            },
            {
              type: "detailTab",
              id: "browser",
              entityTypes: ["agent"],
              chatEmbed: {
                availabilityPath: "/agents/:entityId/browser/availability",
                activation: { namespace: "example.micro", activityKey: "view.opened" },
                preferInline: true,
              },
            },
          ],
        },
      } as never,
    });

    const [run1] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agentA.id,
        scopeKind: "issue",
        issueId,
        status: "succeeded",
        finishedAt: new Date("2026-04-17T01:00:01.000Z"),
      })
      .returning();
    const [run2] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agentB.id,
        scopeKind: "issue",
        issueId,
        status: "running",
      })
      .returning();

    const payloadBrowser = JSON.stringify({
      prpEvent: {
        sourceKind: "runner",
        eventType: "runtime.activity.recorded",
        payload: { namespace: "example.micro", activityKey: "view.opened" },
      },
    });
    const payloadDesktop = JSON.stringify({
      prpEvent: {
        sourceKind: "runner",
        eventType: "runtime.activity.recorded",
        payload: { namespace: "example.micro", activityKey: "desktop.used" },
      },
    });

    await db.execute(sql`
      INSERT INTO heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload, created_at)
      VALUES
        (${companyId}, ${run1.id}, ${agentA.id}, 7, 'runtime.activity.recorded', ${payloadBrowser}::jsonb, '2026-04-17T01:00:00.123400Z'::timestamptz),
        (${companyId}, ${run2.id}, ${agentB.id}, 2, 'runtime.activity.recorded', ${payloadDesktop}::jsonb, '2026-04-17T01:00:00.123800Z'::timestamptz)
    `);

    const expectedOrder = [
      { runId: run1.id, slotId: "browser", lastSeq: 7, recordedAt: "2026-04-17T01:00:00.123Z" },
      { runId: run2.id, slotId: "desktop", lastSeq: 2, recordedAt: "2026-04-17T01:00:00.123Z" },
    ];
    const project = (embeds: Awaited<ReturnType<typeof readIssuePluginChatEmbeds>>) =>
      embeds.map(({ runId, slotId, lastSeq, recordedAt }) => ({ runId, slotId, lastSeq, recordedAt }));

    const { observed } = createObservedDb();
    clearDeclaredAgentSlotActivationsCache(observed);
    const cacheTtlMs = DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS;

    const uncached = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs: 0 });
    expect(project(uncached)).toEqual(expectedOrder);

    const coldCached = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(project(coldCached)).toEqual(expectedOrder);

    const warmCached = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(project(warmCached)).toEqual(expectedOrder);

    clearDeclaredAgentSlotActivationsCache(observed);
  });
});
