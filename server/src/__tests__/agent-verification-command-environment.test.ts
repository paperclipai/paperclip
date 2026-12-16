import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { findServerAdapter } from "../adapters/registry.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { resolveExecutionRunAdapterConfig } from "../services/heartbeat/run-preparation.js";
import { secretService } from "../services/secrets.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { agentHarnessVerificationService } from "../services/agent-harness-verification.js";
import * as environmentTests from "../services/agent-environment-test.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { RUN_VALUE, SERVER_VALUE, carrying, createRemoteCommandFixture, type RemoteCommandFixture } from "./helpers/remote-command-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
const realEnvironmentTests = environmentTests.agentEnvironmentTestService;
const TRANSPORTS = ["sandbox", "ssh"] as const;

describePostgres("verification on a remote target uses only the agent's own environment", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let fixture: RemoteCommandFixture;
  let number = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-verification-environment-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(async () => {
    fixture = await createRemoteCommandFixture();
    await fixture.preinstall();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    const unexpected = await fixture.unexpectedPrograms();
    await fixture.cleanup();
    expect(unexpected, "A command used a program that has no stand-in").toEqual([]);
  });

  async function createAgent(adapterType: string, provider: Record<string, unknown>, managed: boolean) {
    const companyId = randomUUID();
    const userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Example", issuePrefix: `VE${++number}`, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const binding = { provider: "openrouter", method: "api_key", mode: "responsible_user" } as const;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Example", adapterType, lifecycleState: "verifying",
      adapterConfig: { ...provider, model: "openrouter/example/model", cwd: fixture.remoteCwd,
        env: { EXAMPLE_RUN_ONLY: RUN_VALUE, ...(managed ? {} : { OPENROUTER_API_KEY: "example" }) } },
      runtimeConfig: managed ? { aiConnection: binding } : {},
    }).returning();
    if (managed) {
      const account = await aiConnectionService(db).save(companyId, userId, {
        provider: "openrouter", method: "api_key", ownership: "personal", name: "Example",
        apiKey: "example", allAgents: true, agentIds: [],
      }, "example");
      await aiConnectionService(db).setDefault(companyId, userId, account.grantId);
    }
    return agent;
  }

  function useTarget(transport: (typeof TRANSPORTS)[number]) {
    vi.spyOn(environmentTests, "agentEnvironmentTestService").mockImplementation((database, manager) => ({
      ...realEnvironmentTests(database, manager),
      resolveAdapterTestEnvironmentId: vi.fn().mockResolvedValue(null),
      resolveAdapterTestExecutionContext: vi.fn().mockResolvedValue({
        executionTarget: fixture.targets[transport], environmentName: "Example", fallbackChecks: [], release: async () => {},
      }),
    }));
  }

  it.each(([["opencode_local", {}], ["pi_local", {}], ["paperclip_runner", { provider: "opencode" }]] as const)
    .flatMap(([type, provider]) => TRANSPORTS.flatMap((transport) => [true, false].map((managed) => [type, transport, managed, provider] as const))))(
    "%s automatic verification on %s, connected account %s", async (type, transport, managed, provider) => {
      const agent = await createAgent(type, provider, managed);
      useTarget(transport);
      const outcome = await agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent).catch((error) => error);
      const calls = await fixture.recorded();
      expect(outcome).toBe("complete");
      expect(carrying(calls.filter((call) => call.source === "cli"), RUN_VALUE)).not.toEqual([]);
      expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    }, 60_000);

  it.each(TRANSPORTS)("paperclip_runner pi automatic verification with a connected OpenRouter account on %s starts no program", async (transport) => {
    const agent = await createAgent("paperclip_runner", { provider: "acpx", acpxAgent: "pi" }, true);
    useTarget(transport);
    const outcome = await agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent).catch((error) => error);
    const calls = await fixture.recorded();
    expect(outcome).toBe("complete");
    expect(calls.filter((call) => call.source === "cli")).toEqual([]);
    expect(carrying(calls, SERVER_VALUE)).toEqual([]);
  }, 60_000);

  it.each([
    ["opencode_local", "PAPERCLIP_OPENCODE_PROVIDERS", { example: { options: { headers: { "X-Server": "{env:EXAMPLE_SERVER_ONLY}", "X-Run": "{env:EXAMPLE_RUN_ONLY}" } } } }],
    ["pi_local", "PAPERCLIP_PI_PROVIDERS", { example: { baseUrl: "https://example.test", headers: { "X-Server": "{env:EXAMPLE_SERVER_ONLY}", "X-Run": "{env:EXAMPLE_RUN_ONLY}" } } }],
  ] as const)("%s provider text saved through the agent route reads only the run's values on a restricted instance", async (adapterType, key, text) => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Example", issuePrefix: `VE${++number}` });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { actor: { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true } });
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    const created = await request(app).post(`/api/companies/${companyId}/agents`).send({ name: "Example", adapterType,
      adapterConfig: { engine: "cli", timeoutSec: 20, model: "openai/example",
        env: { EXAMPLE_RUN_ONLY: RUN_VALUE, OPENAI_API_KEY: "example", [key]: JSON.stringify(text) } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const saved = await db.select().from(agents).where(eq(agents.id, created.body.id)).then((rows) => rows[0]!);
    const { resolvedConfig } = await resolveExecutionRunAdapterConfig({ db, companyId, agentId: saved.id, adapterType,
      executionRunConfig: saved.adapterConfig, projectEnv: null, secretsSvc: secretService(db) });
    const restore = setHostProcessRestriction(() => true);
    const result = await findServerAdapter(adapterType)!.execute({
      runId: "run-1", agent: saved, runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: resolvedConfig, context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
      onLog: async () => {}, authToken: "example-token", executionTarget: fixture.targets.sandbox,
    } as never).finally(restore);
    expect(result).toMatchObject({ exitCode: 0 });
    const started = (await fixture.recorded()).filter((call) => call.source === "cli")
      .flatMap((call) => (JSON.parse(call.raw!) as { files: string[] }).files);
    expect(started.join()).toContain("X-Run");
    expect(started.join()).toContain(RUN_VALUE);
    expect(started.join()).toContain("{env:EXAMPLE_SERVER_ONLY}");
    expect(started.join()).not.toContain(SERVER_VALUE);
  }, 60_000);

  const routed = (kind: string) => ({ managedAiRouting: { kind, protocol: "chat", auth: "bearer", models: [] } });
  it.each(([
    ["opencode", "openrouter", { provider: "opencode" }, "opencode"],
    ["codex", "openai", { provider: "codex" }, null],
    ["claude", "anthropic", { provider: "acpx", acpxAgent: "claude" }, "claude"],
    ["claude through OpenRouter", "openrouter", { provider: "acpx", acpxAgent: "claude", ...routed("openrouter") }, "claude"],
    ["grok", "xai", { provider: "acpx", acpxAgent: "grok" }, null],
    ["pi with OpenAI", "openai", { provider: "acpx", acpxAgent: "pi" }, "codex"],
    ["pi with Anthropic", "anthropic", { provider: "acpx", acpxAgent: "pi" }, "claude"],
    ["pi through a gateway", "openai", { provider: "acpx", acpxAgent: "pi", ...routed("gateway") }, "pi"],
    ["cursor", "openrouter", { provider: "acpx", acpxAgent: "cursor" }, "opencode"],
    ["kimi", "openrouter", { provider: "acpx", acpxAgent: "kimi" }, null],
    ["copilot", "github", { provider: "acpx", acpxAgent: "copilot" }, null],
    ["antigravity", "google", { provider: "acpx", acpxAgent: "antigravity" }, null],
  ] as const).flatMap(([name, account, config, program]) => TRANSPORTS.map((transport) => [name, transport, account, config, program] as const)))(
    "paperclip_runner %s test with a connected account on %s", async (_name, transport, account, config, program) => {
      const tests = realEnvironmentTests(db, {} as PluginWorkerManager);
      const result = await tests.testManagedEnvironment("paperclip_runner", {
        companyId: randomUUID(), adapterType: "paperclip_runner", executionTarget: fixture.targets[transport], environmentName: "Example",
        config: { ...config, model: "openrouter/example/model", cwd: fixture.remoteCwd, managedAiConnection: { method: "subscription" },
          env: { EXAMPLE_RUN_ONLY: RUN_VALUE, OPENAI_API_KEY: "example", ANTHROPIC_API_KEY: "example", XAI_API_KEY: "example",
            OPENROUTER_API_KEY: "example", KIMI_API_KEY: "example", CURSOR_API_KEY: "example", COPILOT_GITHUB_TOKEN: "example",
            CLAUDE_CONFIG_DIR: fixture.workspace } },
      } as never, { provider: account, method: "subscription", mode: "responsible_user" } as never,
      { attribution: { connectionId: randomUUID(), grantId: randomUUID() }, identity: "example", sessionIdentity: "example" } as never)
        .catch((error) => ({ checks: [{ code: String(error) }] }));
      const calls = await fixture.recorded();
      const started = calls.filter((call) => call.source === "cli").map((call) => (JSON.parse(call.raw!) as { name: string }).name);
      if (program) expect(started, JSON.stringify(result.checks)).toContain(program);
      expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    }, 60_000);
});
