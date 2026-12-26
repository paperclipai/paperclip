import express from "express";
import { unprocessable, forbidden } from "../errors.js";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import type { ServerAdapterModule } from "../adapters/index.js";
import type { RunnerTarget } from "../services/agent-runner-selection.js";

const mockAdapterPluginStore = vi.hoisted(() => ({
  listAdapterPlugins: vi.fn(),
  addAdapterPlugin: vi.fn(),
  removeAdapterPlugin: vi.fn(),
  getAdapterPluginByType: vi.fn(),
  getAdapterPluginsDir: vi.fn(),
  getDisabledAdapterTypes: vi.fn(),
  setAdapterDisabled: vi.fn(),
}));

const mockPluginLoader = vi.hoisted(() => ({
  buildExternalAdapters: vi.fn(),
  loadExternalAdapterPackage: vi.fn(),
  getUiParserSource: vi.fn(),
  getOrExtractUiParserSource: vi.fn(),
  reloadExternalAdapter: vi.fn(),
}));
const mockCandidateForRunnerTarget = vi.hoisted(() => vi.fn());

const overridingConfigSchemaAdapter: ServerAdapterModule = {
  type: "claude_local",
  execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
  testEnvironment: async () => ({
    adapterType: "claude_local",
    status: "pass",
    checks: [],
    testedAt: new Date(0).toISOString(),
  }),
  getConfigSchema: async () => ({
    version: 1,
    fields: [
      {
        key: "mode",
        type: "text",
        label: "Mode",
      },
    ],
  }),
};

let registerServerAdapter: typeof import("../adapters/registry.js").registerServerAdapter;
let unregisterServerAdapter: typeof import("../adapters/registry.js").unregisterServerAdapter;
let findServerAdapter: typeof import("../adapters/registry.js").findServerAdapter;
let findActiveServerAdapter: typeof import("../adapters/registry.js").findActiveServerAdapter;
let setOverridePaused: typeof import("../adapters/registry.js").setOverridePaused;
let adapterRoutes: typeof import("../routes/adapters.js").adapterRoutes;
let errorHandler: typeof import("../middleware/index.js").errorHandler;

function registerModuleMocks() {
  vi.doMock("../services/native-runtime/antigravity-release.js", () => ({
    antigravityCandidateForRunnerTarget: (...args: unknown[]) => mockCandidateForRunnerTarget(...args),
  }));
  vi.doMock("node:child_process", async () => vi.importActual("node:child_process"));
  vi.doMock("../adapters/plugin-loader.js", () => mockPluginLoader);
  vi.doMock("../services/adapter-plugin-store.js", () => mockAdapterPluginStore);
}

function resetAdapterMocks() {
  vi.resetAllMocks();
  mockCandidateForRunnerTarget.mockReturnValue(undefined);
  mockAdapterPluginStore.listAdapterPlugins.mockReturnValue([]);
  mockAdapterPluginStore.addAdapterPlugin.mockResolvedValue(undefined);
  mockAdapterPluginStore.removeAdapterPlugin.mockReturnValue(false);
  mockAdapterPluginStore.getAdapterPluginByType.mockReturnValue(undefined);
  mockAdapterPluginStore.getAdapterPluginsDir.mockReturnValue("/tmp/paperclip-adapter-routes-test");
  mockAdapterPluginStore.getDisabledAdapterTypes.mockReturnValue([]);
  mockAdapterPluginStore.setAdapterDisabled.mockReturnValue(false);
  mockPluginLoader.buildExternalAdapters.mockResolvedValue([]);
  mockPluginLoader.loadExternalAdapterPackage.mockResolvedValue(null);
  mockPluginLoader.getUiParserSource.mockResolvedValue(null);
  mockPluginLoader.getOrExtractUiParserSource.mockResolvedValue(null);
  mockPluginLoader.reloadExternalAdapter.mockResolvedValue(null);
}

function createApp(
  actorOverrides: Partial<Express.Request["actor"]> = {},
  options: Parameters<typeof adapterRoutes>[0] = {},
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: [],
      source: "local_implicit",
      isInstanceAdmin: false,
      ...actorOverrides,
    };
    next();
  });
  app.use("/api", adapterRoutes(options));
  app.use(errorHandler);
  return app;
}

describe("adapter routes", () => {
  // Keep the route and middleware on one module graph so HttpError retains
  // its identity. Reset mock state and adapter overrides between tests.
  beforeAll(async () => {
    registerModuleMocks();
    resetAdapterMocks();
    const registry = await import("../adapters/registry.js");
    const routes = await import("../routes/adapters.js");
    const middleware = await import("../middleware/index.js");
    registerServerAdapter = registry.registerServerAdapter;
    unregisterServerAdapter = registry.unregisterServerAdapter;
    findServerAdapter = registry.findServerAdapter;
    findActiveServerAdapter = registry.findActiveServerAdapter;
    setOverridePaused = registry.setOverridePaused;
    adapterRoutes = routes.adapterRoutes;
    errorHandler = middleware.errorHandler;
  });

  beforeEach(() => {
    resetAdapterMocks();
    setOverridePaused("claude_local", false);
    unregisterServerAdapter("hermes_local");
    unregisterServerAdapter("claude_local");
    registerServerAdapter(overridingConfigSchemaAdapter);
  });

  afterEach(() => {
    setOverridePaused("claude_local", false);
    unregisterServerAdapter("hermes_local");
    unregisterServerAdapter("claude_local");
  });

  it("GET /api/adapters includes capabilities object for each adapter", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters");
    expect(res.status).toBe(200);
    const adapters = Array.isArray(res.body) ? res.body : JSON.parse(res.text);
    expect(Array.isArray(adapters)).toBe(true);
    expect(adapters.length).toBeGreaterThan(0);

    // Every adapter should have a capabilities object
    for (const adapter of adapters) {
      expect(adapter.capabilities).toBeDefined();
      expect(typeof adapter.capabilities.supportsInstructionsBundle).toBe("boolean");
      expect(typeof adapter.capabilities.supportsSkills).toBe("boolean");
      expect(typeof adapter.capabilities.supportsLocalAgentJwt).toBe("boolean");
      expect(typeof adapter.capabilities.requiresMaterializedRuntimeSkills).toBe("boolean");
      expect(typeof adapter.capabilities.supportsAcp).toBe("boolean");
    }
  });

  it("exposes Claude catalog refresh only when the active adapter can discover models", async () => {
    const app = createApp();
    const refreshable = async () => {
      const response = await request(app).get("/api/adapters").expect(200);
      return response.body.find((adapter: { type: string }) => adapter.type === "claude_local").modelCatalogRefreshable;
    };
    try {
      vi.stubEnv("PAPERCLIP_ADAPTER_MODELS", undefined);
      vi.stubEnv("ANTHROPIC_BEDROCK_BASE_URL", undefined);
      vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
      vi.stubEnv("ANTHROPIC_API_KEY", undefined);
      unregisterServerAdapter("claude_local");
      expect(await refreshable()).toBe(false);
      vi.stubEnv("ANTHROPIC_API_KEY", "fixture");
      expect(await refreshable()).toBe(true);
      vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
      expect(await refreshable()).toBe(false);
      registerServerAdapter({ ...overridingConfigSchemaAdapter, listModels: async () => [] });
      expect(await refreshable()).toBe(true);
      vi.stubEnv("PAPERCLIP_ADAPTER_MODELS", JSON.stringify({ claude_local: [{ id: "declared" }] }));
      expect(await refreshable()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("omits candidateHarnesses when no candidate grant is active", async () => {
    const local = createApp({}, { resolveRunnerTarget: async () => ({ driver: "local" }) });
    const scoped = await request(local).get("/api/adapters?companyId=company-1");
    expect(scoped.status).toBe(200);
    expect(scoped.body.every((adapter: any) => adapter.candidateHarnesses === undefined)).toBe(true);
    expect(mockCandidateForRunnerTarget).toHaveBeenCalledWith("company-1", { driver: "local" });
  });

  it("projects only the enabled company-local candidate and exact model when a candidate grant is returned", async () => {
    mockCandidateForRunnerTarget.mockImplementation((companyId, target) => companyId === "company-1" && target.driver === "local"
      ? { agent: "antigravity", model: "exact-google-model", profileDigest: "private-profile", nativeClosureDigest: "private-closure" } : undefined);
    const local = createApp({}, { resolveRunnerTarget: async () => ({ driver: "local" }) });
    const scoped = await request(local).get("/api/adapters?companyId=company-1");
    expect(scoped.status).toBe(200);
    expect(scoped.body.find((adapter: any) => adapter.type === "paperclip_runner").candidateHarnesses)
      .toEqual([{ agent: "antigravity", model: "exact-google-model" }]);
    expect(JSON.stringify(scoped.body)).not.toContain("private-profile");
    expect(JSON.stringify(scoped.body)).not.toContain("private-closure");
    for (const query of ["", "?companyId=other-company"]) {
      const response = await request(local).get(`/api/adapters${query}`);
      expect(response.status).toBe(200);
      expect(response.body.every((adapter: any) => adapter.candidateHarnesses === undefined)).toBe(true);
    }
    // A cloud environment whose platform is unknown is never offered a candidate.
    const remote = await request(createApp({}, { resolveRunnerTarget: async () => ({ driver: "ssh" }) }))
      .get("/api/adapters?companyId=company-1&environmentId=remote");
    expect(remote.body.every((adapter: any) => adapter.candidateHarnesses === undefined)).toBe(true);
    mockAdapterPluginStore.getDisabledAdapterTypes.mockReturnValue(["paperclip_runner"]);
    const disabled = await request(local).get("/api/adapters?companyId=company-1");
    expect(disabled.body.find((adapter: any) => adapter.type === "paperclip_runner").candidateHarnesses).toBeUndefined();
  });

  it("exposes paperclip_runner on a plugin Runner-task environment without any pending candidate grant", async () => {
    // A plugin Runner-task environment offers no pending candidate grant (the plugin
    // launch contract carries none), while still exposing paperclip_runner so released
    // ACPX profiles like Copilot and released Antigravity are offered without a grant.
    const pluginResponse = await request(createApp({}, { resolveRunnerTarget: async () => ({ driver: "plugin", runnerTasks: true }) }))
      .get("/api/adapters?companyId=company-1&environmentId=plugin-tasks");
    expect(pluginResponse.status).toBe(200);
    const pluginRunner = pluginResponse.body.find((adapter: any) => adapter.type === "paperclip_runner");
    expect(pluginRunner).toMatchObject({ type: "paperclip_runner", loaded: true, disabled: false });
    expect(pluginRunner.supportedRunners.length).toBeGreaterThan(0);
    expect(pluginRunner.candidateHarnesses).toBeUndefined();
    expect(pluginRunner.supportedAdapters).toBeUndefined();
  });
  it.each([
    [{ warmTaskVersion: 1 as const }, ["claude_local", "codex_local"]],
    [{ warmTaskVersion: 1 as const, warmAdapters: ["antigravity_runtime"] }, ["claude_local", "codex_local", "antigravity_runtime"]],
    [{}, []],
  ])("names the harnesses a plugin environment keeps warm (%j)", async (declared, expected) => {
    const response = await request(createApp({}, { resolveRunnerTarget: async () => ({ driver: "plugin", runnerTasks: true, ...declared }) }))
      .get("/api/adapters?companyId=company-1&environmentId=plugin-tasks");
    expect(response.status).toBe(200);
    expect(response.body.find((adapter: any) => adapter.type === "paperclip_runner").warmAdapters).toEqual(expected);
    expect(response.body.find((adapter: any) => adapter.type === "claude_local").warmAdapters).toBeUndefined();
  });
  it("offers paperclip_runner with the driver's list when it lists only a wrapper choice", async () => {
    const response = await request(createApp({}, { resolveRunnerTarget: async () => ({ driver: "plugin", runnerTasks: true, supportedAdapters: ["copilot_runtime"] }) }))
      .get("/api/adapters?companyId=company-1&environmentId=plugin-tasks");
    expect(response.status).toBe(200);
    const pluginRunner = response.body.find((adapter: any) => adapter.type === "paperclip_runner");
    expect(pluginRunner.supportedRunners.length).toBeGreaterThan(0);
    expect(pluginRunner.supportedAdapters).toEqual(["copilot_runtime"]);
    expect(response.body.find((adapter: any) => adapter.type === "claude_local").supportedRunners).toEqual([]);
  });
  it("keeps ordinary adapter discovery available after candidate startup authority expires", async () => {
    mockCandidateForRunnerTarget.mockImplementation(() => { throw new Error("ACPX candidate startup authorization expired"); });
    const app = createApp({}, { resolveRunnerTarget: async () => ({ driver: "local" }) });
    const response = await request(app).get("/api/adapters?companyId=company-1");
    expect(response.status).toBe(200);
    expect(response.body.some((adapter: any) => adapter.type === "claude_local")).toBe(true);
    expect(response.body.every((adapter: any) => adapter.candidateHarnesses === undefined)).toBe(true);
  });

  it("warns once without startup payloads for malformed candidate authority, while expiry stays quiet", async () => {
    const { logger } = await import("../middleware/logger.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const app = createApp({}, { resolveRunnerTarget: async () => ({ driver: "local" }) });
    try {
      mockCandidateForRunnerTarget.mockImplementation(() => { throw new Error("ACPX candidate startup authorization expired"); });
      expect((await request(app).get("/api/adapters?companyId=company-1")).status).toBe(200);
      expect(warn).not.toHaveBeenCalled();
      mockCandidateForRunnerTarget.mockImplementation(() => { throw new Error("Invalid Antigravity candidate admission"); });
      for (let index = 0; index < 2; index++) {
        const response = await request(app).get("/api/adapters?companyId=company-1");
        expect(response.status).toBe(200);
        expect(response.body.every((adapter: any) => adapter.candidateHarnesses === undefined)).toBe(true);
      }
      expect(warn).toHaveBeenCalledExactlyOnceWith({ code: "ANTIGRAVITY_CANDIDATE_ADMISSION_INVALID" }, "Invalid Google Antigravity preview authorization");
    } finally { warn.mockRestore(); }
  });

  it("keeps the shared runner implementation available for Codex without the experimental flag", async () => {
    const disabledResponse = await request(createApp()).get("/api/adapters");
    expect(disabledResponse.status).toBe(200);
    expect(disabledResponse.body.find((adapter: any) => adapter.type === "paperclip_runner"))
      .toMatchObject({ disabled: false });

    const enabledResponse = await request(createApp()).get("/api/adapters");
    expect(enabledResponse.status).toBe(200);
    expect(enabledResponse.body.find((adapter: any) => adapter.type === "paperclip_runner"))
      .toMatchObject({
        disabled: false,
        capabilities: {
          supportsInstructionsBundle: true,
        },
      });
  });

  it.each<[RunnerTarget, string]>([
    [{ driver: "ssh", platform: "linux", architecture: "x64" }, "paperclip"],
    [{ driver: "ssh", platform: "darwin", architecture: "arm64" }, "paperclip"],
    [{ driver: "ssh", platform: "darwin", architecture: "x64" }, "paperclip"],
    [{ driver: "ssh", platform: "linux", architecture: "arm64" }, "paperclip"],
    [{ driver: "ssh", platform: "linux", architecture: "arm" }, "legacy"],
    [{ driver: "local", platform: "win32", architecture: "x64" }, "legacy"],
    [{ driver: "sandbox", platform: "linux", architecture: "arm64", libc: "glibc", glibcVersion: "2.39" }, "paperclip"],
  ])("projects the selected environment once for the whole adapter inventory (%s)", async (target, defaultRunner) => {
    const resolveRunnerTarget = vi.fn(async () => target);
    const response = await request(createApp({}, { resolveRunnerTarget })).get("/api/adapters?companyId=company-1&environmentId=selected");
    expect(response.status).toBe(200);
    expect(resolveRunnerTarget).toHaveBeenCalledExactlyOnceWith("company-1", "selected");
    expect(response.body.find((adapter: any) => adapter.type === "codex_local")).toMatchObject({ defaultRunner });
    expect(response.body.find((adapter: any) => adapter.type === "claude_local")).toMatchObject({ defaultRunner: "legacy" });
  });

  it("uses the company's effective default environment when discovery omits an override", async () => {
    const resolveRunnerTarget = vi.fn(async () => ({ driver: "sandbox" }));
    const response = await request(createApp({}, { resolveRunnerTarget })).get("/api/adapters?companyId=company-1");
    expect(response.status).toBe(200);
    expect(resolveRunnerTarget).toHaveBeenCalledExactlyOnceWith("company-1", undefined);
    expect(response.body.find((adapter: any) => adapter.type === "codex_local")).toMatchObject({ defaultRunner: "legacy" });
  });

  it("keeps unscoped inventory independent of company target discovery", async () => {
    const resolveRunnerTarget = vi.fn();
    const response = await request(createApp({}, { resolveRunnerTarget })).get("/api/adapters");
    expect(response.status).toBe(200);
    expect(resolveRunnerTarget).not.toHaveBeenCalled();
  });

  it("rejects a foreign company before selecting or probing an environment", async () => {
    const resolveRunnerTarget = vi.fn();
    const response = await request(createApp({ source: "session", companyIds: ["allowed"] }, { resolveRunnerTarget })).get("/api/adapters?companyId=foreign&environmentId=selected");
    expect(response.status).toBe(403);
    expect(resolveRunnerTarget).not.toHaveBeenCalled();
  });

  it("keeps Cursor API discovery available without granting local support when the implicit managed Computer is unavailable", async () => {
    const unavailable = unprocessable("Managed Computer unavailable", { code: "managed_sandbox_unavailable" });
    const app = createApp({}, { resolveRunnerTarget: async () => { throw unavailable; } });
    const response = await request(app).get("/api/adapters?companyId=company-1");
    expect(response.status).toBe(200);
    expect(response.body.find((adapter: any) => adapter.type === "cursor_cloud")).toMatchObject({ supportedRunners: ["paperclip"], defaultRunner: "paperclip" });
    expect(response.body.find((adapter: any) => adapter.type === "codex_local").supportedRunners).toEqual([]);
    const explicit = await request(app).get("/api/adapters?companyId=company-1&environmentId=selected");
    expect(explicit.status).toBe(422);
    const foreign = await request(createApp({}, { resolveRunnerTarget: async () => { throw forbidden("Foreign Computer", { code: "environment_company_mismatch" }); } })).get("/api/adapters?companyId=company-1");
    expect(foreign.status).toBe(403);
  });

  it("does not offer Cursor execution under Kubernetes-only policy, including the unavailable managed Computer fallback", async () => {
    for (const resolveRunnerTarget of [
      async () => ({ driver: "sandbox", executionMode: "kubernetes" as const }),
      async () => { throw unprocessable("Managed Computer unavailable", { code: "managed_sandbox_unavailable", executionMode: "kubernetes" }); },
    ]) {
      const response = await request(createApp({}, { resolveRunnerTarget })).get("/api/adapters?companyId=company-1");
      expect(response.status).toBe(200);
      expect(response.body.find((adapter: any) => adapter.type === "cursor_cloud").supportedRunners).toEqual([]);
    }
  });

  it.each(["environmentId=selected", "companyId=", "companyId=one&companyId=two", "companyId=one&environmentId="])("rejects malformed discovery scope before resolution (%s)", async query => {
    const resolveRunnerTarget = vi.fn();
    const response = await request(createApp({}, { resolveRunnerTarget })).get(`/api/adapters?${query}`);
    expect(response.status).toBe(400);
    expect(resolveRunnerTarget).not.toHaveBeenCalled();
  });

  it("keeps the shared implementation available for Dot independently, while honoring adapter-admin disabling", async () => {
    const options = { getOpenAiDotEnabled: async () => true };
    const enabled = await request(createApp({}, options)).get("/api/adapters");
    expect(enabled.body.find((adapter: any) => adapter.type === "paperclip_runner")).toMatchObject({ disabled: false });
    mockAdapterPluginStore.getDisabledAdapterTypes.mockReturnValue(["paperclip_runner"]);
    const disabled = await request(createApp({}, options)).get("/api/adapters");
    expect(disabled.body.find((adapter: any) => adapter.type === "paperclip_runner")).toMatchObject({ disabled: true });
  });

  it("GET /api/adapters returns correct capabilities for built-in adapters", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters");
    expect(res.status).toBe(200);

    // codex_local has instructions bundle + skills + jwt, no materialized skills
    // (claude_local is overridden by beforeEach, so check codex_local instead)
    const codexLocal = res.body.find((a: any) => a.type === "codex_local");
    expect(codexLocal).toBeDefined();
    expect(codexLocal.capabilities).toMatchObject({
      supportsInstructionsBundle: true,
      supportsSkills: true,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: false,
      supportsAcp: true,
    });
    expect(codexLocal.acp).toMatchObject({
      agentId: "codex",
      skillsMode: "ephemeral",
      prerequisites: {
        nodeRange: ">=24.11.0",
        packages: ["@agentclientprotocol/codex-acp"],
      },
    });

    // process adapter should have no local capabilities
    const processAdapter = res.body.find((a: any) => a.type === "process");
    expect(processAdapter).toBeDefined();
    expect(processAdapter.capabilities).toMatchObject({
      supportsInstructionsBundle: false,
      supportsSkills: false,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: false,
      supportsAcp: false,
    });

    // cursor adapter should require materialized runtime skills
    const cursorAdapter = res.body.find((a: any) => a.type === "cursor");
    expect(cursorAdapter).toBeDefined();
    expect(cursorAdapter.capabilities.requiresMaterializedRuntimeSkills).toBe(true);
    expect(cursorAdapter.capabilities.supportsInstructionsBundle).toBe(true);
    expect(cursorAdapter.capabilities.supportsAcp).toBe(false);

    const geminiAdapter = res.body.find((a: any) => a.type === "gemini_local");
    expect(geminiAdapter).toBeDefined();
    expect(geminiAdapter.capabilities).toMatchObject({
      supportsInstructionsBundle: true,
      supportsSkills: true,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: true,
      supportsAcp: true,
    });
    expect(geminiAdapter.acp).toMatchObject({
      agentId: "gemini",
      skillsMode: "ephemeral",
      prerequisites: {
        nodeRange: ">=24.11.0",
        packages: ["@google/gemini-cli"],
      },
    });

    const grokAdapter = res.body.find((a: any) => a.type === "grok_local");
    expect(grokAdapter).toBeDefined();
    expect(grokAdapter.capabilities).toMatchObject({
      supportsInstructionsBundle: true,
      supportsSkills: true,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: true,
      supportsAcp: false,
    });

    const kimiAdapter = res.body.find((a: any) => a.type === "kimi_local");
    expect(kimiAdapter).toBeDefined();
    expect(kimiAdapter.capabilities).toMatchObject({
      supportsInstructionsBundle: true,
      supportsSkills: true,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: true,
      supportsAcp: true,
    });
    expect(kimiAdapter.acp).toMatchObject({
      agentId: "kimi",
      skillsMode: "ephemeral",
      prerequisites: {
        nodeRange: ">=20.0.0",
        packages: ["@moonshot-ai/kimi-code"],
      },
    });

    const hermesLocal = res.body.find((a: any) => a.type === "hermes_local");
    expect(hermesLocal).toBeDefined();
    expect(hermesLocal.source).toBe("builtin");
    expect(hermesLocal.capabilities).toMatchObject({
      supportsInstructionsBundle: true,
      supportsSkills: true,
      supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: false,
      supportsAcp: false,
    });

    const hermesGateway = res.body.find((a: any) => a.type === "hermes_gateway");
    expect(hermesGateway).toBeDefined();
    expect(hermesGateway.source).toBe("builtin");
    expect(hermesGateway.capabilities).toMatchObject({
      supportsInstructionsBundle: false,
      supportsSkills: false,
      supportsLocalAgentJwt: false,
      requiresMaterializedRuntimeSkills: false,
      supportsAcp: false,
    });
  });

  it("GET /api/adapters derives supportsSkills from listSkills/syncSkills presence", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters");
    expect(res.status).toBe(200);

    // http adapter has no listSkills/syncSkills
    const httpAdapter = res.body.find((a: any) => a.type === "http");
    expect(httpAdapter).toBeDefined();
    expect(httpAdapter.capabilities.supportsSkills).toBe(false);

    // codex_local has listSkills/syncSkills
    const codexLocal = res.body.find((a: any) => a.type === "codex_local");
    expect(codexLocal).toBeDefined();
    expect(codexLocal.capabilities.supportsSkills).toBe(true);

    // acpx_local remains registered only as a tombstone for legacy rows.
    const acpxLocal = res.body.find((a: any) => a.type === "acpx_local");
    expect(acpxLocal).toBeDefined();
    expect(acpxLocal.capabilities.supportsSkills).toBe(false);
  });

  it("uses the active adapter when resolving config schema for a paused builtin override", async () => {
    const app = createApp();

    const active = await request(app).get("/api/adapters/claude_local/config-schema");
    expect(active.status, JSON.stringify(active.body)).toBe(200);
    expect(active.body).toMatchObject({
      fields: [{ key: "mode" }],
    });

    const paused = await request(app)
      .patch("/api/adapters/claude_local/override")
      .send({ paused: true });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);

    const builtin = await request(app).get("/api/adapters/claude_local/config-schema");
    expect([200, 404], JSON.stringify(builtin.body)).toContain(builtin.status);
    expect(builtin.body).not.toMatchObject({
      fields: [{ key: "mode" }],
    });
  });

  it("serves an empty tombstone config schema for retired acpx_local", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters/acpx_local/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fields).toEqual([]);
  });

  it("serves provider-scoped Paperclip Runner configuration fields", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters/paperclip_runner/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: "provider",
        options: expect.arrayContaining([
          expect.objectContaining({ value: "codex" }),
          expect.objectContaining({ value: "opencode" }),
          expect.objectContaining({ value: "claude_managed" }),
          expect.objectContaining({ value: "aws_agentcore" }),
          expect.objectContaining({ value: "acpx" }),
        ]),
      }),
      expect.objectContaining({
        key: "codexPermissionMode",
        default: "never",
        meta: { visibleWhen: { key: "provider", value: "codex" } },
      }),
      expect.objectContaining({
        key: "opencodePermissionMode",
        default: "allow",
        meta: { visibleWhen: { key: "provider", value: "opencode" } },
      }),
      expect.objectContaining({
        key: "acpxPermissionMode",
        default: "approve-all",
        meta: { visibleWhen: { key: "provider", value: "acpx" } },
      }),
      expect.objectContaining({
        key: "model",
        meta: { visibleWhen: { key: "provider", value: "opencode" } },
      }),
      expect.objectContaining({
        key: "idleTimeoutMs",
        meta: { visibleWhen: { key: "lifecycleMode", value: "warm" } },
      }),
    ]));
    const acpxAgent = res.body.fields.find((field: { key?: string }) => field.key === "acpxAgent");
    expect(acpxAgent).toMatchObject({
      type: "select",
      default: "claude",
      meta: { visibleWhen: { key: "provider", value: "acpx" } },
      options: [
        { value: "grok", label: "Grok Build" },
        { value: "claude", label: "Claude" },
        { value: "cursor", label: "Cursor" },
        { value: "copilot", label: "GitHub Copilot" },
        { value: "pi", label: "Pi" },
        { value: "kimi", label: "Kimi Code" },
        { value: "antigravity", label: "Google Antigravity" },
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain("Codex via ACPX");
  });

  it("serves the built-in claude_local ACP engine config schema", async () => {
    const app = createApp();

    const paused = await request(app)
      .patch("/api/adapters/claude_local/override")
      .send({ paused: true });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);

    const res = await request(app).get("/api/adapters/claude_local/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "engine",
          default: "auto",
          options: expect.arrayContaining([
            expect.objectContaining({ value: "auto" }),
            expect.objectContaining({ value: "cli" }),
            expect.objectContaining({ value: "acp" }),
          ]),
        }),
        expect.objectContaining({
          key: "agentCommand",
          meta: { visibleWhen: { key: "engine", values: ["acp"] } },
        }),
        expect.objectContaining({
          key: "warmHandleIdleMs",
          default: 0,
        }),
      ]),
    );
  });

  it("serves the built-in codex_local ACP engine config schema", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters/codex_local/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "engine",
          default: "auto",
          options: expect.arrayContaining([
            expect.objectContaining({ value: "auto" }),
            expect.objectContaining({ value: "cli" }),
            expect.objectContaining({ value: "acp" }),
          ]),
        }),
        expect.objectContaining({
          key: "agentCommand",
          meta: { visibleWhen: { key: "engine", values: ["acp"] } },
        }),
        expect.objectContaining({
          key: "warmHandleIdleMs",
          default: 0,
        }),
      ]),
    );
  });

  it("serves the built-in gemini_local ACP engine config schema", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters/gemini_local/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "engine",
          default: "auto",
          options: expect.arrayContaining([
            expect.objectContaining({ value: "auto" }),
            expect.objectContaining({ value: "cli" }),
            expect.objectContaining({ value: "acp" }),
          ]),
        }),
        expect.objectContaining({
          key: "agentCommand",
          meta: { visibleWhen: { key: "engine", values: ["acp"] } },
        }),
        expect.objectContaining({
          key: "warmHandleIdleMs",
          default: 0,
        }),
      ]),
    );
  });

  it("serves built-in Hermes config schemas", async () => {
    const app = createApp();

    const local = await request(app).get("/api/adapters/hermes_local/config-schema");
    expect(local.status, JSON.stringify(local.body)).toBe(200);
    expect(local.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "provider" }),
        expect.objectContaining({ key: "timeoutSec" }),
      ]),
    );

    const gateway = await request(app).get("/api/adapters/hermes_gateway/config-schema");
    expect(gateway.status, JSON.stringify(gateway.body)).toBe(200);
    expect(gateway.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "apiBaseUrl", required: true }),
        expect.objectContaining({ key: "apiKey", required: true }),
      ]),
    );

    const openclawGateway = await request(app).get("/api/adapters/openclaw_gateway/config-schema");
    expect(openclawGateway.status, JSON.stringify(openclawGateway.body)).toBe(200);
    expect(openclawGateway.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "url", required: true }),
        expect.objectContaining({ key: "authToken", meta: { secret: true } }),
      ]),
    );
  });

  it("GET /api/adapters lists acpx_local only as a model-less tombstone", async () => {
    const app = createApp();

    const res = await request(app).get("/api/adapters");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const acpxLocal = res.body.find((a: any) => a.type === "acpx_local");
    expect(acpxLocal).toBeDefined();
    expect(acpxLocal.modelsCount).toBe(0);
  });

  it("rejects signed-in users without org access", async () => {
    const app = createApp({
      userId: "outsider-1",
      source: "session",
      companyIds: [],
      memberships: [],
      isInstanceAdmin: false,
    });

    const res = await request(app).get("/api/adapters/claude_local/config-schema");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
  });

  it("POST /api/adapters/install preserves module-provided sessionManagement (hot-install parity with init-time IIFE)", async () => {
    const HOT_INSTALL_TYPE = "hot_install_session_test";
    const declaredSessionManagement = {
      supportsSessionResume: true,
      nativeContextManagement: "confirmed" as const,
      defaultSessionCompaction: {
        enabled: true,
        maxSessionRuns: 10,
        maxRawInputTokens: 100_000,
        maxSessionAgeHours: 24,
      },
    };
    const externalModule: ServerAdapterModule = {
      type: HOT_INSTALL_TYPE,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({
        adapterType: HOT_INSTALL_TYPE,
        status: "pass",
        checks: [],
        testedAt: new Date(0).toISOString(),
      }),
      sessionManagement: declaredSessionManagement,
    };
    mockPluginLoader.loadExternalAdapterPackage.mockResolvedValue(externalModule);

    const app = createApp({ isInstanceAdmin: true });
    const res = await request(app)
      .post("/api/adapters/install")
      .send({ packageName: "/tmp/fake-hot-install-adapter", isLocalPath: true });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.type).toBe(HOT_INSTALL_TYPE);

    const registered = findServerAdapter(HOT_INSTALL_TYPE);
    expect(registered).not.toBeNull();
    expect(registered?.sessionManagement).toEqual(declaredSessionManagement);

    unregisterServerAdapter(HOT_INSTALL_TYPE);
  });

  it("POST /api/adapters/install allows an external adapter to override a builtin type", async () => {
    const builtin = findServerAdapter("codex_local");
    expect(builtin).not.toBeNull();

    const externalModule: ServerAdapterModule = {
      type: "codex_local",
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({
        adapterType: "codex_local",
        status: "pass",
        checks: [],
        testedAt: new Date(0).toISOString(),
      }),
      models: [{ id: "plugin-codex", label: "Plugin Codex" }],
    };
    mockPluginLoader.loadExternalAdapterPackage.mockResolvedValue(externalModule);

    const app = createApp({ isInstanceAdmin: true });
    const res = await request(app)
      .post("/api/adapters/install")
      .send({ packageName: "/tmp/fake-codex-override", isLocalPath: true });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.type).toBe("codex_local");
    const registeredOverride = findServerAdapter("codex_local");
    expect(registeredOverride).toMatchObject({
      type: "codex_local",
      models: [{ id: "plugin-codex", label: "Plugin Codex" }],
    });

    setOverridePaused("codex_local", true);
    expect(findActiveServerAdapter("codex_local")).toBe(builtin);

    mockAdapterPluginStore.getAdapterPluginByType.mockReturnValue({
      type: "codex_local",
      packageName: undefined,
      localPath: "/tmp/fake-codex-override",
      installedAt: new Date(0).toISOString(),
    });
    mockAdapterPluginStore.removeAdapterPlugin.mockReturnValue(true);

    const removed = await request(app).delete("/api/adapters/codex_local");
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toMatchObject({ type: "codex_local", removed: true });

    unregisterServerAdapter("codex_local");
    expect(findServerAdapter("codex_local")).toBe(builtin);
    setOverridePaused("codex_local", false);
  });

  it("projects needsNoManagedSandbox from the active adapter when an outbound external override is paused", async () => {
    const builtin = findServerAdapter("hermes_gateway");
    expect(builtin).toBeTruthy();

    const externalOverride: ServerAdapterModule = {
      type: "hermes_gateway",
      needsNoManagedSandbox: true,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({
        adapterType: "hermes_gateway",
        status: "pass",
        checks: [],
        testedAt: new Date(0).toISOString(),
      }),
      models: [],
    };

    registerServerAdapter(externalOverride);
    try {
      const app = createApp({ isInstanceAdmin: true });
      const activeRes = await request(app).get("/api/adapters");
      expect(activeRes.status, JSON.stringify(activeRes.body)).toBe(200);
      const activeHermes = activeRes.body.find((entry: { type: string }) => entry.type === "hermes_gateway");
      expect(activeHermes?.overridePaused).toBe(false);
      expect(activeHermes?.capabilities?.needsNoManagedSandbox).toBe(false);

      setOverridePaused("hermes_gateway", true);
      const pausedRes = await request(app).get("/api/adapters");
      expect(pausedRes.status, JSON.stringify(pausedRes.body)).toBe(200);
      const pausedHermes = pausedRes.body.find((entry: { type: string }) => entry.type === "hermes_gateway");
      expect(pausedHermes?.overridePaused).toBe(true);
      expect(pausedHermes?.capabilities?.needsNoManagedSandbox).toBe(true);
    } finally {
      setOverridePaused("hermes_gateway", false);
      unregisterServerAdapter("hermes_gateway");
    }
    expect(findServerAdapter("hermes_gateway")).toBe(builtin);
  });
});
