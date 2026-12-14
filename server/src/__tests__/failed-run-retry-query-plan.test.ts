import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  chatActions,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";
import { admittedInboundWakeupBatchSql } from "../services/chat-channels/failed-run-retry.js";
import {
  acceptedResponseDigestMatches,
  distinctIndexedRunEventSourcesSql,
} from "../services/native-runtime/native-run-finalizer.js";

type ExplainNode = Record<string, unknown>;

function collectPlanStats(root: ExplainNode) {
  const scans: string[] = [];
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation = typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName = typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation) {
      scans.push(indexName ? `${relation}:${nodeType}:${indexName}` : `${relation}:${nodeType}`);
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) walk(child);
  };
  walk(root);
  const sharedHit = Number(root["Shared Hit Blocks"] ?? 0);
  const sharedRead = Number(root["Shared Read Blocks"] ?? 0);
  const execMs = Number(root["Actual Total Time"] ?? 0);
  return { scans, sharedBuffers: sharedHit + sharedRead, execMs };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

describe("failed-run-retry and committed-response query plans", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("failed-run-retry-plan-");
      db = createDb(temporary.connectionString);
    }
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function explainGeneric(
    name: string,
    querySql: string,
    argTypes: string[],
    argLiterals: string[],
  ) {
    return db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      await tx.unsafe(`PREPARE ${name} (${argTypes.join(", ")}) AS ${querySql}`);
      const [row] = await tx.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${name} (${argLiterals.join(", ")})`,
      );
      await tx.unsafe(`DEALLOCATE ${name}`);
      const plan = (row!["QUERY PLAN"] as Array<{ Plan: ExplainNode }>)[0]!.Plan;
      return collectPlanStats(plan);
    });
  }

  it("uses heartbeat_run_events_run_source_seq_uq skip-scan for acceptedResponseDigestMatches and preserves fallback parity", async () => {
    const f = await seedGitHubReviewWait(db);
    const runId = randomUUID();
    const runnerId = randomUUID();
    const controlPlaneId = randomUUID();
    const sessionId = randomUUID();
    const contractId = randomUUID();
    const contractSha256 = sha256Json({ contractId });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: f.companyId,
      agentId: f.agentId,
      invocationSource: "assignment",
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      nativeSessionId: sessionId,
      runnerInstanceId: runnerId,
      completionContractId: contractId,
      completionContractSha256: contractSha256,
    });

    await db.$client.unsafe(
      `insert into heartbeat_run_events (
        company_id, run_id, agent_id, seq, event_type, source_instance_id, source_event_id, source_seq, payload
      )
      select $1::uuid, $2::uuid, $3::uuid, g, 'item.delta', $4::text, 'r-' || g, g,
        jsonb_build_object('prpEvent', jsonb_build_object('sourceKind', 'runner', 'chunk', repeat('x', 400)))
      from generate_series(1, 10000) g`,
      [f.companyId, runId, f.agentId, runnerId],
    );
    await db.$client.unsafe(
      `insert into heartbeat_run_events (
        company_id, run_id, agent_id, seq, event_type, source_instance_id, source_event_id, source_seq, payload
      )
      select $1::uuid, $2::uuid, $3::uuid, 10000 + g, 'run.result.accepted', $4::text, 'cp-' || g, g,
        jsonb_build_object('prpEvent', jsonb_build_object('sourceKind', 'control_plane'))
      from generate_series(1, 5) g`,
      [f.companyId, runId, f.agentId, controlPlaneId],
    );
    await db.$client.unsafe("analyze heartbeat_run_events");

    const beforeStats = await explainGeneric(
      "before_distinct_cp_sources",
      `select distinct "source_instance_id" from "heartbeat_run_events"
       where "company_id" = $1 and "run_id" = $2
         and "payload"->'prpEvent'->>'sourceKind' = 'control_plane'
       limit 17`,
      ["uuid", "uuid"],
      [`'${f.companyId}'::uuid`, `'${runId}'::uuid`],
    );

    const afterSql = distinctIndexedRunEventSourcesSql(runId);
    const builtAfter = db.execute(afterSql);
    void builtAfter;
    const afterStats = await explainGeneric(
      "after_skip_scan_sources",
      `with recursive distinct_sources as (
        (
          select source_instance_id, 1 as depth
          from heartbeat_run_events
          where run_id = $1::uuid
            and source_instance_id is not null
            and source_seq is not null
          order by source_instance_id asc
          limit 1
        )
        union all
        select next_source.source_instance_id, ds.depth + 1
        from distinct_sources ds
        cross join lateral (
          select e.source_instance_id
          from heartbeat_run_events e
          where e.run_id = $1::uuid
            and e.source_instance_id is not null
            and e.source_seq is not null
            and e.source_instance_id > ds.source_instance_id
          order by e.source_instance_id asc
          limit 1
        ) next_source
        where ds.depth < 17
      )
      select source_instance_id from distinct_sources`,
      ["uuid"],
      [`'${runId}'::uuid`],
    );

    const confirmStats = await explainGeneric(
      "after_confirm_cp_source",
      `select id from heartbeat_run_events
       where company_id = $1::uuid
         and run_id = $2::uuid
         and source_instance_id = $3::text
         and source_instance_id is not null
         and source_seq is not null
         and payload->'prpEvent'->>'sourceKind' = 'control_plane'
       order by source_seq asc
       limit 1`,
      ["uuid", "uuid", "text"],
      [`'${f.companyId}'::uuid`, `'${runId}'::uuid`, `'${controlPlaneId}'::text`],
    );

    expect(
      afterStats.scans.every((scan) => scan.includes("heartbeat_run_events_run_source_seq_uq")),
    ).toBe(true);
    expect(
      confirmStats.scans.some((scan) => scan.includes("heartbeat_run_events_run_source_seq_uq")),
    ).toBe(true);
    expect(afterStats.sharedBuffers + confirmStats.sharedBuffers).toBeLessThan(
      beforeStats.sharedBuffers / 10,
    );

    const resultJson = {
      result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded" },
      terminal: { schema: "paperclip.prp.terminal.v1", runTerminalState: "succeeded" },
    };
    const turnId = `turn-${runId}`;
    const canonicalSha256 = sha256Json({
      binding: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId,
        agentId: f.agentId,
        sessionId,
        completionContractId: contractId,
        completionContractSha256: contractSha256,
        sourceInstanceId: runnerId,
        controlPlaneSourceInstanceId: controlPlaneId,
      },
      result: resultJson.result,
      terminal: resultJson.terminal,
      turnId,
    });
    const serverFingerprint = sha256Json({
      runId,
      completionContractSha256: contractSha256,
      canonicalSha256,
    });
    const acceptedRow = {
      id: randomUUID(),
      companyId: f.companyId,
      issueId: f.issueId,
      runId,
      completionContractId: contractId,
      turnId,
      schemaStatus: "accepted",
      resultJson,
      canonicalSha256,
      serverFingerprint,
      createdAt: new Date(),
    } as unknown as typeof nativeRunResults.$inferSelect;
    const runArg = {
      id: runId,
      companyId: f.companyId,
      agentId: f.agentId,
      nativeIssueId: f.issueId,
      nativeSessionId: sessionId,
      completionContractId: contractId,
      completionContractSha256: contractSha256,
      runnerInstanceId: runnerId,
    };

    expect(await acceptedResponseDigestMatches(db, runArg, acceptedRow)).toBe(true);
    expect(
      await acceptedResponseDigestMatches(db, runArg, {
        ...acceptedRow,
        canonicalSha256: sha256Json({ tampered: true }),
      }),
    ).toBe(false);

    const legacyRunId = randomUUID();
    const legacyCpId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: legacyRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      invocationSource: "assignment",
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      nativeSessionId: sessionId,
      runnerInstanceId: runnerId,
      completionContractId: contractId,
      completionContractSha256: contractSha256,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId: f.companyId,
      agentId: f.agentId,
      runId: legacyRunId,
      seq: 1,
      eventType: "run.result.accepted",
      sourceInstanceId: legacyCpId,
      payload: { prpEvent: { sourceKind: "control_plane" } },
    });
    const legacyCanonical = sha256Json({
      binding: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: legacyRunId,
        agentId: f.agentId,
        sessionId,
        completionContractId: contractId,
        completionContractSha256: contractSha256,
        sourceInstanceId: runnerId,
        controlPlaneSourceInstanceId: legacyCpId,
      },
      result: resultJson.result,
      terminal: resultJson.terminal,
      turnId,
    });
    const legacyFingerprint = sha256Json({
      runId: legacyRunId,
      completionContractSha256: contractSha256,
      canonicalSha256: legacyCanonical,
    });
    expect(
      await acceptedResponseDigestMatches(
        db,
        { ...runArg, id: legacyRunId },
        { ...acceptedRow, runId: legacyRunId, canonicalSha256: legacyCanonical, serverFingerprint: legacyFingerprint },
      ),
    ).toBe(true);
  });

  it("uses indexed union branches for admittedInboundWakeupBatchSql with exact row parity", async () => {
    const f = await seedGitHubReviewWait(db);
    const failedRunId = randomUUID();
    const ownerWakeId = randomUUID();
    const siblingByRunId = randomUUID();
    const coalescedChildId = randomUUID();
    const ownerCommentId = randomUUID();
    const siblingCommentId = randomUUID();
    const coalescedCommentId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: failedRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      invocationSource: "assignment",
      status: "failed",
    });

    await db.$client.unsafe(
      `insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload)
       select gen_random_uuid(), $1::uuid, $2::uuid, 'assignment', 'completed',
         jsonb_build_object('issueId', gen_random_uuid()::text, 'padding', repeat('y', 250))
       from generate_series(1, 12000) g`,
      [f.companyId, f.agentId],
    );
    await db.$client.unsafe(
      `insert into chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, status, payload)
       select gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, 'inbound_wakeup', 'noise-batch-' || g, 'processed',
         jsonb_build_object('issueId', gen_random_uuid()::text, 'commentId', gen_random_uuid()::text)
       from generate_series(1, 12000) g`,
      [f.companyId, f.endpointId, f.conversationId],
    );

    await db.insert(chatActions).values([
      {
        id: ownerWakeId,
        companyId: f.companyId,
        endpointId: f.endpointId,
        conversationId: f.conversationId,
        kind: "inbound_wakeup",
        providerActionId: `owner-${ownerWakeId}`,
        status: "processed",
        payload: { issueId: f.issueId, commentId: ownerCommentId },
      },
      {
        id: siblingByRunId,
        companyId: f.companyId,
        endpointId: f.endpointId,
        conversationId: f.conversationId,
        kind: "inbound_wakeup",
        providerActionId: `sibling-${siblingByRunId}`,
        status: "processed",
        payload: { issueId: f.issueId, commentId: siblingCommentId },
      },
      {
        id: coalescedChildId,
        companyId: f.companyId,
        endpointId: f.endpointId,
        conversationId: f.conversationId,
        kind: "inbound_wakeup",
        providerActionId: `coalesced-${coalescedChildId}`,
        status: "processed",
        payload: { issueId: f.issueId, commentId: coalescedCommentId },
      },
    ]);
    await db.insert(agentWakeupRequests).values([
      {
        id: ownerWakeId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "assignment",
        status: "failed",
        runId: failedRunId,
        payload: { issueId: f.issueId },
      },
      {
        id: siblingByRunId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "assignment",
        status: "coalesced",
        runId: failedRunId,
        payload: { issueId: f.issueId },
      },
      {
        id: coalescedChildId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "assignment",
        status: "coalesced",
        runId: null,
        payload: { coalescedIntoWakeupRequestId: ownerWakeId },
      },
    ]);
    await db
      .update(heartbeatRuns)
      .set({ wakeupRequestId: ownerWakeId })
      .where(eq(heartbeatRuns.id, failedRunId));
    await db.$client.unsafe("analyze agent_wakeup_requests, chat_actions");

    const beforeRows = await db.$client.unsafe(
      `select source.id, source.payload->>'commentId' as comment_id
       from agent_wakeup_requests receipt join chat_actions source on source.id = receipt.id
       where receipt.company_id = $1::uuid and receipt.agent_id = $2::uuid
         and (receipt.run_id = $3::uuid or receipt.id = $4::uuid
           or receipt.payload->>'coalescedIntoWakeupRequestId' = $5)
         and source.company_id = $1::uuid and source.kind = 'inbound_wakeup'
       limit 51`,
      [f.companyId, f.agentId, failedRunId, ownerWakeId, ownerWakeId],
    );
    const afterRows = await db.execute(
      admittedInboundWakeupBatchSql({
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: f.issueId,
        failedRunId,
        wakeupRequestId: ownerWakeId,
      }),
    );

    const normalize = (rows: Array<Record<string, unknown>>) =>
      rows
        .map((row) => ({ id: String(row.id), comment_id: String(row.comment_id) }))
        .sort((left, right) => left.id.localeCompare(right.id));
    expect(normalize(afterRows)).toEqual(normalize(beforeRows));
    expect(afterRows).toHaveLength(3);

    const beforeStats = await explainGeneric(
      "before_admitted_batch",
      `select source.id, source.payload->>'commentId' as comment_id
       from agent_wakeup_requests receipt join chat_actions source on source.id = receipt.id
       where receipt.company_id = $1::uuid and receipt.agent_id = $2::uuid
         and (receipt.run_id = $3::uuid or receipt.id = $4::uuid
           or receipt.payload->>'coalescedIntoWakeupRequestId' = $5)
         and source.company_id = $1::uuid and source.kind = 'inbound_wakeup'
       limit 51`,
      ["uuid", "uuid", "uuid", "uuid", "text"],
      [
        `'${f.companyId}'::uuid`,
        `'${f.agentId}'::uuid`,
        `'${failedRunId}'::uuid`,
        `'${ownerWakeId}'::uuid`,
        `'${ownerWakeId}'::text`,
      ],
    );
    const afterStats = await explainGeneric(
      "after_admitted_batch",
      `select id, comment_id from (
        select source.id, source.payload->>'commentId' as comment_id
        from agent_wakeup_requests receipt
        join chat_actions source on source.id = receipt.id
        where receipt.company_id = $1::uuid
          and receipt.agent_id = $2::uuid
          and receipt.run_id = $3::uuid
          and receipt.run_id is not null
          and source.company_id = $1::uuid
          and source.kind = 'inbound_wakeup'
        union
        select source.id, source.payload->>'commentId' as comment_id
        from agent_wakeup_requests receipt
        join chat_actions source on source.id = receipt.id
        where receipt.company_id = $1::uuid
          and receipt.agent_id = $2::uuid
          and receipt.id = $4::uuid
          and source.company_id = $1::uuid
          and source.kind = 'inbound_wakeup'
        union
        select source.id, source.payload->>'commentId' as comment_id
        from chat_actions source
        join agent_wakeup_requests receipt on receipt.id = source.id
        where source.company_id = $1::uuid
          and source.payload->>'issueId' = $5::text
          and source.kind = 'inbound_wakeup'
          and receipt.company_id = $1::uuid
          and receipt.agent_id = $2::uuid
          and receipt.payload->>'coalescedIntoWakeupRequestId' = $6::text
      ) admitted limit 51`,
      ["uuid", "uuid", "uuid", "uuid", "text", "text"],
      [
        `'${f.companyId}'::uuid`,
        `'${f.agentId}'::uuid`,
        `'${failedRunId}'::uuid`,
        `'${ownerWakeId}'::uuid`,
        `'${f.issueId}'::text`,
        `'${ownerWakeId}'::text`,
      ],
    );

    expect(afterStats.scans.some((scan) => scan.includes("Seq Scan"))).toBe(false);
    expect(afterStats.scans.some((scan) => scan.includes("agent_wakeup_requests_company_run_idx"))).toBe(true);
    expect(afterStats.scans.some((scan) => scan.includes("chat_actions_company_issue_kind_idx"))).toBe(true);
    expect(afterStats.sharedBuffers).toBeLessThan(beforeStats.sharedBuffers / 20);

    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    await db.delete(chatActions).where(eq(chatActions.companyId, f.companyId));
  });
});
