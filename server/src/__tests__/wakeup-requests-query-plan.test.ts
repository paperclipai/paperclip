import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerDeferredReceiptWork } from "../services/heartbeat/deferred-receipt-work.js";

vi.setConfig({ testTimeout: 60_000 });

describe("wakeup requests deferred recovery query plans", () => {
  let pg: EmbeddedPostgresTestDatabase;
  let db: Db;
  let planDb: Db;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const targetIssueId = randomUUID();
  const validWakeId = randomUUID();
  const interruptWakeId = randomUUID();
  const malformedWakeId = randomUUID();
  const uppercaseWakeId = randomUUID();
  const nullPayloadWakeId = randomUUID();
  const matchingRunId = randomUUID();

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-wakeup-plan-");
    db = createDb(pg.connectionString);
    planDb = createDb(pg.connectionString, { maxConnections: 1 });

    await db.execute(sql`
      INSERT INTO companies (id, name, issue_prefix, status)
      VALUES (${companyId}::uuid, 'Plan Co', 'PLN', 'active')
    `);
    await db.execute(sql`
      INSERT INTO agents (id, company_id, name, role, status)
      VALUES (${agentId}::uuid, ${companyId}::uuid, 'Plan Agent', 'engineer', 'idle')
    `);
    await db.execute(sql`
      INSERT INTO issues (id, company_id, title, status, assignee_agent_id, issue_number, identifier)
      SELECT gen_random_uuid(), ${companyId}::uuid, 'Issue ' || g,
        CASE WHEN g % 5 = 0 THEN 'in_progress' ELSE 'done' END,
        ${agentId}::uuid, g, 'PLN-' || g
      FROM generate_series(1, 5000) g
    `);
    await db.execute(sql`
      INSERT INTO issues (id, company_id, title, status, assignee_agent_id, issue_number, identifier)
      VALUES (${targetIssueId}::uuid, ${companyId}::uuid, 'Target', 'in_progress', ${agentId}::uuid, 5001, 'PLN-5001')
    `);
    await db.execute(sql`
      INSERT INTO agent_wakeup_requests (id, company_id, agent_id, source, status, payload, requested_at, updated_at)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'completed',
        jsonb_build_object('issueId', ${targetIssueId}::text),
        now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval
      FROM generate_series(1, 5000) g
    `);
    await db.execute(sql`
      INSERT INTO agent_wakeup_requests (id, company_id, agent_id, source, status, requested_by_actor_type, payload, requested_at, updated_at)
      VALUES
        (${validWakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'deferred_issue_execution', 'user',
         jsonb_build_object('issueId', ${targetIssueId}::text, '_paperclipWakeContext', jsonb_build_object('wakeCommentIds', jsonb_build_array(gen_random_uuid()::text))),
         now() - interval '2 minutes', now() - interval '2 minutes'),
        (${interruptWakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'deferred_issue_execution', 'user',
         jsonb_build_object('queuedCommentInterrupt', jsonb_build_object('actorId', 'u1')),
         now() - interval '2 minutes', now() - interval '2 minutes'),
        (${malformedWakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'deferred_issue_execution', 'user',
         jsonb_build_object('issueId', 'not-a-uuid'),
         now() - interval '2 minutes', now() - interval '2 minutes'),
        (${uppercaseWakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'deferred_issue_execution', 'user',
         jsonb_build_object('issueId', upper(${targetIssueId}::text)),
         now() - interval '2 minutes', now() - interval '2 minutes'),
        (${nullPayloadWakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'on_demand', 'deferred_issue_execution', 'user',
         NULL,
         now() - interval '2 minutes', now() - interval '2 minutes')
    `);
    await db.execute(sql`
      INSERT INTO heartbeat_runs (id, company_id, agent_id, status, runtime_mode, result_json, context_snapshot, created_at, updated_at)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid,
        CASE WHEN g <= 1000 THEN 'cancelled' ELSE 'succeeded' END,
        CASE WHEN g <= 1000 THEN 'legacy' ELSE 'native' END,
        jsonb_build_object('stopReason', 'done'),
        jsonb_build_object('issueId', gen_random_uuid()::text),
        now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval
      FROM generate_series(1, 3000) g
    `);
    await db.execute(sql`
      INSERT INTO heartbeat_runs (id, company_id, agent_id, status, runtime_mode, result_json, context_snapshot, created_at, updated_at)
      VALUES
        (${matchingRunId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'cancelled', 'legacy',
         jsonb_build_object('queuedCommentInterruptQueueId', ${interruptWakeId}::text),
         jsonb_build_object('issueId', ${targetIssueId}::text), now(), now()),
        (gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'cancelled', 'native',
         jsonb_build_object('queuedCommentInterruptQueueId', ${validWakeId}::text),
         jsonb_build_object('issueId', ${targetIssueId}::text), now(), now()),
        (gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'legacy',
         jsonb_build_object('queuedCommentInterruptQueueId', ${validWakeId}::text),
         jsonb_build_object('issueId', ${targetIssueId}::text), now(), now())
    `);

    await db.execute(sql`ANALYZE companies, agents, issues, agent_wakeup_requests, heartbeat_runs`);
  });

  afterAll(async () => {
    await planDb?.$client.end();
    await db?.$client.end();
    await pg?.cleanup();
  });

  it("preserves exact row parity across valid, uppercase, malformed, and null payloads", async () => {
    const uuidExpr = sql`case when ("agent_wakeup_requests"."payload"->>'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then ("agent_wakeup_requests"."payload"->>'issueId')::uuid end`;

    const legacyRows = await db.execute(sql`
      select "agent_wakeup_requests"."id"
      from "agent_wakeup_requests"
      inner join "issues" on (
        "issues"."company_id" = "agent_wakeup_requests"."company_id"
        and "issues"."id"::text = "agent_wakeup_requests"."payload"->>'issueId'
      )
      where "agent_wakeup_requests"."status" = 'deferred_issue_execution'
      order by "agent_wakeup_requests"."id"
    `);
    const indexedRows = await db.execute(sql`
      select "agent_wakeup_requests"."id"
      from "agent_wakeup_requests"
      inner join "issues" on (
        "issues"."company_id" = "agent_wakeup_requests"."company_id"
        and "issues"."id" = ${uuidExpr}
      )
      where "agent_wakeup_requests"."status" = 'deferred_issue_execution'
      order by "agent_wakeup_requests"."id"
    `);

    expect(indexedRows).toEqual(legacyRows);
    expect(indexedRows.map((r) => (r as Record<string, unknown>).id)).toEqual([validWakeId]);
  });

  it("uses issue uuid index and legacy interrupt partial index for real prepared queries under force_generic_plan", async () => {
    const deps = createHeartbeatQueueTestDependencies(db);
    const queue = createHeartbeatQueue(db, deps);

    const { queries: resumeQueries } = await captureClientQueries(db, async () => {
      await queue.resumeDeferredExecutionReceipts({ companyId, requestId: validWakeId });
    });

    const strandedQ = resumeQueries.find((q) => q.query.includes("wakeCommentIds") && q.query.includes("issues"));
    expect(strandedQ).toBeDefined();
    const strandedNodes = await explainGenericPlan(planDb, strandedQ!);
    expect(strandedNodes.some((n) => n.type === "Seq Scan" && n.relation === "issues")).toBe(false);
    expect(
      strandedNodes.some((n) => n.relation === "issues" && (n.index === "issues_company_id_uq" || n.index === "issues_pkey")),
    ).toBe(true);

    // Scoped call for a wake without executionWait skips the pause_lifted query.
    expect(resumeQueries.find((q) => q.query.includes("pause_lifted") && q.query.includes("issues"))).toBeUndefined();

    const { queries: companyResumeQueries } = await captureClientQueries(db, async () => {
      await queue.resumeDeferredExecutionReceipts({ companyId });
    });
    const pauseLiftedQ = companyResumeQueries.find((q) => q.query.includes("pause_lifted") && q.query.includes("issues"));
    expect(pauseLiftedQ).toBeDefined();
    const pauseLiftedNodes = await explainGenericPlan(planDb, pauseLiftedQ!);
    expect(pauseLiftedNodes.some((n) => n.type === "Seq Scan" && n.relation === "issues")).toBe(false);

    const interruptedQ = resumeQueries.find(
      (q) => q.query.includes("queuedCommentInterruptQueueId") && q.query.includes("inner join \"heartbeat_runs\""),
    );
    expect(interruptedQ).toBeDefined();
    const interruptedNodes = await explainGenericPlan(planDb, interruptedQ!);
    expect(interruptedNodes.some((n) => n.index === "heartbeat_runs_legacy_interrupt_queue_idx")).toBe(true);
    expect(interruptedNodes.some((n) => n.index === "heartbeat_runs_company_status_process_started_idx")).toBe(false);

    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      canReconcile: () => true,
      onError: () => {},
    });
    const resume = vi.fn(async () => {});
    const { queries: workerQueries } = await captureClientQueries(db, async () => {
      const handle = registerDeferredReceiptWork(
        db,
        coordinator,
        {
          resume,
          settleTaskChat: vi.fn(async () => {}),
          createNativeBatch: () => vi.fn(async () => {}),
          schedulingSuppressed: async () => false,
        },
        () => true,
      );
      await handle.ready;
      await handle.stop();
      await coordinator.stop();
    });

    const loadQ = workerQueries.find(
      (q) => q.query.includes("queuedCommentInterruptQueueId") && q.query.includes("order by \"agent_wakeup_requests\".\"id\" asc"),
    );
    expect(loadQ).toBeDefined();
    const loadNodes = await explainGenericPlan(planDb, loadQ!);
    expect(loadNodes.some((n) => n.index === "heartbeat_runs_legacy_interrupt_queue_idx")).toBe(true);
    expect(loadNodes.some((n) => n.index === "heartbeat_runs_company_status_process_started_idx")).toBe(false);

    const checkQ = workerQueries.find(
      (q) =>
        q.query.includes("queuedCommentInterruptQueueId") &&
        q.query.includes("\"claimed_at\"") &&
        !q.query.includes("order by"),
    );
    expect(checkQ).toBeDefined();
    const checkNodes = await explainGenericPlan(planDb, checkQ!);
    expect(checkNodes.some((n) => n.index === "heartbeat_runs_legacy_interrupt_queue_idx")).toBe(true);
    expect(checkNodes.some((n) => n.index === "heartbeat_runs_company_status_process_started_idx")).toBe(false);
  });
});
