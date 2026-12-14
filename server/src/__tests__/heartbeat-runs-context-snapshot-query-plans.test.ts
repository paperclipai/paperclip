import { randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  findLatestHeartbeatRunIdByContextOrNative,
  findLatestHeartbeatRunIdForIssue,
  hasRunningHeartbeatRunForIssue,
  latestHeartbeatRunIdByContextOrNativeSubquery,
  latestHeartbeatRunIdForIssueSubquery,
} from "../services/heartbeat-run-issue-lookup.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl(
  "PAPERCLIP_HEARTBEAT_CONTEXT_PLAN_TEST_DATABASE_URL",
);
const support = externalDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)(
  "heartbeat_runs context_snapshot expression index and UNION ALL query plans",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: ReturnType<typeof createDb>;

    beforeAll(async () => {
      if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
      database = externalDatabaseUrl
        ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
        : await startEmbeddedPostgresTestDatabase("hr-ctx-plans-");
      db = createDb(database.connectionString);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    afterAll(async () => {
      await db?.$client.end();
      await database?.cleanup();
    });

    it(
      "uses indexed generic plans and preserves exact output parity across 20,000+ runs",
      async () => {
        const companyId = randomUUID();
        const agentId = randomUUID();
        const targetCtxIssue = randomUUID();
        const targetCtxTask = randomUUID();
        const targetNative = randomUUID();
        const targetIssueCol = randomUUID();
        const targetPrecedenceCtx = randomUUID();
        const targetPrecedenceNative = randomUUID();
        const targetTie = randomUUID();
        const targetRunning = randomUUID();
        const missingIssue = randomUUID();

        await db.insert(companies).values({
          id: companyId,
          name: "Context Plan Proof",
          issuePrefix: `CP${companyId.slice(0, 5).toUpperCase()}`,
        });
        await db.insert(agents).values({
          id: agentId,
          companyId,
          name: "Plan Agent",
          adapterType: "paperclip_runner",
        });
        await db.insert(issues).values([
          { id: targetCtxIssue, companyId, title: "Ctx issueId", status: "in_progress", assigneeAgentId: agentId },
          { id: targetCtxTask, companyId, title: "Ctx taskId", status: "in_progress", assigneeAgentId: agentId },
          { id: targetNative, companyId, title: "Native only", status: "in_progress", assigneeAgentId: agentId },
          { id: targetIssueCol, companyId, title: "Issue col only", status: "in_progress", assigneeAgentId: agentId },
          { id: targetPrecedenceCtx, companyId, title: "Precedence ctx", status: "in_progress", assigneeAgentId: agentId },
          { id: targetPrecedenceNative, companyId, title: "Precedence native", status: "in_progress", assigneeAgentId: agentId },
          { id: targetTie, companyId, title: "Tie break", status: "in_progress", assigneeAgentId: agentId },
          { id: targetRunning, companyId, title: "Running holder", status: "in_progress", assigneeAgentId: agentId },
        ]);

        await db.$client`
          with noise_issues as (
            insert into issues (company_id, title, status, assignee_agent_id)
            select ${companyId}, 'Noise ' || g, 'done', ${agentId}
            from generate_series(1, 200) g
            returning id
          ),
          numbered as (
            select id, row_number() over () as rn from noise_issues
          )
          insert into heartbeat_runs (
            company_id, agent_id, scope_kind, runtime_mode,
            native_issue_id, issue_id, status, created_at, finished_at, context_snapshot
          )
          select
            ${companyId},
            ${agentId},
            'issue',
            case when (g % 2) = 0 then 'native' else 'legacy' end,
            case when (g % 2) = 0 then n.id else null end,
            case when (g % 3) = 0 then n.id else null end,
            'succeeded',
            now() - ((22500 - g) * interval '1 second'),
            now() - ((22500 - g) * interval '1 second'),
            case
              when (g % 5) = 0 then jsonb_build_object('taskId', n.id::text)
              else jsonb_build_object('issueId', n.id::text)
            end
          from generate_series(1, 20000) g
          join numbered n on n.rn = ((g - 1) % 200) + 1
        `;

        await db.$client`
          insert into heartbeat_runs (
            company_id, agent_id, scope_kind, runtime_mode,
            status, created_at, finished_at, context_snapshot
          )
          select
            ${companyId},
            ${agentId},
            'company',
            'legacy',
            'succeeded',
            now() - ((2500 - g) * interval '1 second'),
            now() - ((2500 - g) * interval '1 second'),
            '{}'::jsonb
          from generate_series(1, 2000) g
        `;

        const tieTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const tieIdLow = "00000000-0000-4000-8000-000000000001";
        const tieIdHigh = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        const runningRunId = randomUUID();
        const extraExecutionRunId = randomUUID();

        await db.insert(heartbeatRuns).values([
          {
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "legacy",
            status: "failed",
            createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
            contextSnapshot: { issueId: targetCtxIssue },
          },
          {
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "legacy",
            status: "failed",
            createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
            contextSnapshot: { taskId: targetCtxTask },
          },
          {
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "native",
            nativeIssueId: targetNative,
            status: "failed",
            createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
            contextSnapshot: {},
          },
          {
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "legacy",
            issueId: targetIssueCol,
            status: "failed",
            createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
            contextSnapshot: {},
          },
          {
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "native",
            nativeIssueId: targetPrecedenceNative,
            status: "failed",
            createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
            contextSnapshot: { issueId: targetPrecedenceCtx },
          },
          {
            id: tieIdLow,
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "native",
            nativeIssueId: targetTie,
            status: "failed",
            createdAt: tieTime,
            contextSnapshot: {},
          },
          {
            id: tieIdHigh,
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "legacy",
            status: "failed",
            createdAt: tieTime,
            contextSnapshot: { taskId: targetTie },
          },
          {
            id: runningRunId,
            companyId,
            agentId,
            scopeKind: "issue",
            runtimeMode: "legacy",
            status: "running",
            createdAt: new Date(),
            contextSnapshot: { taskId: targetRunning },
          },
          {
            id: extraExecutionRunId,
            companyId,
            agentId,
            scopeKind: "company",
            runtimeMode: "legacy",
            status: "running",
            createdAt: new Date(),
            contextSnapshot: {},
          },
        ]);

        await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");

        const q1Plan = await explainGenericPlan(db, {
          query: `select "id", "company_id", "agent_id", "status", "created_at"
            from "heartbeat_runs"
            where "company_id" = $1 and coalesce("context_snapshot"->>'issueId', "context_snapshot"->>'taskId') = $2
            order by "created_at" desc limit $3`,
          params: [companyId, missingIssue, 20],
        });
        expect(q1Plan.some((n) => n.index === "heartbeat_runs_company_context_issue_created_idx")).toBe(true);
        expect(q1Plan.some((n) => n.type === "Seq Scan")).toBe(false);
        expect(q1Plan.some((n) => n.index === "heartbeat_runs_company_created_at_desc_idx")).toBe(false);
        expect(q1Plan.reduce((sum, n) => sum + n.removed, 0)).toBe(0);

        const { queries: q4Queries } = await captureClientQueries(db, async () =>
          db.select().from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, companyId),
            sql`${heartbeatRuns.id} = (${latestHeartbeatRunIdForIssueSubquery(companyId, missingIssue)})`,
          )),
        );
        expect(q4Queries).toHaveLength(1);
        const q4Plan = await explainGenericPlan(db, q4Queries[0]!);
        expect(q4Plan.some((n) => n.index === "heartbeat_runs_company_native_issue_created_idx")).toBe(true);
        expect(q4Plan.some((n) => n.index === "heartbeat_runs_company_issue_created_idx")).toBe(true);
        expect(q4Plan.some((n) => n.index === "heartbeat_runs_company_context_issue_created_idx")).toBe(true);
        expect(q4Plan.some((n) => n.type === "Seq Scan")).toBe(false);
        expect(q4Plan.some((n) => n.index === "heartbeat_runs_company_created_at_desc_idx")).toBe(false);
        expect(q4Plan.reduce((sum, n) => sum + n.removed, 0)).toBe(0);

        const { queries: q3Queries } = await captureClientQueries(db, async () =>
          findLatestHeartbeatRunIdByContextOrNative(db, companyId, missingIssue),
        );
        expect(q3Queries).toHaveLength(1);
        const q3Plan = await explainGenericPlan(db, q3Queries[0]!);
        expect(q3Plan.some((n) => n.index === "heartbeat_runs_company_context_issue_created_idx")).toBe(true);
        expect(q3Plan.some((n) => n.index === "heartbeat_runs_company_native_issue_created_idx")).toBe(true);
        expect(q3Plan.some((n) => n.type === "Seq Scan")).toBe(false);
        expect(q3Plan.some((n) => n.index === "heartbeat_runs_company_created_at_desc_idx")).toBe(false);

        const { queries: runningQueries } = await captureClientQueries(db, async () =>
          hasRunningHeartbeatRunForIssue(db, {
            companyId,
            issueId: missingIssue,
            includeIssueIdColumn: true,
          }),
        );
        expect(runningQueries).toHaveLength(1);
        const runningPlan = await explainGenericPlan(db, runningQueries[0]!);
        expect(runningPlan.some((n) => n.type === "Seq Scan")).toBe(false);
        expect(runningPlan.some((n) => n.index === "heartbeat_runs_company_created_at_desc_idx")).toBe(false);

        const testIssueIds = [
          targetCtxIssue,
          targetCtxTask,
          targetNative,
          targetIssueCol,
          targetPrecedenceCtx,
          targetPrecedenceNative,
          targetTie,
          targetRunning,
          missingIssue,
        ];

        for (const issueId of testIssueIds) {
          const [legacyOrRow] = await db
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                or(
                  eq(heartbeatRuns.nativeIssueId, issueId),
                  eq(heartbeatRuns.issueId, issueId),
                  sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId}`,
                ),
              ),
            )
            .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
            .limit(1);

          const unionOrId = await findLatestHeartbeatRunIdForIssue(db, companyId, issueId);
          expect(unionOrId).toBe(legacyOrRow?.id ?? null);

          const [subqueryOrRow] = await db
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                sql`${heartbeatRuns.id} = (${latestHeartbeatRunIdForIssueSubquery(companyId, issueId)})`,
              ),
            );
          expect(subqueryOrRow?.id ?? null).toBe(legacyOrRow?.id ?? null);

          const [legacyCoalesceRow] = await db
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId', ${heartbeatRuns.nativeIssueId}::text) = ${issueId}`,
              ),
            )
            .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
            .limit(1);

          const unionCoalesceId = await findLatestHeartbeatRunIdByContextOrNative(db, companyId, issueId);
          expect(unionCoalesceId).toBe(legacyCoalesceRow?.id ?? null);

          const [subqueryCoalesceRow] = await db
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                sql`${heartbeatRuns.id} = (${latestHeartbeatRunIdByContextOrNativeSubquery(companyId, issueId)})`,
              ),
            );
          expect(subqueryCoalesceRow?.id ?? null).toBe(legacyCoalesceRow?.id ?? null);
        }

        expect(await findLatestHeartbeatRunIdForIssue(db, companyId, targetTie)).toBe(tieIdHigh);
        expect(await findLatestHeartbeatRunIdByContextOrNative(db, companyId, targetPrecedenceNative)).toBeNull();
        expect(await findLatestHeartbeatRunIdForIssue(db, companyId, targetPrecedenceNative)).not.toBeNull();

        expect(await hasRunningHeartbeatRunForIssue(db, { companyId, issueId: targetRunning })).toBe(true);
        expect(
          await hasRunningHeartbeatRunForIssue(db, {
            companyId,
            issueId: targetRunning,
            excludeRunId: runningRunId,
          }),
        ).toBe(false);
        expect(
          await hasRunningHeartbeatRunForIssue(db, {
            companyId,
            issueId: missingIssue,
            executionRunId: extraExecutionRunId,
            includeIssueIdColumn: true,
          }),
        ).toBe(true);
      },
      EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
    );
  },
);
