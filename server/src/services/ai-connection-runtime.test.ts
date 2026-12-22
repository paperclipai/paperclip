import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  companySecrets,
  createDb,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "./ai-connections.js";
import * as aiConnectionsModule from "./ai-connections.js";
import { prepareManagedAiRuntime } from "./ai-connection-runtime.js";

vi.mock("./subscription-refresh.js", () => ({
  refreshSubscriptionConnection: vi.fn().mockResolvedValue(undefined),
}));

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let db2: ReturnType<typeof createDb>;
let home: string;
const companyId = randomUUID();
const agentId = randomUUID();
const userId = "alice-runtime-test";
let accountGrantId: string;
let accountConnectionId: string;
let secretId: string;

beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-ai-runtime-test-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "ai-runtime-test");
  database = await startEmbeddedPostgresTestDatabase("paperclip-ai-runtime-db-");
  db = createDb(database.connectionString);
  db2 = createDb(database.connectionString);
  const service = aiConnectionService(db);
  await db.insert(companies).values({ id: companyId, name: "AI Runtime Test", issuePrefix: "ART" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "codex_local" });
  await db.insert(companyMemberships).values({
    companyId,
    principalId: userId,
    principalType: "user",
    status: "active",
    membershipRole: "member",
  });
  const saved = await service.save(
    companyId,
    userId,
    {
      provider: "openai",
      method: "api_key",
      ownership: "personal",
      name: "OpenAI Test Key",
      apiKey: "sk-test-fixture-value",
      agentIds: [],
      allAgents: true,
    },
    "sk-test-fixture-value",
  );
  accountGrantId = saved.grantId;
  accountConnectionId = saved.connectionId;
  await service.setDefault(companyId, userId, accountGrantId);
  const [secretRow] = await db
    .select({ id: companySecrets.id })
    .from(companySecrets)
    .where(eq(companySecrets.companyId, companyId));
  secretId = secretRow!.id;
}, 90_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await database?.cleanup();
  if (home) await rm(home, { recursive: true, force: true });
});

function captureSqlQueries(targetDb: ReturnType<typeof createDb>) {
  const queries: string[] = [];
  const session = (targetDb as unknown as {
    _: { session: { prepareQuery: (query: { sql: string }, ...rest: unknown[]) => unknown } };
  })._.session;
  const originalPrepare = session.prepareQuery.bind(session);
  const spy = vi.spyOn(session, "prepareQuery").mockImplementation((query: { sql: string }, ...rest: unknown[]) => {
    if (query?.sql) queries.push(query.sql);
    return originalPrepare(query, ...rest);
  });
  return { queries, restore: () => spy.mockRestore() };
}

describe("prepareManagedAiRuntime query efficiency and safety", () => {
  it("runs service.select once and uses one joined FOR SHARE OF company_secrets query per freshness check", async () => {
    const realService = aiConnectionService(db);
    let queryCountAtSelectEnd = 0;
    const sqlCapture = captureSqlQueries(db);
    const originalSelect = realService.select.bind(realService);
    const selectSpy = vi.spyOn(realService, "select").mockImplementation(async (input) => {
      const selected = await originalSelect(input);
      queryCountAtSelectEnd = sqlCapture.queries.length;
      return selected;
    });
    const factorySpy = vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue(realService);
    const cwd = path.join(home, "clean-project");
    await mkdir(cwd, { recursive: true });

    try {
      const runtime = await prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: userId,
        adapterType: "codex_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: { cwd, model: "gpt-5.4" },
      });
      try {
        expect(runtime.attribution).toMatchObject({
          connectionId: accountConnectionId,
          grantId: accountGrantId,
          provider: "openai",
        });
        expect(runtime.config.env.OPENAI_API_KEY).toBe("sk-test-fixture-value");
      } finally {
        await runtime.cleanup();
      }
    } finally {
      sqlCapture.restore();
      factorySpy.mockRestore();
    }

    expect(selectSpy).toHaveBeenCalledTimes(1);
    const postSelectQueries = sqlCapture.queries.slice(queryCountAtSelectEnd);
    const freshnessQueries = postSelectQueries.filter((q) => /for share of "company_secrets"/i.test(q));
    expect(freshnessQueries).toHaveLength(2);
    for (const query of freshnessQueries) {
      expect(query).toMatch(/inner join "company_secrets"/i);
      expect(query).toMatch(/from "connection_grants"/i);
    }
    const postSelectGrantQueries = postSelectQueries.filter((q) => /from "connection_grants"/i.test(q));
    expect(postSelectGrantQueries).toHaveLength(2);
  });

  it("rejects with 422 when a concurrent writer rotates ai_session_epoch while holding FOR UPDATE", async () => {
    const realService = aiConnectionService(db);
    const originalRuntimeCredential = realService.runtimeCredential.bind(realService);
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let writerLocked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => { writerLocked = resolve; });
    let writerDone!: Promise<void>;

    vi.spyOn(realService, "runtimeCredential").mockImplementation(async (selection) => {
      const credential = await originalRuntimeCredential(selection);
      writerDone = db2.transaction(async (tx) => {
        await tx
          .select({ id: companySecrets.id })
          .from(companySecrets)
          .where(eq(companySecrets.id, secretId))
          .for("update");
        writerLocked();
        await writerGate;
        await tx
          .update(companySecrets)
          .set({ aiSessionEpoch: sql`${companySecrets.aiSessionEpoch} + 1` })
          .where(eq(companySecrets.id, secretId));
      });
      await lockAcquired;
      return credential;
    });
    const factorySpy = vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue(realService);
    const cwd = path.join(home, "rotation-project");
    await mkdir(cwd, { recursive: true });

    let prepareSettled = false;
    const db3 = createDb(database.connectionString);
    try {
      const preparePromise = prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: userId,
        adapterType: "codex_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: { cwd, model: "gpt-5.4" },
      });
      preparePromise.then(
        () => { prepareSettled = true; },
        () => { prepareSettled = true; },
      );

      await lockAcquired;
      await vi.waitFor(async () => {
        const blocked = await db3.execute(sql`
          select pid from pg_stat_activity
          where wait_event_type = 'Lock'
            and query ilike '%for share of "company_secrets"%'
        `);
        expect(blocked.length).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 10 });
      expect(prepareSettled).toBe(false);

      releaseWriter();
      await expect(preparePromise).rejects.toMatchObject({
        status: 422,
        message: "The AI credential changed during preparation; retry this execution",
      });
      await writerDone;
    } finally {
      releaseWriter();
      factorySpy.mockRestore();
      await (db3 as unknown as { $client?: { end?: () => Promise<void> } }).$client?.end?.();
    }
  });

  it("rejects with 422 when the responsible user switches their default account during preparation", async () => {
    const realService = aiConnectionService(db);
    const second = await realService.save(
      companyId,
      userId,
      {
        provider: "openai",
        method: "api_key",
        ownership: "personal",
        name: "Second OpenAI Key",
        apiKey: "sk-second-fixture-value",
        agentIds: [],
        allAgents: true,
      },
      "sk-second-fixture-value",
    );
    const originalSelect = realService.select.bind(realService);
    vi.spyOn(realService, "select").mockImplementation(async (selectInput) => {
      const selected = await originalSelect(selectInput);
      await realService.setDefault(companyId, userId, second.grantId);
      return selected;
    });
    const factorySpy = vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue(realService);
    const cwd = path.join(home, "default-switch-project");
    await mkdir(cwd, { recursive: true });

    try {
      await expect(
        prepareManagedAiRuntime(db, {
          companyId,
          agentId,
          responsibleUserId: userId,
          adapterType: "codex_local",
          binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
          config: { cwd, model: "gpt-5.4" },
        }),
      ).rejects.toMatchObject({
        status: 422,
        message: "The selected default changed. Retry this execution.",
      });
    } finally {
      factorySpy.mockRestore();
      await realService.setDefault(companyId, userId, accountGrantId);
    }
  });

  it("preserves project auth conflict error precedence even when selection would also fail", async () => {
    const conflictDir = path.join(home, "conflict-project");
    await mkdir(path.join(conflictDir, ".codex"), { recursive: true });
    await writeFile(path.join(conflictDir, ".codex", "config.toml"), 'OPENAI_API_KEY = "conflicting"\n', { mode: 0o600 });

    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: "nonexistent-user-without-connection",
        adapterType: "codex_local",
        binding: { provider: "openai", method: "api_key", mode: "responsible_user" },
        config: { cwd: conflictDir, model: "gpt-5.4" },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "ai_connection_incompatible" },
    });
  });
});
