import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb, heartbeatRunEvents,
  heartbeatRuns } from "@paperclipai/db";
import { createApp } from "../app.js";
import { toolTimingQuery, toolTimingReportService } from "../services/tool-timing-report.js";
import { sql } from "drizzle-orm";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { fetchReport, formatReport, loadToken, parseArgs, resolveAuthStorePath } from "../../../scripts/tool-timing-report.mjs";

describe("tool timing report script", () => {
  it("resolves the CLI auth store with the CLI's precedence", () => {
    expect(resolveAuthStorePath({ PAPERCLIP_AUTH_STORE: "/tmp/store.json", PAPERCLIP_HOME: "/tmp/home" })).toBe(resolve("/tmp/store.json"));
    expect(resolveAuthStorePath({ PAPERCLIP_HOME: "/tmp/home" })).toBe(join("/tmp/home", "auth.json"));
    expect(resolveAuthStorePath({})).toBe(join(homedir(), ".paperclip", "auth.json"));
  });

  it("prefers PAPERCLIP_API_KEY, then the exact API base, then a unique same-origin credential", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tool-timing-auth-"));
    const store = join(dir, "auth.json");
    await writeFile(store, JSON.stringify({ credentials: {
      a: { apiBase: "https://shared.example/one", token: "one" },
      b: { apiBase: "https://shared.example/two/", token: "two" },
      c: { apiBase: "http://localhost:3100", token: "local" },
    } }));
    try {
      const env = { PAPERCLIP_AUTH_STORE: store };
      expect(loadToken("https://shared.example/two", env)).toBe("two");
      expect(loadToken("https://shared.example", env)).toBeNull();
      expect(loadToken("http://localhost:3100/", env)).toBe("local");
      expect(loadToken("http://localhost:3100", { ...env, PAPERCLIP_API_KEY: "env" })).toBe("env");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses arguments and formats a table", () => {
    expect(parseArgs(["--company", "c", "--since-hours", "6", "--json"])).toEqual({ sinceHours: 6, json: true, companyId: "c" });
    expect(() => parseArgs(["--since-hours", "0"])).toThrow(/since-hours/);
    const table = formatReport({ companyId: "c", sinceHours: 24, since: "s", totals: { calls: 3, failed: 1, totalMs: 600 }, operations: [
      { operation: "call_assigned_tool", calls: 3, failed: 1, errorRate: 0.3333, p50Ms: 200, p95Ms: 290, avgMs: 200, minMs: 100, maxMs: 300, totalMs: 600 },
    ] });
    expect(table).toMatch(/call_assigned_tool\s+3\s+1\s+33\.3\s+200\s+290\s+200\s+100\s+300\s+600/);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
type App = Awaited<ReturnType<typeof createApp>>;

describePostgres("tool timing report", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let directory: string;
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const ids = {
    companyId: randomUUID(), otherCompanyId: randomUUID(), agentId: randomUUID(), otherAgentId: randomUUID(),
    memberId: randomUUID(), outsiderId: randomUUID(), runId: randomUUID(), otherRunId: randomUUID(),
  };
  const keys = { member: `pcp_board_${randomUUID()}`, outsider: `pcp_board_${randomUUID()}`, agent: `pcp_agent_${randomUUID()}` };
  const path = (companyId: string, query = "") => `/api/companies/${companyId}/telemetry/tool-timings${query}`;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("tool-timing-report-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "tool-timing-report-storage-"));
    await db.insert(companies).values([
      { id: ids.companyId, name: "Timing company", issuePrefix: "TIM" },
      { id: ids.otherCompanyId, name: "Other company", issuePrefix: "OTH" },
    ]);
    await db.insert(authUsers).values([ids.memberId, ids.outsiderId].map(id => ({ id, name: "Person", email: `${id}@example.com`,
      createdAt: new Date(), updatedAt: new Date() })));
    await db.insert(agents).values([ids.agentId, ids.otherAgentId].map((id, index) => ({
      id, companyId: index === 0 ? ids.companyId : ids.otherCompanyId, name: "Agent", adapterType: "process",
      status: "idle", permissions: {}, runtimeConfig: { heartbeat: { wakeOnDemand: false, intervalSec: 0 } },
    })));
    await db.insert(companyMemberships).values([
      { companyId: ids.companyId, principalType: "user", principalId: ids.memberId, membershipRole: "owner", status: "active" },
      { companyId: ids.otherCompanyId, principalType: "user", principalId: ids.outsiderId, membershipRole: "owner", status: "active" },
      { companyId: ids.companyId, principalType: "agent", principalId: ids.agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(boardApiKeys).values([
      { userId: ids.memberId, name: "Member", keyHash: hash(keys.member) },
      { userId: ids.outsiderId, name: "Outsider", keyHash: hash(keys.outsider) },
    ]);
    await db.insert(agentApiKeys).values({ companyId: ids.companyId, agentId: ids.agentId, name: "Agent", keyHash: hash(keys.agent),
      responsibleUserId: ids.memberId });
    await db.insert(heartbeatRuns).values([
      { id: ids.runId, companyId: ids.companyId, agentId: ids.agentId },
      { id: ids.otherRunId, companyId: ids.otherCompanyId, agentId: ids.otherAgentId },
    ]);
    const now = Date.now();
    let seq = 0;
    const span = (runId: string, companyId: string, agentId: string, payload: Record<string, unknown>, ageHours = 1) => ({
      companyId, runId, agentId, seq: ++seq, eventType: payload.eventType as string ?? "run.performance.span", stream: "system",
      payload: { span: "tool.execute", parentSpan: "agent.turn", outcome: "ok", ...payload, eventType: undefined },
      createdAt: new Date(now - ageHours * 3_600_000),
    });
    const own = (payload: Record<string, unknown>, ageHours?: number) => span(ids.runId, ids.companyId, ids.agentId, payload, ageHours);
    await db.insert(heartbeatRunEvents).values([
      own({ operation: "call_assigned_tool", durationMs: 100 }),
      own({ operation: "call_assigned_tool", durationMs: 300, outcome: "failed" }),
      own({ operation: "call_assigned_tool", durationMs: 200 }),
      own({ operation: "get_identity", durationMs: 10 }),
      own({ operation: "get_identity", durationMs: 30 }),
      // Outside the window, another span, another event type: excluded.
      own({ operation: "get_identity", durationMs: 9_000 }, 48),
      own({ span: "agent.turn", operation: "get_identity", durationMs: 9_000 }),
      own({ eventType: "lifecycle", operation: "get_identity", durationMs: 9_000 }),
      // Another company's spans never appear.
      span(ids.otherRunId, ids.otherCompanyId, ids.otherAgentId, { operation: "get_identity", durationMs: 50_000 }),
    ]);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("aggregates tool.execute spans per operation, sorted by total time", async () => {
    const report = await toolTimingReportService(db).report(ids.companyId, { sinceHours: 24 });
    expect(report.totals).toEqual({ calls: 5, failed: 1, totalMs: 640 });
    expect(report.operations).toEqual([
      { operation: "call_assigned_tool", calls: 3, failed: 1, errorRate: 0.3333, p50Ms: 200, p95Ms: 290, avgMs: 200,
        minMs: 100, maxMs: 300, totalMs: 600 },
      { operation: "get_identity", calls: 2, failed: 0, errorRate: 0, p50Ms: 20, p95Ms: 29, avgMs: 20, minMs: 10, maxMs: 30, totalMs: 40 },
    ]);
    const wide = await toolTimingReportService(db).report(ids.companyId, { sinceHours: 72 });
    expect(wide.operations.find(row => row.operation === "get_identity")?.calls).toBe(3);
  });

  it("matches the partial tool.execute index instead of scanning every company run event", async () => {
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      return tx.execute(sql`explain ${toolTimingQuery(ids.companyId, new Date(Date.now() - 3_600_000))}`);
    });
    expect(JSON.stringify(plan)).toContain("heartbeat_run_events_tool_execute_span_idx");
  });

  it("serves company board members only and validates the window", async () => {
    const app: App = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated", deploymentExposure: "private", authReady: true, companyDeletionEnabled: false,
      managedPluginAutoInstall: [], storageService: createStorageService(createLocalDiskStorageProvider(directory)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No HTTP test address");
      const call = async (url: string, token?: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
        return { status: response.status, body: await response.json().catch(() => null) as any };
      };
      expect([401, 403]).toContain((await call(path(ids.companyId))).status);
      expect((await call(path(ids.companyId), keys.agent)).status).toBe(403);
      expect((await call(path(ids.companyId), keys.outsider)).status).toBe(403);
      expect((await call(path(ids.companyId, "?sinceHours=0"), keys.member)).status).toBe(400);
      expect((await call(path(ids.companyId, "?sinceHours=999"), keys.member)).status).toBe(400);
      const ok = await call(path(ids.companyId), keys.member);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ companyId: ids.companyId, sinceHours: 24, totals: { calls: 5 } });
      expect(ok.body.operations.map((row: { operation: string }) => row.operation)).toEqual(["call_assigned_tool", "get_identity"]);
      // The script reads the same report from the live API.
      const viaScript = await fetchReport({ companyId: ids.companyId, sinceHours: 24, api: `http://127.0.0.1:${address.port}` }, fetch,
        { PAPERCLIP_API_KEY: keys.member });
      expect(viaScript.operations).toEqual(ok.body.operations);
      expect(formatReport(viaScript)).toContain("call_assigned_tool");
    } finally {
      await app.locals.paperclipShutdown?.();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 120_000);
});
