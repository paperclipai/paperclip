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
import { eq } from "drizzle-orm";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import {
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
    expect(queries).toHaveLength(2);
    expect(queries[1]).toMatch(/^with "matching_runs" as/i);

    // Warm read with active plugin: only the single MATERIALIZED CTE query (1 DB round-trip total)
    queries.length = 0;
    const warmPopulated = await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs });
    expect(warmPopulated).toHaveLength(2);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^with "matching_runs" as materialized/i);

    // Preload coalesces with concurrent readIssuePluginChatEmbeds (1 plugins query, not 2)
    clearDeclaredAgentSlotActivationsCache(observed);
    queries.length = 0;
    const [_, coalescedPopulated] = await Promise.all([
      preloadDeclaredAgentSlotActivations(observed, "chatEmbed", cacheTtlMs),
      readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs }),
    ]);
    expect(coalescedPopulated).toHaveLength(2);
    expect(queries.filter((q) => q.includes("->'ui'->'slots'"))).toHaveLength(1);

    // Issue with 0 runs returns [] in 1 CTE query
    const emptyIssueId = randomUUID();
    await db.insert(issues).values({ id: emptyIssueId, companyId, title: "Zero-run issue" });
    queries.length = 0;
    expect(await readIssuePluginChatEmbeds(observed, companyId, emptyIssueId, { cacheTtlMs })).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^with "matching_runs" as materialized/i);

    // TTL expiry: uninstall plugin WITHOUT manual cache clear, verify cache expires after cacheTtlMs
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      clearDeclaredAgentSlotActivationsCache(observed);
      expect(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).toHaveLength(2);

      await db.update(plugins).set({ status: "uninstalled" }).where(eq(plugins.pluginKey, pluginKey));

      // Still inside TTL -> uses cached declarations (no plugins query)
      nowSpy.mockReturnValue(baseNow + cacheTtlMs - 1);
      queries.length = 0;
      expect(await readIssuePluginChatEmbeds(observed, companyId, issueId, { cacheTtlMs })).toHaveLength(2);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatch(/^with "matching_runs" as/i);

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
});
