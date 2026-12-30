import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  createDb,
  fastResponseRequests,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { activityService } from "../services/activity.js";
import { loadAntigravitySwarmCommentMarkersForIssues } from "../services/antigravity-swarm.js";
import { readRecentCommentWindowsWithSidecarsForIssues } from "../services/issue-chat-bootstrap.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CHAT_BOOTSTRAP_PERF_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

type ExplainPlanNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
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

  it("bounds activity_log and heartbeat_runs reads in cb_runs when native runs have issue_id = null and >100 activity rows", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = "perf-native-null-issue-user";
    await db.insert(companies).values({ id: companyId, name: "NativePerfCo", issuePrefix: "NPF" });
    await db.insert(authUsers).values({
      id: userId,
      name: "Native Perf User",
      email: "native-perf@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "NativeRunnerAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [nativeTask, noisySingleRunBurstTask, singleRunOnlyBurstTask, noiseTask] = await db.insert(issues).values([
      {
        companyId,
        title: "Native task with company-scoped runs",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "active",
      },
      {
        companyId,
        title: "Native task where newest run logged >2000 activity rows",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        companyId,
        title: "Task touched by only one company-scoped run with 2500 activity rows",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        companyId,
        title: "Noise task",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
    ]).returning();

    const ctxBlob = makeIncompressibleBlob(20);
    const resBlob = makeIncompressibleBlob(12);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, created_at)
      select ${companyId}::uuid, ${agentId}::uuid, 'company', null, ${noiseTask!.id}::uuid, 'native', 'succeeded',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 2000) n
    `);

    for (const target of [nativeTask!]) {
      await db.execute(sql`
        insert into heartbeat_runs (
          company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status,
          created_at, started_at, finished_at, context_snapshot, result_json, usage_json
        )
        select
          ${companyId}::uuid,
          ${agentId}::uuid,
          'company',
          null,
          ${target.id}::uuid,
          'native',
          'succeeded',
          '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
          '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
          '2026-02-01T00:00:30Z'::timestamptz + n * interval '1 minute',
          jsonb_build_object('issueId', ${target.id}::text, 'wakeReason', 'issue_commented', 'wakeCommentId', 'cmt-' || n::text, 'prompt', ${ctxBlob} || n::text),
          jsonb_build_object('stopReason', 'completed', 'costUsd', 0.05, 'transcript', ${resBlob} || n::text),
          jsonb_build_object('inputTokens', 5000, 'outputTokens', 1200)
        from generate_series(1, 200) n
      `);
    }

    // Truly company-scoped runs (e.g. scheduled patrol / routine runs with issue_id = null,
    // native_issue_id = null, and no context_snapshot.issueId so direct_runs returns 0 rows)
    // that mutated noisySingleRunBurstTask via activity_log.
    await db.execute(sql`
      insert into heartbeat_runs (
        company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status,
        created_at, started_at, finished_at, context_snapshot, result_json, usage_json
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'company',
        null,
        null,
        'native',
        'succeeded',
        '2026-02-02T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-02T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-02T00:00:30Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('wakeReason', 'routine_scheduled', 'routineSlot', n, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('stopReason', 'completed', 'costUsd', 0.05, 'transcript', ${resBlob} || n::text),
        jsonb_build_object('inputTokens', 5000, 'outputTokens', 1200)
      from generate_series(1, 200) n
    `);

    // Seed 12 activity rows per historical run on nativeTask (2,400 run-linked activity rows),
    // interleaved with noiseTask activity rows across heap pages as in multi-agent production traffic.
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        case when m = 0 then ${nativeTask!.id}::text else ${noiseTask!.id}::text end,
        case when m = 0 then hr.id else null end,
        jsonb_build_object('ok', true, 'pad', repeat('x', 320)),
        hr.created_at + k * interval '2 seconds' + m * interval '100 milliseconds'
      from heartbeat_runs hr
      cross join generate_series(1, 12) k
      cross join generate_series(0, 4) m
      where hr.company_id = ${companyId}::uuid
        and hr.native_issue_id = ${nativeTask!.id}::uuid
    `);

    // On noisySingleRunBurstTask, seed 10 rows per older run plus 140 rows on the newest run
    // AND 110 late activity rows on an old run (after the 2nd newest run's activity) so we test both
    // single-run >100-row bursts and out-of-order late run activity without missing the true 2nd newest run.
    const burstLatestThree = await db.execute<{ id: string; created_at: string }>(sql`
      select id, created_at
      from heartbeat_runs
      where company_id = ${companyId}::uuid
        and scope_kind = 'company'
        and issue_id is null
        and native_issue_id is null
      order by created_at desc, id desc
      limit 3
    `);
    const oldestBurstRun = await db.execute<{ id: string }>(sql`
      select id
      from heartbeat_runs
      where company_id = ${companyId}::uuid
        and scope_kind = 'company'
        and issue_id is null
        and native_issue_id is null
      order by created_at asc, id asc
      limit 1
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        case when m = 0 then ${noisySingleRunBurstTask!.id}::text else ${noiseTask!.id}::text end,
        case when m = 0 then hr.id else null end,
        jsonb_build_object('ok', true, 'pad', repeat('y', 320)),
        hr.created_at + k * interval '1 second' + m * interval '100 milliseconds'
      from heartbeat_runs hr
      cross join generate_series(1, 10) k
      cross join generate_series(0, 3) m
      where hr.company_id = ${companyId}::uuid
        and hr.scope_kind = 'company'
        and hr.issue_id is null
        and hr.native_issue_id is null
        and hr.id <> ${burstLatestThree[0]!.id}::uuid
    `);
    // Oldest run logs 95 late activity rows AFTER 2nd-newest run, then newest run logs 20 rows,
    // so top-100 activity rows only contain [newest, oldest] while 2nd-newest run's activity sits below row 100!
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${noisySingleRunBurstTask!.id}::text,
        ${oldestBurstRun[0]!.id}::uuid,
        '{"lateSettlement":true}'::jsonb,
        ${new Date(burstLatestThree[1]!.created_at).toISOString()}::timestamptz + interval '20 seconds' + k * interval '100 milliseconds'
      from generate_series(1, 95) k
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${noisySingleRunBurstTask!.id}::text,
        ${burstLatestThree[0]!.id}::uuid,
        jsonb_build_object('ok', true, 'pad', repeat('z', 320)),
        ${new Date(burstLatestThree[0]!.created_at).toISOString()}::timestamptz + k * interval '20 milliseconds'
      from generate_series(1, 2500) k
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${singleRunOnlyBurstTask!.id}::text,
        ${burstLatestThree[0]!.id}::uuid,
        jsonb_build_object('ok', true, 'pad', repeat('w', 320)),
        ${new Date(burstLatestThree[0]!.created_at).toISOString()}::timestamptz + k * interval '20 milliseconds'
      from generate_series(1, 2500) k
    `);

    await db.execute(sql`analyze`);

    const svc = activityService(db);
    const fullOracleTask1 = (await svc.runsForIssue(companyId, nativeTask!.id, userId, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set([nativeTask!.id]),
    })).slice(0, 2);
    const fullOracleTask2 = (await svc.runsForIssue(companyId, noisySingleRunBurstTask!.id, userId, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set(),
    })).slice(0, 2);
    const fullOracleSingleOnly = (await svc.runsForIssue(companyId, singleRunOnlyBurstTask!.id, userId, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set(),
    })).slice(0, 2);
    expect(fullOracleTask1).toHaveLength(2);
    expect(fullOracleTask2.map((r) => r.runId)).toEqual(burstLatestThree.slice(0, 2).map((r) => r.id));
    expect(fullOracleSingleOnly.map((r) => r.runId)).toEqual([burstLatestThree[0]!.id]);

    queries.length = 0;
    capture = true;
    const boundedTask1 = await svc.runsForIssue(companyId, nativeTask!.id, userId, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set([nativeTask!.id]),
    });
    const singleRunQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const boundedTask2 = await svc.runsForIssue(companyId, noisySingleRunBurstTask!.id, userId, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set(),
    });
    const burstRunQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const boundedSingleOnly = await svc.runsForIssue(companyId, singleRunOnlyBurstTask!.id, userId, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: new Set(),
    });
    const singleOnlyBurstQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const batchedMap = await svc.runsForIssues(
      companyId,
      [nativeTask!.id, noisySingleRunBurstTask!.id, singleRunOnlyBurstTask!.id],
      userId,
      2,
      {
        skipLivenessBackfill: true,
        conversationIssueIds: new Set([nativeTask!.id]),
      },
    );
    const batchedRunQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    capture = false;

    expect(boundedTask1).toEqual(fullOracleTask1);
    expect(boundedTask2).toEqual(fullOracleTask2);
    expect(boundedSingleOnly).toEqual(fullOracleSingleOnly);
    expect(batchedMap.get(nativeTask!.id)).toEqual(fullOracleTask1);
    expect(batchedMap.get(noisySingleRunBurstTask!.id)).toEqual(fullOracleTask2);
    expect(batchedMap.get(singleRunOnlyBurstTask!.id)).toEqual(fullOracleSingleOnly);

    for (const [label, captured, maxBuffers] of [
      ["single nativeTask", singleRunQuery, 140],
      ["single noisyBurstTask (2500-row burst + 95 late rows)", burstRunQuery, 260],
      ["single singleRunOnlyBurstTask (2500-row single-run burst)", singleOnlyBurstQuery, 220],
      ["batched runsForIssues (3 tasks)", batchedRunQuery, 520],
    ] as const) {
      for (const mode of ["auto", "force_generic_plan"] as const) {
        const plan = await explainJson(captured.query, captured.parameters, mode);
        const nodes = collectPlanNodes(plan);
        const totalBuffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
        const nodeSummary = nodes
          .map(
            (n) =>
              `${n["Node Type"]}${n["Relation Name"] ? `(${n["Relation Name"]})` : ""}${n["Index Name"] ? `[${n["Index Name"]}]` : ""}:rows=${n["Actual Rows"]}x${n["Actual Loops"]},hit=${n["Shared Hit Blocks"] ?? 0}+read=${n["Shared Read Blocks"] ?? 0}`,
          )
          .join(" | ");
        expect(
          nodes.some((node) => node["Index Name"] === "activity_log_run_id_idx"),
          `${label} (${mode}) unexpectedly scanned activity_log_run_id_idx :: ${nodeSummary}`,
        ).toBe(false);
        expect(
          nodes.some(
            (node) =>
              node["Node Type"] === "Seq Scan"
              && node["Relation Name"] === "heartbeat_runs"
              && (node["Actual Loops"] ?? 0) > 0,
          ),
          `${label} (${mode}) unexpectedly Seq Scanned heartbeat_runs :: ${nodeSummary}`,
        ).toBe(false);
        expect(totalBuffers, `${label} (${mode}) buffers=${totalBuffers} :: ${nodeSummary}`).toBeLessThan(maxBuffers);
      }
    }
  }, 60_000);
});
