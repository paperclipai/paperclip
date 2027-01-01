import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, aiProviderDefaults, companies, companyMemberships, connectionGrants, createDb, environments, plugins } from "@paperclipai/db";
import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { agentHarnessVerificationService } from "../services/agent-harness-verification.js";
import * as serverAdapters from "../adapters/index.js";
import * as aiRuntime from "../services/ai-connection-runtime.js";
import * as environmentTests from "../services/agent-environment-test.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { secretService } from "../services/secrets.js";
import { readAiConnectionConfigurationFailure } from "../services/ai-connection-configuration-failure.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  createCloudTrialInferenceController,
  setDefaultCloudTrialInferenceController,
} from "../services/cloud-trial-inference.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedTrialInferencePluginFixture } from "./helpers/trial-inference-plugin-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
const realEnvironmentTests = environmentTests.agentEnvironmentTestService;

describePostgres("saved harness account preflight", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let agent: typeof agents.$inferSelect;
  let userId: string;
  let account: { connectionId: string; grantId: string };
  let fixtureNumber = 0;
  const binding = { provider: "openrouter", method: "api_key", mode: "responsible_user" } as const;
  const passed: AdapterEnvironmentTestResult = {
    adapterType: "opencode_local", status: "pass", testedAt: new Date().toISOString(),
    checks: [{ code: "opencode_hello_probe_passed", level: "info", message: "Fixture probe passed" }],
  };
  const release = vi.fn<(status?: "released" | "failed") => Promise<void>>();
  const allocate = vi.fn<ReturnType<typeof realEnvironmentTests>["resolveAdapterTestExecutionContext"]>();
  const probe = vi.fn<ReturnType<typeof realEnvironmentTests>["testManagedEnvironment"]>();
  const verify = () => agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent);

  beforeAll(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-harness-preflight-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "harness-preflight-fixture");
    database = await startEmbeddedPostgresTestDatabase("paperclip-harness-preflight-db-");
    db = createDb(database.connectionString);
  }, 90_000);

  beforeEach(async () => {
    release.mockReset().mockResolvedValue(undefined);
    allocate.mockReset().mockResolvedValue({
      executionTarget: null, environmentName: "Fixture execution target", fallbackChecks: [], release,
    });
    probe.mockReset().mockResolvedValue(passed);
    vi.spyOn(environmentTests, "agentEnvironmentTestService").mockImplementation((database, manager) => ({
      ...realEnvironmentTests(database, manager),
      resolveAdapterTestEnvironmentId: vi.fn().mockResolvedValue(null),
      resolveAdapterTestExecutionContext: allocate,
      testManagedEnvironment: probe,
    }));
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected provider request"));
    const companyId = randomUUID();
    userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Harness preflight", issuePrefix: `HP${++fixtureNumber}`, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    [agent] = await db.insert(agents).values({
      companyId, name: "Fixture agent", adapterType: "opencode_local", lifecycleState: "verifying",
      adapterConfig: { model: "openrouter/anthropic/claude-sonnet-4.5" }, runtimeConfig: { aiConnection: binding },
    }).returning();
    account = await aiConnectionService(db).save(companyId, userId, {
      provider: "openrouter", method: "api_key", ownership: "personal", name: "Fixture account",
      apiKey: "fixture-preflight-key", allAgents: true, agentIds: [],
    }, "fixture-preflight-key");
    await aiConnectionService(db).setDefault(companyId, userId, account.grantId);
  });

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("rejects a missing default before allocating a target", async () => {
    await db.delete(aiProviderDefaults).where(eq(aiProviderDefaults.companyId, agent.companyId));
    const failure = await verify().catch(error => error);
    expect(readAiConnectionConfigurationFailure(failure)).toBe("ai_connection_default_missing");
    expect(allocate).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("rejects a revoked account before allocating a target", async () => {
    await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, account.grantId));
    await expect(verify()).rejects.toThrow("Reconnect or validate the selected AI account");
    expect(allocate).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("rejects incompatible model routing before allocating a target", async () => {
    await db.update(agents).set({ adapterConfig: { model: "openai/gpt-5" } }).where(eq(agents.id, agent.id));
    await expect(verify()).rejects.toThrow("Select an AI connection compatible with this harness and model");
    expect(allocate).not.toHaveBeenCalled();
  });

  it.each(["match", "connectionId", "grantId"] as const)(
    "checks SSH Antigravity readiness with the default lifecycle and account %s",
    async mismatch => {
      const google = { provider: "google", method: "subscription", mode: "responsible_user" } as const;
      const service = aiConnectionService(db);
      const saved = await service.save(agent.companyId, userId, {
        provider: google.provider, method: google.method, ownership: "personal", name: "Google fixture",
        agentIds: [agent.id], allAgents: false,
      }, "fixture-google-sign-in");
      await service.setDefault(agent.companyId, userId, saved.grantId);
      const adapterConfig = { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high" };
      const prior = { harnessVerifiedDigest: "previous", harnessVerifiedAt: new Date(1000) };
      await db.update(agents).set({
        adapterType: "paperclip_runner", adapterConfig, runtimeConfig: { aiConnection: google }, ...prior,
      }).where(eq(agents.id, agent.id));
      const attribution = { ...google, ...saved, responsibleUserId: userId };
      if (mismatch !== "match") attribution[mismatch] = randomUUID();
      vi.spyOn(aiRuntime, "withManagedAiProbe").mockImplementation(async (_db, _input, run) =>
        run({ attribution, config: adapterConfig, home } as Awaited<ReturnType<typeof aiRuntime.prepareManagedAiRuntime>>));
      allocate.mockResolvedValueOnce({
        executionTarget: {
          kind: "remote", transport: "ssh", remoteCwd: "/workspace",
          spec: { host: "fixture.invalid", port: 22, username: "fixture", remoteCwd: "/workspace",
            remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        },
        environmentName: "SSH fixture", fallbackChecks: [], release,
      });
      probe.mockResolvedValueOnce({
        adapterType: "paperclip_runner", status: "warn", testedAt: new Date().toISOString(),
        checks: [{ code: "antigravity_remote_runtime_ready", level: "warn", message: "Runtime ready" }],
      });

      if (mismatch === "match") {
        await expect(verify()).resolves.toBe("complete");
        expect(release).toHaveBeenCalledExactlyOnceWith("released");
      } else {
        await expect(verify()).rejects.toMatchObject({ code: "harness_test_failed" });
        expect(release).toHaveBeenCalledExactlyOnceWith("failed");
      }
      expect(probe).toHaveBeenCalledTimes(1);
      const [stored] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(stored).toMatchObject(prior);
    },
  );

  it("runs a valid managed probe and releases its target", async () => {
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
    expect(probe.mock.calls[0][1].config.env).toMatchObject({ OPENROUTER_API_KEY: "fixture-preflight-key" });
    expect(release).toHaveBeenCalledExactlyOnceWith("released");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("checks account access again after allocation and releases on revocation", async () => {
    allocate.mockImplementationOnce(async () => {
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, account.grantId));
      return { executionTarget: null, environmentName: "Fixture execution target", fallbackChecks: [], release };
    });
    await expect(verify()).rejects.toThrow("Reconnect or validate the selected AI account");
    expect(allocate).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledExactlyOnceWith("failed");
  });

  it("releases the target when the managed probe fails", async () => {
    probe.mockRejectedValueOnce(new Error("Fixture probe failure"));
    await expect(verify()).rejects.toThrow("Fixture probe failure");
    expect(release).toHaveBeenCalledExactlyOnceWith("failed");
  });

  async function useRunnerTaskEnvironment(runtimeConfig: Record<string, unknown>, homeMode?: string) {
    const pluginId = randomUUID(), pluginKey = `test.runner-tasks.${pluginId}`;
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@test/runner-tasks", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Runner tasks", description: "Runner task fixture", author: "Paperclip", categories: ["automation"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, configSchema: { type: "object" } }] } } as any);
    const [environment] = await db.insert(environments).values({ name: `Runner tasks ${pluginId}`, driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} } }).returning();
    vi.mocked(environmentTests.agentEnvironmentTestService).mockImplementation((database, manager) => ({
      ...realEnvironmentTests(database, manager),
      resolveAdapterTestEnvironmentId: vi.fn().mockResolvedValue(environment.id),
      assertAdapterTestEnvironmentForCompany: vi.fn().mockResolvedValue(undefined),
      resolveAdapterTestExecutionContext: allocate,
      testManagedEnvironment: probe,
    }));
    [agent] = await db.update(agents).set({ adapterType: "paperclip_runner", runtimeConfig,
      adapterConfig: { provider: "opencode", model: "openrouter/anthropic/claude-sonnet-4.5", ...(homeMode ? { homeMode } : {}) } })
      .where(eq(agents.id, agent.id)).returning();
  }

  it("refuses a plugin Runner-task agent without a managed AI connection before allocating a target", async () => {
    await useRunnerTaskEnvironment({});
    await expect(verify()).rejects.toMatchObject({ code: "ai_connection_required", message: expect.stringContaining("Choose an AI connection") });
    expect(allocate).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses a preconfigured Runner home with a saved connection before allocating a target", async () => {
    await useRunnerTaskEnvironment({ aiConnection: binding }, "preconfigured");
    await expect(verify()).rejects.toMatchObject({ code: "ai_connection_required", message: expect.stringContaining("isolated Runner home") });
    expect(allocate).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("verifies a plugin Runner-task agent with a managed AI connection", async () => {
    await useRunnerTaskEnvironment({ aiConnection: binding });
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
  });

  it("reuses a passed verification of the same configuration and tests again after a change", async () => {
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledOnce();
    const [verified] = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(verified!.harnessVerifiedDigest).toMatch(/^v2:hmac-sha256:[a-f0-9]{64}$/);
    // A restart, or a return to verifying, never boots another test target.
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
    // Account checks still run: a revoked account fails before any reuse.
    const [grant] = await db.select({ status: connectionGrants.status }).from(connectionGrants).where(eq(connectionGrants.id, account.grantId));
    await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, account.grantId));
    await expect(verify()).rejects.toThrow("Reconnect or validate the selected AI account");
    await db.update(connectionGrants).set({ status: grant!.status }).where(eq(connectionGrants.id, account.grantId));
    // A changed configuration is a new configuration, including values a
    // session fingerprint ignores (cwd) and literal credentials.
    const model = "openrouter/anthropic/claude-sonnet-4.5";
    let calls = 1;
    for (const adapterConfig of [{ model: "openrouter/openai/gpt-5.1" }, { model, cwd: "/tmp/paperclip-missing-directory" },
      { model, env: { FIXTURE_TOKEN: "first-literal" } }, { model, env: { FIXTURE_TOKEN: "second-literal" } }]) {
      await db.update(agents).set({ adapterConfig }).where(eq(agents.id, agent.id));
      await expect(verify()).resolves.toBe("complete");
      expect(allocate).toHaveBeenCalledTimes(++calls);
    }
    // The digest is keyed: it is not a plain hash a reader could recompute.
    const [stored] = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(stored!.harnessVerifiedDigest).not.toContain("second-literal");
  });

  it("tests again after the selected AI account's credential rotates", async () => {
    await expect(verify()).resolves.toBe("complete");
    const [grant] = await db.select({ refs: connectionGrants.credentialSecretRefs }).from(connectionGrants)
      .where(eq(connectionGrants.id, account.grantId));
    const secretIds = (grant?.refs ?? []).map(ref => ref.secretId);
    expect(secretIds.length).toBeGreaterThan(0);
    await secretService(db).rotate(secretIds[0]!, { value: "fixture-rotated-key" }, { userId });
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledTimes(2);
  });

  it("keeps a pass whose probe refreshed its own credential, never one rotated by a person meanwhile", async () => {
    const [grant] = await db.select({ refs: connectionGrants.credentialSecretRefs }).from(connectionGrants)
      .where(eq(connectionGrants.id, account.grantId));
    const secretId = grant!.refs[0]!.secretId;
    // The subscription refresh write-back keeps the AI session epoch.
    probe.mockImplementationOnce(async () => {
      await secretService(db).rotate(secretId, { value: "fixture-refreshed-key", preserveAiSessionEpoch: true }, { userId });
      return passed;
    });
    await expect(verify()).resolves.toBe("complete");
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledOnce();
    // A person's rotation during the probe bumps the epoch: nothing is recorded.
    await db.update(agents).set({ harnessVerifiedDigest: null }).where(eq(agents.id, agent.id));
    probe.mockImplementationOnce(async () => {
      await secretService(db).rotate(secretId, { value: "fixture-person-rotated-key" }, { userId });
      return passed;
    });
    await expect(verify()).resolves.toBe("complete");
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]!.harnessVerifiedDigest).toBeNull();
  });

  it("records nothing when the probe tested a different account than the digest describes (A, then B, then A)", async () => {
    const other = await aiConnectionService(db).save(agent.companyId, userId, {
      provider: "openrouter", method: "api_key", ownership: "personal", name: "Second account",
      apiKey: "fixture-second-key", allAgents: true, agentIds: [],
    }, "fixture-second-key");
    // Switch to B after verify() selected A, before the probe selects its account.
    allocate.mockImplementationOnce(async () => {
      await aiConnectionService(db).setDefault(agent.companyId, userId, other.grantId);
      return { executionTarget: null, environmentName: "Fixture execution target", fallbackChecks: [], release };
    });
    // The probe tests B; switch back to A before verify() could look again.
    probe.mockImplementationOnce(async () => {
      await aiConnectionService(db).setDefault(agent.companyId, userId, account.grantId);
      return passed;
    });
    await expect(verify()).resolves.toBe("complete");
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]!.harnessVerifiedDigest).toBeNull();
  });

  it("never reuses a local probe that may use the host's own credentials", async () => {
    const localProbe = vi.fn().mockResolvedValue(passed);
    vi.spyOn(serverAdapters, "requireServerAdapter").mockReturnValue({ testEnvironment: localProbe } as never);
    await db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, agent.id));
    await expect(verify()).resolves.toBe("complete");
    await expect(verify()).resolves.toBe("complete");
    expect(localProbe).toHaveBeenCalledTimes(2);
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]!.harnessVerifiedDigest).toBeNull();
  });

  it("does not record a failed verification", async () => {
    probe.mockResolvedValueOnce({ ...passed, status: "fail", checks: [{ code: "opencode_hello_probe_timed_out", level: "error", message: "timed out" }] });
    await expect(verify()).rejects.toMatchObject({ code: "harness_probe_timed_out" });
    const [failed] = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(failed!.harnessVerifiedDigest).toBeNull();
    await expect(verify()).resolves.toBe("complete");
    expect(allocate).toHaveBeenCalledTimes(2);
  });

  it("verifies a Cloud starter-trial paperclip_runner agent on a plugin Runner environment without requiring a user aiConnection", async () => {
    await useRunnerTaskEnvironment({ cloudTrialInference: true });
    [agent] = await db.update(agents)
      .set({ adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" } })
      .where(eq(agents.id, agent.id))
      .returning();

    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-test-trial-key",
    });
    setDefaultCloudTrialInferenceController(trialFixture.controller);

    try {
      await expect(verify()).resolves.toBe("complete");
      expect(allocate).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();

      // Permanent model mismatch must map to harness_model_unavailable (not generic retry).
      [agent] = await db.update(agents)
        .set({ adapterConfig: { provider: "opencode", model: "openrouter/anthropic/claude-opus-4" } })
        .where(eq(agents.id, agent.id))
        .returning();
      await expect(verify()).rejects.toMatchObject({ code: "harness_model_unavailable" });

      // Preconfigured home on a plugin Runner environment must STILL be rejected.
      [agent] = await db.update(agents)
        .set({ adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna", homeMode: "preconfigured" } })
        .where(eq(agents.id, agent.id))
        .returning();
      await expect(verify()).rejects.toMatchObject({ code: "ai_connection_required" });
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
    }
  });
});
