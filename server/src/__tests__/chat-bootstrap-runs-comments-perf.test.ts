import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { activityService } from "../services/activity.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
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
  let capture = false;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("cb-runs-comments-perf-");
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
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
    await db.$client.unsafe("SET plan_cache_mode = auto");
    await db.execute(sql`truncate companies, "user" cascade`);
  });

  afterAll(async () => {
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
});
