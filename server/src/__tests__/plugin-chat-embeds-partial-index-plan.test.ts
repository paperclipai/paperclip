import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  plugins,
} from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import {
  clearDeclaredAgentSlotActivationsCache,
  readIssuePluginChatEmbeds,
  readTaskPanelActivations,
  RUNTIME_ACTIVITY_EVENT,
} from "../services/plugin-task-panels.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat_run_events runtime activity partial index query plan and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("plugin-chat-embeds-partial-idx-");
    db = createDb(tempDb.connectionString, { maxConnections: 1 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  it("uses heartbeat_run_events_company_run_runtime_activity_idx in generic plans for chat embeds and task panels with exact parity", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const noiseIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Partial Index Plan Co",
      issuePrefix: "PIP",
    });
    const [agent] = await db
      .insert(agents)
      .values({ companyId, name: "Plan Agent", adapterType: "process" })
      .returning();
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Long-lived chat thread" },
      { id: noiseIssueId, companyId, title: "Noise thread" },
    ]);

    await db.insert(plugins).values({
      pluginKey: "example.plan-embed",
      packageName: "example-plan-embed",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        ui: {
          slots: [
            {
              type: "detailTab",
              id: "desktop-embed",
              entityTypes: ["agent"],
              chatEmbed: {
                activation: { namespace: "example.runtime", activityKey: "desktop.used" },
              },
              taskSidePanel: {
                activation: { namespace: "example.runtime", activityKey: "desktop.used" },
              },
            },
            {
              type: "detailTab",
              id: "browser-embed",
              entityTypes: ["agent"],
              chatEmbed: {
                activation: { namespace: "example.runtime", activityKey: "browser.used" },
              },
            },
          ],
        },
      } as never,
    });

    const targetRuns = Array.from({ length: 6 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      agentId: agent.id,
      invocationSource: "assignment",
      status: idx < 5 ? "succeeded" : "running",
      nativeIssueId: issueId,
      finishedAt: idx < 5 ? new Date(Date.UTC(2026, 4, 1, 0, idx, 0)) : null,
    }));
    const noiseRuns = Array.from({ length: 6 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      agentId: agent.id,
      invocationSource: "assignment",
      status: "succeeded",
      nativeIssueId: noiseIssueId,
      finishedAt: new Date(Date.UTC(2026, 4, 1, 1, idx, 0)),
    }));
    await db.insert(heartbeatRuns).values([...targetRuns, ...noiseRuns]);

    const eventRows: Array<typeof heartbeatRunEvents.$inferInsert> = [];
    for (const run of [...targetRuns, ...noiseRuns]) {
      for (let seq = 1; seq <= 350; seq++) {
        eventRows.push({
          companyId,
          agentId: agent.id,
          runId: run.id,
          seq,
          eventType: seq % 2 === 0 ? "item.delta" : "log.chunk",
          payload: { delta: "x".repeat(48) },
          createdAt: new Date(Date.UTC(2026, 4, 1, 0, 0, seq)),
        });
      }
    }

    const firstMatchTime = new Date("2026-05-01T02:00:01.000Z");
    const secondMatchTime = new Date("2026-05-01T02:00:02.000Z");
    const thirdMatchTime = new Date("2026-05-01T02:00:03.000Z");

    eventRows.push(
      {
        companyId,
        agentId: agent.id,
        runId: targetRuns[0]!.id,
        seq: 351,
        eventType: RUNTIME_ACTIVITY_EVENT,
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: RUNTIME_ACTIVITY_EVENT,
            payload: { namespace: "example.runtime", activityKey: "desktop.used" },
          },
        },
        createdAt: firstMatchTime,
      },
      {
        companyId,
        agentId: agent.id,
        runId: targetRuns[0]!.id,
        seq: 352,
        eventType: RUNTIME_ACTIVITY_EVENT,
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: RUNTIME_ACTIVITY_EVENT,
            payload: { namespace: "example.runtime", activityKey: "desktop.used" },
          },
        },
        createdAt: secondMatchTime,
      },
      {
        companyId,
        agentId: agent.id,
        runId: targetRuns[1]!.id,
        seq: 351,
        eventType: RUNTIME_ACTIVITY_EVENT,
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: RUNTIME_ACTIVITY_EVENT,
            payload: { namespace: "example.runtime", activityKey: "browser.used" },
          },
        },
        createdAt: thirdMatchTime,
      },
      {
        companyId,
        agentId: agent.id,
        runId: targetRuns[2]!.id,
        seq: 351,
        eventType: RUNTIME_ACTIVITY_EVENT,
        payload: {
          prpEvent: {
            sourceKind: "control_plane",
            eventType: RUNTIME_ACTIVITY_EVENT,
            payload: { namespace: "example.runtime", activityKey: "desktop.used" },
          },
        },
        createdAt: thirdMatchTime,
      },
      {
        companyId,
        agentId: agent.id,
        runId: targetRuns[3]!.id,
        seq: 351,
        eventType: RUNTIME_ACTIVITY_EVENT,
        payload: {
          prpEvent: {
            sourceKind: "runner",
            eventType: RUNTIME_ACTIVITY_EVENT,
            payload: { namespace: "example.runtime", activityKey: "undeclared.used" },
          },
        },
        createdAt: thirdMatchTime,
      },
    );

    for (let i = 0; i < eventRows.length; i += 500) {
      await db.insert(heartbeatRunEvents).values(eventRows.slice(i, i + 500));
    }
    await db.execute(sql`ANALYZE heartbeat_runs`);
    await db.execute(sql`ANALYZE heartbeat_run_events`);

    clearDeclaredAgentSlotActivationsCache(db);

    const { result: embeds, queries: embedQueries } = await captureClientQueries(db, () =>
      readIssuePluginChatEmbeds(db, companyId, issueId, { cacheTtlMs: 0 }),
    );
    expect(embeds).toEqual([
      {
        runId: targetRuns[0]!.id,
        agentId: agent.id,
        pluginKey: "example.plan-embed",
        slotId: "desktop-embed",
        lastSeq: 352,
        recordedAt: secondMatchTime.toISOString(),
      },
      {
        runId: targetRuns[1]!.id,
        agentId: agent.id,
        pluginKey: "example.plan-embed",
        slotId: "browser-embed",
        lastSeq: 351,
        recordedAt: thirdMatchTime.toISOString(),
      },
    ]);

    const embedEventsQuery = embedQueries.find((q) => q.query.includes('"heartbeat_run_events"'));
    expect(embedEventsQuery).toBeDefined();
    expect(embedEventsQuery!.query).toContain("'runtime.activity.recorded'");

    const embedPlanNodes = await explainGenericPlan(db, embedEventsQuery!);
    const embedEventScans = embedPlanNodes.filter((n) => n.relation === "heartbeat_run_events");
    expect(embedEventScans.length).toBeGreaterThan(0);
    expect(
      embedEventScans.some((n) => n.index === "heartbeat_run_events_company_run_runtime_activity_idx"),
    ).toBe(true);
    expect(embedEventScans.some((n) => n.type === "Seq Scan")).toBe(false);

    const { result: panelActivations, queries: panelQueries } = await captureClientQueries(db, () =>
      readTaskPanelActivations(db, companyId, targetRuns[0]!.id, { cacheTtlMs: 0 }),
    );
    expect(panelActivations).toEqual([
      { pluginKey: "example.plan-embed", slotId: "desktop-embed" },
    ]);

    const panelEventsQuery = panelQueries.find((q) => q.query.includes('"heartbeat_run_events"'));
    expect(panelEventsQuery).toBeDefined();
    expect(panelEventsQuery!.query).toContain("'runtime.activity.recorded'");

    const panelPlanNodes = await explainGenericPlan(db, panelEventsQuery!);
    const panelEventScans = panelPlanNodes.filter((n) => n.relation === "heartbeat_run_events");
    expect(panelEventScans.length).toBeGreaterThan(0);
    expect(
      panelEventScans.some((n) => n.index === "heartbeat_run_events_company_run_runtime_activity_idx"),
    ).toBe(true);
    expect(panelEventScans.some((n) => n.type === "Seq Scan")).toBe(false);
  }, 60_000);
});
