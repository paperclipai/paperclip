/**
 * Local PostgreSQL proof for Round 2 live-runs and recent-tasks optimizations:
 *   - GET /api/companies/:companyId/live-runs (live, padded, distinctTasks, board + agent)
 *   - GET /api/issues/:issueId/live-runs
 *   - GET /api/companies/:companyId/recent-tasks/me (cloud_tenant + session)
 *
 * Seeds a disposable embedded PostgreSQL cluster with mature company history
 * (25k historical heartbeat_runs with large TOASTed JSONB payloads, 4k issues
 * mixing open/private/private-project/dashboard-conversation rows, 40 agents,
 * 5k watchdog decisions, interactions, recovery actions, wakeups, and 3k recent
 * tasks).
 *
 * Compares --baseline-ref=<commit> against the working tree on the exact same
 * database, asserting response parity and capturing EXPLAIN (ANALYZE, BUFFERS),
 * statement counts, and serial DB round-trip waves.
 *
 *   pnpm --filter @paperclipai/server exec tsx scripts/benchmark-live-runs.ts --baseline-ref=origin/master
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import request from "supertest";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  heartbeatRunWatchdogDecisions,
  issues,
  issueRecoveryActions,
  issueThreadInteractions,
  nativeRunFinalizations,
  projects,
  startEmbeddedPostgresTestDatabase,
  userRecentTasks,
  type Db,
} from "../../packages/db/src/index.js";
import { errorHandler } from "../src/middleware/index.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../src/services/agent-lifecycle.js";
import { authorizationReadScope } from "../src/services/authorization-read-scope.js";
import { clearAgentQueueLineCache } from "../src/services/heartbeat/queued-run-line.js";
import { agentRoutes } from "../src/routes/agents.js";
import { recentTaskRoutes } from "../src/routes/recent-tasks.js";
import type { AuthorizationActor } from "../src/services/authorization.js";

const envInt = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value >= 0, `${name} must be a non-negative integer`);
  return value;
};

const HIST_RUNS = envInt("HIST_RUNS", 25_000);
const ISSUE_COUNT = envInt("ISSUE_COUNT", 4_000);
const AGENT_COUNT = envInt("AGENT_COUNT", 40);
const WATCHDOG_DECISIONS = envInt("WATCHDOG_DECISIONS", 5_000);
const SAMPLES = envInt("SAMPLES", 5);
const SIMULATED_RTT_MS = envInt("SIMULATED_RTT_MS", 25);

/** Generates deterministic high-entropy text so PostgreSQL stores large JSONB payloads out-of-line in TOAST instead of compressing repeated characters inline. */
function incompressibleText(seed: string, length: number): string {
  const chunks: string[] = [];
  let produced = 0;
  let block = 0;
  while (produced < length) {
    const digest = createHash("sha256").update(`${seed}:${block++}`).digest("base64");
    chunks.push(digest);
    produced += digest.length;
  }
  return chunks.join("").slice(0, length);
}

const baselineArg = process.argv.find((arg) => arg.startsWith("--baseline-ref="))?.slice(15);
const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const baselineRef = baselineArg ?? "origin/master";
const baselineRevision = git("rev-parse", "--verify", `${baselineRef}^{commit}`).trim();

const BASELINE_FILES = [
  "server/src/modules/active-run-watchdog/adapters/postgres.ts",
  "server/src/modules/active-run-watchdog/index.ts",
  "server/src/services/recovery/service.ts",
  "server/src/services/heartbeat/queued-run-line.ts",
  "server/src/services/native-runtime/native-runner-ownership.ts",
  "server/src/services/execution-blocker.ts",
  "server/src/services/execution-projection.ts",
  "server/src/services/heartbeat-run-privacy.ts",
  "server/src/services/heartbeat.ts",
  "server/src/services/issue-run-presence.ts",
  "server/src/services/recent-tasks.ts",
  "server/src/services/run-secret-redaction.ts",
  "server/src/services/index.ts",
  "server/src/routes/agents.ts",
  "server/src/routes/recent-tasks.ts",
] as const;

function rewriteRelativeImports(
  source: string,
  originalRepoPath: string,
  localOverrides: ReadonlyMap<string, string>,
) {
  const baseUrl = pathToFileURL(path.join(root, originalRepoPath));
  const resolveSpecifier = (specifier: string) => {
    const resolved = fileURLToPath(new URL(specifier, baseUrl));
    const override = localOverrides.get(resolved) ?? localOverrides.get(resolved.replace(/\.js$/, ".ts"));
    return JSON.stringify(override ?? resolved);
  };
  return source
    .replace(/from "(\.{1,2}\/[^"]+)"/g, (_m, s: string) => `from ${resolveSpecifier(s)}`)
    .replace(/import\("(\.{1,2}\/[^"]+)"\)/g, (_m, s: string) => `import(${resolveSpecifier(s)})`);
}

async function loadBaselineModules(ref: string) {
  const tempDir = await fs.mkdtemp(path.join(root, "server/scripts/.live-runs-baseline-"));
  const overrides = new Map<string, string>();
  for (const relPath of BASELINE_FILES) {
    const absOriginal = path.join(root, relPath);
    const absTarget = path.join(tempDir, relPath);
    overrides.set(absOriginal, absTarget);
    overrides.set(absOriginal.replace(/\.ts$/, ".js"), absTarget);
  }
  try {
    for (const relPath of BASELINE_FILES) {
      const raw = git("show", `${ref}:${relPath}`);
      const rewritten = rewriteRelativeImports(raw, relPath, overrides);
      const targetPath = path.join(tempDir, relPath);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, rewritten, "utf8");
    }
    const agentsMod = await import(pathToFileURL(path.join(tempDir, "server/src/routes/agents.ts")).href);
    const recentMod = await import(pathToFileURL(path.join(tempDir, "server/src/routes/recent-tasks.ts")).href);
    const queueMod = await import(
      pathToFileURL(path.join(tempDir, "server/src/services/heartbeat/queued-run-line.ts")).href,
    );
    return {
      agentRoutes: agentsMod.agentRoutes as typeof agentRoutes,
      recentTaskRoutes: recentMod.recentTaskRoutes as typeof recentTaskRoutes,
      clearQueueCache: queueMod.clearAgentQueueLineCache as typeof clearAgentQueueLineCache,
      cleanup: () => fs.rm(tempDir, { recursive: true, force: true }),
    };
  } catch (err) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw err;
  }
}

async function explainQuery(rawDb: Db, query: string, params: unknown[]) {
  const trimmed = query.trim();
  if (!/^(select|with|--)/i.test(trimmed)) return null;
  let rows: any[];
  try {
    rows = await (rawDb.$client as any).unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${trimmed}`, params);
  } catch (err) {
    throw new Error(`EXPLAIN failed for query "${trimmed.slice(0, 180)}": ${String(err)}`);
  }
  const plan = rows?.[0]?.["QUERY PLAN"]?.[0];
  assert.ok(plan?.Plan, `EXPLAIN returned no plan for query "${trimmed.slice(0, 180)}"`);
  const seqScans: string[] = [];
  const idxScans: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (node["Node Type"] === "Seq Scan") {
      seqScans.push(`${node["Relation Name"]}(rows=${node["Actual Rows"]},loops=${node["Actual Loops"]})`);
    }
    if (String(node["Node Type"]).includes("Index")) {
      idxScans.push(
        `${node["Node Type"]}:${node["Index Name"] ?? "?"}@${node["Relation Name"] ?? "?"}(rows=${node["Actual Rows"]},loops=${node["Actual Loops"]})`,
      );
    }
    if (Array.isArray(node.Plans)) node.Plans.forEach(walk);
  };
  walk(plan.Plan);
  return {
    execMs: Number((plan["Execution Time"] ?? 0).toFixed(2)),
    planMs: Number((plan["Planning Time"] ?? 0).toFixed(2)),
    hit: plan.Plan?.["Shared Hit Blocks"] ?? 0,
    read: plan.Plan?.["Shared Read Blocks"] ?? 0,
    seqScans,
    idxScans,
  };
}

function instrumentDb(baseDb: Db) {
  const client = baseDb.$client as any;
  const statements: Array<{ query: string; params: unknown[] }> = [];
  let simulatedRttMs = 0;
  const rawDb = drizzle(client, {
    schema: (baseDb as any)._.fullSchema,
    logger: {
      logQuery(query, params) {
        statements.push({ query, params });
      },
    },
  }) as any;

  const origSession = rawDb.session;
  const origPrepare = origSession.prepareQuery.bind(origSession);
  const wrapAsync = <T extends (...args: any[]) => Promise<any>>(fn: T): T =>
    (async (...args: any[]) => {
      if (simulatedRttMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, simulatedRttMs));
      }
      return fn(...args);
    }) as T;

  origSession.prepareQuery = (...args: any[]) => {
    const pq = origPrepare(...args);
    if (pq && typeof pq.execute === "function") pq.execute = wrapAsync(pq.execute.bind(pq));
    if (pq && typeof pq.all === "function") pq.all = wrapAsync(pq.all.bind(pq));
    return pq;
  };
  if (typeof origSession.query === "function") origSession.query = wrapAsync(origSession.query.bind(origSession));
  if (typeof origSession.queryObjects === "function") {
    origSession.queryObjects = wrapAsync(origSession.queryObjects.bind(origSession));
  }

  return {
    wrappedDb: rawDb as Db,
    statements,
    setSimulatedRttMs(ms: number) {
      simulatedRttMs = ms;
    },
    reset() {
      statements.length = 0;
    },
  };
}

/**
 * Strips wall-clock-only millisecond fields (e.g. `silentForMs`, `ageMs`) that
 * legitimately advance by a few milliseconds between the baseline and treatment
 * HTTP calls, while verifying their types and numeric closeness separately.
 */
function normalizeWallClockFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeWallClockFields);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "silenceAgeMs" || k === "durationMs") {
        out[k] = typeof v === "number" ? "<number>" : v;
      } else {
        out[k] = normalizeWallClockFields(v);
      }
    }
    return out;
  }
  return value;
}

function createExpressApp(
  routes: { agentRoutes: typeof agentRoutes; recentTaskRoutes: typeof recentTaskRoutes },
  db: Db,
  actorRef: { current: AuthorizationActor },
) {
  const app = express();
  app.use(express.json());
  app.use(authorizationReadScope);
  app.use((req, _res, next) => {
    req.actor = actorRef.current;
    next();
  });
  app.use("/api", routes.agentRoutes(db));
  app.use("/api", routes.recentTaskRoutes(db));
  app.use(errorHandler);
  return app;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(2));
}

async function main() {
  process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  console.log(
    `Booting embedded Postgres (HIST_RUNS=${HIST_RUNS}, ISSUES=${ISSUE_COUNT}, AGENTS=${AGENT_COUNT}, WATCHDOG=${WATCHDOG_DECISIONS}, baseline=${baselineRef}@${baselineRevision.slice(0, 10)})...`,
  );
  const [pg, baseline] = await Promise.all([
    startEmbeddedPostgresTestDatabase("paperclip-bench-live-runs-"),
    loadBaselineModules(baselineRevision),
  ]);
  const db = createDb(pg.connectionString);
  try {
    const t0 = performance.now();
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const otherUserId = `user-${randomUUID()}`;
    await db.insert(companies).values([
      { id: companyId, name: "Perf Co", issuePrefix: "PRF" },
      { id: otherCompanyId, name: "Other Co", issuePrefix: "OTH" },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "owner",
        updatedAt: new Date(),
      },
      {
        companyId,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "member",
        updatedAt: new Date(),
      },
    ]);

    const agentIds = Array.from({ length: AGENT_COUNT }, () => randomUUID());
    const otherAgentId = randomUUID();
    const lifecycle = createAgentLifecycle(db);
    await Promise.all([
      ...agentIds.map((id, i) =>
        lifecycle.requestHire(companyId, {
          id,
          name: `Agent ${i}`,
          role: i === 0 ? "ceo" : "engineer",
          adapterType: "codex_local",
          status: "active",
          adapterConfig: {},
          runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
          permissions: {},
        }, { runnerResolved: true }),
      ),
      lifecycle.requestHire(otherCompanyId, {
        id: otherAgentId,
        name: "Other Agent",
        role: "engineer",
        adapterType: "codex_local",
        status: "active",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      }, { runnerResolved: true }),
    ]);
    // Complete lifecycle preparation so hired agents reach `ready` instead of
    // short-circuiting queued runs to `agent_setup_pending`.
    const lifecycleWorker = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [],
      runPlugin: async () => "complete",
      runHost: async () => "complete",
    });
    try {
      const allAgentIds = [...agentIds, otherAgentId];
      for (let step = 0; step < 4; step++) {
        await Promise.all(allAgentIds.map((id) => lifecycleWorker.process(id)));
      }
    } finally {
      await lifecycleWorker.stop();
    }

    const openProjectId = randomUUID();
    const privateProjectId = randomUUID();
    await db.insert(projects).values([
      { id: openProjectId, companyId, name: "Open Project", status: "in_progress", visibility: "open" },
      { id: privateProjectId, companyId, name: "Private Project", status: "in_progress", visibility: "private" },
    ]);

    const issueIds: string[] = [];
    for (let offset = 0; offset < ISSUE_COUNT; offset += 500) {
      const batch = Array.from({ length: Math.min(500, ISSUE_COUNT - offset) }, (_, j) => {
        const idx = offset + j;
        const id = randomUUID();
        issueIds.push(id);
        const isPrivate = idx % 10 === 0;
        const isPrivateProj = idx % 15 === 0;
        const isDashboardConv = idx === 25 || idx === 26;
        return {
          id,
          companyId,
          title: `Task ${idx}`,
          identifier: `PRF-${idx + 1}`,
          status: idx < 50 ? "in_progress" : "done",
          visibility: isPrivate ? "private" : "open",
          privacyRootIssueId: isPrivate ? id : null,
          projectId: isDashboardConv ? null : isPrivateProj ? privateProjectId : openProjectId,
          originKind: isDashboardConv ? "responsibility_bar" : "manual",
          responsibleUserId: isDashboardConv ? (idx === 25 ? userId : otherUserId) : idx % 3 === 0 ? userId : otherUserId,
          createdByUserId: isDashboardConv ? (idx === 25 ? userId : otherUserId) : idx % 3 === 0 ? userId : otherUserId,
          assigneeAgentId: agentIds[idx % AGENT_COUNT]!,
        };
      });
      await db.insert(issues).values(batch);
    }

    const bigPrompt = incompressibleText("context-prompt", 60_000);
    const bigSummary = incompressibleText("result-summary", 30_000);
    const bigProfile = incompressibleText("runner-profile", 25_000);
    const nowMs = Date.now();
    const statuses = ["succeeded", "failed", "cancelled", "timed_out"];
    const histRunIds: string[] = [];
    for (let offset = 0; offset < HIST_RUNS; offset += 500) {
      const batchLen = Math.min(500, HIST_RUNS - offset);
      const batch = Array.from({ length: batchLen }, (_, j) => {
        const idx = offset + j;
        const id = randomUUID();
        if (histRunIds.length < WATCHDOG_DECISIONS) histRunIds.push(id);
        const issueId = issueIds[idx % ISSUE_COUNT]!;
        const agentId = agentIds[idx % AGENT_COUNT]!;
        const createdAt = new Date(nowMs - (HIST_RUNS - idx) * 60_000);
        const isBig = idx % 20 === 0;
        return {
          id,
          companyId,
          agentId,
          scopeKind: "issue" as const,
          issueId,
          nativeIssueId: idx % 2 === 0 ? issueId : null,
          status: statuses[idx % statuses.length]!,
          invocationSource: "on_demand",
          runtimeMode: "native",
          createdAt,
          startedAt: new Date(createdAt.getTime() + 1000),
          finishedAt: new Date(createdAt.getTime() + 60_000),
          usageJson: { inputTokens: 12000, cachedInputTokens: 4000, outputTokens: 800, totalTokens: 16800 },
          resultJson: isBig
            ? { costUsd: 0.25, summary: bigSummary, finalizationPhase: "committed" }
            : { costUsd: 0.05, summary: "short summary" },
          contextSnapshot: isBig
            ? { issueId, taskId: issueId, commentId: randomUUID(), prompt: bigPrompt }
            : { issueId, taskId: issueId },
          runnerProfileJson: isBig ? { instructions: bigProfile } : null,
        };
      });
      await db.insert(heartbeatRuns).values(batch);
    }

    await db.insert(heartbeatRuns).values(
      Array.from({ length: 200 }, (_, i) => ({
        id: randomUUID(),
        companyId: otherCompanyId,
        agentId: otherAgentId,
        scopeKind: "company" as const,
        status: i < 5 ? "running" : "succeeded",
        invocationSource: "on_demand",
        createdAt: new Date(nowMs - i * 1000),
      })),
    );

    await db.insert(issueThreadInteractions).values(
      Array.from({ length: 1_500 }, (_, i) => ({
        id: randomUUID(),
        companyId,
        issueId: issueIds[i % ISSUE_COUNT]!,
        kind: "ask_user_questions",
        status: i % 5 === 0 ? "pending" : "accepted",
        title: `Question ${i}`,
        payload: {},
      })),
    );
    await db.insert(issueRecoveryActions).values(
      Array.from({ length: Math.min(1_000, ISSUE_COUNT) }, (_, i) => ({
        id: randomUUID(),
        companyId,
        sourceIssueId: issueIds[i % ISSUE_COUNT]!,
        kind: "execution_recovery",
        fingerprint: `fp-${i}`,
        cause: "provider_error",
        status: i % 4 === 0 ? "active" : "resolved",
        nextAction: "Retry",
        evidence: { runId: randomUUID() },
      })),
    );
    await db.insert(agentWakeupRequests).values(
      Array.from({ length: 2_000 }, (_, i) => ({
        id: randomUUID(),
        companyId,
        agentId: agentIds[i % AGENT_COUNT]!,
        source: "on_demand",
        status: "completed",
        requestedByActorType: i % 2 === 0 ? "user" : "agent",
      })),
    );

    // Seed 2 running runs (one on open task, one on private task)
    const activeRunIds: string[] = [];
    const featuredIssueId = issueIds[1]!;
    for (let i = 0; i < 2; i++) {
      const id = randomUUID();
      activeRunIds.push(id);
      const issueId = i === 0 ? featuredIssueId : issueIds[10]!; // index 10 is private!
      await db.insert(heartbeatRuns).values({
        id,
        companyId,
        agentId: agentIds[i]!,
        scopeKind: "issue",
        issueId,
        nativeIssueId: issueId,
        status: "running",
        invocationSource: "on_demand",
        runtimeMode: "native",
        createdAt: new Date(nowMs - (10 - i) * 1000),
        startedAt: new Date(nowMs - (9 - i) * 1000),
        lastOutputAt: new Date(nowMs - 2000),
        lastOutputSeq: 12,
        lastOutputStream: "stdout",
        usageJson: { inputTokens: 5000, cachedInputTokens: 1000, outputTokens: 300, totalTokens: 6300 },
        resultJson: { costUsd: 0.12, summary: bigSummary },
        contextSnapshot: { issueId, taskId: issueId, commentId: randomUUID(), prompt: bigPrompt },
        runnerProfileJson: { instructions: bigProfile },
      });
      await db.insert(nativeRunFinalizations).values({
        id: randomUUID(),
        companyId,
        runId: id,
        issueId,
        phase: "observed",
        leaseExpiresAt: new Date(nowMs + 60_000),
      });
    }

    // Seed 5 queued runs on busy agents (agents 0, 1) with prior settled predecessors,
    // including one predecessor with an active cleanup lease!
    for (let i = 0; i < 5; i++) {
      const id = randomUUID();
      const predId = randomUUID();
      const agentId = agentIds[i % 2]!;
      const issueId = i === 0 ? featuredIssueId : issueIds[11 + i]!;
      await db.insert(heartbeatRuns).values({
        id: predId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        nativeIssueId: i % 2 === 0 ? issueId : null,
        status: "failed",
        invocationSource: "on_demand",
        runtimeMode: "native",
        createdAt: new Date(nowMs - 30_000 - i * 1000),
        startedAt: new Date(nowMs - 29_000 - i * 1000),
        finishedAt: new Date(nowMs - 20_000 - i * 1000),
        contextSnapshot: { issueId, taskId: issueId, prompt: bigPrompt },
      });
      if (i === 0) {
        await db.insert(environmentLeases).values({
          companyId,
          issueId,
          heartbeatRunId: predId,
          provider: "local",
          status: "active",
          expiresAt: new Date(nowMs + 120_000),
        });
      }
      await db.insert(heartbeatRuns).values({
        id,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        nativeIssueId: issueId,
        status: "queued",
        invocationSource: "on_demand",
        runtimeMode: "native",
        createdAt: new Date(nowMs - (5 - i) * 1000),
        usageJson: null,
        resultJson: null,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_commented",
          queuedCommentSourceWakeIds: ["wake-1"],
          prompt: bigPrompt,
        },
        runnerProfileJson: { instructions: bigProfile },
      });
    }

    // Seed 3,000 user_recent_tasks across 30 users + 40 for userId (including private, private project, dashboard conv)
    for (let u = 0; u < 30; u++) {
      const uid = `other-user-${u}`;
      await db.insert(userRecentTasks).values(
        issueIds.slice(u * 50, u * 50 + 100).map((issueId, idx) => ({
          companyId,
          userId: uid,
          issueId,
          recordedAt: new Date(nowMs - idx * 60_000),
        })),
      );
    }
    await db.insert(userRecentTasks).values(
      issueIds.slice(0, 40).map((issueId, idx) => ({
        companyId,
        userId,
        issueId,
        recordedAt: new Date(nowMs - idx * 60_000),
      })),
    );

    // Seed 5,000 watchdog decisions to confirm index-backed findLatestDecisions
    for (let offset = 0; offset < WATCHDOG_DECISIONS; offset += 500) {
      const batchLen = Math.min(500, WATCHDOG_DECISIONS - offset);
      await db.insert(heartbeatRunWatchdogDecisions).values(
        Array.from({ length: batchLen }, (_, j) => {
          const i = offset + j;
          return {
            companyId,
            runId: i === 0 ? activeRunIds[0]! : i === 1 ? activeRunIds[1]! : histRunIds[i % histRunIds.length]!,
            decision: i % 2 === 0 ? "snooze" : "continue",
            snoozedUntil: new Date(nowMs + (i === 0 ? 3600_000 : -3600_000)),
          };
        }),
      );
    }

    await db.execute(sql`ANALYZE`);
    const [storageStats] = await db.execute<{
      mainBytes: string;
      toastBytes: string;
      activeCtxStoredBytes: string;
      activeResStoredBytes: string;
    }>(sql`
      select
        pg_relation_size('heartbeat_runs')::text as "mainBytes",
        coalesce(pg_relation_size(c.reltoastrelid), 0)::text as "toastBytes",
        (select min(pg_column_size(context_snapshot))::text from heartbeat_runs where id in (${sql.join(activeRunIds.map((id) => sql`${id}::uuid`), sql`, `)})) as "activeCtxStoredBytes",
        (select min(pg_column_size(result_json))::text from heartbeat_runs where id in (${sql.join(activeRunIds.map((id) => sql`${id}::uuid`), sql`, `)})) as "activeResStoredBytes"
      from pg_class c
      where c.oid = 'heartbeat_runs'::regclass
    `);
    const toastBytes = Number(storageStats?.toastBytes ?? 0);
    const activeCtxStoredBytes = Number(storageStats?.activeCtxStoredBytes ?? 0);
    const activeResStoredBytes = Number(storageStats?.activeResStoredBytes ?? 0);
    assert.ok(toastBytes > 0, `Expected heartbeat_runs TOAST relation to be non-empty, got ${toastBytes} bytes`);
    assert.ok(
      activeCtxStoredBytes > 30_000 && activeResStoredBytes > 15_000,
      `Expected incompressible TOASTed active-run JSONB payloads, got context=${activeCtxStoredBytes}B result=${activeResStoredBytes}B`,
    );
    console.log(
      `Seed + ANALYZE finished in ${((performance.now() - t0) / 1000).toFixed(1)}s ` +
        `(heartbeat_runs main=${(Number(storageStats?.mainBytes ?? 0) / 1024 / 1024).toFixed(1)}MB, ` +
        `TOAST=${(toastBytes / 1024 / 1024).toFixed(1)}MB, active stored ctx=${activeCtxStoredBytes}B res=${activeResStoredBytes}B)`,
    );

    const cloudActor: AuthorizationActor = {
      type: "board",
      userId,
      source: "cloud_tenant",
      companyIds: [companyId],
      isInstanceAdmin: false,
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    };
    const sessionActor: AuthorizationActor = {
      type: "board",
      userId,
      source: "session",
      companyIds: [companyId],
      isInstanceAdmin: false,
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    };
    const agentActor: AuthorizationActor = {
      type: "agent",
      agentId: agentIds[0]!,
      companyId,
      source: "agent_key",
      runId: activeRunIds[0]!,
    };

    const actorRef = { current: cloudActor };
    const inst = instrumentDb(db);
    const baselineApp = createExpressApp(baseline, inst.wrappedDb, actorRef);
    const treatmentApp = createExpressApp({ agentRoutes, recentTaskRoutes }, inst.wrappedDb, actorRef);

    const scenarios: Array<{
      name: string;
      url: string;
      actor: AuthorizationActor;
      coldCache?: boolean;
      expectServerTiming: string;
    }> = [
      {
        name: "live-runs?limit=2 (running-only, ~3.5KB steady-state shape)",
        url: `/api/companies/${companyId}/live-runs?limit=2`,
        actor: cloudActor,
        coldCache: false,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "live-runs (cold queue cache, cloud_tenant)",
        url: `/api/companies/${companyId}/live-runs`,
        actor: cloudActor,
        coldCache: true,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "live-runs (warm queue cache, cloud_tenant)",
        url: `/api/companies/${companyId}/live-runs`,
        actor: cloudActor,
        coldCache: false,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "live-runs?minCount=12 (padded)",
        url: `/api/companies/${companyId}/live-runs?minCount=12`,
        actor: cloudActor,
        coldCache: false,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "live-runs?distinctTasks=true&limit=20",
        url: `/api/companies/${companyId}/live-runs?distinctTasks=true&limit=20`,
        actor: cloudActor,
        coldCache: false,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "live-runs (agent_key actor)",
        url: `/api/companies/${companyId}/live-runs`,
        actor: agentActor,
        coldCache: false,
        expectServerTiming: "paperclip_live_runs",
      },
      {
        name: "issues/:issueId/live-runs",
        url: `/api/issues/${featuredIssueId}/live-runs`,
        actor: cloudActor,
        coldCache: false,
        expectServerTiming: "paperclip_issue_live_runs",
      },
      {
        name: "recent-tasks/me (cloud_tenant)",
        url: `/api/companies/${companyId}/recent-tasks/me`,
        actor: cloudActor,
        expectServerTiming: "paperclip_recent_tasks",
      },
      {
        name: "recent-tasks/me (session)",
        url: `/api/companies/${companyId}/recent-tasks/me`,
        actor: sessionActor,
        expectServerTiming: "paperclip_recent_tasks",
      },
    ];

    const summaryRows: Array<Record<string, unknown>> = [];

    for (const sc of scenarios) {
      actorRef.current = sc.actor;
      const runOnce = async (arm: "baseline" | "treatment", rttMs = 0) => {
        if (sc.coldCache) {
          baseline.clearQueueCache();
          clearAgentQueueLineCache();
        }
        inst.reset();
        inst.setSimulatedRttMs(rttMs);
        try {
          const start = performance.now();
          const res = await request(arm === "baseline" ? baselineApp : treatmentApp).get(sc.url);
          const ms = performance.now() - start;
          assert.equal(res.status, 200, `${sc.name} (${arm}) failed with ${res.status}: ${JSON.stringify(res.body)}`);
          return {
            ms,
            body: res.body,
            bytes: JSON.stringify(res.body).length,
            serverTiming: res.headers["server-timing"] as string | undefined,
            stmts: [...inst.statements],
          };
        } finally {
          inst.setSimulatedRttMs(0);
        }
      };

      // Warmup 1 call per arm (if not coldCache)
      if (!sc.coldCache) {
        await runOnce("baseline");
        await runOnce("treatment");
      }

      const bMs: number[] = [];
      const tMs: number[] = [];
      let bLast!: Awaited<ReturnType<typeof runOnce>>;
      let tLast!: Awaited<ReturnType<typeof runOnce>>;
      for (let i = 0; i < SAMPLES; i++) {
        if (i % 2 === 0) {
          bLast = await runOnce("baseline");
          tLast = await runOnce("treatment");
        } else {
          tLast = await runOnce("treatment");
          bLast = await runOnce("baseline");
        }
        bMs.push(bLast.ms);
        tMs.push(tLast.ms);
      }

      // Measure actual end-to-end latency under uniform controlled DB RTT so
      // overlapping serial branches are never understated by a concurrency counter.
      const bRtt = await runOnce("baseline", SIMULATED_RTT_MS);
      const tRtt = await runOnce("treatment", SIMULATED_RTT_MS);
      const bCriticalRounds = Math.max(1, Math.round(bRtt.ms / SIMULATED_RTT_MS));
      const tCriticalRounds = Math.max(1, Math.round(tRtt.ms / SIMULATED_RTT_MS));

      // Assert exact payload equivalence (excluding wall-clock ms counters)
      assert.deepStrictEqual(
        normalizeWallClockFields(tLast.body),
        normalizeWallClockFields(bLast.body),
        `Payload mismatch on ${sc.name}!`,
      );
      if (sc.name.includes("cold queue cache") || sc.name.includes("warm queue cache")) {
        const queuedRows = (tLast.body as Array<{ status?: string; execution?: { cause?: string; agentQueue?: unknown } }>)
          .filter((row) => row.status === "queued");
        assert.ok(queuedRows.length >= 2, `Expected queued runs in ${sc.name}`);
        assert.ok(
          queuedRows.every((row) => row.execution?.cause !== "agent_setup_pending"),
          `Queued runs in ${sc.name} unexpectedly stayed in agent_setup_pending`,
        );
        assert.ok(
          queuedRows.some((row) => row.execution?.cause === "previous_run_settling"),
          `Expected at least one queued run in ${sc.name} to exercise previous_run_settling`,
        );
        assert.ok(
          queuedRows.some((row) => row.execution?.cause === "agent_at_capacity" && Boolean(row.execution?.agentQueue)),
          `Expected at least one queued run in ${sc.name} to exercise agent_at_capacity with agentQueue`,
        );
      }
      assert.ok(
        tLast.serverTiming?.includes(sc.expectServerTiming),
        `Missing ${sc.expectServerTiming} Server-Timing header on ${sc.name}: ${tLast.serverTiming}`,
      );

      // EXPLAIN (ANALYZE, BUFFERS) for every executed SELECT/WITH statement (fails loudly on error).
      const explainAll = async (stmts: typeof bLast.stmts) => {
        let hit = 0;
        let read = 0;
        let execMs = 0;
        let explained = 0;
        const seqScans: string[] = [];
        for (const st of stmts) {
          const ex = await explainQuery(db, st.query, st.params);
          if (ex) {
            explained += 1;
            hit += ex.hit;
            read += ex.read;
            execMs += ex.execMs;
            for (const s of ex.seqScans) seqScans.push(s);
          }
        }
        assert.ok(explained > 0, `Expected at least one explained query for ${sc.name}`);
        return { hit, read, execMs: Number(execMs.toFixed(2)), explained, seqScans };
      };

      const [bEx, tEx] = await Promise.all([explainAll(bLast.stmts), explainAll(tLast.stmts)]);
      summaryRows.push({
        scenario: sc.name,
        stmts: `${bLast.stmts.length} -> ${tLast.stmts.length} (explained: ${bEx.explained} -> ${tEx.explained})`,
        criticalRounds: `~${bCriticalRounds} -> ~${tCriticalRounds}`,
        buffers: `${bEx.hit + bEx.read} -> ${tEx.hit + tEx.read}`,
        execMs: `${bEx.execMs} -> ${tEx.execMs}`,
        localMedianMs: `${median(bMs)} -> ${median(tMs)}`,
        simulatedRttMs: `${Math.round(bRtt.ms)}ms -> ${Math.round(tRtt.ms)}ms (@${SIMULATED_RTT_MS}ms/query)`,
        parity: "EXACT",
        serverTiming: tLast.serverTiming,
        treatmentSeqScans: tEx.seqScans.length ? tEx.seqScans.join("; ") : "none",
      });
    }

    console.log("\n=== BEFORE vs AFTER SUMMARY ===");
    for (const row of summaryRows) {
      console.log(
        `\n[${row.scenario}]\n` +
          `  SQL statements : ${row.stmts}\n` +
          `  Critical rounds: ${row.criticalRounds}\n` +
          `  Shared buffers : ${row.buffers}\n` +
          `  EXPLAIN exec   : ${row.execMs} ms\n` +
          `  Local median   : ${row.localMedianMs} ms\n` +
          `  Measured RTT   : ${row.simulatedRttMs}\n` +
          `  Payload parity : ${row.parity}\n` +
          `  Server-Timing  : ${row.serverTiming}\n` +
          `  Treatment Seq  : ${row.treatmentSeqScans}`,
      );
    }
  } finally {
    await db.$client.end();
    await pg.cleanup();
    await baseline.cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
