import { createServer, type Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  heartbeatRuns,
  issues,
  pluginCompanySettings,
  plugins,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  defaultMigrationTargetForProvider,
  migrationTargetOverridesFromOptions,
  parseCloudTrialMigrationTargetsEnv,
  resolveCloudTrialModel,
} from "@paperclipai/shared";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  createCloudTrialInferenceController,
} from "../services/cloud-trial-inference.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { cloudInferenceInternalProxyRoutes } from "../routes/cloud-inference.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  resetResolvedCloudTrialInferenceEnabledForTests,
  resolveOnboardingVariant,
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "../services/cloud-onboarding-state.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createManagedTrialPluginEnv } from "./helpers/trial-inference-plugin-fixture.js";

const PLUGIN_ID = "00000000-0000-0000-0000-000000000070";
const CATALOG_KEY = "managed-trial-provider";
const PLUGIN_KEY = "example.managed-trial-provider";

let managedPluginEnv: Record<string, string> = {};
let cleanupManagedCatalog: (() => Promise<void>) | undefined;

async function listenExpress(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("Failed to bind test server");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createFakeTrialDb(options: {
  agentRows?: Array<Record<string, unknown>>;
  hasAiConnection?: () => boolean;
  heldIssueRows?: () => Array<Record<string, unknown>>;
  onInsertActivity?: (val: { entityId?: string }) => void;
  includePlugin?: boolean;
} = {}): Db {
  const pluginRows =
    options.includePlugin === false
      ? []
      : [
          {
            id: PLUGIN_ID,
            pluginKey: PLUGIN_KEY,
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ];

  return {
    insert: () => ({
      values: async (val: { entityId?: string }) => {
        options.onInsertActivity?.(val);
      },
    }),
    select: () => ({
      from: (table: unknown) => {
        if (table === plugins) {
          return {
            where: () => ({
              orderBy: async () => pluginRows,
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return { where: async () => [] };
        }
        if (table === agents) {
          const rows = options.agentRows ?? [];
          const res = Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
          });
          return { where: () => res };
        }
        if (table === toolConnections) {
          return {
            where: () => ({
              limit: async () => (options.hasAiConnection?.() ? [{ id: "conn-1" }] : []),
            }),
          };
        }
        if (table === heartbeatRuns) {
          return {
            where: () => ({
              orderBy: () => ({
                limit: async () => [],
              }),
            }),
          };
        }
        if (table === issues) {
          const rows = () => options.heldIssueRows?.() ?? [];
          return {
            innerJoin: () => ({
              where: () => ({
                orderBy: async () => rows(),
              }),
            }),
            where: async () => rows(),
          };
        }
        return {
          where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: async () => [] }),
          limit: async () => [],
        };
      },
    }),
  } as unknown as Db;
}

function createPluginWorkerManager(handlers: {
  getStatus?: () => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  resolveCredentials?: () => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  markExhausted?: (params: unknown) => Promise<{ acknowledged: boolean }> | { acknowledged: boolean };
}): PluginWorkerManager {
  return {
    isRunning: vi.fn((id: string) => id === PLUGIN_ID),
    getWorker: vi.fn((id: string) =>
      id === PLUGIN_ID
        ? {
            supportedMethods: [
              "getTrialInferenceStatus",
              "resolveTrialInferenceCredentials",
              "markTrialInferenceExhausted",
              "notifyTrialAgentsMigrated",
            ],
          }
        : undefined,
    ),
    call: vi.fn(async (_id: string, method: string, params: unknown) => {
      if (method === "getTrialInferenceStatus") {
        return (
          handlers.getStatus?.() ?? {
            enabled: true,
            exhausted: false,
            model: "openrouter/openai/gpt-6-luna",
            limitUsd: 1.0,
            usageUsd: 0,
            remainingBudgetUsd: 1.0,
          }
        );
      }
      if (method === "resolveTrialInferenceCredentials") {
        return handlers.resolveCredentials?.() ?? null;
      }
      if (method === "markTrialInferenceExhausted") {
        return handlers.markExhausted?.(params) ?? { acknowledged: true };
      }
      if (method === "notifyTrialAgentsMigrated") {
        return { acknowledged: true };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    }),
  } as unknown as PluginWorkerManager;
}

describe("cloud-trial-inference", () => {
  const closers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    const catalog = await createManagedTrialPluginEnv(CATALOG_KEY, PLUGIN_KEY);
    managedPluginEnv = catalog.env;
    cleanupManagedCatalog = catalog.cleanup;
  });

  afterAll(async () => {
    await cleanupManagedCatalog?.();
  });

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    resetResolvedCloudTrialInferenceEnabledForTests();
    vi.restoreAllMocks();
  });

  it("enforces strict starter model via plugin credentials, reuses active run tokens, and notifies plugin on HTTP 402 exhaustion", async () => {
    const seenAuthHeaders: string[] = [];
    const seenAttributionHeaders: Array<string | undefined> = [];
    let return402 = false;
    let exhaustedInPlugin = false;
    let fakeNow = 1_700_000_000_000;

    const mockOpenRouter = express();
    mockOpenRouter.use(express.json());
    mockOpenRouter.post("/api/v1/chat/completions", (req, res) => {
      seenAuthHeaders.push(String(req.headers.authorization ?? ""));
      seenAttributionHeaders.push(
        typeof req.headers["x-openrouter-title"] === "string" ? req.headers["x-openrouter-title"] : undefined,
      );
      if (return402) {
        res.status(402).json({ error: { code: 402, message: "Key limit exceeded" } });
        return;
      }
      res.status(200).json({
        id: "chatcmpl-test",
        choices: [{ message: { role: "assistant", content: "Hello from Luna!" } }],
      });
    });
    const upstream = await listenExpress(mockOpenRouter);
    closers.push(upstream.close);

    const db = createFakeTrialDb({
      agentRows: [
        {
          id: "agent-1",
          companyId: "comp-1",
          runtimeConfig: { cloudTrialInference: true },
        },
      ],
    });
    const workerManager = createPluginWorkerManager({
      getStatus: () => ({
        enabled: true,
        exhausted: exhaustedInPlugin,
        model: "openrouter/openai/gpt-6-luna",
        limitUsd: 1.0,
        usageUsd: exhaustedInPlugin ? 1.0 : 0,
        remainingBudgetUsd: exhaustedInPlugin ? 0 : 1.0,
      }),
      resolveCredentials: () =>
        exhaustedInPlugin
          ? null
          : {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-real-secret-key-never-sent-to-sandbox",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: null,
            },
      markExhausted: () => {
        exhaustedInPlugin = true;
        return { acknowledged: true };
      },
    });

    const controller = createCloudTrialInferenceController({
      env: {
        ...managedPluginEnv,
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      },
      now: () => fakeNow,
      workerManager,
    });

    const proxyApp = express();
    proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller, db));
    const proxy = await listenExpress(proxyApp);
    closers.push(proxy.close);

    // 0. Non-starter model is rejected at run preparation (cannot bypass starter model cap)
    await expect(
      controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-1",
        agentId: "agent-1",
        runId: "run-bad-model",
        model: "openrouter/anthropic/claude-opus-4",
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "cloud_trial_model_not_allowed" }),
    });

    const runtime = await controller.prepareCloudTrialRuntime(db, {
      companyId: "comp-1",
      agentId: "agent-1",
      runId: "run-1",
      model: "openrouter/openai/gpt-6-luna",
    });

    // Raw key MUST NOT be in sandbox env!
    expect(runtime.env.OPENROUTER_API_KEY).toBe("");
    expect(runtime.env.PAPERCLIP_AI_PROXY_BASE_URL).toBe("http://127.0.0.1:3100/api/internal/cloud-inference/v1");
    expect(runtime.env.PAPERCLIP_AI_PROXY_TOKEN).toBe(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN);
    expect(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toMatch(/^pctrial_/);
    expect(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).not.toContain("sk-or-v1-real-secret");
    expect(runtime.env.PAPERCLIP_OPENROUTER_PROXY_URL).toBe("http://127.0.0.1:3100/api/internal/cloud-inference/v1");

    const token = runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;

    // 1. Invalid token fails closed (401), unknown pctrial_ token reports distinct instance error
    const badAuth = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer bogus", "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(badAuth.status).toBe(401);
    expect(((await badAuth.json()) as { error: { code: string } }).error.code).toBe("unauthorized");

    const unknownRunToken = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer pctrial_unknown_from_other_instance", "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(unknownRunToken.status).toBe(401);
    expect(((await unknownRunToken.json()) as { error: { code: string } }).error.code).toBe(
      "proxy_token_not_found_on_instance",
    );

    // 2. Disallowed model, missing model, fallback models array, and fallback route all fail closed (403)
    for (const payload of [
      { model: "anthropic/claude-opus-4", messages: [] },
      { models: ["anthropic/claude-opus-4"], messages: [] },
      { model: "openai/gpt-6-luna", models: ["openai/gpt-6-luna", "anthropic/claude-opus-4"], messages: [] },
      { model: "openai/gpt-6-luna", route: "fallback", messages: [] },
    ]) {
      const res = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(403);
    }

    // 3. Allowed model succeeds and active-run token survives multi-hour tool execution gaps
    fakeNow += 2 * 60 * 60_000;
    const okRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "Hi" }] }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(okBody.choices[0]!.message.content).toBe("Hello from Luna!");
    expect(seenAuthHeaders[0]).toBe("Bearer sk-or-v1-real-secret-key-never-sent-to-sandbox");
    // Non-OpenRouter upstream (loopback mock) must not receive automatic OpenRouter vendor headers
    expect(seenAttributionHeaders[0]).toBeUndefined();

    fakeNow += 3 * 60 * 60_000;
    const renewedRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "Still running" }] }),
    });
    expect(renewedRes.status).toBe(200);

    // 4. Upstream HTTP 402 immediately triggers exhaustion + plugin notification + 402 response
    return402 = true;
    const exhaustedRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "More" }] }),
    });
    expect(exhaustedRes.status).toBe(402);
    const exhaustedBody = (await exhaustedRes.json()) as { error: { code: string } };
    expect(exhaustedBody.error.code).toBe(CLOUD_TRIAL_EXHAUSTED_ERROR_CODE);
    expect(exhaustedInPlugin).toBe(true);

    // 5. Subsequent run preparation fails immediately with CloudTrialExhaustedError
    await expect(
      controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-1",
        agentId: "agent-1",
        runId: "run-2",
        model: "openrouter/openai/gpt-6-luna",
      }),
    ).rejects.toBeInstanceOf(CloudTrialExhaustedError);

    await runtime.cleanup();
  });

  it("normalizes starter model slugs and requires plugin, env, or explicit migration target models without hardcoded defaults", () => {
    expect(resolveCloudTrialModel(undefined)).toBeNull();
    expect(resolveCloudTrialModel("   ")).toBeNull();
    expect(resolveCloudTrialModel("openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");
    expect(resolveCloudTrialModel("openrouter/openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");

    // Fail-closed: no static vendor model catalog when neither plugin, env, nor explicit override supplies a model
    for (const provider of ["openai", "anthropic", "google", "github", "xai", "openrouter"] as const) {
      expect(defaultMigrationTargetForProvider(provider, "subscription")).toBeNull();
    }

    // Explicit user-supplied model maps cleanly onto the provider's Core harness
    expect(defaultMigrationTargetForProvider("openai", "subscription", "gpt-6-custom")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "codex",
      model: "gpt-6-custom",
    });
    expect(defaultMigrationTargetForProvider("anthropic", "subscription", "claude-custom")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "claude",
      model: "claude-custom",
    });
    expect(defaultMigrationTargetForProvider("google", "subscription", "gemini-custom")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-custom",
    });
    expect(defaultMigrationTargetForProvider("github", "subscription", "copilot-custom")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "acpx",
      acpxAgent: "copilot",
      model: "copilot-custom",
    });
    expect(defaultMigrationTargetForProvider("xai", "subscription", "grok-custom")).toEqual({
      adapterType: "grok_local",
      model: "grok-custom",
    });

    const overrides = parseCloudTrialMigrationTargetsEnv(
      JSON.stringify({
        openai: { model: "gpt-6.5-pro" },
        google: { acpxAgent: "antigravity", model: "gemini-3-pro" },
      }),
    );
    expect(defaultMigrationTargetForProvider("openai", "subscription", undefined, overrides)).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "codex",
      model: "gpt-6.5-pro",
    });
    expect(defaultMigrationTargetForProvider("google", "subscription", undefined, overrides)).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-3-pro",
    });
    expect(parseCloudTrialMigrationTargetsEnv("not-json")).toEqual({});

    const pluginOverrides = migrationTargetOverridesFromOptions([
      {
        provider: "openai",
        model: "gpt-6.5-plugin",
        adapterType: "paperclip_runner",
        runnerProvider: "codex",
      },
      {
        provider: "openrouter",
        model: "openrouter/anthropic/claude-sonnet-4-6",
      },
      {
        provider: "unknown_provider",
        model: "ignored-model",
      },
    ]);
    expect(defaultMigrationTargetForProvider("openai", "subscription", undefined, pluginOverrides)).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "codex",
      model: "gpt-6.5-plugin",
    });
    expect(defaultMigrationTargetForProvider("openrouter", "api_key", undefined, pluginOverrides)).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "opencode",
      model: "openrouter/anthropic/claude-sonnet-4-6",
    });
    // Providers omitted from plugin options fail closed to null when no override model is supplied
    expect(defaultMigrationTargetForProvider("anthropic", "subscription", undefined, pluginOverrides)).toBeNull();
    // Empty/null plugin options produce empty overrides
    expect(migrationTargetOverridesFromOptions(null)).toEqual({});
    expect(migrationTargetOverridesFromOptions([])).toEqual({});
  });

  it("keeps resolved onboarding variant and trial inference state synced with overrides", () => {
    expect(getResolvedCloudTrialInferenceEnabled()).toBeNull();
    expect(resolveOnboardingVariant()).toBe("baseline");

    setResolvedCloudTrialInferenceEnabled(true);
    expect(getResolvedCloudTrialInferenceEnabled()).toBe(true);
    expect(resolveOnboardingVariant()).toBe("free_inference_1");

    setResolvedOnboardingVariant("baseline");
    expect(resolveOnboardingVariant()).toBe("baseline");
  });

  it("fails closed with zero outbound HTTP when no ai.trial.provide plugin is active even with legacy Cloud env vars", async () => {
    const globalFetchSpy = vi.spyOn(globalThis, "fetch");
    const fetchImplSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ id: "chatcmpl-control", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    // Positive control: prove both globalFetchSpy and fetchImplSpy record requests
    // through the real proxy + controller fetch wiring before asserting zero calls.
    const controlDb = createFakeTrialDb({
      includePlugin: true,
      agentRows: [
        {
          id: "agent-control",
          companyId: "comp-control",
          runtimeConfig: { cloudTrialInference: true },
        },
      ],
    });
    const controlWorkerManager = createPluginWorkerManager({
      resolveCredentials: () => ({
        baseUrl: "https://control.example.test/api/v1",
        apiKey: "sk-or-v1-control",
        model: "openrouter/openai/gpt-6-luna",
        expiresAt: null,
      }),
    });
    const controlController = createCloudTrialInferenceController({
      env: { ...managedPluginEnv, PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
      fetchImpl: fetchImplSpy,
      workerManager: controlWorkerManager,
    });
    const controlApp = express();
    controlApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controlController, controlDb));
    const controlProxy = await listenExpress(controlApp);
    closers.push(controlProxy.close);
    const controlRuntime = await controlController.prepareCloudTrialRuntime(controlDb, {
      companyId: "comp-control",
      agentId: "agent-control",
      runId: "run-control",
      model: "openrouter/openai/gpt-6-luna",
    });
    const controlProxyRes = await globalThis.fetch(
      `${controlProxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${controlRuntime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      },
    );
    expect(controlProxyRes.status).toBe(200);
    expect(fetchImplSpy).toHaveBeenCalledTimes(1);
    expect(globalFetchSpy).toHaveBeenCalledTimes(1);
    fetchImplSpy.mockClear();
    globalFetchSpy.mockClear();

    const db = createFakeTrialDb({ includePlugin: false });

    const controller = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_CLOUD_STACK_ID: "stack-no-plugin",
        PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-unused",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: Buffer.alloc(32, 9).toString("base64url"),
        PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-ignored-legacy-key",
      },
      fetchImpl: fetchImplSpy,
      workerManager: null,
    });

    expect(await controller.resolveOnboardingConfig(db, { companyId: "comp-1" })).toEqual({
      onboardingVariant: "baseline",
      trialInferenceEnabled: false,
    });

    const status = await controller.getCompanyStatus(db, "comp-1", { refreshUsage: true });
    expect(status).toMatchObject({
      enabled: false,
      onboardingVariant: "baseline",
      status: "disabled",
      reason: "feature_disabled",
      llmBlocked: false,
    });

    await expect(controller.assertEligible(db, "comp-1")).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "cloud_trial_disabled" }),
    });
    await expect(
      controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-1",
        agentId: "agent-1",
        runId: "run-1",
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "cloud_trial_disabled" }),
    });
    expect(await controller.isCloudTrialFastResponseEligible(db, "comp-1", { allowRemoteFetch: true })).toBe(false);
    await expect(
      controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-1",
        agentId: "agent-1",
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "cloud_trial_disabled" }),
    });

    expect(fetchImplSpy).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it("keeps plugin discovery out of holdIssueForWorkGate and assertTrialLlmNotBlocked on self-hosted and managed stacks", async () => {
    const throwingSelect = vi.fn(() => {
      throw new Error("plugins table unavailable after task save");
    });
    const failingDb = { select: throwingSelect } as unknown as Db;
    const workerManager = createPluginWorkerManager({});
    const companyId = "00000000-0000-0000-0000-000000000010";
    const agentId = "00000000-0000-0000-0000-000000000020";
    const issue = {
      id: "00000000-0000-0000-0000-000000000099",
      identifier: "PAP-99",
      title: "Ordinary self-hosted task",
      assigneeAgentId: agentId,
    };

    // Positive control: prove failingDb.select is reached through the controller
    // on a managed instance before asserting zero DB calls on the self-hosted fast path.
    const managedController = createCloudTrialInferenceController({
      env: { ...managedPluginEnv },
      workerManager,
    });
    await expect(
      managedController.holdIssueForWorkGate(failingDb, companyId, issue),
    ).rejects.toThrow("plugins table unavailable after task save");
    expect(throwingSelect).toHaveBeenCalledTimes(1);
    throwingSelect.mockClear();

    // Ordinary self-hosted instance with a registered workerManager: must hit the
    // no-trial fast path with zero DB reads (cannot fail post-save if plugins table errors).
    const selfHostedController = createCloudTrialInferenceController({
      env: {},
      workerManager,
    });
    await expect(
      selfHostedController.holdIssueForWorkGate(failingDb, companyId, issue),
    ).resolves.toEqual({ held: false, heldIssueIds: [], heldIssues: [] });
    await expect(
      selfHostedController.assertTrialLlmNotBlocked(failingDb, companyId, agentId),
    ).resolves.toBeUndefined();
    expect(throwingSelect).not.toHaveBeenCalled();

    // Managed instance where only the plugins table errors after task save:
    // holdIssueForWorkGate skips plugin discovery completely and still resolves cleanly.
    const pluginsThrowingDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            throw new Error("plugins table unavailable after task save");
          }
          return {
            where: () => Object.assign(Promise.resolve([]), { limit: async () => [], orderBy: async () => [] }),
          };
        },
      }),
    } as unknown as Db;
    await expect(
      managedController.holdIssueForWorkGate(pluginsThrowingDb, companyId, issue),
    ).resolves.toEqual({ held: false, heldIssueIds: [], heldIssues: [] });
  });

  it("holds subtasks on trial-only inference, flips work_requires_model gate, broadcasts live event, and refuses LLM runs until connected", async () => {
    const companyId = "00000000-0000-0000-0000-000000000010";
    const agentId = "00000000-0000-0000-0000-000000000020";
    const issueId = "00000000-0000-0000-0000-000000000030";

    let hasAiConnection = false;
    const heldActivityIds: string[] = [];
    const fakeDb = createFakeTrialDb({
      agentRows: [
        {
          id: agentId,
          companyId,
          name: "Luna",
          role: "ceo",
          title: "Chief of Staff",
          runtimeConfig: { cloudTrialInference: true },
          createdByUserId: "user-1",
          lifecycleState: "active",
          pauseReason: null,
        },
      ],
      hasAiConnection: () => hasAiConnection,
      heldIssueRows: () =>
        heldActivityIds.map((id) => ({
          id,
          identifier: "PAP-1",
          title: "Build landing page",
          assigneeAgentId: agentId,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        })),
      onInsertActivity: (val) => {
        if (val.entityId) heldActivityIds.push(val.entityId);
      },
    });

    const workerManager = createPluginWorkerManager({
      resolveCredentials: () => ({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-plugin-test-key",
        model: "openrouter/openai/gpt-6-luna",
        expiresAt: null,
      }),
    });

    const controller = createCloudTrialInferenceController({
      env: { ...managedPluginEnv },
      workerManager,
    });

    const liveEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      liveEvents.push({ type: event.type, payload: event.payload });
    });
    closers.push(async () => {
      unsubscribe();
    });

    const before = await controller.getCompanyStatus(fakeDb, companyId);
    expect(before.onboardingVariant).toBe("free_inference_1");
    expect(before.gateReason).toBeNull();
    expect(before.llmBlocked).toBe(false);
    expect(before.heldIssueIds).toEqual([]);

    const holdResult = await controller.holdIssueForWorkGate(fakeDb, companyId, {
      id: issueId,
      identifier: "PAP-1",
      title: "Build landing page",
      assigneeAgentId: agentId,
    });
    expect(holdResult.held).toBe(true);
    expect(holdResult.heldIssueIds).toEqual([issueId]);
    expect(liveEvents).toContainEqual(
      expect.objectContaining({
        type: "cloud_trial.status.updated",
        payload: expect.objectContaining({
          gateReason: "work_requires_model",
          llmBlocked: true,
          heldIssueCount: 1,
        }),
      }),
    );
    expect(liveEvents[0]?.payload).not.toHaveProperty("heldIssues");
    expect(liveEvents[0]?.payload).not.toHaveProperty("issueId");

    const gated = await controller.getCompanyStatus(fakeDb, companyId);
    expect(gated.gateReason).toBe("work_requires_model");
    expect(gated.llmBlocked).toBe(true);
    expect(gated.heldIssueIds).toEqual([issueId]);
    expect(gated.heldIssues).toHaveLength(1);

    await expect(
      controller.prepareCloudTrialRuntime(fakeDb, {
        companyId,
        agentId,
        runId: "run-blocked-1",
      }),
    ).rejects.toBeInstanceOf(CloudTrialWorkRequiresModelError);

    await expect(
      controller.assertTrialLlmNotBlocked(fakeDb, companyId, agentId),
    ).rejects.toMatchObject({
      status: 402,
      details: expect.objectContaining({
        code: "cloud_trial_work_requires_model",
        gateReason: "work_requires_model",
        heldIssueIds: [issueId],
      }),
    });

    hasAiConnection = true;
    const afterConnectHold = await controller.holdIssueForWorkGate(fakeDb, companyId, {
      id: "00000000-0000-0000-0000-000000000031",
      identifier: "PAP-2",
      title: "Follow-up task",
      assigneeAgentId: agentId,
    });
    expect(afterConnectHold.held).toBe(false);
  });

  it("hydrates held subtasks from DB after a process restart/sleep-wake so work gate and LLM blocking survive", async () => {
    const companyId = "00000000-0000-0000-0000-000000000011";
    const agentId = "00000000-0000-0000-0000-000000000021";
    const heldIssueId = "00000000-0000-0000-0000-000000000032";

    const fakeDb = createFakeTrialDb({
      agentRows: [
        {
          id: agentId,
          companyId,
          name: "Luna",
          role: "ceo",
          title: "Chief of Staff",
          runtimeConfig: { cloudTrialInference: true },
          createdByUserId: "user-1",
          lifecycleState: "active",
          pauseReason: null,
        },
      ],
      heldIssueRows: () => [
        {
          id: heldIssueId,
          identifier: "PAP-9",
          title: "Draft launch blog post",
          assigneeAgentId: agentId,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      ],
    });
    const workerManager = createPluginWorkerManager({
      resolveCredentials: () => ({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-plugin-test-key",
        model: "openrouter/openai/gpt-6-luna",
        expiresAt: null,
      }),
    });

    const freshController = createCloudTrialInferenceController({
      env: { ...managedPluginEnv },
      workerManager,
    });

    const status = await freshController.getCompanyStatus(fakeDb, companyId);
    expect(status.gateReason).toBe("work_requires_model");
    expect(status.llmBlocked).toBe(true);
    expect(status.heldIssueIds).toEqual([heldIssueId]);
    expect(status.heldIssues[0]?.title).toBe("Draft launch blog post");

    const coldController = createCloudTrialInferenceController({
      env: { ...managedPluginEnv },
      workerManager,
    });
    await expect(
      coldController.prepareCloudTrialRuntime(fakeDb, {
        companyId,
        agentId,
        runId: "run-after-wake",
      }),
    ).rejects.toBeInstanceOf(CloudTrialWorkRequiresModelError);
  });

  it("keeps signed starter proxy tokens valid across warm session reuse and restarts, while failing closed on tampering, model change, or revocation", async () => {
    const db = createFakeTrialDb({
      agentRows: [
        { id: "agent-warm", companyId: "comp-warm", runtimeConfig: { cloudTrialInference: true } },
        { id: "agent-other", companyId: "comp-warm", runtimeConfig: { cloudTrialInference: true } },
      ],
    });
    const sharedEnv = {
      ...managedPluginEnv,
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "stable-tenant-secret-across-restarts",
    };
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-warm",
          choices: [{ message: { role: "assistant", content: "Warm turn reply!" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    let currentPluginModel = "openrouter/openai/gpt-6-luna";
    const workerManager = createPluginWorkerManager({
      getStatus: () => ({
        enabled: true,
        exhausted: false,
        model: currentPluginModel,
        limitUsd: 1.0,
        usageUsd: 0.02,
        remainingBudgetUsd: 0.98,
      }),
      resolveCredentials: () => ({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-warm-session-secret",
        model: currentPluginModel,
        expiresAt: null,
      }),
    });

    const controller1 = createCloudTrialInferenceController({
      env: sharedEnv,
      fetchImpl: mockFetch,
      workerManager,
    });
    const app1 = express();
    app1.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller1, db));
    const proxy1 = await listenExpress(app1);
    closers.push(proxy1.close);

    const controller2 = createCloudTrialInferenceController({
      env: sharedEnv,
      fetchImpl: mockFetch,
      workerManager,
    });
    const app2 = express();
    app2.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller2, db));
    const proxy2 = await listenExpress(app2);
    closers.push(proxy2.close);

    // Run 1 prepares runtime and completes cleanup()
    const run1 = await controller1.prepareCloudTrialRuntime(db, {
      companyId: "comp-warm",
      agentId: "agent-warm",
      runId: "run-1",
      model: "openrouter/openai/gpt-6-luna",
    });
    const token1 = run1.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
    expect(token1.startsWith("pctrial_v1.")).toBe(true);
    await run1.cleanup();

    // Warm session turn 2 reuses run 1's token AFTER run 1 cleanup() -> succeeds on attempt #1
    const warmTurnRes = await fetch(`${proxy1.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "2+2?" }] }),
    });
    expect(warmTurnRes.status).toBe(200);

    // Consecutive prepareCloudTrialRuntime for the same agent yields the exact same stable token
    const run2 = await controller1.prepareCloudTrialRuntime(db, {
      companyId: "comp-warm",
      agentId: "agent-warm",
      runId: "run-2",
      model: "openrouter/openai/gpt-6-luna",
    });
    expect(run2.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toBe(token1);
    await run2.cleanup();

    // Token issued before a server restart verifies cleanly on controller2 via plugin resolution
    const afterRestartRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "after wake" }] }),
    });
    expect(afterRestartRes.status).toBe(200);

    // Tampering with signature fails closed (401)
    const tampered = `${token1.slice(0, -1)}${token1.endsWith("A") ? "B" : "A"}`;
    const tamperedRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${tampered}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(tamperedRes.status).toBe(401);

    // Revoking agent-warm blocks agent-warm while sibling agent-other remains valid
    const siblingRun = await controller2.prepareCloudTrialRuntime(db, {
      companyId: "comp-warm",
      agentId: "agent-other",
      runId: "run-sibling",
      model: "openrouter/openai/gpt-6-luna",
    });
    controller2.revokeAgentTokens("comp-warm", ["agent-warm"]);
    const revokedRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(revokedRes.status).toBe(401);
    const siblingRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${siblingRun.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(siblingRes.status).toBe(200);

    // Changing plugin starter model invalidates tokens signed for the old model (403)
    currentPluginModel = "openrouter/openai/gpt-6-new";
    const controller3 = createCloudTrialInferenceController({
      env: sharedEnv,
      fetchImpl: mockFetch,
      workerManager,
    });
    const app3 = express();
    app3.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller3, db));
    const proxy3 = await listenExpress(app3);
    closers.push(proxy3.close);
    const staleModelRes = await fetch(`${proxy3.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
    });
    expect(staleModelRes.status).toBe(403);
  });
});
