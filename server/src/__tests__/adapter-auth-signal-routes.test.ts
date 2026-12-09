import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The cheap host-local authentication-signal route. It reads no sandbox and
// runs no shell command or model process, so every test drives it through a
// plain in-process Express app with fake services -- no database, no
// sandbox provider, and no adapter execution.

const COMPANY_1 = "company-1";
const OTHER_COMPANY = "company-2";
const OWNER_A = "user-a";
const ENVIRONMENT_1 = "11111111-1111-4111-8111-111111111111";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  getChainOfCommand: vi.fn(async () => []),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(async () => null),
  listPrincipalGrants: vi.fn(async () => []),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
  resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config })),
  collectMissingRuntimeBindings: vi.fn(async () => [] as Array<Record<string, unknown>>),
  resolveEnvBindings: vi.fn(async () => ({
    env: {} as Record<string, string>,
    secretKeys: new Set<string>(),
    manifest: [],
  })),
  readClaudeOAuthUserSecretStatus: vi.fn(async () => null as { secretId: string; latestVersion: number } | null),
}));

const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
  releaseLease: vi.fn(),
  listBoundCompanyIds: vi.fn(async () => [] as string[]),
}));

const mockEnvironmentRuntime = vi.hoisted(() => ({
  acquireRunLease: vi.fn(),
  realizeWorkspace: vi.fn(),
  getDriver: vi.fn(() => ({ releaseRunLease: vi.fn(async () => undefined) })),
}));

const mockResolveEnvironmentExecutionTarget = vi.hoisted(() => vi.fn());
const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })),
  getExperimental: vi.fn(async () => ({ enableManagedSandboxOnly: false })),
}));

// The one host-local Codex readiness predictor the route calls. The test
// controls its resolved value and its failure, so it stays independent of a
// real Codex home on disk.
const mockEvaluateCodexCredentialReadiness = vi.hoisted(() => vi.fn());
const mockEvaluateAgyCredentialReadiness = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => ({}),
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => ({
    listRuntimeSkillEntries: vi.fn(async () => []),
    resolveRequestedSkillKeys: vi.fn(async () => []),
  }),
  budgetService: () => ({}),
  heartbeatService: () => ({
    wakeup: vi.fn(),
    cancelActiveForAgent: vi.fn(),
  }),
  ISSUE_LIST_DEFAULT_LIMIT: 50,
  issueApprovalService: () => ({}),
  issueRecoveryActionService: () => ({}),
  issueService: () => ({}),
  logActivity: vi.fn(),
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => mockEnvironmentRuntime,
}));

vi.mock("../services/environment-execution-target.js", () => ({
  resolveEnvironmentExecutionTarget: mockResolveEnvironmentExecutionTarget,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("@paperclipai/adapter-codex-local/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-codex-local/server")>();
  return {
    ...actual,
    evaluateCodexCredentialReadiness: mockEvaluateCodexCredentialReadiness,
  };
});

vi.mock("@paperclipai/adapter-agy-local/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-agy-local/server")>();
  return {
    ...actual,
    evaluateAgyCredentialReadiness: mockEvaluateAgyCredentialReadiness,
  };
});

let currentActor: Record<string, unknown>;
let agentRoutes: typeof import("../routes/agents.js").agentRoutes;
let errorHandler: typeof import("../middleware/index.js").errorHandler;

function boardActor(userId: string, companyIds: string[] = [COMPANY_1, OTHER_COMPANY]): Record<string, unknown> {
  return {
    type: "board",
    userId,
    companyIds,
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

async function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = currentActor;
    next();
  });
  app.use("/api", agentRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const authSignalPath = (companyId: string, type: string, environmentId?: string) =>
  `/api/companies/${companyId}/adapters/${type}/auth-signal${environmentId ? `?environmentId=${environmentId}` : ""}`;

describe("adapter auth-signal route", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    currentActor = boardActor(OWNER_A);
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {},
    });
    mockEnvironmentService.listBoundCompanyIds.mockResolvedValue([]);
    mockSecretService.resolveEnvBindings.mockResolvedValue({
      env: {},
      secretKeys: new Set<string>(),
      manifest: [],
    });
    mockSecretService.readClaudeOAuthUserSecretStatus.mockResolvedValue(null);
    mockEvaluateCodexCredentialReadiness.mockResolvedValue({
      managed: true,
      authMode: "subscription",
      ready: false,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    mockEvaluateAgyCredentialReadiness.mockReturnValue({
      ready: false,
      authMode: "none",
    });
    const [routes, middleware] = await Promise.all([
      vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    ]);
    agentRoutes = routes.agentRoutes;
    errorHandler = middleware.errorHandler;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns present for codex_local when the readiness predictor reports ready", async () => {
    mockEvaluateCodexCredentialReadiness.mockResolvedValueOnce({
      managed: true,
      authMode: "subscription",
      ready: true,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present" });
    expect(mockEvaluateCodexCredentialReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_1 }),
    );
  });

  it("returns absent for codex_local when the readiness predictor reports not ready", async () => {
    mockEvaluateCodexCredentialReadiness.mockResolvedValueOnce({
      managed: true,
      authMode: "subscription",
      ready: false,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "absent" });
  });

  it("returns unknown for codex_local when the readiness predictor throws", async () => {
    mockEvaluateCodexCredentialReadiness.mockRejectedValueOnce(new Error("boom"));
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "unknown" });
  });

  it("returns present for agy_local when evaluateAgyCredentialReadiness reports ready", async () => {
    mockEvaluateAgyCredentialReadiness.mockReturnValueOnce({
      ready: true,
      authMode: "subscription",
      tokenPath: "/home/user/.gemini/antigravity-cli/antigravity-oauth-token",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "subscription" });
    expect(mockEvaluateAgyCredentialReadiness).toHaveBeenCalled();
  });

  it("returns present with authMode api for agy_local when readiness reports an API key", async () => {
    mockEvaluateAgyCredentialReadiness.mockReturnValueOnce({
      ready: true,
      authMode: "api",
      detail: "env_api_key",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "api" });
  });

  it("returns absent for agy_local when evaluateAgyCredentialReadiness reports not ready", async () => {
    mockEvaluateAgyCredentialReadiness.mockReturnValueOnce({
      ready: false,
      authMode: "none",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "absent" });
  });

  it("returns unknown for agy_local when evaluateAgyCredentialReadiness throws", async () => {
    mockEvaluateAgyCredentialReadiness.mockImplementationOnce(() => {
      throw new Error("Filesystem error");
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "unknown" });
  });

  it("returns unknown for agy_local on a sandbox environment even when the host reports ready", async () => {
    mockEvaluateAgyCredentialReadiness.mockReturnValueOnce({
      ready: true,
      authMode: "subscription",
      tokenPath: "/home/user/.gemini/antigravity-cli/antigravity-oauth-token",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "unknown" });
    expect(mockEvaluateAgyCredentialReadiness).not.toHaveBeenCalled();
  });

  it("returns present for agy_local on a sandbox environment that holds GEMINI_API_KEY", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {
        GEMINI_API_KEY: { type: "secret_ref", secretId: "secret-1" },
      },
    });
    mockSecretService.resolveEnvBindings.mockResolvedValueOnce({
      env: { GEMINI_API_KEY: "resolved-gemini-key" },
      secretKeys: new Set(["GEMINI_API_KEY"]),
      manifest: [],
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "api" });
    expect(mockEvaluateAgyCredentialReadiness).not.toHaveBeenCalled();
  });

  it("returns present for agy_local on a sandbox environment that holds AGY_API_KEY", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {
        AGY_API_KEY: { type: "secret_ref", secretId: "secret-2" },
      },
    });
    mockSecretService.resolveEnvBindings.mockResolvedValueOnce({
      env: { AGY_API_KEY: "resolved-agy-key" },
      secretKeys: new Set(["AGY_API_KEY"]),
      manifest: [],
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "api" });
    expect(mockEvaluateAgyCredentialReadiness).not.toHaveBeenCalled();
  });

  it("returns present for agy_local on a sandbox environment that holds ANTIGRAVITY_API_KEY", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {
        ANTIGRAVITY_API_KEY: { type: "secret_ref", secretId: "secret-3" },
      },
    });
    mockSecretService.resolveEnvBindings.mockResolvedValueOnce({
      env: { ANTIGRAVITY_API_KEY: "resolved-antigravity-key" },
      secretKeys: new Set(["ANTIGRAVITY_API_KEY"]),
      manifest: [],
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "api" });
    expect(mockEvaluateAgyCredentialReadiness).not.toHaveBeenCalled();
  });

  it("uses the host readiness predictor for agy_local on a local-driver environment", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Local host",
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
    });
    mockEvaluateAgyCredentialReadiness.mockReturnValueOnce({
      ready: true,
      authMode: "subscription",
      tokenPath: "/home/user/.gemini/antigravity-cli/antigravity-oauth-token",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "agy_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present", authMode: "subscription" });
    expect(mockEvaluateAgyCredentialReadiness).toHaveBeenCalled();
  });


  it("returns unknown for codex_local on a sandbox environment even when the host reports ready", async () => {
    // The host readiness predictor is ready, but the selected sandbox holds no
    // credential of its own. The route must not let the unrelated host login
    // hide the sandbox's own sign-in panel.
    mockEvaluateCodexCredentialReadiness.mockResolvedValueOnce({
      managed: true,
      authMode: "subscription",
      ready: true,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "unknown" });
    expect(mockEvaluateCodexCredentialReadiness).not.toHaveBeenCalled();
  });

  it.each(["claude_local", "codex_local"])(
    "returns unknown for %s on a plugin environment without reading the host",
    async (type) => {
      mockEnvironmentService.getById.mockResolvedValue({
        id: ENVIRONMENT_1,
        companyId: COMPANY_1,
        name: "Agent computer",
        driver: "plugin",
        status: "active",
        config: { pluginKey: "computer-plugin", driverKey: "tasks", driverConfig: {} },
        envVars: { CLAUDE_CODE_OAUTH_TOKEN: { type: "plain", value: "token" } },
      });
      mockEvaluateCodexCredentialReadiness.mockResolvedValue({
        managed: true,
        authMode: "subscription",
        ready: true,
        effectiveHome: "/tmp/codex-home",
        sharedSourceHome: "/tmp/codex-shared-home",
      });
      const app = await createApp();

      const res = await request(app).get(authSignalPath(COMPANY_1, type, ENVIRONMENT_1));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ status: "unknown" });
      expect(mockEvaluateCodexCredentialReadiness).not.toHaveBeenCalled();
      expect(mockSecretService.resolveEnvBindings).not.toHaveBeenCalled();
      expect(mockSecretService.readClaudeOAuthUserSecretStatus).not.toHaveBeenCalled();
    },
  );

  it("returns present for codex_local on a sandbox environment that holds its own API key", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {
        OPENAI_API_KEY: { type: "secret_ref", secretId: "secret-1" },
      },
    });
    mockSecretService.resolveEnvBindings.mockResolvedValueOnce({
      env: { OPENAI_API_KEY: "resolved-key" },
      secretKeys: new Set(["OPENAI_API_KEY"]),
      manifest: [],
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present" });
    expect(mockEvaluateCodexCredentialReadiness).not.toHaveBeenCalled();
  });

  it("uses the host readiness predictor for codex_local on a local-driver environment", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Local host",
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
    });
    mockEvaluateCodexCredentialReadiness.mockResolvedValueOnce({
      managed: true,
      authMode: "subscription",
      ready: true,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present" });
    expect(mockEvaluateCodexCredentialReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_1 }),
    );
  });

  it("returns present for claude_local when the environment holds a non-empty token", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: ENVIRONMENT_1,
      companyId: COMPANY_1,
      name: "Sandbox QA",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake-plugin" },
      envVars: {
        CLAUDE_CODE_OAUTH_TOKEN: { type: "secret_ref", secretId: "secret-1" },
      },
    });
    mockSecretService.resolveEnvBindings.mockResolvedValueOnce({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "resolved-token" },
      secretKeys: new Set(["CLAUDE_CODE_OAUTH_TOKEN"]),
      manifest: [],
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "claude_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present" });
    expect(mockSecretService.readClaudeOAuthUserSecretStatus).not.toHaveBeenCalled();
  });

  it("returns present for claude_local when the owner holds a stored login and the environment holds no key", async () => {
    mockSecretService.readClaudeOAuthUserSecretStatus.mockResolvedValueOnce({
      secretId: "secret-1",
      latestVersion: 1,
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "claude_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "present" });
    expect(mockSecretService.readClaudeOAuthUserSecretStatus).toHaveBeenCalledWith(COMPANY_1, OWNER_A);
  });

  it("returns absent for claude_local when neither source holds a value", async () => {
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "claude_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "absent" });
  });

  it("returns unknown for an adapter type that has no cheap signal", async () => {
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "cursor_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ status: "unknown" });
    expect(mockEvaluateCodexCredentialReadiness).not.toHaveBeenCalled();
    expect(mockSecretService.readClaudeOAuthUserSecretStatus).not.toHaveBeenCalled();
  });

  it("rejects an environment that belongs to another company", async () => {
    mockEnvironmentService.listBoundCompanyIds.mockResolvedValueOnce([OTHER_COMPANY]);
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "claude_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockSecretService.resolveEnvBindings).not.toHaveBeenCalled();
    expect(mockSecretService.readClaudeOAuthUserSecretStatus).not.toHaveBeenCalled();
  });

  it("rejects a caller who cannot create agents for the company", async () => {
    mockAccessService.decide.mockResolvedValue({
      allowed: false,
      reason: "deny_no_grant",
      explanation: "Not allowed by any grant",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "claude_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockEnvironmentService.getById).not.toHaveBeenCalled();
    expect(mockSecretService.readClaudeOAuthUserSecretStatus).not.toHaveBeenCalled();
  });

  it("returns a response body that holds only the status field", async () => {
    mockEvaluateCodexCredentialReadiness.mockResolvedValueOnce({
      managed: true,
      authMode: "subscription",
      ready: true,
      effectiveHome: "/tmp/codex-home",
      sharedSourceHome: "/tmp/codex-shared-home",
    });
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body)).toEqual(["status"]);
  });

  it("takes no sandbox lease and starts no model process", async () => {
    const app = await createApp();

    const res = await request(app).get(authSignalPath(COMPANY_1, "codex_local", ENVIRONMENT_1));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockEnvironmentRuntime.acquireRunLease).not.toHaveBeenCalled();
    expect(mockResolveEnvironmentExecutionTarget).not.toHaveBeenCalled();
  });
});

vi.mock("../services/agent-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-lifecycle.js")>();
  return { ...actual, createAgentLifecycle: () => ({
  }) };
});
