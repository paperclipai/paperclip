import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  createDb,
  documentRevisions,
  documents,
  fastResponseRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issues,
  issueWorkProducts,
  workspaceOperations,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { apiServerTiming } from "../middleware/api-server-timing.js";
import { errorHandler } from "../middleware/error-handler.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { activityRoutes } from "../routes/activity.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { activityService } from "../services/activity.js";
import { loadAntigravitySwarmCommentMarkersForIssues } from "../services/antigravity-swarm.js";
import { readRecentCommentWindowsWithSidecarsForIssues } from "../services/issue-chat-bootstrap.js";
import { createIssueRunsTiming } from "../services/issue-runs-timing.js";
import { queryWorkPreviewsForRuns, runWorkPreview } from "../services/heartbeat/run-work-preview.js";
import {
  backfillMissingRunLivenessForIssue,
  missingRunLivenessCandidatesQuery,
} from "../services/run-liveness-backfill-query.js";
import { classifyRunLiveness } from "../services/run-liveness.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CHAT_BOOTSTRAP_PERF_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

type ExplainPlanNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Temp Read Blocks"?: number;
  "Temp Written Blocks"?: number;
  Plans?: ExplainPlanNode[];
};

function collectPlanNodes(node: ExplainPlanNode, out: ExplainPlanNode[] = []): ExplainPlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectPlanNodes(child, out);
  return out;
}

function makeIncompressibleBlob(kb: number): string {
  const parts: string[] = [];
  const totalBytes = kb * 1024;
  let len = 0;
  while (len < totalBytes) {
    const chunk = randomUUID().replace(/-/g, "");
    parts.push(chunk);
    len += chunk.length;
  }
  return parts.join("").slice(0, totalBytes);
}

describe.skipIf(!support.supported)("chat bootstrap cb_runs and cb_comments Postgres read cost and parity", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let capture = false;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];
  const originalOtelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("cb-runs-comments-perf-");
    const connectionString = external ?? temporary!.connectionString;
    db = createDb(connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    meter = meterDatabaseStatements(db, connectionString);
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query, parameters) => {
      if (capture && /^select /i.test(query.trim()) && !/pg_catalog\.pg_type/i.test(query)) {
        queries.push({ query, parameters: [...parameters] });
      }
    };
  }, 30_000);

  afterEach(async () => {
    capture = false;
    queries.length = 0;
    vi.restoreAllMocks();
    if (originalOtelEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalOtelEndpoint;
    }
    await db.$client.unsafe("SET plan_cache_mode = auto");
    await db.execute(sql`truncate companies, "user" cascade`);
  });

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function explainJson(query: string, parameters: unknown[], mode: "auto" | "force_generic_plan") {
    return await db.$client.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
      if (mode === "force_generic_plan") {
        const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
          await tx.unsafe(`PREPARE ${stmtName} AS ${query}`);
          const [meta] = await tx`
            select parameter_types::text[] as parameter_types
            from pg_prepared_statements
            where name = ${stmtName}
          `;
          const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
          const argsSql = parameters
            .map((val, idx) => {
              const typ = paramTypes[idx] ?? "text";
              if (val === null || val === undefined) return `NULL::${typ}`;
              if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
              if (Array.isArray(val)) {
                return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
              }
              return `'${String(val).replace(/'/g, "''")}'::${typ}`;
            })
            .join(", ");
          const execSql = parameters.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
          const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
          const planArray = Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: ExplainPlanNode }>;
          return planArray[0]!.Plan;
        } finally {
          await tx.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
        }
      }
      const rows = await tx.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
        parameters as never[],
      );
      const planArray = Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: ExplainPlanNode }>;
      return planArray[0]!.Plan;
    });
  }

  it("avoids repeated TOAST detoasts, temp spills, and redundant heartbeat_runs re-reads in cb_runs", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = "perf-user-1";
    await db.insert(companies).values({ id: companyId, name: "PerfCo", issuePrefix: "PRF" });
    await db.insert(authUsers).values({
      id: userId,
      name: "Perf User",
      email: "perf@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ChatAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [convIssue, noiseIssue] = await db.insert(issues).values([
      {
        companyId,
        title: "Long-lived conversation",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "active",
      },
      { companyId, title: "Noise issue", status: "in_progress", assigneeAgentId: agentId },
    ]).returning();

    const ctxBlob = makeIncompressibleBlob(20);
    const resBlob = makeIncompressibleBlob(12);
    const eventBlob = makeIncompressibleBlob(10);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, native_issue_id, runtime_mode, status, created_at)
      select ${companyId}::uuid, ${agentId}::uuid, ${noiseIssue!.id}::uuid, ${noiseIssue!.id}::uuid, 'native', 'succeeded',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 2000) n
    `);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, native_issue_id, runtime_mode, status, created_at, started_at, finished_at, context_snapshot, result_json, usage_json)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        ${convIssue!.id}::uuid,
        ${convIssue!.id}::uuid,
        'native',
        'succeeded',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:30Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('issueId', ${convIssue!.id}::text, 'wakeReason', 'issue_commented', 'wakeCommentId', 'cmt-' || n::text, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('stopReason', 'completed', 'costUsd', 0.05, 'transcript', ${resBlob} || n::text),
        jsonb_build_object('inputTokens', 5000, 'outputTokens', 1200)
      from generate_series(1, 150) n
    `);

    const latestRuns = await db.execute<{ id: string }>(sql`
      select id from heartbeat_runs
      where company_id = ${companyId}::uuid and issue_id = ${convIssue!.id}::uuid
      order by created_at desc, id desc limit 2
    `);

    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue', ${convIssue!.id}::text, ${latestRuns[0]!.id}::uuid,
        '{"ok":true}'::jsonb, '2026-02-01T00:00:00Z'::timestamptz + n * interval '15 seconds'
      from generate_series(1, 1000) n
    `);

    for (const runRow of latestRuns) {
      await db.execute(sql`
        insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
        select
          ${companyId}::uuid,
          ${runRow.id}::uuid,
          ${agentId}::uuid,
          n,
          case when n % 10 = 0 then 'tool.execution.started'
               when n % 10 = 1 then 'tool.execution.completed'
               else 'item.delta' end,
          case when n % 10 in (0, 1) then
            jsonb_build_object('prpEvent', jsonb_build_object(
              'schema', 'paperclip.prp.event.v1',
              'schemaVersion', 1,
              'runId', ${runRow.id}::text,
              'eventType', case when n % 10 = 0 then 'tool.execution.started' else 'tool.execution.completed' end,
              'payload', jsonb_build_object('schema', 'paperclip.tool.execution.v1', 'executionId', 'exec-' || (n / 10), 'name', 'Read', 'output', ${eventBlob} || n::text)
            ))
          else
            jsonb_build_object('prpEvent', jsonb_build_object('schema', 'paperclip.prp.event.v1', 'payload', jsonb_build_object('channel', 'final', 'text', 'delta')))
          end
        from generate_series(1, 500) n
      `);
    }

    await db.execute(sql`analyze`);

    const svc = activityService(db);
    queries.length = 0;
    capture = true;
    const runs = await svc.runsForIssue(companyId, convIssue!.id, userId, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set([convIssue!.id]),
    });
    capture = false;

    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.contextIssueId).toBe(convIssue!.id);
      expect(run.triggeringChatInputId).toMatch(/^cmt-1(49|50)$/);
      expect(run.resultJson).toEqual({
        stopReason: "completed",
        costUsd: 0.05,
        cost_usd: 0.05,
        total_cost_usd: 0.05,
      });
      expect(run.usageJson).toEqual({
        inputTokens: 5000,
        input_tokens: 5000,
        outputTokens: 1200,
        output_tokens: 1200,
      });
      expect(run.execution).not.toBeNull();
      expect(run.workPreview).toHaveLength(51);
      // Ensure no internal single-pass projection columns leak onto the public row.
      expect(Object.keys(run).filter((key) => key.startsWith("_"))).toEqual([]);
    }

    // Only ONE heartbeat_runs query should execute (no redundant re-read in executionProjectionsForRuns).
    const heartbeatRunsQueries = queries.filter(({ query }) => /from "heartbeat_runs"/i.test(query));
    expect(heartbeatRunsQueries).toHaveLength(1);

    const workPreviewQueries = queries.filter(({ query }) => /from heartbeat_run_events/i.test(query));
    expect(workPreviewQueries).toHaveLength(1);

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const mainPlan = await explainJson(heartbeatRunsQueries[0]!.query, heartbeatRunsQueries[0]!.parameters, mode);
      const mainNodes = collectPlanNodes(mainPlan);
      // Must not scan activity_log via activity_log_run_id_idx across all non-null run_ids.
      expect(mainNodes.some((node) => node["Index Name"] === "activity_log_run_id_idx")).toBe(false);
      expect((mainPlan["Shared Hit Blocks"] ?? 0) + (mainPlan["Shared Read Blocks"] ?? 0)).toBeLessThan(500);

      const previewPlan = await explainJson(workPreviewQueries[0]!.query, workPreviewQueries[0]!.parameters, mode);
      // Single-detoast scalar extraction must avoid temp disk spills and stay well below the ~18k+ multi-detoast baseline.
      expect((previewPlan["Temp Read Blocks"] ?? 0) + (previewPlan["Temp Written Blocks"] ?? 0)).toBe(0);
      expect((previewPlan["Shared Hit Blocks"] ?? 0) + (previewPlan["Shared Read Blocks"] ?? 0)).toBeLessThan(2500);
    }
  }, 30_000);

  it("avoids company-wide heartbeat_runs Seq Scan in cb_comments prepareRedactorForIssues and preserves exact redaction parity", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const secretValue = "sk-live-super-secret-token-999";
    const legacySecretValue = "sk-legacy-super-secret-token-888";
    const provider = getSecretProvider("local_encrypted");
    const preparedSecret = await provider.createSecret({ value: secretValue });
    const preparedLegacy = await provider.createSecret({ value: legacySecretValue });

    await db.insert(companies).values({ id: companyId, name: "RedactCo", issuePrefix: "RDC" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "RedactAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [targetIssue, legacyIssue, noiseIssue] = await db.insert(issues).values([
      { companyId, title: "Target issue", status: "in_progress" },
      { companyId, title: "Legacy issue", status: "in_progress" },
      { companyId, title: "Noise issue", status: "in_progress" },
    ]).returning();

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, status, created_at, context_snapshot)
      select ${companyId}::uuid, ${agentId}::uuid, ${noiseIssue!.id}::uuid, 'succeeded',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
        jsonb_build_object('issueId', ${noiseIssue!.id}::text)
      from generate_series(1, 3000) n
    `);

    // Include a non-array `paperclipSecretRedactions` value to verify CASE-safe evaluation,
    // plus one real secret run on targetIssue and one legacy-bound secret run on legacyIssue.
    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        issueId: targetIssue!.id,
        status: "succeeded",
        contextSnapshot: {
          issueId: targetIssue!.id,
          paperclipSecretRedactions: null,
        },
      },
      {
        companyId,
        agentId,
        issueId: targetIssue!.id,
        status: "succeeded",
        contextSnapshot: {
          issueId: targetIssue!.id,
          paperclipSecretRedactions: [
            { fingerprintSha256: "fp-target", material: preparedSecret.material },
          ],
        },
      },
      {
        companyId,
        agentId,
        issueId: legacyIssue!.id,
        status: "succeeded",
        contextSnapshot: {
          paperclipIssue: { id: legacyIssue!.id },
          paperclipSecretRedactions: [
            { fingerprintSha256: "fp-legacy", material: preparedLegacy.material },
          ],
        },
      },
    ]);

    await db.execute(sql`analyze heartbeat_runs`);

    const registry = createRunSecretRedactionRegistry(db);
    queries.length = 0;
    capture = true;
    const redact = await registry.prepareRedactorForIssues(companyId, [targetIssue!.id, legacyIssue!.id]);
    capture = false;

    expect(redact(targetIssue!.id, { body: `leak ${secretValue} and ${legacySecretValue}` })).toEqual({
      body: `leak ${REDACTED_EVENT_VALUE} and ${legacySecretValue}`,
    });
    expect(redact(legacyIssue!.id, { body: `leak ${secretValue} and ${legacySecretValue}` })).toEqual({
      body: `leak ${secretValue} and ${REDACTED_EVENT_VALUE}`,
    });

    expect(queries).toHaveLength(1);
    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainJson(queries[0]!.query, queries[0]!.parameters, mode);
      const nodes = collectPlanNodes(plan);
      expect(
        nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "heartbeat_runs"),
        `unexpected Seq Scan on heartbeat_runs under ${mode}`,
      ).toBe(false);
    }
  }, 30_000);

  it("uses partial secret-redaction indexes under force_generic_plan with zero TOAST reads on 500 TOASTed runs + 5000 noise runs", async () => {
    const indexRows = await db.execute<{
      relname: string;
      indisvalid: boolean;
      indisready: boolean;
    }>(sql`
      select c.relname, i.indisvalid, i.indisready
      from pg_index i
      join pg_class c on c.oid = i.indexrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in (
          'heartbeat_runs_company_ctx_issue_secret_redactions_idx',
          'heartbeat_runs_company_legacy_issue_secret_redactions_idx'
        )
      order by c.relname
    `);
    expect(indexRows).toEqual([
      {
        relname: "heartbeat_runs_company_ctx_issue_secret_redactions_idx",
        indisvalid: true,
        indisready: true,
      },
      {
        relname: "heartbeat_runs_company_legacy_issue_secret_redactions_idx",
        indisvalid: true,
        indisready: true,
      },
    ]);

    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "PartialIdxCo", issuePrefix: "PID" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "PartialIdxAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [convIssue, legacyIssue, noiseIssue] = await db.insert(issues).values([
      { companyId, title: "Heavy TOAST conversation issue", status: "in_progress" },
      { companyId, title: "Legacy TOAST conversation issue", status: "in_progress" },
      { companyId, title: "Noise issue", status: "in_progress" },
    ]).returning();

    const toastBlob = makeIncompressibleBlob(20);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, status, created_at, context_snapshot)
      select ${companyId}::uuid, ${agentId}::uuid, ${noiseIssue!.id}::uuid, 'succeeded',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
        jsonb_build_object('issueId', ${noiseIssue!.id}::text)
      from generate_series(1, 5000) n
    `);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, status, created_at, context_snapshot)
      select ${companyId}::uuid, ${agentId}::uuid, ${convIssue!.id}::uuid, 'succeeded',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        case
          when n <= 250 then jsonb_build_object('issueId', ${convIssue!.id}::text, 'prompt', ${toastBlob} || n::text)
          else jsonb_build_object('paperclipIssue', jsonb_build_object('id', ${legacyIssue!.id}::text), 'prompt', ${toastBlob} || n::text)
        end
      from generate_series(1, 500) n
    `);

    await db.execute(sql`analyze heartbeat_runs`);

    async function expectPartialRedactionIndexes(query: string, parameters: unknown[]) {
      for (const mode of ["auto", "force_generic_plan"] as const) {
        const plan = await explainJson(query, parameters, mode);
        const nodes = collectPlanNodes(plan);
        const usedIndexes = new Set(
          nodes
            .filter((node) => node["Node Type"] === "Index Scan" || node["Node Type"] === "Bitmap Index Scan")
            .map((node) => node["Index Name"]),
        );
        expect(
          usedIndexes.has("heartbeat_runs_company_ctx_issue_secret_redactions_idx"),
          `expected ctx partial index under ${mode}, saw: ${[...usedIndexes].join(", ")}`,
        ).toBe(true);
        expect(
          usedIndexes.has("heartbeat_runs_company_legacy_issue_secret_redactions_idx"),
          `expected legacy partial index under ${mode}, saw: ${[...usedIndexes].join(", ")}`,
        ).toBe(true);
        expect(
          nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "heartbeat_runs"),
          `unexpected Seq Scan on heartbeat_runs under ${mode}`,
        ).toBe(false);
        const totalBuffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
        expect(
          totalBuffers,
          `expected tiny buffer count (0 TOAST detoasts) under ${mode}, got ${totalBuffers}`,
        ).toBeLessThan(50);
      }
    }

    const registry = createRunSecretRedactionRegistry(db);
    queries.length = 0;
    capture = true;
    await registry.prepareRedactorForIssues(companyId, [convIssue!.id, legacyIssue!.id]);
    capture = false;

    expect(queries).toHaveLength(1);
    await expectPartialRedactionIndexes(queries[0]!.query, queries[0]!.parameters);

    // Verify valuesForIssue (single-issue path) also uses both partial indexes under force_generic_plan.
    queries.length = 0;
    capture = true;
    await registry.redactionValuesForIssue(companyId, convIssue!.id);
    capture = false;
    expect(queries).toHaveLength(1);
    await expectPartialRedactionIndexes(queries[0]!.query, queries[0]!.parameters);

    // Verify redaction parity when a matching secret run is added on each branch.
    const provider = getSecretProvider("local_encrypted");
    const ctxSecret = "sk-partial-ctx-secret-111";
    const legacySecret = "sk-partial-legacy-secret-222";
    const [preparedCtx, preparedLegacy] = await Promise.all([
      provider.createSecret({ value: ctxSecret }),
      provider.createSecret({ value: legacySecret }),
    ]);
    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        issueId: convIssue!.id,
        status: "succeeded",
        contextSnapshot: {
          issueId: convIssue!.id,
          paperclipSecretRedactions: [{ fingerprintSha256: "fp-ctx", material: preparedCtx.material }],
        },
      },
      {
        companyId,
        agentId,
        issueId: legacyIssue!.id,
        status: "succeeded",
        contextSnapshot: {
          paperclipIssue: { id: legacyIssue!.id },
          paperclipSecretRedactions: [{ fingerprintSha256: "fp-leg", material: preparedLegacy.material }],
        },
      },
    ]);

    const redact = await registry.prepareRedactorForIssues(companyId, [convIssue!.id, legacyIssue!.id]);
    expect(redact(convIssue!.id, { text: `${ctxSecret} / ${legacySecret}` })).toEqual({
      text: `${REDACTED_EVENT_VALUE} / ${legacySecret}`,
    });
    expect(redact(legacyIssue!.id, { text: `${ctxSecret} / ${legacySecret}` })).toEqual({
      text: `${ctxSecret} / ${REDACTED_EVENT_VALUE}`,
    });
  }, 60_000);

  it("avoids activity_log Seq Scan in inputFactsForIssues and redundant self-joins / fast_response_requests queries in cb_comments under force_generic_plan", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = "perf-comments-user-1";
    await db.insert(companies).values({ id: companyId, name: "CommentsPerfCo", issuePrefix: "CMP" });
    await db.insert(authUsers).values({
      id: userId,
      name: "Comments User",
      email: "comments-perf@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ChatAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [convIssue, secondIssue, noiseIssue] = await db.insert(issues).values([
      {
        companyId,
        title: "Long-lived conversation",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "active",
      },
      {
        companyId,
        title: "Second thread",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      { companyId, title: "Noise issue", status: "in_progress", assigneeAgentId: agentId },
    ]).returning();

    const bodyBlob = makeIncompressibleBlob(10);
    const detailsBlob = makeIncompressibleBlob(8);

    await db.execute(sql`
      insert into issue_comments (company_id, issue_id, author_user_id, author_agent_id, author_type, body, created_at, updated_at)
      select
        ${companyId}::uuid,
        ${convIssue!.id}::uuid,
        case when n % 2 = 0 then ${userId}::text else null end,
        case when n % 2 = 1 then ${agentId}::uuid else null end,
        case when n % 2 = 0 then 'user' else 'agent' end,
        'Comment #' || n::text || ' ' || ${bodyBlob}::text,
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '2 minutes',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '2 minutes'
      from generate_series(1, 360) n
    `);

    // Add a fast-response request + reply at the newest end of convIssue to verify piggybacked join parity.
    const latestHumanRows = await db.execute<{ id: string; created_at: Date }>(sql`
      select id, created_at from issue_comments
      where company_id = ${companyId}::uuid and issue_id = ${convIssue!.id}::uuid and author_user_id = ${userId}
      order by created_at desc, id desc limit 1
    `);
    const sourceCommentId = latestHumanRows[0]!.id;
    const [fastReq] = await db.insert(fastResponseRequests).values({
      companyId,
      sourceKey: `comment:${sourceCommentId}`,
      issueId: convIssue!.id,
      agentId,
      sourceCommentId,
      status: "succeeded",
      expiresAt: new Date("2026-02-02T01:00:00Z"),
    }).returning();
    const [fastReply] = await db.insert(issueComments).values({
      companyId,
      issueId: convIssue!.id,
      authorAgentId: agentId,
      authorType: "agent",
      origin: "fast_response",
      fastResponseRequestId: fastReq!.id,
      body: "Fast ack",
      createdAt: new Date("2026-02-02T00:00:00Z"),
      updatedAt: new Date("2026-02-02T00:00:00Z"),
    }).returning();

    const [secondComment] = await db.insert(issueComments).values({
      companyId,
      issueId: secondIssue!.id,
      authorUserId: userId,
      authorType: "user",
      body: "Second thread message",
      createdAt: new Date("2026-02-02T00:01:00Z"),
      updatedAt: new Date("2026-02-02T00:01:00Z"),
    }).returning();

    await db.execute(sql`
      insert into issue_comments (company_id, issue_id, author_agent_id, author_type, body, created_at, updated_at)
      select
        ${companyId}::uuid,
        ${noiseIssue!.id}::uuid,
        ${agentId}::uuid,
        'agent',
        'Noise comment ' || n::text,
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '10 seconds',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '10 seconds'
      from generate_series(1, 5000) n
    `);

    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select
        ${companyId}::uuid,
        case when ic.author_user_id is not null then 'user' else 'agent' end,
        coalesce(ic.author_user_id, ic.author_agent_id::text),
        'issue.comment_added',
        'issue',
        ic.issue_id::text,
        jsonb_build_object('commentId', ic.id::text, 'payload', ${detailsBlob}::text),
        ic.created_at
      from issue_comments ic
      where ic.company_id = ${companyId}::uuid and ic.issue_id in (${convIssue!.id}::uuid, ${secondIssue!.id}::uuid)
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${convIssue!.id}::text,
        jsonb_build_object('step', n, 'payload', ${detailsBlob}::text),
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '20 seconds'
      from generate_series(1, 1500) n
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${noiseIssue!.id}::text,
        '{"ok":true}'::jsonb,
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '10 seconds'
      from generate_series(1, 5000) n
    `);

    await db.execute(sql`analyze`);

    const actSvc = activityService(db);
    const runRedactions = createRunSecretRedactionRegistry(db);

    queries.length = 0;
    capture = true;
    const singleResult = await readRecentCommentWindowsWithSidecarsForIssues(db, companyId, [convIssue!], {
      loadSwarmMarkers: (inputs) =>
        loadAntigravitySwarmCommentMarkersForIssues(db, companyId, inputs.swarmCandidateIssueIds, {
          actorIds: inputs.swarmCandidateActorIds,
          minCreatedAt: inputs.minSwarmCandidateCreatedAt,
        }),
      prepareRedactor: (inputs) => runRedactions.prepareRedactorForIssues(companyId, inputs.redactionIssueIds),
      loadInputFacts: (inputs) =>
        actSvc.inputFactsForIssues(companyId, inputs.commentIdsByIssue, {
          minCreatedAtByIssue: inputs.minCreatedAtByIssue,
        }),
    });
    capture = false;

    const convWindow = singleResult.commentWindowsByIssue.get(convIssue!.id)!;
    expect(convWindow.hasMore).toBe(true);
    expect(convWindow.comments.length).toBeGreaterThanOrEqual(20);
    const loadedFastReply = convWindow.comments.find((c) => c.id === fastReply!.id);
    expect(loadedFastReply?.fastResponseSourceCommentId).toBe(sourceCommentId);
    const singleFacts = singleResult.inputFacts.get(convIssue!.id) ?? [];
    expect(singleFacts.length).toBeGreaterThanOrEqual(20);

    // No standalone fast_response_requests query (piggybacked on comments.raw).
    expect(queries.some(({ query }) => /^\s*select[\s\S]*from "fast_response_requests"/i.test(query))).toBe(false);

    const rawCommentQuery = queries.find(({ query }) => /from "issue_comments"/i.test(query));
    expect(rawCommentQuery).toBeDefined();
    const inputFactsQuery = queries.find(({ query }) => /select distinct on/i.test(query));
    expect(inputFactsQuery).toBeDefined();

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const rawPlan = await explainJson(rawCommentQuery!.query, rawCommentQuery!.parameters, mode);
      const rawNodes = collectPlanNodes(rawPlan);
      expect(
        rawNodes.some((node) => node["Node Type"] === "WindowAgg"),
        `unexpected WindowAgg in single-conversation comments.raw under ${mode}`,
      ).toBe(false);
      expect(
        rawNodes.some((node) => node["Index Name"] === "issue_comments_pkey"),
        `unexpected issue_comments_pkey self-join under ${mode}`,
      ).toBe(false);

      const factsPlan = await explainJson(inputFactsQuery!.query, inputFactsQuery!.parameters, mode);
      const factsNodes = collectPlanNodes(factsPlan);
      expect(
        factsNodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "activity_log"),
        `unexpected Seq Scan on activity_log in single-issue inputFactsForIssues under ${mode}`,
      ).toBe(false);
      const factsBuffers = (factsPlan["Shared Hit Blocks"] ?? 0) + (factsPlan["Shared Read Blocks"] ?? 0);
      expect(
        factsBuffers,
        `expected indexed activity_log reads (< 350 buffers vs 3,400+ Seq Scan) in single-issue inputFactsForIssues under ${mode}, got ${factsBuffers}`,
      ).toBeLessThan(350);
    }

    // Also verify multi-issue inputFactsForIssues avoids Seq Scan on activity_log under force_generic_plan.
    const multiCommentIds = new Map<string, string[]>([
      [convIssue!.id, convWindow.comments.map((c) => c.id)],
      [secondIssue!.id, [secondComment!.id]],
    ]);
    const multiFloors = new Map<string, Date>([
      [convIssue!.id, new Date("2026-02-01T11:00:00Z")],
      [secondIssue!.id, new Date("2026-02-02T00:00:00Z")],
    ]);
    queries.length = 0;
    capture = true;
    const multiFacts = await actSvc.inputFactsForIssues(companyId, multiCommentIds, {
      minCreatedAtByIssue: multiFloors,
    });
    capture = false;
    expect(multiFacts.get(convIssue!.id)?.length).toBeGreaterThanOrEqual(20);
    expect(multiFacts.get(secondIssue!.id)?.length).toBe(1);
    expect(queries).toHaveLength(1);
    for (const mode of ["auto", "force_generic_plan"] as const) {
      const multiPlan = await explainJson(queries[0]!.query, queries[0]!.parameters, mode);
      const multiNodes = collectPlanNodes(multiPlan);
      expect(
        multiNodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "activity_log"),
        `unexpected Seq Scan on activity_log in multi-issue inputFactsForIssues under ${mode}`,
      ).toBe(false);
      const multiBuffers = (multiPlan["Shared Hit Blocks"] ?? 0) + (multiPlan["Shared Read Blocks"] ?? 0);
      expect(
        multiBuffers,
        `expected indexed activity_log reads (< 600 buffers vs 3,400+ Seq Scan) in multi-issue inputFactsForIssues under ${mode}, got ${multiBuffers}`,
      ).toBeLessThan(600);
    }
  }, 60_000);

  it("avoids company-wide activity_log Seq Scan in forIssueWithActorNames and forIssues under force_generic_plan with exact parity", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const userId = "perf-activity-user-1";
    await db.insert(companies).values([
      { id: companyId, name: "ActivityPerfCo", issuePrefix: "APC" },
      { id: otherCompanyId, name: "OtherActivityCo", issuePrefix: "OAC" },
    ]);
    await db.insert(authUsers).values({
      id: userId,
      name: "Activity Reviewer",
      email: "activity-reviewer@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ActivityAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [issueA, issueB, issueC, noiseIssue] = await db.insert(issues).values([
      { companyId, title: "Target issue A", status: "in_progress", assigneeAgentId: agentId },
      { companyId, title: "Target issue B", status: "in_progress", assigneeAgentId: agentId },
      { companyId, title: "Target issue C", status: "todo" },
      { companyId, title: "Noise issue", status: "done" },
    ]).returning();

    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${noiseIssue!.id}::text,
        jsonb_build_object('step', n, 'note', repeat('x', 220)),
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 12000) n
    `);

    await db.insert(activityLog).values([
      { companyId, actorType: "agent", actorId: agentId.toUpperCase(), action: "issue.updated", entityType: "issue", entityId: issueA!.id, details: { field: "status" }, createdAt: new Date("2026-02-05T00:01:00Z") },
      { companyId, actorType: "user", actorId: userId, action: "issue.comment_added", entityType: "issue", entityId: issueA!.id, details: { commentId: "c-1" }, createdAt: new Date("2026-02-05T00:02:00Z") },
      { companyId, actorType: "user", actorId: "local-board", action: "project.created", entityType: "project", entityId: randomUUID(), details: { sourceIssueId: issueA!.id }, createdAt: new Date("2026-02-05T00:03:00Z") },
      { companyId, actorType: "agent", actorId: agentId, action: "record.upserted", entityType: "record", entityId: randomUUID(), details: { sourceIssueId: issueA!.id }, createdAt: new Date("2026-02-05T00:04:00Z") },
      { companyId, actorType: "agent", actorId: agentId, action: "record.deleted", entityType: "record", entityId: randomUUID(), details: { sourceIssueId: issueA!.id }, createdAt: new Date("2026-02-05T00:05:00Z") },
      { companyId, actorType: "agent", actorId: agentId, action: "routine.revision_created", entityType: "routine", entityId: randomUUID(), details: { sourceIssueId: issueB!.id }, createdAt: new Date("2026-02-05T00:06:00Z") },
      { companyId, actorType: "system", actorId: "system", action: "company.skill_created", entityType: "company_skill", entityId: randomUUID(), details: { sourceIssueId: issueB!.id }, createdAt: new Date("2026-02-05T00:07:00Z") },
      { companyId: otherCompanyId, actorType: "system", actorId: "system", action: "issue.updated", entityType: "issue", entityId: issueA!.id, details: { foreign: true }, createdAt: new Date("2026-02-05T00:08:00Z") },
    ]);

    await db.execute(sql`analyze activity_log`);

    const baselineScanPlan = await explainJson(
      `select count(*) from "activity_log" where "company_id" = $1`,
      [companyId],
      "auto",
    );
    const baselineScanBuffers =
      (baselineScanPlan["Shared Hit Blocks"] ?? 0) + (baselineScanPlan["Shared Read Blocks"] ?? 0);
    expect(baselineScanBuffers).toBeGreaterThan(400);

    const actSvc = activityService(db);

    queries.length = 0;
    capture = true;
    const singleNamed = await actSvc.forIssueWithActorNames(companyId, issueA!.id, 50);
    capture = false;

    const expectedSingleNamed = await actSvc.withActorNames(await actSvc.forIssue(issueA!.id, 50, companyId));
    expect(singleNamed).toEqual(expectedSingleNamed);
    expect(singleNamed.map((row) => row.actorName)).toEqual([
      "ActivityAgent",
      "Board",
      "Activity Reviewer",
      "ActivityAgent",
    ]);
    expect(queries).toHaveLength(1);
    const singleQuery = queries[0]!;

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainJson(singleQuery.query, singleQuery.parameters, mode);
      const nodes = collectPlanNodes(plan);
      expect(
        nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "activity_log"),
        `unexpected Seq Scan on activity_log in forIssueWithActorNames under ${mode}`,
      ).toBe(false);
      expect(
        nodes.some((node) => node["Node Type"] === "WindowAgg"),
        `unexpected WindowAgg in single-issue forIssueWithActorNames under ${mode}`,
      ).toBe(false);
      const buffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
      expect(buffers, `expected < 150 buffers in forIssueWithActorNames under ${mode}, got ${buffers}`).toBeLessThan(150);
    }

    queries.length = 0;
    capture = true;
    const multiByIssue = await actSvc.forIssues(companyId, [issueA!.id, issueB!.id, issueC!.id], 50);
    capture = false;

    expect(multiByIssue.get(issueA!.id)).toEqual(await actSvc.forIssue(issueA!.id, 50, companyId));
    expect(multiByIssue.get(issueB!.id)).toEqual(await actSvc.forIssue(issueB!.id, 50, companyId));
    expect(multiByIssue.get(issueC!.id)).toEqual([]);
    expect(queries).toHaveLength(1);
    const multiQuery = queries[0]!;

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainJson(multiQuery.query, multiQuery.parameters, mode);
      const nodes = collectPlanNodes(plan);
      expect(
        nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "activity_log"),
        `unexpected Seq Scan on activity_log in forIssues under ${mode}`,
      ).toBe(false);
      const buffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
      expect(buffers, `expected < 250 buffers in forIssues under ${mode}, got ${buffers}`).toBeLessThan(250);
    }

    queries.length = 0;
    capture = true;
    const listedPage = await actSvc.list({ companyId, limit: 500 });
    capture = false;
    expect(listedPage).toHaveLength(500);
    expect(listedPage.every((row) => row.companyId === companyId)).toBe(true);
    const listMainQuery = queries.find(({ query }) => /al_lat/i.test(query));
    expect(listMainQuery).toBeDefined();

    queries.length = 0;
    capture = true;
    const listedNamedPage = await actSvc.listWithActorNames({ companyId, limit: 500 });
    capture = false;
    expect(listedNamedPage).toEqual(await actSvc.withActorNames(listedPage));
    const listNamedMainQuery = queries.find(({ query }) => /al_lat/i.test(query));
    expect(listNamedMainQuery).toBeDefined();

    for (const [label, capturedQuery] of [
      ["list(limit=500)", listMainQuery!],
      ["listWithActorNames(limit=500)", listNamedMainQuery!],
    ] as const) {
      for (const mode of ["auto", "force_generic_plan"] as const) {
        const plan = await explainJson(capturedQuery.query, capturedQuery.parameters, mode);
        const nodes = collectPlanNodes(plan);
        expect(
          nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "activity_log"),
          `unexpected Seq Scan on activity_log in ${label} under ${mode}`,
        ).toBe(false);
      }
    }

    const [privateDashboardIssue] = await db.insert(issues).values({
      companyId,
      title: "Private dashboard thread",
      status: "in_progress",
      originKind: "responsibility_dashboard",
      originId: "other-dashboard-owner",
    }).returning();
    const tieHigh = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const tieMid = "88888888-8888-4888-8888-888888888888";
    const tieLow = "11111111-1111-4111-8111-111111111111";
    const subMsAfter = "22222222-2222-4222-8222-222222222222";
    await db.execute(sql`
      insert into activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select
        ('aaaa0000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
        ${companyId}::uuid,
        'system',
        'system',
        'issue.updated',
        'issue',
        ${privateDashboardIssue!.id}::text,
        jsonb_build_object('hiddenIdx', n),
        '2026-02-06T00:00:00.123456Z'::timestamptz
      from generate_series(1, 134) n
      union all
      values
        (${tieLow}::uuid, ${companyId}::uuid, 'user', ${userId}::text, 'tie.low', 'issue', ${issueA!.id}::text, '{}'::jsonb, '2026-02-06T00:00:00.123456Z'::timestamptz),
        (${tieHigh}::uuid, ${companyId}::uuid, 'agent', ${agentId}::text, 'tie.high', 'issue', ${issueA!.id}::text, '{}'::jsonb, '2026-02-06T00:00:00.123456Z'::timestamptz),
        (${tieMid}::uuid, ${companyId}::uuid, 'user', 'local-board', 'tie.mid', 'issue', ${issueA!.id}::text, '{}'::jsonb, '2026-02-06T00:00:00.123456Z'::timestamptz),
        (${subMsAfter}::uuid, ${companyId}::uuid, 'user', 'local-board', 'tie.subms', 'issue', ${issueA!.id}::text, '{}'::jsonb, '2026-02-06T00:00:00.123100Z'::timestamptz)
    `);

    const tiedList = await actSvc.list({ companyId, limit: 10, dashboardUserId: userId });
    const tiedNamed = await actSvc.listWithActorNames({ companyId, limit: 10, dashboardUserId: userId });
    expect(tiedList.slice(0, 4).map((row) => row.id)).toEqual([tieHigh, tieMid, tieLow, subMsAfter]);
    expect(tiedNamed.slice(0, 4).map((row) => row.id)).toEqual([tieHigh, tieMid, tieLow, subMsAfter]);
  }, 60_000);

  it("batches run liveness backfill in O(1) waves with issue-scoped generic-plan indexes, deferred scheduling, and exact classification parity", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "BackfillPerfCo", issuePrefix: "BPC" },
      { id: otherCompanyId, name: "OtherBackfillCo", issuePrefix: "OBC" },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "BackfillAgent",
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    const [targetIssue] = await db.insert(issues).values({
      companyId,
      title: "Backfill target issue",
      description: "Verify batched liveness backfill parity and index usage.",
      status: "in_progress",
      assigneeAgentId: agentId,
    }).returning();
    const noiseIssues = await db.insert(issues).values(
      Array.from({ length: 40 }, (_, idx) => ({
        companyId,
        title: `Noise issue ${idx}`,
        status: "in_progress" as const,
        assigneeAgentId: agentId,
      })),
    ).returning();
    const noiseIssueIds = noiseIssues.map((iss) => iss.id);
    const ctxBlob = makeIncompressibleBlob(20);
    const resBlob = makeIncompressibleBlob(12);

    // 2,000 unrelated company runs with liveness_state IS NULL and 20 KB TOASTed context_snapshot.
    await db.execute(sql`
      with noise_ids as (
        select array_agg(x::uuid) as ids from unnest(${sql.param(noiseIssueIds)}::text[]) as x
      )
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, liveness_state, created_at, context_snapshot, result_json)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'issue',
        noise_ids.ids[1 + (n % 40)],
        noise_ids.ids[1 + (n % 40)],
        'native',
        case when n % 3 = 0 then 'cancelled' else 'failed' end,
        null,
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
        jsonb_build_object('issueId', (noise_ids.ids[1 + (n % 40)])::text, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('summary', 'Noise summary', 'transcript', ${resBlob} || n::text)
      from generate_series(1, 2000) n, noise_ids
    `);

    // 180 already-classified TOASTed runs on targetIssue (must not be detoasted during candidate lookup).
    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, liveness_state, created_at, context_snapshot, result_json)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'issue',
        ${targetIssue!.id}::uuid,
        ${targetIssue!.id}::uuid,
        'native',
        'succeeded',
        'advanced',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('issueId', ${targetIssue!.id}::text, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('summary', 'Classified summary', 'transcript', ${resBlob} || n::text)
      from generate_series(1, 180) n
    `);

    // Insert 20 unclassified candidate runs covering all 4 issue-association arms + diverse evidence & statuses,
    // plus 1 running run and 1 cross-company run (both excluded).
    const evidenceAt = new Date("2026-02-10T12:00:00.000Z");
    const runNativeOnly = randomUUID();
    const runIssueOnly = randomUUID();
    const runCtxPlanDoc = randomUUID();
    const runActivityContinuationDoc = randomUUID();
    const runWorkProduct = randomUUID();
    const runWorkspaceOpOnly = randomUUID();
    const runEventsAndComments = randomUUID();
    const runInterrupted = randomUUID();
    const runFailed = randomUUID();
    const runEmpty = randomUUID();
    const extraCandidateIds = Array.from({ length: 10 }, () => randomUUID());
    const runningExcludedId = randomUUID();
    const crossCompanyExcludedId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: runNativeOnly,
        companyId,
        agentId,
        runtimeMode: "native",
        nativeIssueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { continuationAttempt: 2, prompt: ctxBlob },
        resultJson: { summary: "Completed native turn." },
        createdAt: new Date("2026-02-10T11:01:00.000Z"),
      },
      {
        id: runIssueOnly,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { livenessContinuationAttempt: 1 },
        resultJson: { summary: "Next steps:\n- run pnpm test" },
        createdAt: new Date("2026-02-10T11:02:00.000Z"),
      },
      {
        id: runCtxPlanDoc,
        companyId,
        agentId,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: { summary: "Saved plan revision." },
        createdAt: new Date("2026-02-10T11:03:00.000Z"),
      },
      {
        id: runActivityContinuationDoc,
        companyId,
        agentId,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: {},
        resultJson: { summary: "Next steps:\n- inspect files" },
        createdAt: new Date("2026-02-10T11:04:00.000Z"),
      },
      {
        id: runWorkProduct,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: { summary: "Opened pull request." },
        createdAt: new Date("2026-02-10T11:05:00.000Z"),
      },
      {
        id: runWorkspaceOpOnly,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: { summary: "Next steps:\n- run pnpm build" },
        createdAt: new Date("2026-02-10T11:06:00.000Z"),
      },
      {
        id: runEventsAndComments,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        runtimeMode: "native",
        nativeIssueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: { summary: "Posted answer." },
        createdAt: new Date("2026-02-10T11:07:00.000Z"),
      },
      {
        id: runInterrupted,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "interrupted",
        errorCode: "process_lost",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        createdAt: new Date("2026-02-10T11:08:00.000Z"),
      },
      {
        id: runFailed,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "failed",
        errorCode: "adapter_failed",
        error: "boom",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        createdAt: new Date("2026-02-10T11:09:00.000Z"),
      },
      {
        id: runEmpty,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: {},
        createdAt: new Date("2026-02-10T11:10:00.000Z"),
      },
      ...extraCandidateIds.map((id, idx) => ({
        id,
        companyId,
        agentId,
        scopeKind: "issue" as const,
        issueId: targetIssue!.id,
        nativeIssueId: targetIssue!.id,
        runtimeMode: "native" as const,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
        resultJson: { summary: `Completed step ${idx}` },
        createdAt: new Date(Date.UTC(2026, 1, 10, 11, 20 + idx)),
      })),
      {
        id: runningExcludedId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: targetIssue!.id,
        status: "running",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
      },
      {
        id: crossCompanyExcludedId,
        companyId: otherCompanyId,
        agentId: otherAgentId,
        status: "succeeded",
        livenessState: null,
        contextSnapshot: { issueId: targetIssue!.id },
      },
    ]);

    // Attach evidence across all 6 evidence tables.
    await db.insert(issueComments).values({
      companyId,
      issueId: targetIssue!.id,
      authorAgentId: agentId,
      createdByRunId: runEventsAndComments,
      body: "Posted update",
      createdAt: evidenceAt,
      updatedAt: evidenceAt,
    });
    const planDocId = randomUUID();
    const planRevId = randomUUID();
    const contDocId = randomUUID();
    const contRevId = randomUUID();
    await db.insert(documents).values([
      {
        id: planDocId,
        companyId,
        title: "Plan",
        format: "markdown",
        latestBody: "# Plan",
        latestRevisionId: planRevId,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
      },
      {
        id: contDocId,
        companyId,
        title: "Continuation",
        format: "markdown",
        latestBody: "# Continuation",
        latestRevisionId: contRevId,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
      },
    ]);
    await db.insert(documentRevisions).values([
      {
        id: planRevId,
        companyId,
        documentId: planDocId,
        revisionNumber: 1,
        title: "Plan",
        format: "markdown",
        body: "# Plan",
        createdByAgentId: agentId,
        createdByRunId: runCtxPlanDoc,
        createdAt: evidenceAt,
      },
      {
        id: contRevId,
        companyId,
        documentId: contDocId,
        revisionNumber: 1,
        title: "Continuation",
        format: "markdown",
        body: "# Continuation",
        createdByAgentId: agentId,
        createdByRunId: runActivityContinuationDoc,
        createdAt: evidenceAt,
      },
    ]);
    await db.insert(issueDocuments).values([
      { companyId, issueId: targetIssue!.id, documentId: planDocId, key: "plan" },
      { companyId, issueId: targetIssue!.id, documentId: contDocId, key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY },
    ]);
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: targetIssue!.id,
      type: "pull_request",
      provider: "github",
      title: "PR 1",
      status: "open",
      createdByRunId: runWorkProduct,
      createdAt: evidenceAt,
      updatedAt: evidenceAt,
    });
    await db.insert(workspaceOperations).values({
      companyId,
      issueId: targetIssue!.id,
      heartbeatRunId: runWorkspaceOpOnly,
      phase: "provision",
      status: "succeeded",
      startedAt: evidenceAt,
    });
    // Link runActivityContinuationDoc ONLY via activity_log (no issueId / nativeIssueId / contextSnapshot.issueId).
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: targetIssue!.id,
      runId: runActivityContinuationDoc,
      createdAt: evidenceAt,
    });
    await db.insert(heartbeatRunEvents).values([
      {
        companyId,
        runId: runEventsAndComments,
        agentId,
        seq: 1,
        eventType: "tool.execution.completed",
        payload: { ok: true },
        createdAt: new Date("2026-02-10T12:05:00.000Z"),
      },
      {
        companyId,
        runId: runNativeOnly,
        agentId,
        seq: 1,
        eventType: "lifecycle",
        payload: { phase: "end" },
        createdAt: evidenceAt,
      },
    ]);

    await db.execute(sql`analyze`);

    // 1. Verify missingRunLivenessCandidatesQuery uses issue-scoped indexes (no Seq Scan, no company_liveness_idx, no activity_log_run_id_idx) under auto and force_generic_plan.
    const candSql = missingRunLivenessCandidatesQuery(db, companyId, targetIssue!.id, 20).toSQL();
    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainJson(candSql.sql, candSql.params, mode);
      const nodes = collectPlanNodes(plan);
      expect(
        nodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "heartbeat_runs"),
        `unexpected Seq Scan on heartbeat_runs in missingRunLivenessCandidatesQuery under ${mode}`,
      ).toBe(false);
      expect(
        nodes.some((node) => node["Index Name"] === "heartbeat_runs_company_liveness_idx"),
        `unexpected company-wide liveness index scan under ${mode}`,
      ).toBe(false);
      expect(
        nodes.some((node) => node["Index Name"] === "activity_log_run_id_idx"),
        `unexpected activity_log_run_id_idx scan under ${mode}`,
      ).toBe(false);
      const buffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
      expect(
        buffers,
        `expected bounded candidate lookup buffers (< 400 vs 14,462 TOAST-detoasting baseline) under ${mode}, got ${buffers}`,
      ).toBeLessThan(400);
    }

    // 2. Meter backfillMissingRunLivenessForIssue across all 20 candidates: <= 10 statements, <= 3 waits (vs 123+ serial statements).
    const beforeBackfill = meter.read();
    const backfilledCount = await backfillMissingRunLivenessForIssue(db, companyId, targetIssue!.id, 20);
    const afterBackfill = meter.read();
    expect(backfilledCount).toBe(20);
    expect(afterBackfill.statements - beforeBackfill.statements).toBeLessThanOrEqual(10);
    expect(afterBackfill.waits - beforeBackfill.waits).toBeLessThanOrEqual(3);

    // 3. Verify 100% classification parity on every distinct run scenario and non-candidate exclusion.
    const allCandidateIds = [
      runNativeOnly,
      runIssueOnly,
      runCtxPlanDoc,
      runActivityContinuationDoc,
      runWorkProduct,
      runWorkspaceOpOnly,
      runEventsAndComments,
      runInterrupted,
      runFailed,
      runEmpty,
      ...extraCandidateIds,
    ];
    const persistedRows = await db
      .select({
        id: heartbeatRuns.id,
        livenessState: heartbeatRuns.livenessState,
        livenessReason: heartbeatRuns.livenessReason,
        continuationAttempt: heartbeatRuns.continuationAttempt,
        lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
        nextAction: heartbeatRuns.nextAction,
      })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = any(${sql.param([...allCandidateIds, runningExcludedId, crossCompanyExcludedId])}::uuid[])`);
    const byId = new Map(persistedRows.map((row) => [row.id, row]));

    expect(byId.get(runningExcludedId)?.livenessState).toBeNull();
    expect(byId.get(crossCompanyExcludedId)?.livenessState).toBeNull();

    // Native-only run had only a 'lifecycle' event (filtered out of concrete tool/action evidence) and continuationAttempt=2.
    expect(byId.get(runNativeOnly)).toMatchObject({
      livenessState: "needs_followup",
      continuationAttempt: 2,
      lastUsefulActionAt: null,
    });
    // Issue-only run had runnable next steps and livenessContinuationAttempt=1.
    expect(byId.get(runIssueOnly)).toMatchObject({
      livenessState: "plan_only",
      continuationAttempt: 1,
      nextAction: "run pnpm test",
    });
    // Plan document revision counts as concrete evidence.
    expect(byId.get(runCtxPlanDoc)).toMatchObject({
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 document revision(s)",
      lastUsefulActionAt: evidenceAt,
    });
    // Continuation summary document is excluded from document evidence, while the linking activity_log row counts as activity evidence.
    expect(byId.get(runActivityContinuationDoc)).toMatchObject({
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 activity event(s)",
      lastUsefulActionAt: evidenceAt,
    });
    expect(byId.get(runWorkProduct)).toMatchObject({
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 work product(s)",
      lastUsefulActionAt: evidenceAt,
    });
    // Workspace operation alone is setup evidence, not concrete progress, so runnable next steps classify as plan_only.
    const expectedWorkspaceOp = classifyRunLiveness({
      runStatus: "succeeded",
      issue: {
        status: targetIssue!.status,
        title: targetIssue!.title,
        description: targetIssue!.description,
        workMode: targetIssue!.workMode,
      },
      resultJson: { summary: "Next steps:\n- run pnpm build" },
      continuationAttempt: 0,
      evidence: { workspaceOperationsCreated: 1, latestEvidenceAt: evidenceAt },
    });
    expect(byId.get(runWorkspaceOpOnly)).toMatchObject({
      livenessState: expectedWorkspaceOp.livenessState,
      livenessReason: expectedWorkspaceOp.livenessReason,
      nextAction: expectedWorkspaceOp.nextAction,
      lastUsefulActionAt: expectedWorkspaceOp.lastUsefulActionAt,
    });
    expect(byId.get(runEventsAndComments)).toMatchObject({
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 issue comment(s), 1 tool/action event(s)",
      lastUsefulActionAt: new Date("2026-02-10T12:05:00.000Z"),
    });
    expect(byId.get(runInterrupted)).toMatchObject({
      livenessState: "needs_followup",
      livenessReason: "Run interrupted (process_lost)",
    });
    expect(byId.get(runFailed)).toMatchObject({
      livenessState: "failed",
      livenessReason: "Run ended with failed (adapter_failed)",
    });
    expect(byId.get(runEmpty)).toMatchObject({
      livenessState: "empty_response",
    });

    // 4. Now that targetIssue is clean (0 missing runs, 200 classified TOASTed runs + 2,000 unclassified noise runs),
    // backfillMissingRunLivenessForIssue must execute exactly 1 statement / 1 wait with zero TOAST reads.
    const cleanBefore = meter.read();
    const cleanCount = await backfillMissingRunLivenessForIssue(db, companyId, targetIssue!.id, 20);
    const cleanAfter = meter.read();
    expect(cleanCount).toBe(0);
    expect(cleanAfter.statements - cleanBefore.statements).toBe(1);
    expect(cleanAfter.waits - cleanBefore.waits).toBe(1);
    for (const mode of ["auto", "force_generic_plan"] as const) {
      const cleanPlan = await explainJson(candSql.sql, candSql.params, mode);
      const cleanBuffers = (cleanPlan["Shared Hit Blocks"] ?? 0) + (cleanPlan["Shared Read Blocks"] ?? 0);
      expect(cleanBuffers, `expected zero TOAST reads on clean issue under ${mode}, got ${cleanBuffers}`).toBeLessThan(250);
    }

    // 5. Verify runsForIssue defers background backfill until after foreground read queries complete.
    const deferredRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: deferredRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: targetIssue!.id,
      nativeIssueId: targetIssue!.id,
      runtimeMode: "native",
      status: "succeeded",
      livenessState: null,
      contextSnapshot: { issueId: targetIssue!.id },
      resultJson: { summary: "Deferred backfill check" },
    });
    const svc = activityService(db);
    meter.startLog();
    const fgRuns = await svc.runsForIssue(companyId, targetIssue!.id);
    const logAtForegroundReturn = meter.stopLog();
    expect(fgRuns.some((r) => r.runId === deferredRunId)).toBe(true);
    // At the synchronous point where runsForIssue resolves, no UPDATE heartbeat_runs statement has executed yet.
    expect(logAtForegroundReturn.some((entry) => /^\s*update\s+"heartbeat_runs"/i.test(entry.sql))).toBe(false);

    // Wait briefly for the deferred background pass to classify deferredRunId.
    const deadline = performance.now() + 900;
    let deferredState: string | null = null;
    while (performance.now() < deadline) {
      const [row] = await db
        .select({ livenessState: heartbeatRuns.livenessState })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, deferredRunId));
      deferredState = row?.livenessState ?? null;
      if (deferredState !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(deferredState).toBe("needs_followup");
  }, 60_000);

  it("keeps unbounded GET /api/issues/:id/runs generic-plan-safe across 250 settled native runs across multi-tenant noise and emits Server-Timing + endpoint-gated foldable OTel spans", async () => {
    const companyIds = Array.from({ length: 12 }, () => randomUUID());
    const companyId = companyIds[0]!;
    const userId = "perf-runs-route-user";
    await db.insert(companies).values(
      companyIds.map((id, idx) => ({ id, name: `Tenant${idx}`, issuePrefix: `TN${String(idx).padStart(2, "0")}` })),
    );
    await db.insert(authUsers).values({
      id: userId,
      name: "Runs Route User",
      email: "runs-route@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const agentRows = await db.insert(agents).values(
      companyIds.map((cid, idx) => ({
        id: randomUUID(),
        companyId: cid,
        name: `TenantAgent${idx}`,
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    ).returning();
    const agentId = agentRows[0]!.id;

    const [convIssue] = await db.insert(issues).values({
      companyId,
      title: "250-run native conversation",
      status: "in_progress",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: "active",
    }).returning();
    const noiseIssues = await db.insert(issues).values([
      ...Array.from({ length: 30 }, (_, idx) => ({
        companyId,
        title: `Same-company noise ${idx}`,
        status: "in_progress" as const,
        assigneeAgentId: agentId,
      })),
      ...companyIds.slice(1).map((cid, idx) => ({
        companyId: cid,
        title: `Other-company noise ${idx + 1}`,
        status: "in_progress" as const,
        assigneeAgentId: agentRows[idx + 1]!.id,
      })),
    ]).returning();
    const sameCompanyNoiseIds = noiseIssues.slice(0, 30).map((iss) => iss.id);
    const otherCompanyIssues = noiseIssues.slice(30);

    const ctxBlob = makeIncompressibleBlob(16);
    const resBlob = makeIncompressibleBlob(10);

    // 1,800 same-company noise runs across 30 issues + 1,100 cross-company runs across 11 other companies.
    await db.execute(sql`
      with noise_ids as (
        select array_agg(x::uuid) as ids from unnest(${sql.param(sameCompanyNoiseIds)}::text[]) as x
      )
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, liveness_state, created_at)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'issue',
        noise_ids.ids[1 + (n % 30)],
        noise_ids.ids[1 + (n % 30)],
        'native',
        'succeeded',
        'advanced',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 1800) n, noise_ids
    `);
    for (let i = 1; i < companyIds.length; i++) {
      await db.execute(sql`
        insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, liveness_state, created_at)
        select
          ${companyIds[i]!}::uuid,
          ${agentRows[i]!.id}::uuid,
          'issue',
          ${otherCompanyIssues[i - 1]!.id}::uuid,
          ${otherCompanyIssues[i - 1]!.id}::uuid,
          'native',
          'succeeded',
          'advanced',
          '2026-01-10T00:00:00Z'::timestamptz + n * interval '10 seconds'
        from generate_series(1, 100) n
      `);
    }

    // 250 settled native runs on convIssue with TOASTed context_snapshot + result_json.
    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, liveness_state, created_at, started_at, finished_at, context_snapshot, result_json, usage_json)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'issue',
        ${convIssue!.id}::uuid,
        ${convIssue!.id}::uuid,
        'native',
        case when n % 20 = 0 then 'cancelled' else 'succeeded' end,
        'advanced',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:30Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('issueId', ${convIssue!.id}::text, 'wakeReason', 'issue_commented', 'wakeCommentId', 'cmt-' || n::text, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('stopReason', 'completed', 'costUsd', 0.04, 'transcript', ${resBlob} || n::text),
        jsonb_build_object('inputTokens', 4000, 'outputTokens', 900)
      from generate_series(1, 250) n
    `);

    // Populate environment_leases, native_run_finalizations, and heartbeat_run_events (with item.delta noise) across companies.
    await db.execute(sql`
      insert into environment_leases (company_id, environment_id, heartbeat_run_id, status, last_used_at)
      select hr.company_id, (select id from environments limit 1), hr.id, 'released', now()
      from heartbeat_runs hr
    `);
    await db.execute(sql`
      insert into native_run_finalizations (run_id, company_id, issue_id, phase, attempt)
      select id, company_id, native_issue_id, 'committed', 1
      from heartbeat_runs
      where native_issue_id is not null
    `);
    await db.execute(sql`
      insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
      select
        hr.company_id,
        hr.id,
        hr.agent_id,
        n,
        case when n in (10, 50) then 'tool.execution.started'
             when n in (11, 51) then 'tool.execution.completed'
             else 'item.delta' end,
        case when n in (10, 11, 50, 51) then
          jsonb_build_object('prpEvent', jsonb_build_object(
            'schema', 'paperclip.prp.event.v1',
            'schemaVersion', 1,
            'runId', hr.id::text,
            'eventType', case when n % 2 = 0 then 'tool.execution.started' else 'tool.execution.completed' end,
            'payload', jsonb_build_object('schema', 'paperclip.tool.execution.v1', 'executionId', 'exec-' || (n / 10), 'name', 'Read')
          ))
        else
          '{"prpEvent":{"schema":"paperclip.prp.event.v1","payload":{"channel":"final","text":"delta"}}}'::jsonb
        end
      from (select id, company_id, agent_id from heartbeat_runs where company_id = ${companyId}::uuid and issue_id = ${convIssue!.id}::uuid) hr
      cross join generate_series(1, 120) n
    `);

    await db.execute(sql`analyze`);

    const svc = activityService(db);
    // Warm prepared statements once so metering reflects steady-state reads.
    await svc.runsForIssue(companyId, convIssue!.id, userId, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set([convIssue!.id]),
    });

    queries.length = 0;
    capture = true;
    const beforeWarm = meter.read();
    const warmRuns = await svc.runsForIssue(companyId, convIssue!.id, userId, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set([convIssue!.id]),
    });
    const afterWarm = meter.read();
    capture = false;

    expect(warmRuns).toHaveLength(250);
    expect(warmRuns[0]!.workPreview).toHaveLength(2);
    expect(warmRuns[0]!.environmentLease?.status).toBe("released");
    expect(warmRuns[0]!.execution?.phase).toBe("completed");
    expect(afterWarm.statements - beforeWarm.statements).toBeLessThanOrEqual(7);
    expect(afterWarm.waits - beforeWarm.waits).toBe(2);

    // Zero standalone external-provider / queue-wait queries when all runs are settled.
    expect(
      queries.some(({ query }) =>
        !/from "native_run_finalizations"/i.test(query)
        && /\bfrom\s+"(?:dot_runner_assignments|muse_runner_assignments|dot_agent_bindings|muse_agent_bindings)"/i.test(query),
      ),
    ).toBe(false);

    const mainRunsQuery = queries.find(({ query }) => /as "heartbeat_runs"/i.test(query));
    const workPreviewQuery = queries.find(({ query }) => /from heartbeat_run_events/i.test(query));
    const leaseQuery = queries.find(({ query }) => /from "environment_leases"/i.test(query));
    const coordinatorQuery = queries.find(({ query }) => /from "native_run_finalizations"/i.test(query));
    expect(mainRunsQuery).toBeDefined();
    expect(workPreviewQuery).toBeDefined();
    expect(leaseQuery).toBeDefined();
    expect(coordinatorQuery).toBeDefined();

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const mainPlan = await explainJson(mainRunsQuery!.query, mainRunsQuery!.parameters, mode);
      const mainNodes = collectPlanNodes(mainPlan);
      expect(
        mainNodes.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "heartbeat_runs"),
        `unexpected Seq Scan on heartbeat_runs in unbounded runsForIssue under ${mode}`,
      ).toBe(false);
      expect(
        mainNodes.some((node) => node["Index Name"] === "heartbeat_runs_company_id_agent_responsible_user_idx"),
        `unexpected company-wide agent index scan in unbounded runsForIssue under ${mode}`,
      ).toBe(false);

      const previewPlan = await explainJson(workPreviewQuery!.query, workPreviewQuery!.parameters, mode);
      const previewNodes = collectPlanNodes(previewPlan);
      expect(
        previewNodes.some((node) => node["Index Name"] === "heartbeat_run_events_work_preview_run_idx"),
        `expected work_preview partial index under ${mode}`,
      ).toBe(true);
      expect(
        previewNodes.some((node) => node["Index Name"] === "heartbeat_run_events_company_run_idx"),
        `unexpected full-event company_run_idx scan under ${mode}`,
      ).toBe(false);

      const leasePlan = await explainJson(leaseQuery!.query, leaseQuery!.parameters, mode);
      const leaseNodes = collectPlanNodes(leasePlan);
      expect(
        leaseNodes.some((node) => node["Index Name"] === "environment_leases_company_last_used_idx"),
        `unexpected company-wide environment_leases_company_last_used_idx BitmapAnd under ${mode}`,
      ).toBe(false);

      const coordPlan = await explainJson(coordinatorQuery!.query, coordinatorQuery!.parameters, mode);
      const coordNodes = collectPlanNodes(coordPlan);
      expect(
        coordNodes.some((node) => node["Index Name"] === "native_run_finalizations_company_issue_idx"),
        `unexpected company-wide native_run_finalizations_company_issue_idx BitmapAnd under ${mode}`,
      ).toBe(false);
    }

    // Route-level Server-Timing + endpoint-gated foldable OTel spans + auth-before-400 precedence.
    const buildApp = (actor: Express.Request["actor"]) => {
      const app = express();
      app.use(express.json());
      app.use("/api", apiServerTiming());
      app.use((req, _res, next) => {
        req.actor = actor;
        next();
      });
      app.use("/api", activityRoutes(db));
      app.use(errorHandler);
      return app;
    };

    const boardActor: Express.Request["actor"] = {
      type: "board",
      userId,
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    };
    const app = buildApp(boardActor);

    // Endpoint OFF -> strict OTel no-op + compact content-free Server-Timing header.
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const getTracerSpy = vi.spyOn(trace, "getTracer");
    const allRes = await request(app).get(`/api/issues/${convIssue!.id}/runs`);
    expect(allRes.status).toBe(200);
    expect(allRes.body).toHaveLength(250);
    expect(getTracerSpy).not.toHaveBeenCalled();

    const stHeader = String(allRes.headers["server-timing"] ?? "");
    expect(stHeader).toContain("paperclip_issue_runs;dur=");
    expect(stHeader).toContain("runs_access;dur=");
    expect(stHeader).toContain("runs_query;dur=");
    expect(stHeader).toContain("runs_enrich;dur=");
    expect(stHeader).toContain("runs_redact;dur=");
    expect(stHeader).toContain("paperclip_api;dur=");
    expect(stHeader.length).toBeLessThan(255);
    expect(stHeader).not.toContain(companyId);
    expect(stHeader).not.toContain(convIssue!.id);
    expect(stHeader).not.toContain(warmRuns[0]!.runId);

    // Cross-tenant caller with invalid runIds must receive 404 (concealed authz) rather than 400 validation error.
    const crossTenantApp = buildApp({
      type: "board",
      userId: "other-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyIds[1]!],
    });
    const crossTenantInvalidRes = await request(crossTenantApp).get(
      `/api/issues/${convIssue!.id}/runs?runIds=not-a-uuid`,
    );
    expect(crossTenantInvalidRes.status).toBe(404);

    // Endpoint ON -> foldable root + active child spans for all, recent, and selected views + ERROR status on failure.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const recordedSpans: Array<{
      name: string;
      parent: string | null;
      attributes: Record<string, unknown>;
      ended: boolean;
      status?: unknown;
    }> = [];
    const activeStack: string[] = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (
        name: string,
        options: { attributes?: Record<string, unknown> },
        fn: (span: {
          setAttribute: (k: string, v: unknown) => void;
          setStatus: (s: unknown) => void;
          end: () => void;
        }) => unknown,
      ) => {
        const record = {
          name,
          parent: activeStack.at(-1) ?? null,
          attributes: { ...(options?.attributes ?? {}) },
          ended: false,
          status: undefined as unknown,
        };
        recordedSpans.push(record);
        activeStack.push(name);
        const pop = () => {
          const idx = activeStack.lastIndexOf(name);
          if (idx >= 0) activeStack.splice(idx, 1);
        };
        try {
          const res = fn({
            setAttribute: (k, v) => {
              record.attributes[k] = v;
            },
            setStatus: (s) => {
              record.status = s;
            },
            end: () => {
              record.ended = true;
            },
          });
          return Promise.resolve(res).finally(pop);
        } catch (err) {
          pop();
          throw err;
        }
      },
    } as never);

    const recentRes = await request(app).get(`/api/issues/${convIssue!.id}/runs?view=recent`);
    expect(recentRes.status).toBe(200);
    expect(recentRes.body).toHaveLength(2);
    expect(recordedSpans.map((s) => ({ name: s.name, parent: s.parent }))).toEqual([
      { name: "issue_runs.read", parent: null },
      { name: "issue_runs.read.access", parent: "issue_runs.read" },
      { name: "issue_runs.read.query", parent: "issue_runs.read" },
      { name: "issue_runs.read.enrich", parent: "issue_runs.read" },
      { name: "issue_runs.read.redact", parent: "issue_runs.read" },
    ]);
    expect(recordedSpans[0]?.attributes).toEqual({
      "issue_runs.view": "recent",
      "issue_runs.is_conversation": true,
      "issue_runs.count": 2,
    });
    expect(recordedSpans.every((s) => s.ended)).toBe(true);

    recordedSpans.length = 0;
    const selectedId = warmRuns[0]!.runId;
    const selectedRes = await request(app).get(`/api/issues/${convIssue!.id}/runs?runIds=${selectedId}`);
    expect(selectedRes.status).toBe(200);
    expect(selectedRes.body).toHaveLength(1);
    expect(recordedSpans[0]?.attributes).toEqual({
      "issue_runs.view": "selected",
      "issue_runs.is_conversation": true,
      "issue_runs.count": 1,
    });

    recordedSpans.length = 0;
    const failingTiming = createIssueRunsTiming({ "issue_runs.view": "all" });
    await expect(
      failingTiming.run(async () => {
        await failingTiming.time("query", async () => {
          throw new Error("simulated query failure");
        });
      }),
    ).rejects.toThrow("simulated query failure");
    expect(recordedSpans.every((s) => s.ended)).toBe(true);
    expect(recordedSpans.every((s) => (s.status as { code?: number } | undefined)?.code === SpanStatusCode.ERROR)).toBe(true);
  }, 60_000);

  it("eliminates foldable-activity Values Scan loops and large item/text jsonb_to_record extraction in queryWorkPreviewsForRuns and runWorkPreview while preserving WorkMark parity", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "WorkPreviewPerfCo", issuePrefix: "WPP" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "PreviewAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [task] = await db.insert(issues).values({
      companyId,
      title: "Task with 60 runs and large tool_result / output payloads",
      status: "in_progress",
      assigneeAgentId: agentId,
    }).returning();

    const runRows = await db.insert(heartbeatRuns).values(
      Array.from({ length: 60 }, (_, idx) => ({
        companyId,
        agentId,
        issueId: task!.id,
        nativeIssueId: task!.id,
        runtimeMode: "native" as const,
        status: "succeeded",
        createdAt: new Date(Date.UTC(2026, 5, 1, 0, idx, 0)),
      })),
    ).returning({ id: heartbeatRuns.id });
    const runIds = runRows.map((r) => r.id);

    const largeBlob = makeIncompressibleBlob(16);
    for (const runId of runIds.slice(0, 59)) {
      await db.execute(sql`
        insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
        select
          ${companyId}::uuid,
          ${runId}::uuid,
          ${agentId}::uuid,
          g,
          case
            when g % 3 = 1 then 'tool.execution.started'
            when g % 3 = 2 then 'tool.execution.completed'
            else 'item.completed'
          end,
          case
            when g % 3 = 1 then jsonb_build_object(
              'prpEvent', jsonb_build_object(
                'schema', 'paperclip.prp.event.v1',
                'schemaVersion', 1,
                'runId', ${runId}::text,
                'emittedAt', '2026-06-01T00:00:01.000Z',
                'eventType', 'tool.execution.started',
                'payload', jsonb_build_object(
                  'schema', 'paperclip.tool.execution.v1',
                  'executionId', 'exec-' || g::text,
                  'transport', 'process',
                  'operation', 'read',
                  'target', 'src/index.ts'
                )
              )
            )
            when g % 3 = 2 then jsonb_build_object(
              'prpEvent', jsonb_build_object(
                'schema', 'paperclip.prp.event.v1',
                'schemaVersion', 1,
                'runId', ${runId}::text,
                'emittedAt', '2026-06-01T00:00:02.000Z',
                'eventType', 'tool.execution.completed',
                'payload', jsonb_build_object(
                  'schema', 'paperclip.tool.execution.v1',
                  'executionId', 'exec-' || (g - 1)::text,
                  'transport', 'process',
                  'operation', 'read',
                  'target', 'src/index.ts',
                  'output', ${largeBlob}::text
                )
              )
            )
            else jsonb_build_object(
              'prpEvent', jsonb_build_object(
                'schema', 'paperclip.prp.event.v1',
                'schemaVersion', 1,
                'runId', ${runId}::text,
                'emittedAt', '2026-06-01T00:00:03.000Z',
                'eventType', 'item.completed',
                'payload', jsonb_build_object(
                  'item', jsonb_build_object(
                    'type', 'tool_result',
                    'tool_use_id', 'tu-' || g::text,
                    'name', 'Grep',
                    'text', ${largeBlob}::text
                  )
                )
              )
            )
          end
        from generate_series(1, 15) g
      `);
    }

    // Seed runIds[59] with every semantic edge case (foldable provider activities, terminal/memory tool kinds,
    // verification.recorded + item.completed verification, reasoning/progress/commentary empty vs non-empty text,
    // process operations search/read/list/bash, bridge call pairing, and paperclip_finish filtering).
    const parityRunId = runIds[59]!;
    const mkEv = (seq: number, eventType: string, emittedAt: string, payload: Record<string, unknown>, itemId?: string) => ({
      companyId,
      runId: parityRunId,
      agentId,
      seq,
      eventType,
      payload: {
        prpEvent: {
          schema: "paperclip.prp.event.v1",
          schemaVersion: 1,
          runId: parityRunId,
          emittedAt,
          ...(itemId ? { itemId } : {}),
          eventType,
          payload,
        },
      },
    });
    await db.insert(heartbeatRunEvents).values([
      mkEv(1, "research.started", "2026-06-01T01:00:01.000Z", { schema: "paperclip.research.v1", researchId: "r-1" }),
      mkEv(2, "research.completed", "2026-06-01T01:00:02.000Z", { schema: "paperclip.research.v1", researchId: "r-1" }),
      mkEv(3, "terminal.input.sent", "2026-06-01T01:00:03.000Z", { schema: "paperclip.terminal.input_sent.v1", executionId: "term-1" }),
      mkEv(4, "memory.citation.referenced", "2026-06-01T01:00:04.000Z", { schema: "paperclip.memory.citation.v1", citationId: "cit-1" }),
      mkEv(5, "plan.updated", "2026-06-01T01:00:05.000Z", { schema: "paperclip.plan.updated.v1", planId: "plan-1" }),
      // Unmatched activity schema or empty idKey must NOT match as foldable activity:
      mkEv(6, "plan.updated", "2026-06-01T01:00:06.000Z", { schema: "paperclip.plan.updated.v1", planId: "" }),
      mkEv(7, "verification.recorded", "2026-06-01T01:00:07.000Z", { name: "pnpm test" }, "ver-1"),
      mkEv(8, "item.completed", "2026-06-01T01:00:08.000Z", { kind: "verification", id: "ver-2", name: "typecheck" }),
      mkEv(9, "item.completed", "2026-06-01T01:00:09.000Z", { kind: "reasoning", id: "reas-empty", text: "   " }),
      mkEv(10, "item.completed", "2026-06-01T01:00:10.000Z", { kind: "reasoning", id: "reas-ok", text: "Thinking through plan" }),
      mkEv(11, "item.completed", "2026-06-01T01:00:11.000Z", { channel: "commentary", item: { id: "comm-ok", name: "Update", text: "Checking logs" } }),
      mkEv(12, "tool.execution.started", "2026-06-01T01:00:12.000Z", { schema: "paperclip.tool.execution.v1", executionId: "p-list", transport: "process", operation: "list", target: "src" }),
      mkEv(13, "tool.execution.started", "2026-06-01T01:00:13.000Z", { schema: "paperclip.tool.execution.v1", executionId: "p-bash", transport: "process", operation: "read", target: "" }),
      mkEv(14, "item.started", "2026-06-01T01:00:14.000Z", { item: { type: "tool_use", id: "fin-1", name: "paperclip_finish" } }),
    ]);

    await db.execute(sql`analyze heartbeat_runs, heartbeat_run_events`);

    queries.length = 0;
    capture = true;
    const batchPreviews = await queryWorkPreviewsForRuns(db, companyId, runIds);
    capture = false;

    const previewQueries = queries.filter((q) => /from heartbeat_run_events/i.test(q.query));
    expect(previewQueries).toHaveLength(1);

    // Inline `runWorkPreview` SQL expression must return identical WorkMark[] for parityRunId.
    const [inlineRow] = await db
      .select({ preview: runWorkPreview })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, parityRunId));
    const expectedParityMarks = [
      { at: "2026-06-01T01:00:01.000Z", kind: "progress", name: "research" },
      { at: "2026-06-01T01:00:03.000Z", kind: "tool", name: "terminal" },
      { at: "2026-06-01T01:00:04.000Z", kind: "tool", name: "memory" },
      { at: "2026-06-01T01:00:05.000Z", kind: "progress", name: "plan" },
      { at: "2026-06-01T01:00:07.000Z", kind: "check", name: "pnpm test" },
      { at: "2026-06-01T01:00:08.000Z", kind: "check", name: "typecheck" },
      { at: "2026-06-01T01:00:10.000Z", kind: "progress", name: null },
      { at: "2026-06-01T01:00:11.000Z", kind: "progress", name: "Update" },
      { at: "2026-06-01T01:00:12.000Z", kind: "tool", name: "Glob" },
      { at: "2026-06-01T01:00:13.000Z", kind: "tool", name: "Bash" },
    ];
    expect(batchPreviews.get(parityRunId)).toEqual(expectedParityMarks);
    expect(inlineRow?.preview).toEqual(expectedParityMarks);

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainJson(previewQueries[0]!.query, previewQueries[0]!.parameters, mode);
      const nodes = collectPlanNodes(plan) as Array<ExplainPlanNode & { Alias?: string; "Actual Loops"?: number }>;
      // Must not join a 20-row VALUES table per event (`Values Scan` across 900 events = 18,000 loops).
      expect(
        nodes.some((node) => node["Node Type"] === "Values Scan"),
        `unexpected Values Scan in queryWorkPreviewsForRuns under ${mode}`,
      ).toBe(false);
      // `_ir` jsonb_to_record lateral must be gated by a Result One-Time Filter so it only runs on item.* events with an `item` object (<= 310 loops, not all ~900 events).
      const irNode = nodes.find(
        (node) => node["Node Type"] === "Function Scan" && (node.Alias === "_ir" || node.Alias === "ir"),
      );
      expect(irNode, `expected lateral Function Scan _ir under ${mode}`).toBeDefined();
      expect(irNode?.["Actual Loops"] ?? 0).toBeLessThanOrEqual(310);
    }
  }, 60_000);
});
