import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_TRIAL_DEFAULT_MODEL,
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  defaultMigrationTargetForProvider,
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
  resetResolvedCloudTrialInferenceEnabledForTests,
  setResolvedCloudTrialInferenceEnabled,
} from "../services/cloud-posthog-cohort.js";
import { createPostHogDirectTransport } from "../services/posthog-direct/transport.js";

function generateTestEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const rawSeed = privDer.subarray(privDer.length - 32);
  return {
    publicKey,
    privateKeyBase64Url: rawSeed.toString("base64url"),
  };
}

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

function fakeDbWithFlag(enabled: boolean) {
  const row = {
    id: "00000000-0000-0000-0000-000000000001",
    singletonKey: "default",
    general: {},
    experimental: { enableCloudTrialInference: enabled },
    defaultEnvironmentId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  return {
    select: () => ({
      from: () => ({
        where: async () => [row],
        limit: async () => [row],
      }),
    }),
  } as never;
}

describe("cloud-trial-inference", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    resetResolvedCloudTrialInferenceEnabledForTests();
    vi.restoreAllMocks();
  });

  it("signs Cloud requests with Ed25519 only, enforces strict starter model, renews active run tokens, and detects HTTP 402 exhaustion", async () => {
    const keypair = generateTestEd25519Pair();
    const seenAuthHeaders: string[] = [];
    const seenAttributionHeaders: Array<string | undefined> = [];
    let return402 = false;
    let keyRemainingUsd = 0.75;
    let fakeNow = 1_700_000_000_000;

    // Mock upstream OpenRouter server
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
    mockOpenRouter.get("/api/v1/key", (_req, res) => {
      res.status(200).json({
        data: { limit: 1.0, usage: 1.0 - keyRemainingUsd, limit_remaining: keyRemainingUsd },
      });
    });
    const upstream = await listenExpress(mockOpenRouter);
    closers.push(upstream.close);

    // Mock Cloud Harness server verifying Ed25519 signature (no shared bearer token)
    let exhaustedReportedToCloud = false;
    const mockCloud = express();
    mockCloud.use(express.json());
    const verifySignature = (req: express.Request, pathname: string) => {
      expect(req.headers.authorization).toBeUndefined();
      const stackId = String(req.headers["x-paperclip-cloud-stack-id"] ?? "");
      const ts = String(req.headers["x-paperclip-cloud-stack-timestamp"] ?? "");
      const sig = String(req.headers["x-paperclip-cloud-stack-signature"] ?? "");
      expect(stackId).toBe("stack-test-1");
      const payload = Buffer.from(`POST\n${pathname}\n${stackId}\n${ts}`, "utf8");
      expect(verify(null, payload, keypair.publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    };
    mockCloud.post("/v1/tenant/inference-key", (req, res) => {
      verifySignature(req, "/v1/tenant/inference-key");
      res.status(200).json({
        provider: "openrouter",
        status: "active",
        apiKey: "sk-or-v1-real-secret-key-never-sent-to-sandbox",
        limitUsdCents: 100,
        spentUsdCents: 0,
        remainingUsdCents: 100,
        defaultModel: "openrouter/openai/gpt-6-luna",
      });
    });
    mockCloud.post("/v1/tenant/inference-key/exhausted", (req, res) => {
      verifySignature(req, "/v1/tenant/inference-key/exhausted");
      exhaustedReportedToCloud = true;
      res.status(200).json({
        provider: "openrouter",
        status: "exhausted",
        limitUsdCents: 100,
        spentUsdCents: 100,
        remainingUsdCents: 0,
      });
    });
    const cloud = await listenExpress(mockCloud);
    closers.push(cloud.close);

    const controller = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_CLOUD_STACK_ID: "stack-test-1",
        PAPERCLIP_CLOUD_API_ORIGIN: cloud.baseUrl,
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "shared-token-must-not-be-sent",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: keypair.privateKeyBase64Url,
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_BASE_URL: `${upstream.baseUrl}/api/v1`,
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      },
      now: () => fakeNow,
    });

    // Mount internal proxy
    const proxyApp = express();
    proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
    const proxy = await listenExpress(proxyApp);
    closers.push(proxy.close);

    const db = fakeDbWithFlag(true);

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
    const badModel = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-opus-4", messages: [] }),
    });
    expect(badModel.status).toBe(403);

    const missingModel = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ models: ["anthropic/claude-opus-4"], messages: [] }),
    });
    expect(missingModel.status).toBe(403);

    const fallbackModels = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-6-luna",
        models: ["openai/gpt-6-luna", "anthropic/claude-opus-4"],
        messages: [],
      }),
    });
    expect(fallbackModels.status).toBe(403);

    const fallbackRoute = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-6-luna",
        route: "fallback",
        messages: [],
      }),
    });
    expect(fallbackRoute.status).toBe(403);

    // 3. Allowed model succeeds and active-run token survives multi-hour tool execution gaps until cleanup()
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
    expect(seenAttributionHeaders[0]).toBe("Paperclip");

    // Advance another 3 hours — still valid while the run remains active!
    fakeNow += 3 * 60 * 60_000;
    const renewedRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "Still running" }] }),
    });
    expect(renewedRes.status).toBe(200);

    // 4. Upstream HTTP 402 immediately triggers exhaustion + Cloud notification + 402 response
    return402 = true;
    const exhaustedRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "More" }] }),
    });
    expect(exhaustedRes.status).toBe(402);
    const exhaustedBody = (await exhaustedRes.json()) as { error: { code: string } };
    expect(exhaustedBody.error.code).toBe(CLOUD_TRIAL_EXHAUSTED_ERROR_CODE);
    expect(exhaustedReportedToCloud).toBe(true);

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

  it("normalizes starter model slugs consistently and maps providers including acpx Google/GitHub and deployment overrides", () => {
    expect(resolveCloudTrialModel(undefined)).toBe(CLOUD_TRIAL_DEFAULT_MODEL);
    expect(resolveCloudTrialModel("openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");
    expect(resolveCloudTrialModel("openrouter/openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");

    expect(defaultMigrationTargetForProvider("openai", "subscription")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "codex",
      model: "gpt-6-luna",
    });
    expect(defaultMigrationTargetForProvider("anthropic", "subscription")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "claude",
      model: "claude-sonnet-4-6",
    });
    expect(defaultMigrationTargetForProvider("google", "subscription")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-2.5-pro",
    });
    expect(defaultMigrationTargetForProvider("github", "subscription")).toEqual({
      adapterType: "paperclip_runner",
      runnerProvider: "acpx",
      acpxAgent: "copilot",
      model: "gpt-5.6-luna",
    });
    expect(defaultMigrationTargetForProvider("xai", "subscription")).toEqual({
      adapterType: "grok_local",
      model: "grok-4",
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
  });

  it("keeps PostHog server and browser experiment cohort synced with resolved staging overrides", async () => {
    const captured: Array<{ event: string; properties?: Record<string, unknown> }> = [];
    const transport = createPostHogDirectTransport(
      {
        token: "phc_test",
        host: "https://us.i.posthog.com",
        environment: "staging",
        stackId: "stack-staging-1",
        directEnabled: true,
        browserEnabled: true,
        replayEnabled: false,
        replayWorkContentEnabled: false,
        cloudTrialInferenceEnabled: false,
      },
      {
        factory: async () => ({
          capture: (msg) => captured.push({ event: msg.event, properties: msg.properties }),
          groupIdentify: () => {},
          flush: async () => {},
          shutdown: async () => {},
        }),
      },
    );

    expect(transport.cloudTrialInferenceEnabled).toBe(false);
    setResolvedCloudTrialInferenceEnabled(true);
    expect(transport.cloudTrialInferenceEnabled).toBe(true);
    await transport.captureCloudEvent({ event: "cloud_trial.started", properties: { source: "test" } });
    expect(captured[0]?.properties?.cloud_trial_inference_enabled).toBe(true);
    expect(captured[0]?.properties?.["$feature/cloud-trial-inference"]).toBe("treatment");
  });

  it("resolves multi-variant onboarding config from Cloud control plane with Ed25519 signing and safe fallbacks", async () => {
    const keypair = generateTestEd25519Pair();
    let configCalls = 0;
    const mockCloud = express();
    mockCloud.get("/v1/tenant/onboarding-config", (req, res) => {
      configCalls += 1;
      const stackId = String(req.headers["x-paperclip-cloud-stack-id"] ?? "");
      const ts = String(req.headers["x-paperclip-cloud-stack-timestamp"] ?? "");
      const sig = String(req.headers["x-paperclip-cloud-stack-signature"] ?? "");
      const payload = Buffer.from(`GET\n/v1/tenant/onboarding-config\n${stackId}\n${ts}`, "utf8");
      expect(verify(null, payload, keypair.publicKey, Buffer.from(sig, "base64url"))).toBe(true);
      res.status(200).json({
        experimentKey: "onboarding-flow",
        onboardingVariant: "free_inference_1",
        trialInferenceEnabled: true,
      });
    });
    const cloud = await listenExpress(mockCloud);
    closers.push(cloud.close);

    const controller = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_CLOUD_STACK_ID: "stack-variant-1",
        PAPERCLIP_CLOUD_API_ORIGIN: cloud.baseUrl,
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-unused-for-ed25519",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: keypair.privateKeyBase64Url,
      },
    });
    const db = fakeDbWithFlag(false);
    const resolved = await controller.resolveOnboardingConfig(db);
    expect(resolved).toEqual({
      onboardingVariant: "free_inference_1",
      trialInferenceEnabled: true,
    });
    expect(configCalls).toBe(1);

    // Self-hosted / unflagged defaults strictly to baseline with trial disabled.
    const selfHostedController = createCloudTrialInferenceController({ env: {} });
    expect(await selfHostedController.resolveOnboardingConfig(db)).toEqual({
      onboardingVariant: "baseline",
      trialInferenceEnabled: false,
    });

    // Env fallback works for local dev / staging testing without Cloud control plane.
    const envFallbackController = createCloudTrialInferenceController({
      env: { PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1" },
    });
    expect(await envFallbackController.resolveOnboardingConfig(db)).toEqual({
      onboardingVariant: "free_inference_1",
      trialInferenceEnabled: true,
    });
  });

  it("serves cached onboarding config stale-while-revalidate after TTL without blocking warm session reads", async () => {
    const keypair = generateTestEd25519Pair();
    let currentTimeMs = 1_000_000;
    let calls = 0;
    let releaseSecondFetch!: () => void;
    const secondFetchBlocked = new Promise<void>((resolve) => {
      releaseSecondFetch = resolve;
    });

    const controller = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_CLOUD_STACK_ID: "stack-swr-1",
        PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-unused-for-ed25519",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: keypair.privateKeyBase64Url,
      },
      now: () => currentTimeMs,
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ onboardingVariant: "free_inference_1", trialInferenceEnabled: true }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        await secondFetchBlocked;
        return new Response(
          JSON.stringify({ onboardingVariant: "baseline", trialInferenceEnabled: false }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const db = fakeDbWithFlag(false);
    // Cold call awaits the control-plane fetch.
    expect(await controller.resolveOnboardingConfig(db)).toEqual({
      onboardingVariant: "free_inference_1",
      trialInferenceEnabled: true,
    });
    expect(calls).toBe(1);

    // Advance past the 60s TTL: non-forced call must return cached value immediately
    // while triggering a background refresh.
    currentTimeMs += 120_000;
    const staleResult = await controller.resolveOnboardingConfig(db);
    expect(staleResult).toEqual({
      onboardingVariant: "free_inference_1",
      trialInferenceEnabled: true,
    });
    expect(calls).toBe(2);

    // Once the background refresh settles, subsequent calls see the updated value.
    releaseSecondFetch();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await controller.resolveOnboardingConfig(db)).toEqual({
      onboardingVariant: "baseline",
      trialInferenceEnabled: false,
    });
    expect(calls).toBe(2);
  });

  it("holds subtasks on trial-only inference, flips work_requires_model gate, broadcasts live event, and refuses LLM runs until connected", async () => {
    const companyId = "00000000-0000-0000-0000-000000000010";
    const agentId = "00000000-0000-0000-0000-000000000020";
    const issueId = "00000000-0000-0000-0000-000000000030";

    // Mock DB with one trial-bound agent and zero active AI connections.
    let hasAiConnection = false;
    const settingsRow = {
      id: "00000000-0000-0000-0000-000000000001",
      singletonKey: "default",
      general: {},
      experimental: { enableCloudTrialInference: true },
      defaultEnvironmentId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const trialAgentRow = {
      id: agentId,
      companyId,
      name: "Luna",
      role: "ceo",
      title: "Chief of Staff",
      runtimeConfig: { cloudTrialInference: true },
      createdByUserId: "user-1",
      lifecycleState: "active",
      pauseReason: null,
    };

    const heldActivityIds: string[] = [];
    const fakeDb = {
      insert: () => ({
        values: async (val: { entityId?: string }) => {
          if (val.entityId) heldActivityIds.push(val.entityId);
        },
      }),
      select: (selection?: Record<string, unknown>) => ({
        from: () => {
          const buildWhere = () => {
            const rows =
              selection && "runtimeConfig" in selection
                ? [trialAgentRow]
                : selection && "identifier" in selection && "assigneeAgentId" in selection
                  ? heldActivityIds.map((id) => ({
                      id,
                      identifier: "PAP-1",
                      title: "Build landing page",
                      assigneeAgentId: agentId,
                      createdAt: new Date("2026-01-01T00:00:00.000Z"),
                    }))
                  : selection && "errorCode" in selection
                    ? []
                    : selection && "id" in selection && Object.keys(selection).length === 1
                      ? (hasAiConnection ? [{ id: "conn-1" }] : [])
                      : [settingsRow];
            const result = Promise.resolve(rows) as Promise<unknown[]> & {
              limit: () => Promise<unknown[]>;
              orderBy: () => Promise<unknown[]> & { limit: () => Promise<unknown[]> };
            };
            result.limit = async () => rows;
            result.orderBy = () => {
              const ordered = Promise.resolve(rows) as Promise<unknown[]> & {
                limit: () => Promise<unknown[]>;
              };
              ordered.limit = async () => rows;
              return ordered;
            };
            return result;
          };
          return {
            innerJoin: () => ({ where: buildWhere }),
            where: buildWhere,
            limit: async () => [settingsRow],
          };
        },
      }),
    } as never;

    const controller = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-local-test-key",
      },
    });

    const liveEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      liveEvents.push({ type: event.type, payload: event.payload });
    });
    closers.push(async () => {
      unsubscribe();
    });

    // Initially active and unblocked.
    const before = await controller.getCompanyStatus(fakeDb, companyId);
    expect(before.onboardingVariant).toBe("free_inference_1");
    expect(before.gateReason).toBeNull();
    expect(before.llmBlocked).toBe(false);
    expect(before.heldIssueIds).toEqual([]);

    // Trigger B: creating a subtask/work item holds execution and flips gate.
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
    // Live event payload must remain content-free (no private issue titles/ids).
    expect(liveEvents[0]?.payload).not.toHaveProperty("heldIssues");
    expect(liveEvents[0]?.payload).not.toHaveProperty("issueId");

    const gated = await controller.getCompanyStatus(fakeDb, companyId);
    expect(gated.gateReason).toBe("work_requires_model");
    expect(gated.llmBlocked).toBe(true);
    expect(gated.heldIssueIds).toEqual([issueId]);
    expect(gated.heldIssues).toHaveLength(1);

    // Dismissible modal, LLM-blocked until connected:
    // Both prepareCloudTrialRuntime and assertTrialLlmNotBlocked MUST refuse with HTTP 402.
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

    // Once a real AI connection exists, new issues are NOT held by the trial work gate.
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

    const settingsRow = {
      id: "00000000-0000-0000-0000-000000000001",
      singletonKey: "default",
      general: {},
      experimental: { enableCloudTrialInference: true },
      defaultEnvironmentId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const trialAgentRow = {
      id: agentId,
      companyId,
      name: "Luna",
      role: "ceo",
      title: "Chief of Staff",
      runtimeConfig: { cloudTrialInference: true },
      createdByUserId: "user-1",
      lifecycleState: "active",
      pauseReason: null,
    };
    const dbHeldIssueRow = {
      id: heldIssueId,
      identifier: "PAP-9",
      title: "Draft launch blog post",
      assigneeAgentId: agentId,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };

    const fakeDb = {
      select: (selection?: Record<string, unknown>) => ({
        from: () => {
          const buildWhere = () => {
            const rows =
              selection && "runtimeConfig" in selection
                ? [trialAgentRow]
                : selection && "identifier" in selection && "assigneeAgentId" in selection
                  ? [dbHeldIssueRow]
                  : selection && "errorCode" in selection
                    ? []
                    : selection && "id" in selection && Object.keys(selection).length === 1
                      ? []
                      : [settingsRow];
            const result = Promise.resolve(rows) as Promise<unknown[]> & {
              limit: () => Promise<unknown[]>;
              orderBy: () => Promise<unknown[]> & { limit: () => Promise<unknown[]> };
            };
            result.limit = async () => rows;
            result.orderBy = () => {
              const ordered = Promise.resolve(rows) as Promise<unknown[]> & {
                limit: () => Promise<unknown[]>;
              };
              ordered.limit = async () => rows;
              return ordered;
            };
            return result;
          };
          return {
            innerJoin: () => ({ where: buildWhere }),
            where: buildWhere,
            limit: async () => [settingsRow],
          };
        },
      }),
    } as never;

    // Fresh controller simulating a cold process wake after Cloud stack sleep (empty in-memory map).
    const freshController = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-local-test-key",
      },
    });

    const status = await freshController.getCompanyStatus(fakeDb, companyId);
    expect(status.gateReason).toBe("work_requires_model");
    expect(status.llmBlocked).toBe(true);
    expect(status.heldIssueIds).toEqual([heldIssueId]);
    expect(status.heldIssues[0]?.title).toBe("Draft launch blog post");

    // A brand-new controller (even before getCompanyStatus is called) also blocks prepareCloudTrialRuntime.
    const coldController = createCloudTrialInferenceController({
      env: {
        PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-local-test-key",
      },
    });
    await expect(
      coldController.prepareCloudTrialRuntime(fakeDb, {
        companyId,
        agentId,
        runId: "run-after-wake",
      }),
    ).rejects.toBeInstanceOf(CloudTrialWorkRequiresModelError);
  });

  it("keeps signed starter proxy tokens valid across warm session reuse and restarts, while failing closed on tampering or revocation", async () => {
    const db = fakeDbWithFlag(true);
    const sharedEnv = {
      PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "stable-tenant-secret-across-restarts",
      PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-warm-session-secret",
    };
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/key")) {
        return new Response(JSON.stringify({ data: { usage: 0.02, limit: 1.0 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-warm",
          choices: [{ message: { role: "assistant", content: "Warm turn reply!" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const controller1 = createCloudTrialInferenceController({ env: sharedEnv, fetchImpl: mockFetch });
    const app1 = express();
    app1.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller1));
    const proxy1 = await listenExpress(app1);
    const controller2 = createCloudTrialInferenceController({ env: sharedEnv, fetchImpl: mockFetch });
    const app2 = express();
    app2.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller2));
    const proxy2 = await listenExpress(app2);
    try {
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

      // Fresh controller (simulating server restart / sleep-wake) still accepts the signed warm token
      const afterRestartRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "still warm?" }] }),
      });
      expect(afterRestartRes.status).toBe(200);

      // Tampered token fails closed with 401
      const tamperedRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token1}x`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(tamperedRes.status).toBe(401);

      // Partial migration revokes ONLY the migrated agent, leaving sibling trial agents working
      const siblingRun = await controller2.prepareCloudTrialRuntime(db, {
        companyId: "comp-warm",
        agentId: "agent-sibling",
        runId: "run-sibling",
        model: "openrouter/openai/gpt-6-luna",
      });
      const siblingToken = siblingRun.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
      controller2.revokeAgentTokens("comp-warm", ["agent-warm"]);
      const revokedRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(revokedRes.status).toBe(401);
      const siblingRes = await fetch(`${proxy2.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${siblingToken}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "sibling ok?" }] }),
      });
      expect(siblingRes.status).toBe(200);
      await siblingRun.cleanup();

      // Changing PAPERCLIP_CLOUD_TRIAL_MODEL invalidates tokens signed for the old model (403)
      const rotatedController = createCloudTrialInferenceController({
        env: { ...sharedEnv, PAPERCLIP_CLOUD_TRIAL_MODEL: "openrouter/openai/gpt-6-new" },
        fetchImpl: mockFetch,
      });
      const rotatedApp = express();
      rotatedApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(rotatedController));
      const rotatedProxy = await listenExpress(rotatedApp);
      try {
        const staleModelRes = await fetch(
          `${rotatedProxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${siblingToken}`, "content-type": "application/json" },
            body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
          },
        );
        expect(staleModelRes.status).toBe(403);
      } finally {
        await rotatedProxy.close();
      }
    } finally {
      await proxy1.close();
      await proxy2.close();
    }
  });
});
