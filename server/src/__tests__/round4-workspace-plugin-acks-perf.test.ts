import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  companies,
  completionContracts,
  costEvents,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  pluginLifecycleAcknowledgments,
  pluginLifecycleResourceCursors,
  plugins,
  resourceLifecycleEvents,
  toolApplications,
  toolConnections,
  workspaceOperations,
} from "@paperclipai/db";
import { pendingNativeRecoveryNotices } from "../services/native-runtime/native-recovery-notices.js";
import { pluginLifecycleInbox } from "../services/plugin-lifecycle-inbox.js";
import { workspaceOperationService } from "../services/workspace-operations.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 120_000 });

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
};

function collectPlanNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectPlanNodes(child, out);
  }
  return out;
}

describe("Round 4 workspace_operations, plugin_lifecycle_acknowledgments, and consolidated partial indexes", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let runId: string;
  let sampleWorkspaceId: string;
  let endpointId: string;
  let conversationId: string;
  let deliveryId: string;

  async function explainJson(query: ReturnType<typeof sql>): Promise<PlanNode[]> {
    const rows = await db.execute<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    );
    const root = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(root).toBeDefined();
    return collectPlanNodes(root!);
  }

  async function readTableSeqScans(relname: string): Promise<{ seqScan: number; seqTupRead: number }> {
    await db.execute(sql`select pg_stat_force_next_flush()`);
    await db.execute(sql`select pg_stat_clear_snapshot()`);
    const rows = await db.execute<{ seq_scan: string | number; seq_tup_read: string | number }>(sql`
      SELECT seq_scan, seq_tup_read
      FROM pg_stat_user_tables
      WHERE relname = ${relname}
    `);
    return {
      seqScan: Number(rows[0]?.seq_scan ?? 0),
      seqTupRead: Number(rows[0]?.seq_tup_read ?? 0),
    };
  }

  /**
   * Positive control for zero-seq-scan assertions: force a real sequential scan
   * on the same connection and prove `pg_stat_user_tables.seq_scan` increments.
   */
  async function assertSeqScanCounterActive(relname: "workspace_operations" | "plugin_lifecycle_acknowledgments") {
    const before = await readTableSeqScans(relname);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      await tx.execute(sql`SET LOCAL enable_indexonlyscan = off`);
      await tx.execute(
        relname === "workspace_operations"
          ? sql`SELECT count(*) FROM workspace_operations`
          : sql`SELECT count(*) FROM plugin_lifecycle_acknowledgments`,
      );
    });
    const after = await readTableSeqScans(relname);
    expect(after.seqScan - before.seqScan, `positive control seq_scan on ${relname}`).toBeGreaterThanOrEqual(1);
  }

  beforeAll(async () => {
    process.env.DATABASE_POOL_MAX = "1";
    process.env.DATABASE_PREPARED_STATEMENTS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-r4-ws-plugin-acks-");
    db = createDb(tempDb.connectionString);

    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Round 4 Perf Co",
      issuePrefix: "R4P",
      status: "active",
    });

    agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "R4 Perf Agent",
      adapterType: "process",
    });

    issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "R4 Perf Issue",
      status: "todo",
      priority: "medium",
      issueNumber: 1,
      identifier: "R4P-1",
    });

    const contractId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "warn",
      contractJson: {},
      canonicalSha256: "a".repeat(64),
      createdByActorType: "system",
      createdByActorId: "r4-test",
    });

    runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: issueId,
      nativePhase: "committed",
      completionContractId: contractId,
    });

    const resultId = randomUUID();
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId,
      runId,
      issueId,
      completionContractId: contractId,
      serverFingerprint: "r4-fp",
      canonicalSha256: "b".repeat(64),
      schemaStatus: "accepted",
      resultJson: { status: "completed", summary: "ok" },
    });

    await db.insert(nativeRunFinalizations).values({
      companyId,
      issueId,
      runId,
      resultId,
      phase: "committed",
    });

    const workspaceIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      const id = randomUUID();
      workspaceIds.push(id);
      await db.insert(executionWorkspaces).values({
        id,
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: `R4 Workspace ${i}`,
        status: "active",
        providerType: "cloud_sandbox",
      });
    }
    sampleWorkspaceId = workspaceIds[0]!;

    // Seed 2,000 historical workspace_operations including 400 failed+uncertain rows
    // that pollute workspace_operations_active_or_uncertain_id_idx.
    for (let batch = 0; batch < 5; batch++) {
      const rows = Array.from({ length: 400 }, (_, idx) => {
        const n = batch * 400 + idx;
        return {
          id: randomUUID(),
          companyId,
          executionWorkspaceId: workspaceIds[n % workspaceIds.length]!,
          phase: n % 20 === 0 ? "remote_workspace_migration" : "workspace_finalize",
          status: n < 400 ? "failed" : "succeeded",
          metadata: n < 400 ? { uncertain: true, seq: n } : { seq: n },
          finishedAt: new Date(Date.now() - 60_000 - n * 1000),
        };
      });
      await db.insert(workspaceOperations).values(rows);
    }

    // Seed chat_actions and cost_events for consolidated partial index verification.
    const [appRow] = await db
      .insert(toolApplications)
      .values({ companyId, name: "R4 Slack", type: "chat" })
      .returning();
    const connId = randomUUID();
    await db.insert(toolConnections).values({
      id: connId,
      companyId,
      applicationId: appRow!.id,
      uid: connId,
      name: "R4 Slack",
      transport: "chat_sdk",
      connectionPurpose: "channel",
    });
    endpointId = randomUUID();
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId: connId,
      provider: "slack",
      publicId: endpointId,
      assignedAgentId: agentId,
      status: "active",
    });
    conversationId = randomUUID();
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      externalConversationId: "C-R4",
      externalThreadId: "T-R4",
      externalLabel: "#r4",
      issueId,
      state: "active",
      sessionGeneration: 1,
    });
    deliveryId = randomUUID();
    await db.insert(chatDeliveries).values({
      id: deliveryId,
      companyId,
      endpointId,
      conversationId,
      providerEventId: "evt-r4",
      deduplicationKey: "dedup-r4",
      eventKind: "message",
      state: "processed",
      normalizedEvent: {},
    });

    for (let batch = 0; batch < 4; batch++) {
      const rows = Array.from({ length: 250 }, (_, idx) => {
        const n = batch * 250 + idx;
        return {
          id: randomUUID(),
          companyId,
          endpointId,
          conversationId,
          deliveryId: n === 0 ? deliveryId : null,
          kind: (n === 1 ? "failed_run_retry" : n === 2 ? "question_answer" : "inbound_wakeup") as
            | "failed_run_retry"
            | "question_answer"
            | "inbound_wakeup",
          providerActionId: `r4-action-${n}`,
          status: (n === 1 ? "issued" : "processed") as "issued" | "processed",
          payload: { seq: n },
        };
      });
      await db.insert(chatActions).values(rows);
    }

    for (let batch = 0; batch < 4; batch++) {
      const rows = Array.from({ length: 250 }, (_, idx) => {
        const n = batch * 250 + idx;
        return {
          id: randomUUID(),
          companyId,
          agentId,
          issueId: n === 0 ? issueId : null,
          provider: "openai",
          model: "gpt-5",
          costCents: 1,
          occurredAt: new Date(Date.now() - n * 1000),
        };
      });
      await db.insert(costEvents).values(rows);
    }

    await db.execute(sql`ANALYZE workspace_operations`);
    await db.execute(sql`ANALYZE chat_actions`);
    await db.execute(sql`ANALYZE cost_events`);
    await db.execute(sql`SET plan_cache_mode = force_generic_plan`);
  });

  afterAll(async () => {
    await tempDb.cleanup();
  });

  it("uses workspace_operations_company_run_started_idx for recoveredWorkspaceFinalizationNotice without ::text cast", async () => {
    const opId = randomUUID();
    const actionId = randomUUID();
    await db.insert(workspaceOperations).values({
      id: opId,
      companyId,
      executionWorkspaceId: sampleWorkspaceId,
      heartbeatRunId: runId,
      issueId,
      phase: "workspace_finalize",
      status: "succeeded",
      finishedAt: new Date(),
    });
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      cause: "workspace_finalization_failed",
      fingerprint: "r4-fp",
      status: "active",
      evidence: { runId },
      nextAction: "retry",
      wakePolicy: { kind: "none" },
    });

    try {
      const nodes = await explainJson(sql`
        SELECT 1 FROM workspace_operations op
        WHERE op.company_id = ${companyId}::uuid
          AND op.issue_id = ${issueId}::uuid
          AND op.heartbeat_run_id = ${runId}::uuid
          AND op.phase = 'workspace_finalize'
          AND op.status = 'succeeded'
      `);
      expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "workspace_operations")).toBe(false);
      expect(nodes.some((n) => n["Index Name"] === "workspace_operations_company_run_started_idx")).toBe(true);

      await assertSeqScanCounterActive("workspace_operations");
      const before = await readTableSeqScans("workspace_operations");
      const notices = await pendingNativeRecoveryNotices(db, { companyId, issueId, runId });
      const after = await readTableSeqScans("workspace_operations");
      expect(notices).toEqual([{ id: runId, companyId, issueId }]);
      expect(after.seqScan - before.seqScan).toBe(0);
    } finally {
      await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      await db.delete(workspaceOperations).where(eq(workspaceOperations.id, opId));
    }
  });

  it("uses workspace_operations_active_status_id_idx for combined holdsStampedWorkSql and sweepRuntimeControlOperations even with uncertain rows", async () => {
    const bootId = randomUUID();
    const holdsQuery = sql`
      SELECT EXISTS (
        SELECT 1 FROM workspace_operations
        WHERE status IN ('running', 'pending') AND (
          metadata->'finalizeOwner'->>'bootId' = ${bootId}
          OR (status = 'running' AND metadata->'commandOwner'->>'bootId' = ${bootId})
          OR (phase = 'remote_workspace_snapshot' AND EXISTS (
            SELECT 1 FROM jsonb_each(
              CASE WHEN jsonb_typeof(metadata#>'{saveWork,owners}') = 'object'
                THEN metadata#>'{saveWork,owners}' ELSE '{}'::jsonb END
            ) AS save_owner(invocation_id, stamp)
            WHERE save_owner.stamp->>'bootId' = ${bootId}
          ))
        )
      ) AS holds
    `;
    const nodes = await explainJson(holdsQuery);
    const wsNodes = nodes.filter((n) => n["Relation Name"] === "workspace_operations");
    expect(wsNodes).toHaveLength(1);
    expect(wsNodes[0]!["Node Type"]).not.toBe("Seq Scan");
    expect(wsNodes[0]!["Index Name"]).toBe("workspace_operations_active_status_id_idx");
    expect(wsNodes[0]!["Actual Rows"]).toBe(0);

    // Verify all 3 ownership stamps still evaluate true via the combined EXISTS.
    for (const variant of [
      { phase: "workspace_finalize", status: "pending", metadata: { finalizeOwner: { bootId } } },
      { phase: "workspace_provision", status: "running", metadata: { commandOwner: { bootId } } },
      {
        phase: "remote_workspace_snapshot",
        status: "running",
        metadata: { saveWork: { owners: { inv1: { bootId } } } },
      },
    ]) {
      const id = randomUUID();
      await db.insert(workspaceOperations).values({
        id,
        companyId,
        executionWorkspaceId: sampleWorkspaceId,
        ...variant,
      });
      try {
        const [row] = await db.execute<{ holds: boolean }>(holdsQuery);
        expect(row?.holds).toBe(true);
      } finally {
        await db.delete(workspaceOperations).where(eq(workspaceOperations.id, id));
      }
    }

    // Verify company-scoped sweepRuntimeControlOperations uses an index with 0 seq scans.
    await assertSeqScanCounterActive("workspace_operations");
    const svc = workspaceOperationService(db);
    const before = await readTableSeqScans("workspace_operations");
    await svc.assertRuntimeControlAvailable({
      companyId,
      executionWorkspaceId: sampleWorkspaceId,
      action: "start",
    });
    const after = await readTableSeqScans("workspace_operations");
    expect(after.seqScan - before.seqScan).toBe(0);

    const sweepNodes = await explainJson(sql`
      SELECT id FROM workspace_operations
      WHERE status = 'running'
        AND company_id = ${companyId}::uuid
        AND execution_workspace_id = ${sampleWorkspaceId}::uuid
    `);
    expect(sweepNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "workspace_operations")).toBe(false);
    expect(
      sweepNodes.some(
        (n) =>
          n["Index Name"] === "workspace_operations_active_status_id_idx" ||
          n["Index Name"] === "workspace_operations_company_workspace_started_idx",
      ),
    ).toBe(true);
  });

  it("uses PK range scan (zero Seq Scan) on plugin_lifecycle_acknowledgments and prunes settled acks while preserving exact inbox semantics", async () => {
    const pluginCompanyId = randomUUID();
    await db.insert(companies).values({
      id: pluginCompanyId,
      name: "R4 Plugin Inbox Co",
      issuePrefix: "R4I",
      status: "active",
    });
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: `r4-perf-plugin-${pluginId.slice(0, 8)}`,
      packageName: "@paperclipai/r4-perf-plugin",
      version: "0.0.1",
      status: "ready",
      manifestJson: { resourceLifecycle: ["agent_runtime"], capabilities: ["events.subscribe"] } as never,
    });

    const settledResourceId = randomUUID();
    const outOfOrderResourceId = randomUUID();

    // Seed 2,300 historical settled events + 2,300 historical ack rows for this plugin.
    const historicalIds: number[] = [];
    for (let batch = 0; batch < 23; batch++) {
      const inserted = await db
        .insert(resourceLifecycleEvents)
        .values(
          Array.from({ length: 100 }, () => ({
            companyId: pluginCompanyId,
            resourceType: "agent_runtime" as const,
            resourceId: settledResourceId,
            action: "update" as const,
          })),
        )
        .returning({ id: resourceLifecycleEvents.id });
      historicalIds.push(...inserted.map((r) => r.id));
    }
    for (let i = 0; i < historicalIds.length; i += 500) {
      await db.insert(pluginLifecycleAcknowledgments).values(
        historicalIds.slice(i, i + 500).map((eventId) => ({ pluginId, eventId })),
      );
    }
    const maxHistoricalId = historicalIds[historicalIds.length - 1]!;
    await db.insert(pluginLifecycleResourceCursors).values({
      pluginId,
      companyId: pluginCompanyId,
      resourceType: "agent_runtime",
      resourceId: settledResourceId,
      acknowledgedThroughId: maxHistoricalId,
    });

    // Seed an out-of-order late create on a second resource (pause unacked, create acked above cursor).
    const [pauseEvent] = await db
      .insert(resourceLifecycleEvents)
      .values({ companyId: pluginCompanyId, resourceType: "agent", resourceId: outOfOrderResourceId, action: "pause" })
      .returning({ id: resourceLifecycleEvents.id });
    const [lateCreateEvent] = await db
      .insert(resourceLifecycleEvents)
      .values({ companyId: pluginCompanyId, resourceType: "agent", resourceId: outOfOrderResourceId, action: "create" })
      .returning({ id: resourceLifecycleEvents.id });

    // Seed 3 new transitions on settledResourceId above its cursor.
    const newEvents = await db
      .insert(resourceLifecycleEvents)
      .values([
        { companyId: pluginCompanyId, resourceType: "agent_runtime", resourceId: settledResourceId, action: "update" },
        { companyId: pluginCompanyId, resourceType: "agent_runtime", resourceId: settledResourceId, action: "update" },
        { companyId: pluginCompanyId, resourceType: "agent_runtime", resourceId: settledResourceId, action: "update" },
      ])
      .returning({ id: resourceLifecycleEvents.id });

    await db.execute(sql`ANALYZE plugin_lifecycle_acknowledgments`);
    await db.execute(sql`ANALYZE plugin_lifecycle_resource_cursors`);
    await db.execute(sql`ANALYZE resource_lifecycle_events`);

    const inbox = pluginLifecycleInbox(db, pluginId);

    // Acknowledge late create first (out-of-order, so cursor for outOfOrderResourceId stays unset).
    await inbox.acknowledge(pluginCompanyId, String(lateCreateEvent!.id));

    // Verify EXPLAIN on the anti-join with lower-bound predicate uses PK, zero Seq Scan.
    const planNodes = await explainJson(sql`
      SELECT e.id
      FROM resource_lifecycle_events e
      WHERE e.company_id = ${pluginCompanyId}::uuid
        AND e.resource_type = 'agent_runtime'
        AND e.resource_id = ${settledResourceId}::uuid
        AND e.id > ${maxHistoricalId}
        AND e.action <> 'create'
        AND NOT EXISTS (
          SELECT 1 FROM plugin_lifecycle_acknowledgments ack
          WHERE ack.plugin_id = ${pluginId}::uuid
            AND ack.event_id = e.id
            AND ack.event_id > ${maxHistoricalId}
        )
      ORDER BY e.id LIMIT 1
    `);
    expect(
      planNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "plugin_lifecycle_acknowledgments"),
    ).toBe(false);
    expect(
      planNodes.some(
        (n) =>
          n["Index Name"] === "plugin_lifecycle_acknowledgments_plugin_id_event_id_pk" ||
          n["Index Name"] === "plugin_lifecycle_acknowledgments_event_idx",
      ),
    ).toBe(true);

    // Verify live inbox.list() / inbox.hasPending() perform 0 seq scans on plugin_lifecycle_acknowledgments.
    await assertSeqScanCounterActive("plugin_lifecycle_acknowledgments");
    const beforeScans = await readTableSeqScans("plugin_lifecycle_acknowledgments");
    expect(await inbox.hasPending(pluginCompanyId, ["agent_runtime"])).toBe(true);
    const listed = await inbox.list(pluginCompanyId, 50, undefined, ["agent_runtime"]);
    expect(listed.map((e) => Number(e.id))).toEqual([newEvents[0]!.id]);
    const afterScans = await readTableSeqScans("plugin_lifecycle_acknowledgments");
    expect(afterScans.seqScan - beforeScans.seqScan).toBe(0);

    const countAcks = async () => {
      const [row] = await db.execute<{ count: string | number }>(
        sql`SELECT count(*)::int AS count FROM plugin_lifecycle_acknowledgments WHERE plugin_id = ${pluginId}::uuid`,
      );
      return Number(row?.count ?? 0);
    };

    // 2,300 historical + 1 out-of-order lateCreateEvent = 2,301 rows.
    expect(await countAcks()).toBe(2301);

    // 1st cursor advance prunes 1,000 settled rows -> 1,301 remaining (lateCreateEvent preserved!).
    await inbox.acknowledge(pluginCompanyId, String(newEvents[0]!.id));
    expect(await countAcks()).toBe(1301);

    // 2nd cursor advance prunes 1,000 more -> 301 remaining.
    await inbox.acknowledge(pluginCompanyId, String(newEvents[1]!.id));
    expect(await countAcks()).toBe(301);

    // 3rd cursor advance prunes remaining 300 settled rows -> ONLY lateCreateEvent (1 row) remains!
    await inbox.acknowledge(pluginCompanyId, String(newEvents[2]!.id));
    expect(await countAcks()).toBe(1);

    // Out-of-order resource semantics preserved: pause is still deliverable, lateCreate is still acked.
    expect((await inbox.list(pluginCompanyId, 50, undefined, ["agent"])).map((e) => Number(e.id))).toEqual([
      pauseEvent!.id,
    ]);
    await inbox.acknowledge(pluginCompanyId, String(pauseEvent!.id));
    // After pause is acked, cursor is pauseEvent.id (< lateCreateEvent.id), so lateCreateEvent stays acked.
    expect(await inbox.list(pluginCompanyId, 50, undefined, ["agent"])).toEqual([]);
    expect(await inbox.hasPending(pluginCompanyId, ["agent", "agent_runtime"])).toBe(false);
    expect(await countAcks()).toBe(1);

    // Seed 1,100 retained above-cursor late `create` acknowledgments on unrelated resources,
    // plus a resume event on outOfOrderResourceId that moves its cursor past lateCreateEvent.
    const retainedResources = Array.from({ length: 1100 }, () => randomUUID());
    const retainedCreates: number[] = [];
    for (let i = 0; i < retainedResources.length; i += 200) {
      const slice = retainedResources.slice(i, i + 200);
      await db.insert(resourceLifecycleEvents).values(
        slice.map((resourceId) => ({
          companyId: pluginCompanyId,
          resourceType: "agent" as const,
          resourceId,
          action: "pause" as const,
        })),
      );
      const creates = await db
        .insert(resourceLifecycleEvents)
        .values(
          slice.map((resourceId) => ({
            companyId: pluginCompanyId,
            resourceType: "agent" as const,
            resourceId,
            action: "create" as const,
          })),
        )
        .returning({ id: resourceLifecycleEvents.id });
      retainedCreates.push(...creates.map((r) => r.id));
    }
    for (let i = 0; i < retainedCreates.length; i += 500) {
      await db.insert(pluginLifecycleAcknowledgments).values(
        retainedCreates.slice(i, i + 500).map((eventId) => ({ pluginId, eventId })),
      );
    }
    expect(await countAcks()).toBe(1101);

    // Advancing outOfOrderResourceId past lateCreateEvent prunes lateCreateEvent immediately
    // via the stream-scoped branch while leaving all 1,100 retained above-cursor acks intact.
    const [resumeEvent] = await db
      .insert(resourceLifecycleEvents)
      .values({ companyId: pluginCompanyId, resourceType: "agent", resourceId: outOfOrderResourceId, action: "resume" })
      .returning({ id: resourceLifecycleEvents.id });
    await inbox.acknowledge(pluginCompanyId, String(resumeEvent!.id));
    expect(await countAcks()).toBe(1100);
    const remainingLate = await db
      .select()
      .from(pluginLifecycleAcknowledgments)
      .where(
        and(
          eq(pluginLifecycleAcknowledgments.pluginId, pluginId),
          eq(pluginLifecycleAcknowledgments.eventId, lateCreateEvent!.id),
        ),
      );
    expect(remainingLate).toEqual([]);

    // Verify bounded pruning advances past the 1,100 older retained above-cursor acks
    // to drain newer settled historical rows ordered AFTER them across subsequent calls.
    const trailingSettledResourceId = randomUUID();
    const trailingSettled = await db
      .insert(resourceLifecycleEvents)
      .values(
        Array.from({ length: 250 }, () => ({
          companyId: pluginCompanyId,
          resourceType: "agent_runtime" as const,
          resourceId: trailingSettledResourceId,
          action: "update" as const,
        })),
      )
      .returning({ id: resourceLifecycleEvents.id });
    const trailingSettledIds = trailingSettled.map((r) => r.id);
    await db.insert(pluginLifecycleAcknowledgments).values(
      trailingSettledIds.map((eventId) => ({ pluginId, eventId })),
    );
    await db.insert(pluginLifecycleResourceCursors).values({
      pluginId,
      companyId: pluginCompanyId,
      resourceType: "agent_runtime",
      resourceId: trailingSettledResourceId,
      acknowledgedThroughId: trailingSettledIds[trailingSettledIds.length - 1]!,
    });
    expect(await countAcks()).toBe(1350);

    // Two subsequent cursor advances move the bounded scan past the 1,100 retained rows
    // and prune all 250 trailing settled historical rows, leaving only the 1,100 retained rows.
    const triggers = await db
      .insert(resourceLifecycleEvents)
      .values([
        { companyId: pluginCompanyId, resourceType: "agent_runtime", resourceId: settledResourceId, action: "update" },
        { companyId: pluginCompanyId, resourceType: "agent_runtime", resourceId: settledResourceId, action: "update" },
      ])
      .returning({ id: resourceLifecycleEvents.id });
    await inbox.acknowledge(pluginCompanyId, String(triggers[0]!.id));
    await inbox.acknowledge(pluginCompanyId, String(triggers[1]!.id));
    expect(await countAcks()).toBe(1100);
  });

  it("uses all consolidated partial indexes for workspace_operations migrations, chat_actions, and cost_events", async () => {
    const migrationNodes = await explainJson(sql`
      SELECT id, cwd FROM workspace_operations
      WHERE company_id = ${companyId}::uuid
        AND phase = 'remote_workspace_migration'
        AND status = 'succeeded'
        AND execution_workspace_id <> ${sampleWorkspaceId}::uuid
    `);
    expect(
      migrationNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "workspace_operations"),
    ).toBe(false);
    expect(
      migrationNodes.some(
        (n) => n["Index Name"] === "workspace_operations_company_migration_succeeded_idx",
      ),
    ).toBe(true);

    const retryNodes = await explainJson(sql`
      SELECT id FROM chat_actions
      WHERE company_id = ${companyId}::uuid
        AND kind = 'failed_run_retry'
      ORDER BY created_at DESC, id DESC
      LIMIT 10
    `);
    expect(
      retryNodes.some((n) => n["Index Name"] === "chat_actions_failed_run_retry_created_idx"),
    ).toBe(true);

    const deliveryNodes = await explainJson(sql`
      SELECT id FROM chat_actions
      WHERE delivery_id = ${deliveryId}::uuid
    `);
    expect(deliveryNodes.some((n) => n["Index Name"] === "chat_actions_delivery_id_idx")).toBe(true);

    const interactionNodes = await explainJson(sql`
      SELECT id FROM chat_actions
      WHERE company_id = ${companyId}::uuid
        AND status = 'processed'
        AND kind IN ('question_answer', 'question_form_submit', 'confirmation_response')
    `);
    expect(
      interactionNodes.some((n) => n["Index Name"] === "chat_actions_processed_interaction_idx"),
    ).toBe(true);

    const costNodes = await explainJson(sql`
      SELECT id FROM cost_events
      WHERE company_id = ${companyId}::uuid
        AND issue_id = ${issueId}::uuid
    `);
    expect(costNodes.some((n) => n["Index Name"] === "cost_events_company_issue_idx")).toBe(true);
  });
});
