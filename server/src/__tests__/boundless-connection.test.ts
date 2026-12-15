import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aiConnectionCatalogSlug,
  aiProviderRoutingSchema,
  aiProviderSetupPreset,
  aiRoutingBaseUrl,
  aiRoutingModel,
  createAiConnectionSchema,
  isAiConnectionCompatible,
  supportsAiConnectionUsage,
} from "@paperclipai/shared";
import { managedProviderRouting } from "../services/ai-provider-routing.js";
import { fastResponseModel } from "../services/fast-response-provider.js";
import { probeAiConnectionUsage } from "../services/ai-connection-usage.js";
import { validateBoundlessApiKey } from "../services/ai-api-key-test.js";
import { boundlessCatalogModels, listBoundlessModels, resetBoundlessModelCacheForTests } from "../services/boundless-models.js";
import {
  BOUNDLESS_OAUTH_CLIENT_ID,
  openBoundlessSession,
  pollBoundlessSignIn,
  sealBoundlessSession,
  startBoundlessSignIn,
} from "../services/boundless-sign-in.js";

const routing = aiProviderRoutingSchema.parse({ kind: "boundless", protocol: "chat" });
const metadata = { provider: "openai", method: "api_key", routing } as const;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("Boundless routing", () => {
  it("uses one fixed gateway for Claude, Codex, OpenCode and Hermes", () => {
    expect(aiRoutingBaseUrl(routing, "claude_local")).toBe("https://api.inference.boundless.network");
    for (const harness of ["codex_local", "opencode_local", "hermes_local"]) {
      expect(aiRoutingBaseUrl(routing, harness)).toBe("https://api.inference.boundless.network/v1");
    }
    for (const harness of ["claude_local", "codex_local", "opencode_local", "hermes_local"]) {
      expect(isAiConnectionCompatible(metadata, harness, "deepseek/deepseek-v4.1-flash-1017")).toBe(true);
    }
    expect(isAiConnectionCompatible(metadata, "paperclip_runner", "z-ai/glm-5.3-flash", "acpx", "claude")).toBe(true);
    for (const harness of ["pi_local", "gemini_local", "grok_local", "antigravity_runtime"]) {
      expect(isAiConnectionCompatible(metadata, harness, "z-ai/glm-5.3-flash")).toBe(false);
    }
  });

  it("never accepts a caller URL or another authentication", () => {
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", baseUrl: "https://evil.example/v1" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "messages", auth: "api_key" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", auth: "none" }).success).toBe(false);
    // A single canonical routing keeps sign-in and pasted-key reconnects identical.
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "responses" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", models: [{ id: "z-ai/glm-5.3-flash" }] }).success).toBe(false);
    const input = { provider: "openai", method: "api_key", name: "My Boundless", ownership: "personal", routing, apiKey: "key" };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(createAiConnectionSchema.safeParse({ ...input, provider: "anthropic" }).success).toBe(false);
  });

  it("has its own catalog identity and setup preset", () => {
    expect(aiConnectionCatalogSlug("openai", routing)).toBe("boundless");
    expect(aiProviderSetupPreset("boundless")).toEqual({ provider: "boundless" });
  });

  it("projects the fixed gateway into each harness and sets every Claude model slot", () => {
    const claude = managedProviderRouting(routing, "claude_local", "bl-key", "deepseek/deepseek-v4.1-flash-1017");
    expect(claude.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.inference.boundless.network",
      ANTHROPIC_AUTH_TOKEN: "bl-key",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek/deepseek-v4.1-flash-1017",
      CLAUDE_CODE_SUBAGENT_MODEL: "deepseek/deepseek-v4.1-flash-1017",
    });
    expect(claude.env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
    const codex = managedProviderRouting(routing, "codex_local", "bl-key", "z-ai/glm-5.3-flash");
    expect(codex.codexConfig).toContain('base_url = "https://api.inference.boundless.network/v1"');
    expect(codex.codexConfig).toContain('wire_api = "responses"');
    expect(codex.env.PAPERCLIP_AI_PROVIDER_KEY).toBe("bl-key");
    const opencode = managedProviderRouting(routing, "opencode_local", "bl-key", "z-ai/glm-5.3-flash");
    expect(opencode.config.model).toBe("paperclip/z-ai/glm-5.3-flash");
    expect(JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT!).provider.paperclip.options.baseURL).toBe("https://api.inference.boundless.network/v1");
    expect(aiRoutingModel(routing, "claude_local", "z-ai/glm-5.3-flash")).toBe("z-ai/glm-5.3-flash");
    const hermes = managedProviderRouting(routing, "hermes_local", "bl-key", "z-ai/glm-5.3-flash");
    expect(hermes.hermesConfig).toContain('base_url: "https://api.inference.boundless.network/v1"');
  });
});

describe("Boundless fast responses", () => {
  it("sends fast-response requests and the key to the Boundless gateway, never an SDK default", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(json({
      id: "r", object: "chat.completion", created: 0, model: "z-ai/glm-5.3-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
    const model = fastResponseModel({ metadata, credential: "bl-key", model: "z-ai/glm-5.3-flash" }, request);
    await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as Parameters<typeof model.doGenerate>[0]);
    const [url, init] = request.mock.calls[0]!;
    expect(String(url)).toBe("https://api.inference.boundless.network/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer bl-key");
    expect(init?.redirect).toBe("error");
  });

  it("fails closed for a routed account without an endpoint", () => {
    const routeless: Parameters<typeof fastResponseModel>[0]["metadata"] = { provider: "openai", method: "api_key", routing: { kind: "gateway", protocol: "chat", auth: "bearer", models: [] } };
    expect(() => fastResponseModel({ metadata: routeless, credential: "k", model: "m" }, vi.fn<typeof fetch>())).toThrow(/no endpoint/);
  });
});

describe("Boundless usage and key checks", () => {
  it("reports usage only for Boundless API keys among routed OpenAI-compatible connections", () => {
    expect(supportsAiConnectionUsage("openai", "api_key", "boundless")).toBe(true);
    expect(supportsAiConnectionUsage("openai", "api_key", "gateway")).toBe(false);
    expect(supportsAiConnectionUsage("openai", "api_key")).toBe(false);
  });

  it("maps /v1/credits with a seat plan, Team credits and a key budget", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(json({
      object: "credits", currency: "usd", balance: 31.5, total_credits: 100, total_spent: 75.25,
      key: { limit: 20, spent: 4.5 },
      plan: { name: "Pro", tier: 49, price: 49, status: "active", allowance: 120, used: 30, left: 90, percent: 25,
        overage: true, period_end: "2027-01-01T00:00:00Z", team_credits: 24.75 },
    }));
    const result = await probeAiConnectionUsage(metadata, "bl-secret", { request });
    expect(request).toHaveBeenCalledWith("https://api.inference.boundless.network/v1/credits", expect.objectContaining({
      redirect: "error", headers: { Authorization: "Bearer bl-secret" },
    }));
    expect(result).toMatchObject({ status: "ok", source: "boundless_credits", planType: "Pro" });
    expect(result.limits.find(l => l.id === "plan")).toMatchObject({ usedPercent: 25, used: 30, limit: 120, remaining: 90, unit: "USD", resetsAt: "2027-01-01T00:00:00.000Z" });
    expect(result.limits.find(l => l.id === "team_credits")).toMatchObject({ used: 75.25, limit: 100, remaining: 24.75, limitReached: false });
    expect(result.limits.find(l => l.id === "key_budget")).toMatchObject({ used: 4.5, limit: 20, remaining: 15.5, scope: "api_key" });
    expect(result.overage).toMatchObject({ enabled: true, balance: 31.5, unlimited: false, available: null, unit: "USD" });
    expect(JSON.stringify(result)).not.toContain("bl-secret");
  });

  it("keeps an unlimited Team unknown rather than zero, and marks an empty balance", async () => {
    const unlimited = await probeAiConnectionUsage(metadata, "key", { request: vi.fn<typeof fetch>().mockResolvedValue(json({
      object: "credits", currency: "usd", balance: null, total_credits: null, total_spent: 3, key: { limit: null, spent: 3 },
    })) });
    expect(unlimited.status).toBe("ok");
    expect(unlimited.limits.map(l => l.id)).toEqual(["key_budget"]);
    expect(unlimited.overage).toMatchObject({ unlimited: true, balance: null, available: null });
    const empty = await probeAiConnectionUsage(metadata, "key", { request: vi.fn<typeof fetch>().mockResolvedValue(json({
      object: "credits", currency: "usd", balance: 0, total_credits: 10, total_spent: 10, key: { limit: null, spent: 10 },
    })) });
    expect(empty.overage).toMatchObject({ available: false, balance: 0 });
    expect(empty.limits.find(l => l.id === "team_credits")).toMatchObject({ remaining: 0, limitReached: true });
    const rejected = await probeAiConnectionUsage(metadata, "key", { request: vi.fn<typeof fetch>().mockResolvedValue(json({}, 401)) });
    expect(rejected).toMatchObject({ status: "unavailable", errorCode: "authentication_required" });
  });

  it("validates a pasted key against the fixed model list without redirects", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(json({ data: [] }));
    await validateBoundlessApiKey("bl-key", request);
    expect(request).toHaveBeenCalledWith("https://api.inference.boundless.network/v1/models", expect.objectContaining({
      redirect: "error", headers: { Authorization: "Bearer bl-key" },
    }));
    await expect(validateBoundlessApiKey("bad", vi.fn<typeof fetch>().mockResolvedValue(json({}, 401)))).rejects.toMatchObject({ status: 422 });
  });
});

describe("Boundless model catalog", () => {
  afterEach(() => resetBoundlessModelCacheForTests());
  const catalog = { currency: "USD", unit: "per_million_tokens", data: [
    { id: "z-ai/glm-5.3-flash", name: "GLM-5.3 Flash", serving: true, supports: ["text", "tool-use"], contextTokens: 1048576, inputPerMillionTokens: 0.065, outputPerMillionTokens: 0.217 },
    { id: "org/no-tools", name: "No tools", serving: true, supports: ["text"], contextTokens: 8192 },
    { id: "org/offline", name: "Offline", serving: false, supports: ["tool-use"], contextTokens: 8192 },
    { id: "org/abliterated", name: "Gated", serving: true, supports: ["tool-use"], access: "apply", contextTokens: 8192 },
    { id: "org/retiring", name: "Retiring", serving: true, supports: ["tool-use"], retiresAt: "2027-01-01T00:00:00Z", contextTokens: 8192 },
  ] };

  it("offers serving, tool-capable, generally available models with context and price", () => {
    expect(boundlessCatalogModels(catalog)).toEqual([
      { id: "z-ai/glm-5.3-flash", label: "GLM-5.3 Flash · 1024K context · $0.065/$0.217 per M tokens" },
    ]);
    expect(() => boundlessCatalogModels({})).toThrow();
  });

  it("reads the keyless public catalog and reports an outage as retryable", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(json(catalog));
    await expect(listBoundlessModels(true, request)).resolves.toHaveLength(1);
    expect(request).toHaveBeenCalledWith("https://inference.boundless.network/api/catalog", expect.objectContaining({ redirect: "error" }));
    expect(request.mock.calls[0]![1]).not.toHaveProperty("headers");
    await expect(listBoundlessModels(true, vi.fn<typeof fetch>().mockResolvedValue(json({}, 503)))).rejects.toMatchObject({ status: 503 });
  });
});

describe("Sign in with Boundless", () => {
  const secret = "test-signing-secret-with-enough-length-0123456789";
  const scope = { companyId: "company-1", userId: "user-1" };
  const metadataDoc = {
    issuer: "https://clerk.inference.boundless.network",
    device_authorization_endpoint: "https://clerk.inference.boundless.network/oauth/device_authorization",
    token_endpoint: "https://clerk.inference.boundless.network/oauth/token",
  };

  function provider(steps: Array<(url: string, init: RequestInit) => Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      const step = steps.shift();
      if (!step) throw new Error(`unexpected request ${url}`);
      return step(url, init ?? {});
    });
    return { request, calls };
  }

  async function started(extra: Array<(url: string, init: RequestInit) => Response> = []) {
    const { request, calls } = provider([
      () => json(metadataDoc),
      () => json({ device_code: "device-secret", user_code: "ABCD-EFGH", verification_uri: "https://accounts.boundless.example/device",
        verification_uri_complete: "https://accounts.boundless.example/device?user_code=ABCD-EFGH", expires_in: 600, interval: 5 }),
      ...extra,
    ]);
    const start = await startBoundlessSignIn(scope, secret, request);
    return { start, request, calls };
  }

  it("starts the device flow with the public client and hides the device code", async () => {
    const { start, calls } = await started();
    expect(calls[0]!.url).toBe("https://clerk.inference.boundless.network/.well-known/oauth-authorization-server");
    expect(calls[1]!.url).toBe(metadataDoc.device_authorization_endpoint);
    expect(String(calls[1]!.init.body)).toBe(`client_id=${BOUNDLESS_OAUTH_CLIENT_ID}&scope=profile`);
    expect(calls[1]!.init.headers).toMatchObject({ "User-Agent": expect.stringContaining("paperclip") });
    expect(start).toMatchObject({ userCode: "ABCD-EFGH", interval: 5, verificationUri: "https://accounts.boundless.example/device" });
    expect(start.authorizeUrl).toBe(`https://inference.boundless.network/authorize?redirect_url=${encodeURIComponent("https://accounts.boundless.example/device?user_code=ABCD-EFGH")}&user_code=ABCD-EFGH`);
    expect(JSON.stringify(start)).not.toContain("device-secret");
    expect(openBoundlessSession(secret, scope, start.sessionToken)).toMatchObject({ deviceCode: "device-secret" });
    expect(openBoundlessSession(secret, { ...scope, userId: "user-2" }, start.sessionToken)).toBeNull();
    expect(openBoundlessSession(secret, { ...scope, companyId: "company-2" }, start.sessionToken)).toBeNull();
  });

  it("rejects OAuth endpoints outside the Boundless issuer", async () => {
    const { request } = provider([() => json({ ...metadataDoc, token_endpoint: "https://evil.example/token" })]);
    await expect(startBoundlessSignIn(scope, secret, request)).rejects.toThrow(/unavailable/);
  });

  it("waits while pending, slows down when asked, then exchanges the token for a key once", async () => {
    const { start } = await started();
    const pendingStep = provider([() => json({ error: "authorization_pending" }, 400)]);
    const first = await pollBoundlessSignIn(scope, secret, start.sessionToken, pendingStep.request);
    expect(first).toMatchObject({ status: "pending", interval: 5 });
    const slow = provider([() => json({ error: "slow_down" }, 400)]);
    const second = await pollBoundlessSignIn(scope, secret, first.status === "pending" ? first.sessionToken : "", slow.request);
    expect(second).toMatchObject({ status: "pending", interval: 10 });
    const approved = provider([
      () => json({ access_token: "oauth-access", token_type: "Bearer" }),
      () => json({ id: "key_1", name: "Paperclip key", key: "bl-new-key", baseUrl: "https://api.inference.boundless.network/v1" }),
    ]);
    const result = await pollBoundlessSignIn(scope, secret, second.status === "pending" ? second.sessionToken : "", approved.request);
    // The save uses the original sign-in start, kept across every re-sealed
    // poll, so an older sign-in cannot replace a newer connection.
    const startedAt = openBoundlessSession(secret, scope, start.sessionToken)!.startedAt;
    expect(result).toEqual({ status: "authorized", apiKey: "bl-new-key", keyName: "Paperclip key", startedAt: new Date(startedAt) });
    expect(String(approved.calls[0]!.init.body)).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");
    expect(approved.calls[1]).toMatchObject({ url: "https://inference.boundless.network/api/setup/key", init: { method: "POST", headers: expect.objectContaining({ Authorization: "Bearer oauth-access" }) } });
  });

  it("retries a settling account exchange with the same token and never re-runs the grant", async () => {
    const { start } = await started();
    const settling = provider([
      () => json({ access_token: "oauth-access" }),
      () => json({ error: { code: "account_settling" } }, 409),
    ]);
    const waiting = await pollBoundlessSignIn(scope, secret, start.sessionToken, settling.request);
    expect(waiting.status).toBe("pending");
    const token = waiting.status === "pending" ? waiting.sessionToken : "";
    expect(openBoundlessSession(secret, scope, token)).toMatchObject({ accessToken: "oauth-access", deviceCode: "spent" });
    const done = provider([() => json({ id: "k", name: "n", key: "bl-key" }, 201)]);
    await expect(pollBoundlessSignIn(scope, secret, token, done.request)).resolves.toMatchObject({ status: "authorized", apiKey: "bl-key" });
    expect(done.calls.map(c => c.url)).toEqual(["https://inference.boundless.network/api/setup/key"]);
  });

  it.each([
    [{ error: "access_denied" }, 400, "denied"],
    [{ error: "expired_token" }, 400, "expired"],
  ])("ends the sign-in on %j", async (body, status, code) => {
    const { start } = await started();
    const { request } = provider([() => json(body, status)]);
    await expect(pollBoundlessSignIn(scope, secret, start.sessionToken, request)).resolves.toMatchObject({ status: "failed", code });
  });

  it("links to the Boundless key page when a key for this sign-in already exists", async () => {
    const { start } = await started();
    const { request } = provider([
      () => json({ access_token: "oauth-access" }),
      () => json({ error: { code: "setup_recovery_required" } }, 409),
    ]);
    await expect(pollBoundlessSignIn(scope, secret, start.sessionToken, request)).resolves.toMatchObject({
      status: "failed", code: "recovery_required", recoveryUrl: "https://inference.boundless.network/settings/api-keys",
    });
  });

  it("refuses a session token from another user or one that has expired", async () => {
    const { start } = await started();
    const request = vi.fn<typeof fetch>();
    await expect(pollBoundlessSignIn({ ...scope, userId: "intruder" }, secret, start.sessionToken, request)).resolves.toMatchObject({ status: "failed", code: "invalid_session" });
    const expired = sealBoundlessSession(secret, scope, { v: 1, tokenEndpoint: metadataDoc.token_endpoint, deviceCode: "d", expiresAt: Date.now() - 1, startedAt: Date.now(), interval: 5 });
    await expect(pollBoundlessSignIn(scope, secret, expired, request)).resolves.toMatchObject({ status: "failed", code: "expired" });
    expect(request).not.toHaveBeenCalled();
  });
});
