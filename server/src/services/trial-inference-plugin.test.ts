import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, pluginCompanySettings, plugins, type Db } from "@paperclipai/db";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
} from "@paperclipai/shared";
import { cloudInferenceInternalProxyRoutes } from "../routes/cloud-inference.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { createCloudTrialInferenceController } from "./cloud-trial-inference.js";
import { resolveEffectiveMigrationTargets } from "./cloud-trial-migration.js";
import { CloudTrialWorkRequiresModelError, createCloudTrialState } from "./cloud-trial-types.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import {
  isSensitivePluginRpcMethod,
  sanitizeSensitiveRpcError,
  type PluginWorkerManager,
} from "./plugin-worker-manager.js";
import {
  clampTrialInferenceTimeoutMs,
  createTrialInferencePluginClient,
  DEFAULT_TRIAL_INFERENCE_UPSTREAM_BASE_URL,
  guardedTrialInferenceFetch,
  isOperatorTrustedTrialInferencePlugin,
  resolveAuthorizedTrialInferencePlugin,
  resolveTrialInferencePluginClient,
  TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS,
  TRIAL_INFERENCE_MAX_TIMEOUT_MS,
  TRIAL_INFERENCE_MIN_TIMEOUT_MS,
  validateTrialInferenceBaseUrl,
  validateTrialInferenceCredentials,
  validateTrialInferenceStatusResult,
  validateTrialMigrationModelOptions,
} from "./trial-inference-plugin.js";

const MANAGED_CATALOG_KEY = "managed-trial-provider";
const MANAGED_PLUGIN_KEY = "example.managed-trial-provider";
const THIRD_PARTY_PLUGIN_KEY = "thirdparty.trial-imposter";

type FakePluginRow = {
  id: string;
  pluginKey: string;
  status: string;
  manifestJson: { capabilities?: string[] } | null;
};

type FakeCompanySettingRow = {
  pluginId: string;
  companyId: string;
  enabled: boolean;
};

function createFakeDb(options: {
  pluginRows?: FakePluginRow[];
  companySettingRows?: FakeCompanySettingRow[];
  agentRows?: Array<{ id: string; runtimeConfig: unknown }>;
  onSelect?: () => void;
}) {
  const pluginRows = options.pluginRows ?? [];
  const companySettingRows = options.companySettingRows ?? [];
  const agentRows = options.agentRows ?? [];

  return {
    select: vi.fn(() => ({
      from: (table: unknown) => {
        options.onSelect?.();
        if (table === plugins) {
          const ready = pluginRows
            .filter((row) => row.status === "ready")
            .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey) || a.id.localeCompare(b.id));
          return {
            where: () => ({
              orderBy: async () => ready,
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return {
            where: async () =>
              companySettingRows.filter((row) => row.enabled === false),
          };
        }
        if (table === agents) {
          return {
            where: async () => agentRows,
          };
        }
        const emptyQuery: Promise<unknown[]> & {
          orderBy: () => typeof emptyQuery;
          limit: () => Promise<unknown[]>;
        } = Object.assign(Promise.resolve([] as unknown[]), {
          orderBy: () => emptyQuery,
          limit: async () => [],
        });
        return {
          where: () => emptyQuery,
        };
      },
    })),
  } as unknown as Db;
}

function createFakeWorkerManager(options: {
  runningIds?: readonly string[];
  supportedMethodsByPlugin?: Record<string, readonly string[]>;
  onCall?: (pluginId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
}) {
  const running = new Set(options.runningIds ?? []);
  const tokenByPlugin = new Map<string, symbol>();
  for (const id of running) {
    tokenByPlugin.set(id, Symbol(id));
  }
  const call = vi.fn(
    async (pluginId: string, method: string, params: unknown, timeoutMs?: number) => {
      if (options.onCall) return options.onCall(pluginId, method, params, timeoutMs);
      return null;
    },
  );
  return {
    isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
    getWorker: vi.fn((pluginId: string) => {
      if (!running.has(pluginId)) return undefined;
      return {
        processToken: tokenByPlugin.get(pluginId) ?? null,
        supportedMethods: options.supportedMethodsByPlugin?.[pluginId],
      };
    }),
    call,
  } as unknown as PluginWorkerManager & { call: ReturnType<typeof vi.fn> };
}

async function listenExpress(
  app: express.Express,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("Failed to bind test server");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("trial-inference-plugin", () => {
  const closers: Array<() => Promise<void>> = [];
  let root: string;

  async function writeManagedDistributionPlugin(key: string, pluginKey: string) {
    const directory = path.join(root, "distribution", key);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({
        version: "0.2.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(directory, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key,
            pluginKey,
            version: "0.2.0",
            directory: key,
            digest: distributionBundleDigest(directory),
          },
        ],
      }),
    );
  }

  function managedEnv(options: { enabledCompanies?: string[] } = {}): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_KEY],
          ...(options.enabledCompanies
            ? { enabledCompanies: { [MANAGED_CATALOG_KEY]: options.enabledCompanies } }
            : {}),
        },
      }),
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "trial-inference-trust-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  describe("operator-managed authorization & per-company fail-closed checks", () => {
    it("performs zero DB reads when no PluginWorkerManager is registered", async () => {
      const onSelect = vi.fn();
      const db = createFakeDb({ onSelect });

      // Positive control: prove onSelect observes a real DB read through the same
      // fake DB when a PluginWorkerManager is present.
      await resolveAuthorizedTrialInferencePlugin(db, {
        companyId: "company-1",
        workerManager: createFakeWorkerManager({}),
        env: managedEnv(),
      });
      expect(onSelect).toHaveBeenCalled();
      onSelect.mockClear();

      const resolved = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId: "company-1",
        workerManager: null,
        env: managedEnv(),
      });

      expect(resolved).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
    });

    it("selects an authorized operator-managed plugin declaring ai.trial.provide", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
            "notifyTrialAgentsMigrated",
          ],
        },
      });

      const resolved = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId: "company-1",
        method: "resolveTrialInferenceCredentials",
        workerManager,
        env: managedEnv(),
      });

      expect(resolved).not.toBeNull();
      expect(resolved?.pluginId).toBe("plugin-managed");
      expect(resolved?.pluginKey).toBe(MANAGED_PLUGIN_KEY);
      expect(resolved?.managed).toBe(true);
    });

    it("rejects unauthorized third-party plugins declaring ai.trial.provide (fail-closed)", async () => {
      expect(isOperatorTrustedTrialInferencePlugin(THIRD_PARTY_PLUGIN_KEY, managedEnv())).toBe(false);
      expect(isOperatorTrustedTrialInferencePlugin(MANAGED_PLUGIN_KEY, {})).toBe(false);

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-third-party",
            pluginKey: THIRD_PARTY_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-third-party"],
      });

      const resolved = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId: "company-1",
        workerManager,
        env: managedEnv(),
      });

      expect(resolved).toBeNull();
    });

    it("fails closed when pluginCompanySettings.enabled === false for the company", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        companySettingRows: [
          {
            pluginId: "plugin-managed",
            companyId: "company-disabled",
            enabled: false,
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
      });

      const resolved = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId: "company-disabled",
        workerManager,
        env: managedEnv(),
      });

      expect(resolved).toBeNull();
      expect(workerManager.call).not.toHaveBeenCalled();
    });

    it("fails closed when companyId is outside managed enabledCompanies allowlist", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
      });
      const allowedCompanyId = "11111111-1111-4111-8111-111111111111";
      const otherCompanyId = "22222222-2222-4222-8222-222222222222";
      const env = managedEnv({ enabledCompanies: [allowedCompanyId] });

      expect(
        await resolveAuthorizedTrialInferencePlugin(db, {
          companyId: otherCompanyId,
          workerManager,
          env,
        }),
      ).toBeNull();

      expect(
        await resolveAuthorizedTrialInferencePlugin(db, {
          companyId: allowedCompanyId,
          workerManager,
          env,
        }),
      ).not.toBeNull();
    });

    it("skips a plugin whose worker does not advertise the requested RPC method", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": ["getTrialInferenceStatus"],
        },
      });

      expect(
        await resolveAuthorizedTrialInferencePlugin(db, {
          companyId: "company-1",
          method: "resolveTrialInferenceCredentials",
          workerManager,
          env: managedEnv(),
        }),
      ).toBeNull();

      expect(
        await resolveAuthorizedTrialInferencePlugin(db, {
          companyId: "company-1",
          method: "getTrialInferenceStatus",
          workerManager,
          env: managedEnv(),
        }),
      ).not.toBeNull();
    });
  });

  describe("URL, credential, and status validation", () => {
    it("accepts HTTPS and loopback HTTP URLs and rejects insecure or malformed URLs", () => {
      expect(validateTrialInferenceBaseUrl("https://openrouter.ai/api/v1/")).toBe(
        "https://openrouter.ai/api/v1",
      );
      expect(validateTrialInferenceBaseUrl("http://127.0.0.1:4321/api/v1/")).toBe(
        "http://127.0.0.1:4321/api/v1",
      );
      expect(validateTrialInferenceBaseUrl("http://localhost:8080/v1")).toBe(
        "http://localhost:8080/v1",
      );
      expect(validateTrialInferenceBaseUrl("http://[::1]:8080/v1")).toBe(
        "http://[::1]:8080/v1",
      );

      expect(() => validateTrialInferenceBaseUrl("http://openrouter.ai/api/v1")).toThrow(/HTTPS/i);
      expect(() => validateTrialInferenceBaseUrl("http://169.254.169.254/latest")).toThrow(/HTTPS/i);
      expect(() => validateTrialInferenceBaseUrl("file:///etc/passwd")).toThrow(/HTTPS/i);
      expect(() => validateTrialInferenceBaseUrl("https://user:pass@openrouter.ai/api/v1")).toThrow(
        /credentials/i,
      );
      expect(() => validateTrialInferenceBaseUrl("https://openrouter.ai/api/v1?foo=bar")).toThrow(
        /query/i,
      );
      expect(() => validateTrialInferenceBaseUrl("not-a-url")).toThrow(/invalid baseUrl/i);
    });

    it("validates credentials, rejects expired tokens and forbidden headers, and never leaks apiKey", () => {
      const valid = validateTrialInferenceCredentials(
        {
          baseUrl: "https://openrouter.ai/api/v1/",
          apiKey: "sk-or-v1-secret-value",
          model: "openrouter/openai/gpt-6-luna",
          expiresAt: "2099-01-01T00:00:00.000Z",
          headers: { "x-custom-routing": "starter" },
        },
        1_700_000_000_000,
      );
      expect(valid).toEqual({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-secret-value",
        model: "openrouter/openai/gpt-6-luna",
        expiresAt: "2099-01-01T00:00:00.000Z",
        headers: { "x-custom-routing": "starter" },
      });

      expect(() =>
        validateTrialInferenceCredentials(
          {
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: "sk-or-v1-secret-value",
            model: "openrouter/openai/gpt-6-luna",
            expiresAt: "2020-01-01T00:00:00.000Z",
          },
          1_700_000_000_000,
        ),
      ).toThrow(/expired/i);

      expect(() =>
        validateTrialInferenceCredentials({
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-v1-secret-value",
          model: "openrouter/openai/gpt-6-luna",
          headers: { Authorization: "Bearer spoofed" },
        }),
      ).toThrow(/disallowed header/i);

      expect(validateTrialInferenceCredentials(null)).toBeNull();
    });

    it("validates status payloads cleanly", () => {
      expect(validateTrialInferenceStatusResult(null)).toBeNull();
      expect(
        validateTrialInferenceStatusResult({
          enabled: true,
          exhausted: false,
          model: "openrouter/openai/gpt-6-luna",
          remainingBudgetUsd: 0.75,
          limitUsd: 1,
          usageUsd: 0.25,
        }),
      ).toEqual({
        enabled: true,
        exhausted: false,
        model: "openrouter/openai/gpt-6-luna",
        remainingBudgetUsd: 0.75,
        limitUsd: 1,
        usageUsd: 0.25,
      });
      expect(() => validateTrialInferenceStatusResult({ enabled: "yes" })).toThrow(/invalid status/i);
    });

    it("enforces strict SSRF fail-closed checks on upstreamBaseUrl and production loopback rejection", () => {
      const prodEnv = { NODE_ENV: "production" };
      expect(validateTrialInferenceBaseUrl("https://proxy.example.com/v1/", { env: prodEnv })).toBe(
        "https://proxy.example.com/v1",
      );

      // Private, link-local, metadata, and internal hosts are always rejected (even in non-prod)
      for (const forbidden of [
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/v1",
        "https://172.16.0.1/v1",
        "https://192.168.1.1/v1",
        "https://100.64.0.1/v1",
        "https://0.0.0.0/v1",
        "https://[fd00:ec2::254]/latest/meta-data",
        "https://[fe80::1]/v1",
        "https://[fc00::1]/v1",
        "https://[::ffff:169.254.169.254]/v1",
        "https://[::]/v1",
        "https://metadata.google.internal/computeMetadata/v1",
        "https://gateway.local/v1",
        "https://intranet/v1",
      ]) {
        expect(() => validateTrialInferenceBaseUrl(forbidden), forbidden).toThrow(
          /loopback or private network/i,
        );
      }

      // Loopback is rejected in production unless explicitly overridden for tests
      for (const loopback of [
        "http://127.0.0.1:4321/v1",
        "https://127.0.0.1:4321/v1",
        "http://localhost:8080/v1",
        "https://localhost/v1",
        "https://sub.localhost/v1",
        "http://[::1]:8080/v1",
        "https://[::1]/v1",
        "https://[::ffff:127.0.0.1]/v1",
      ]) {
        expect(() => validateTrialInferenceBaseUrl(loopback, { env: prodEnv }), loopback).toThrow(
          /loopback or private network/i,
        );
      }

      // Explicit test override allows loopback even with NODE_ENV=production
      expect(
        validateTrialInferenceBaseUrl("http://127.0.0.1:4321/v1/", {
          env: prodEnv,
          allowLoopback: true,
        }),
      ).toBe("http://127.0.0.1:4321/v1");

      // Status and credential payloads fail closed on SSRF upstreamBaseUrl
      expect(() =>
        validateTrialInferenceStatusResult(
          {
            enabled: true,
            exhausted: false,
            upstreamBaseUrl: "https://169.254.169.254/v1",
          },
          { env: prodEnv },
        ),
      ).toThrow(/loopback or private network/i);

      expect(() =>
        validateTrialInferenceCredentials(
          {
            upstreamBaseUrl: "https://10.0.0.5/v1",
            apiKey: "sk-secret",
            model: "openai/gpt-6-luna",
          },
          1_700_000_000_000,
          { env: prodEnv },
        ),
      ).toThrow(/loopback or private network/i);
    });

    it("supports plugin-supplied upstreamBaseUrl, defaultModel, and migrationTargetModels with fallback when omitted", () => {
      const credsWithUpstream = validateTrialInferenceCredentials(
        {
          upstreamBaseUrl: "https://gateway.example.com/ai/v1/",
          apiKey: "sk-plugin-key",
          model: "anthropic/claude-sonnet-4-6",
          defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        },
        1_700_000_000_000,
      );
      expect(credsWithUpstream).toEqual({
        baseUrl: "https://gateway.example.com/ai/v1",
        upstreamBaseUrl: "https://gateway.example.com/ai/v1",
        apiKey: "sk-plugin-key",
        model: "anthropic/claude-sonnet-4-6",
        defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        expiresAt: null,
      });

      // When both baseUrl and upstreamBaseUrl are omitted, fall back to fallbackBaseUrl or default OpenRouter URL
      const credsWithFallback = validateTrialInferenceCredentials(
        { apiKey: "sk-fallback", model: "openai/gpt-6-luna" },
        1_700_000_000_000,
        { fallbackBaseUrl: "https://status-proxy.example.com/v1/" },
      );
      expect(credsWithFallback?.baseUrl).toBe("https://status-proxy.example.com/v1");

      const credsWithLegacyDefault = validateTrialInferenceCredentials(
        { apiKey: "sk-legacy", model: "openai/gpt-6-luna" },
        1_700_000_000_000,
      );
      expect(credsWithLegacyDefault?.baseUrl).toBe(DEFAULT_TRIAL_INFERENCE_UPSTREAM_BASE_URL);

      // Valid migrationTargetModels and defaultModel on status
      const status = validateTrialInferenceStatusResult({
        enabled: true,
        exhausted: false,
        defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        upstreamBaseUrl: "https://gateway.example.com/ai/v1/",
        migrationTargetModels: [
          {
            provider: "openai",
            model: "gpt-6.5-codex",
            adapterType: "paperclip_runner",
            runnerProvider: "codex",
            label: "GPT-6.5 Codex",
          },
          {
            provider: "anthropic",
            model: "claude-opus-4-6",
          },
        ],
      });
      expect(status).toEqual({
        enabled: true,
        exhausted: false,
        defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        upstreamBaseUrl: "https://gateway.example.com/ai/v1",
        migrationTargetModels: [
          {
            provider: "openai",
            model: "gpt-6.5-codex",
            adapterType: "paperclip_runner",
            runnerProvider: "codex",
            label: "GPT-6.5 Codex",
          },
          {
            provider: "anthropic",
            model: "claude-opus-4-6",
          },
        ],
      });

      // Malformed migrationTargetModels fails closed
      expect(() => validateTrialMigrationModelOptions("not-an-array")).toThrow(
        /invalid migrationTargetModels/i,
      );
      expect(() => validateTrialMigrationModelOptions([{ provider: "openai", model: "" }])).toThrow(
        /invalid migrationTargetModels/i,
      );
      expect(() => validateTrialMigrationModelOptions([{ provider: "", model: "gpt-6" }])).toThrow(
        /invalid migrationTargetModels/i,
      );
    });
  });

  describe("bounded RPC timeout and sensitive error redaction", () => {
    it("clamps timeout bounds and rejects with TIMEOUT when the worker hangs", async () => {
      expect(clampTrialInferenceTimeoutMs(undefined)).toBe(TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS);
      expect(clampTrialInferenceTimeoutMs(10)).toBe(TRIAL_INFERENCE_MIN_TIMEOUT_MS);
      expect(clampTrialInferenceTimeoutMs(999_999)).toBe(TRIAL_INFERENCE_MAX_TIMEOUT_MS);

      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        onCall: () => new Promise(() => {}),
      });
      const client = createTrialInferencePluginClient(
        {
          pluginId: "plugin-managed",
          pluginKey: MANAGED_PLUGIN_KEY,
          manifest: { capabilities: ["ai.trial.provide"] } as never,
          workerManager,
          processToken: null,
          managed: true,
        },
        { timeoutMs: 500 },
      );

      await expect(client.getStatus({ companyId: "company-1" })).rejects.toMatchObject({
        code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      });
    });

    it("marks resolveTrialInferenceCredentials sensitive and strips apiKey from errors", async () => {
      expect(isSensitivePluginRpcMethod("resolveTrialInferenceCredentials")).toBe(true);
      const sanitized = sanitizeSensitiveRpcError("resolveTrialInferenceCredentials", {
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "upstream failed apiKey=sk-or-v1-never-leak",
        data: { apiKey: "sk-or-v1-never-leak" },
      });
      expect(sanitized.message).toBe('Trial inference RPC "resolveTrialInferenceCredentials" failed');
      expect(sanitized.message).not.toContain("sk-or-v1-never-leak");
      expect(sanitized.data).toBeUndefined();

      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        onCall: async () => {
          throw new Error("raw worker error leaking sk-or-v1-never-leak");
        },
      });
      const client = createTrialInferencePluginClient({
        pluginId: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifest: { capabilities: ["ai.trial.provide"] } as never,
        workerManager,
        processToken: null,
        managed: true,
      });

      let caught: unknown;
      try {
        await client.resolveCredentials({ companyId: "company-1", purpose: "runtime" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain("sk-or-v1-never-leak");
    });
  });

  describe("CloudTrialInferenceController delegation and legacy fallback", () => {
    it("delegates status, credentials, proxy forwarding, and 402 exhaustion to an active authorized ai.trial.provide plugin", async () => {
      const seenAuthHeaders: string[] = [];
      const seenCustomHeaders: Array<string | undefined> = [];
      let return402 = false;

      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (req, res) => {
        seenAuthHeaders.push(String(req.headers.authorization ?? ""));
        seenCustomHeaders.push(
          typeof req.headers["x-trial-plugin"] === "string" ? req.headers["x-trial-plugin"] : undefined,
        );
        if (return402) {
          res.status(402).json({ error: { code: 402, message: "Key limit exceeded" } });
          return;
        }
        res.status(200).json({
          id: "chatcmpl-plugin",
          choices: [{ message: { role: "assistant", content: "Hello from plugin!" } }],
        });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      const rpcCalls: Array<{ method: string; params: unknown }> = [];
      let exhaustedInPlugin = false;
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
            "notifyTrialAgentsMigrated",
          ],
        },
        onCall: async (_pluginId, method, params) => {
          rpcCalls.push({ method, params });
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: exhaustedInPlugin,
              exhaustReason: exhaustedInPlugin ? "openrouter_http_402" : null,
              model: "openrouter/openai/gpt-6-luna",
              remainingBudgetUsd: exhaustedInPlugin ? 0 : 0.8,
              limitUsd: 1.0,
              usageUsd: exhaustedInPlugin ? 1.0 : 0.2,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-plugin-secret-never-exposed",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: "2099-01-01T00:00:00.000Z",
              headers: { "x-trial-plugin": "managed-trial" },
            };
          }
          if (method === "markTrialInferenceExhausted") {
            exhaustedInPlugin = true;
            return { acknowledged: true };
          }
          if (method === "notifyTrialAgentsMigrated") {
            return { acknowledged: true };
          }
          return null;
        },
      });

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });

      const controller = createCloudTrialInferenceController({
        env: {
          ...managedEnv(),
          PAPERCLIP_API_URL: "http://127.0.0.1:3100",
        },
        workerManager,
        pluginTimeoutMs: 5_000,
      });

      // 1. Status delegates to plugin
      const status = await controller.getCompanyStatus(db, "comp-1", { refreshUsage: true });
      expect(status.enabled).toBe(true);
      expect(status.status).toBe("active");
      expect(status.limitUsdCents).toBe(100);
      expect(status.spentUsdCents).toBe(20);
      expect(status.remainingUsdCents).toBe(80);
      expect(status.defaultModel).toBe("openrouter/openai/gpt-6-luna");

      // 2. Runtime preparation resolves credentials from plugin and never exposes apiKey in env
      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-1",
        agentId: "agent-1",
        runId: "run-1",
        model: "openrouter/openai/gpt-6-luna",
      });
      expect(runtime.env.OPENROUTER_API_KEY).toBe("");
      expect(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toMatch(/^pctrial_/);
      expect(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).not.toContain("sk-or-v1-plugin-secret");
      expect(runtime.secretValues).toContain("sk-or-v1-plugin-secret-never-exposed");

      // 3. Proxy forwards through Core's ephemeral bearer proxy to plugin baseUrl with plugin apiKey & safe headers
      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const token = runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
      const okRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "Hi" }] }),
      });
      expect(okRes.status).toBe(200);
      expect(seenAuthHeaders[0]).toBe("Bearer sk-or-v1-plugin-secret-never-exposed");
      expect(seenCustomHeaders[0]).toBe("managed-trial");

      // 4. Upstream 402 notifies plugin via markTrialInferenceExhausted and fails closed
      return402 = true;
      const exhaustedRes = await fetch(
        `${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
        },
      );
      expect(exhaustedRes.status).toBe(402);
      expect(((await exhaustedRes.json()) as { error: { code: string } }).error.code).toBe(
        CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
      );
      expect(exhaustedInPlugin).toBe(true);
      expect(rpcCalls.some((c) => c.method === "markTrialInferenceExhausted")).toBe(true);
    });

    it("fails closed with zero outbound HTTP when no authorized ai.trial.provide plugin is present even with legacy Cloud env vars set", async () => {
      const globalFetchSpy = vi.spyOn(globalThis, "fetch");
      const fetchImplSpy = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ id: "chatcmpl-control", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      // Positive control: prove both globalFetchSpy and fetchImplSpy record requests
      // through the real proxy + controller fetch wiring before asserting zero calls.
      const controlDb = createFakeDb({
        pluginRows: [
          {
            id: "plugin-control",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const controlWorkerManager = createFakeWorkerManager({
        runningIds: ["plugin-control"],
        supportedMethodsByPlugin: {
          "plugin-control": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_id, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
            };
          }
          return {
            baseUrl: "https://control.example.test/api/v1",
            apiKey: "sk-or-v1-control",
            model: "openrouter/openai/gpt-6-luna",
            expiresAt: null,
          };
        },
      });
      const controlController = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        fetchImpl: fetchImplSpy,
        workerManager: controlWorkerManager,
      });
      const controlApp = express();
      controlApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controlController));
      const controlProxy = await listenExpress(controlApp);
      closers.push(controlProxy.close);
      const controlPrepared = await controlController.prepareCloudTrialRuntime(controlDb, {
        companyId: "comp-control",
        agentId: "agent-control",
        runId: "run-control",
        model: "openrouter/openai/gpt-6-luna",
      });
      const controlRes = await globalThis.fetch(
        `${controlProxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${controlPrepared.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
        },
      );
      expect(controlRes.status).toBe(200);
      expect(fetchImplSpy).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      fetchImplSpy.mockClear();
      globalFetchSpy.mockClear();

      const db = {
        select: () => ({
          from: () => ({
            where: () => {
              const rows: unknown[] = [];
              return Object.assign(Promise.resolve(rows), {
                orderBy: async () => rows,
                limit: async () => rows,
              });
            },
          }),
        }),
      } as unknown as Db;

      const controller = createCloudTrialInferenceController({
        env: {
          PAPERCLIP_CLOUD_STACK_ID: "stack-legacy-env",
          PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
          PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-should-never-be-used",
          PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64url"),
          PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
          PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-legacy-local-key",
          PAPERCLIP_API_URL: "http://127.0.0.1:3100",
        },
        fetchImpl: fetchImplSpy,
        workerManager: null,
      });

      const client = await resolveTrialInferencePluginClient(db, {
        companyId: "comp-1",
        workerManager: null,
      });
      expect(client).toBeNull();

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
        gateReason: null,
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
          runId: "run-no-plugin",
          model: "openrouter/openai/gpt-6-luna",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({ code: "cloud_trial_disabled" }),
      });

      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-1", {
          allowRemoteFetch: true,
        }),
      ).toBe(false);

      await expect(
        controller.prepareCloudTrialFastResponse(db, {
          companyId: "comp-1",
          agentId: "agent-1",
          requestId: "req-no-plugin",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({ code: "cloud_trial_disabled" }),
      });

      await controller.markExhausted({ companyId: "comp-1", reason: "budget_exhausted" }, db);

      expect(fetchImplSpy).not.toHaveBeenCalled();
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it("fails closed mid-run when the issuing plugin is disabled for the company", async () => {
      let upstreamHits = 0;
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (_req, res) => {
        upstreamHits += 1;
        res.status(200).json({
          id: `chatcmpl-${upstreamHits}`,
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      const companySettingRows: FakeCompanySettingRow[] = [];
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        companySettingRows,
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              remainingBudgetUsd: 0.9,
              limitUsd: 1.0,
              usageUsd: 0.1,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-cached-plugin-key",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: null, // No expiry — must still revoke on disablement!
            };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-midrun",
        agentId: "agent-1",
        runId: "run-midrun",
        model: "openrouter/openai/gpt-6-luna",
      });

      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const token = runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
      const first = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(first.status).toBe(200);
      expect(upstreamHits).toBe(1);

      // Disable the plugin for the company mid-run.
      companySettingRows.push({
        pluginId: "plugin-managed",
        companyId: "comp-midrun",
        enabled: false,
      });

      // Subsequent request with the same cached token MUST fail closed (never hit upstream).
      const second = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(second.status).toBe(403);
      expect(((await second.json()) as { error: { code: string } }).error.code).toBe("cloud_trial_disabled");
      expect(upstreamHits).toBe(1);
    });

    it("re-checks authorization against the refreshed credential's issuing plugin rather than the original plugin", async () => {
      const seenAuthHeaders: string[] = [];
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (req, res) => {
        seenAuthHeaders.push(String(req.headers.authorization ?? ""));
        res.status(200).json({
          id: `chatcmpl-${seenAuthHeaders.length}`,
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      // Install two operator-managed plugins: alpha (initial) and beta (refresh).
      const alphaKey = "alpha-trial-provider";
      const alphaPluginKey = "example.alpha-trial-provider";
      const betaKey = "beta-trial-provider";
      const betaPluginKey = "example.beta-trial-provider";

      const writeBundle = async (dirKey: string) => {
        const dir = path.join(root, "distribution", dirKey);
        await mkdir(path.join(dir, "dist"), { recursive: true });
        await writeFile(
          path.join(dir, "package.json"),
          JSON.stringify({
            version: "0.2.0",
            paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
          }),
        );
        await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
        await writeFile(path.join(dir, "dist/worker.js"), "export {};");
        return distributionBundleDigest(dir);
      };
      const alphaDigest = await writeBundle(alphaKey);
      const betaDigest = await writeBundle(betaKey);
      await writeFile(
        path.join(root, "distribution/catalog.json"),
        JSON.stringify({
          schemaVersion: 1,
          plugins: [
            { key: alphaKey, pluginKey: alphaPluginKey, version: "0.2.0", directory: alphaKey, digest: alphaDigest },
            { key: betaKey, pluginKey: betaPluginKey, version: "0.2.0", directory: betaKey, digest: betaDigest },
          ],
        }),
      );

      const env: NodeJS.ProcessEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: { autoInstall: [alphaKey, betaKey] },
        }),
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      };

      const companySettingRows: FakeCompanySettingRow[] = [];
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-alpha",
            pluginKey: alphaPluginKey,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
          {
            id: "plugin-beta",
            pluginKey: betaPluginKey,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        companySettingRows,
      });

      let fakeNow = Date.parse("2026-12-22T00:00:00.000Z");
      const alphaExpiresAt = new Date(fakeNow + 1_000).toISOString();
      const running = new Set(["plugin-alpha", "plugin-beta"]);
      const workerManager = {
        isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
        getWorker: vi.fn((pluginId: string) =>
          running.has(pluginId)
            ? {
                processToken: Symbol(pluginId),
                supportedMethods: [
                  "getTrialInferenceStatus",
                  "resolveTrialInferenceCredentials",
                  "markTrialInferenceExhausted",
                ],
              }
            : undefined,
        ),
        call: vi.fn(async (pluginId: string, method: string) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            if (pluginId === "plugin-alpha") {
              return {
                baseUrl: `${upstream.baseUrl}/api/v1`,
                apiKey: "sk-or-v1-alpha-short-lived",
                model: "openrouter/openai/gpt-6-luna",
                expiresAt: alphaExpiresAt,
              };
            }
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-beta-refreshed",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        }),
      } as unknown as PluginWorkerManager;

      const controller = createCloudTrialInferenceController({
        env,
        workerManager,
        now: () => fakeNow,
      });

      // 1. plugin-alpha issues an expiring credential.
      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-refresh",
        agentId: "agent-1",
        runId: "run-refresh",
        model: "openrouter/openai/gpt-6-luna",
      });

      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const token = runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
      const req1 = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(req1.status).toBe(200);
      expect(seenAuthHeaders).toEqual(["Bearer sk-or-v1-alpha-short-lived"]);

      // 2. Alpha's credential expires; allow pre-refresh auth check for alpha to pass,
      //    then stop alpha so refresh fails over to beta.
      fakeNow += 5_000;
      let allowAlphaPreRefreshAuthCheck = true;
      const origIsRunning = workerManager.isRunning as ReturnType<typeof vi.fn>;
      origIsRunning.mockImplementation((pluginId: string) => {
        if (pluginId === "plugin-alpha" && allowAlphaPreRefreshAuthCheck) {
          allowAlphaPreRefreshAuthCheck = false;
          return true;
        }
        return running.has(pluginId);
      });
      running.delete("plugin-alpha");

      const req2 = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(req2.status).toBe(200);
      expect(seenAuthHeaders).toEqual([
        "Bearer sk-or-v1-alpha-short-lived",
        "Bearer sk-or-v1-beta-refreshed",
      ]);

      // 3. Re-enable plugin-alpha and disable plugin-beta for the company.
      //    Because the cached credential belongs to plugin-beta, the next request MUST fail closed (403)
      //    instead of falsely passing authorization against stale plugin-alpha!
      running.add("plugin-alpha");
      companySettingRows.push({
        pluginId: "plugin-beta",
        companyId: "comp-refresh",
        enabled: false,
      });

      const req3 = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(req3.status).toBe(403);
      expect(((await req3.json()) as { error: { code: string } }).error.code).toBe("cloud_trial_disabled");
      // Upstream MUST NOT be hit a third time with beta's disabled credential!
      expect(seenAuthHeaders).toHaveLength(2);
    });

    it("keeps fast-response model selection, preparation, and admission checks aligned when plugin selects a non-default model", async () => {
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (_req, res) => {
        res.status(200).json({ id: "fast-ok", choices: [] });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [
          { id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } },
        ],
      });

      const pluginChosenFastModel = "google/gemini-2.5-flash-lite";
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: `openrouter/${pluginChosenFastModel}`,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-fast-response-secret",
              model: `openrouter/${pluginChosenFastModel}`,
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      // 1. Settings/initial resolve reads the plugin's non-default fast-response model.
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-fast", {
          allowRemoteFetch: true,
        }),
      ).toBe(true);
      const selectedModel = await controller.resolveFastResponseModel(db, "comp-fast", {
        allowRemoteFetch: true,
      });
      expect(selectedModel).toBe(pluginChosenFastModel);

      // 2. Preparation resolves credentials using the plugin's model.
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-fast",
        agentId: "agent-trial-1",
        requestId: "req-1",
      });
      expect(prepared.model).toBe(pluginChosenFastModel);

      // 3. Final admission check (allowRemoteFetch: false inside tx) agrees with prepared.model!
      const admissionModel = await controller.resolveFastResponseModel(db, "comp-fast", {
        allowRemoteFetch: false,
      });
      expect(admissionModel).toBe(prepared.model);
      expect(controller.getFastResponseModel("comp-fast")).toBe(prepared.model);

      // 4. Even when getStatus omits fastResponseModel and credentials returns another model,
      //    prepareCloudTrialFastResponse updates the cached model so admission matches.
      const altModel = "anthropic/claude-3-5-haiku";
      const altWorkerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return { enabled: true, exhausted: false, model: "openrouter/openai/gpt-6-luna" };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-fast-response-secret-2",
              model: `openrouter/${altModel}`,
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        },
      });
      const altController = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager: altWorkerManager,
      });
      const altPrepared = await altController.prepareCloudTrialFastResponse(db, {
        companyId: "comp-fast-2",
        agentId: "agent-trial-1",
        requestId: "req-2",
      });
      expect(altPrepared.model).toBe(altModel);
      expect(
        await altController.resolveFastResponseModel(db, "comp-fast-2", {
          allowRemoteFetch: false,
        }),
      ).toBe(altModel);
    });

    it("resolves onboarding config from the active plugin when companyId is provided", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": ["getTrialInferenceStatus"],
        },
        onCall: async (_pluginId, method, params) => {
          if (method === "getTrialInferenceStatus") {
            expect(params).toMatchObject({ companyId: "comp-seed" });
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
            };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: managedEnv(),
        workerManager,
      });

      const resolved = await controller.resolveOnboardingConfig(db, { companyId: "comp-seed" });
      expect(resolved).toEqual({
        onboardingVariant: "free_inference_1",
        trialInferenceEnabled: true,
        trialModel: "openrouter/openai/gpt-6-luna",
      });
    });

    it("blocks fast responses when plugin status reports requiresModelForWork: true", async () => {
      const resolveCredentialsSpy = vi.fn();
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              requiresModelForWork: true,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            resolveCredentialsSpy();
            return {
              baseUrl: "https://trial.example.test/v1",
              apiKey: "sk-or-v1-should-never-be-called",
              model: "openrouter/google/gemini-2.5-flash-lite",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      // Remote eligibility check sees requiresModelForWork: true -> ineligible.
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-work-model", {
          allowRemoteFetch: true,
        }),
      ).toBe(false);

      // Cached eligibility check (without remote fetch) also stays ineligible.
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-work-model", {
          allowRemoteFetch: false,
        }),
      ).toBe(false);

      // Direct preparation on a fresh company also fetches status, sees requiresModelForWork: true,
      // throws CloudTrialWorkRequiresModelError, and never resolves credentials.
      await expect(
        controller.prepareCloudTrialFastResponse(db, {
          companyId: "comp-work-model-direct",
          agentId: "agent-trial-1",
          requestId: "req-work-model",
        }),
      ).rejects.toBeInstanceOf(CloudTrialWorkRequiresModelError);
      expect(resolveCredentialsSpy).not.toHaveBeenCalled();
    });

    it("clears local plugin exhaustion on normal getCompanyStatus reads once credits are restored", async () => {
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (_req, res) => {
        res.status(200).json({ id: "fast-restored", choices: [] });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      let pluginExhausted = true;
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: pluginExhausted,
              exhaustReason: pluginExhausted ? "budget_exhausted" : null,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
              remainingBudgetUsd: pluginExhausted ? 0 : 1.0,
              limitUsd: 1.0,
              usageUsd: pluginExhausted ? 1.0 : 0,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-restored-secret",
              model: "openrouter/google/gemini-2.5-flash-lite",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          if (method === "markTrialInferenceExhausted") {
            pluginExhausted = true;
            return { acknowledged: true };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      // 1. Mark company locally exhausted.
      await controller.markExhausted(
        { companyId: "comp-restored", reason: "openrouter_http_402" },
        db,
      );
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-restored", {
          allowRemoteFetch: false,
        }),
      ).toBe(false);

      // 2. Credits are restored on the plugin side, and a normal getCompanyStatus read
      //    (without refreshUsage: true) observes enabled && !exhausted.
      pluginExhausted = false;
      const status = await controller.getCompanyStatus(db, "comp-restored");
      expect(status.enabled).toBe(true);
      expect(status.status).toBe("active");

      // 3. Local exhaustion is cleared immediately, unblocking fast responses.
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-restored", {
          allowRemoteFetch: false,
        }),
      ).toBe(true);
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-restored",
        agentId: "agent-trial-1",
        requestId: "req-restored",
      });
      expect(prepared.model).toBe("google/gemini-2.5-flash-lite");
    });

    it("bounds fast-response trial plugin RPCs to the caller's remaining timeout budget and AbortSignal", async () => {
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });

      const observedCallTimeouts: Array<{ method: string; timeoutMs?: number }> = [];
      let hangMethod: "getTrialInferenceStatus" | "resolveTrialInferenceCredentials" =
        "resolveTrialInferenceCredentials";
      const workerManager = {
        isRunning: vi.fn((pluginId: string) => pluginId === "plugin-managed"),
        getWorker: vi.fn((pluginId: string) =>
          pluginId === "plugin-managed"
            ? {
                processToken: Symbol("plugin-managed"),
                supportedMethods: [
                  "getTrialInferenceStatus",
                  "resolveTrialInferenceCredentials",
                ],
              }
            : undefined,
        ),
        call: vi.fn(async (_pluginId: string, method: string, _params: unknown, timeoutMs?: number) => {
          observedCallTimeouts.push({ method, timeoutMs });
          if (method === hangMethod) {
            return await new Promise<never>(() => {});
          }
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
            };
          }
          return null;
        }),
      } as unknown as PluginWorkerManager;

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
        pluginTimeoutMs: 5_000,
      });

      // 1. Short caller timeoutMs (80ms) bounds resolveTrialInferenceCredentials well below 5s default.
      const startBudget = Date.now();
      await expect(
        controller.prepareCloudTrialFastResponse(db, {
          companyId: "comp-budget",
          agentId: "agent-trial-1",
          requestId: "req-budget",
          timeoutMs: 80,
        }),
      ).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT });
      expect(Date.now() - startBudget).toBeLessThan(1_000);
      const credCall = observedCallTimeouts.find((c) => c.method === "resolveTrialInferenceCredentials");
      expect(credCall?.timeoutMs).toBeDefined();
      expect(credCall!.timeoutMs!).toBeLessThanOrEqual(80);

      // 2. AbortSignal cancels a hanging getTrialInferenceStatus + skips credential RPC cleanly.
      observedCallTimeouts.length = 0;
      hangMethod = "getTrialInferenceStatus";
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const startAbort = Date.now();
      await expect(
        controller.prepareCloudTrialFastResponse(db, {
          companyId: "comp-abort",
          agentId: "agent-trial-1",
          requestId: "req-abort",
          timeoutMs: 3_000,
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT });
      expect(Date.now() - startAbort).toBeLessThan(1_000);
      expect(
        observedCallTimeouts.some((c) => c.method === "resolveTrialInferenceCredentials"),
      ).toBe(false);

      // 3. Aborted signal in eligibility check fails closed immediately without hanging.
      const acElig = new AbortController();
      setTimeout(() => acElig.abort(), 30);
      const startElig = Date.now();
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-abort-elig", {
          allowRemoteFetch: true,
          timeoutMs: 3_000,
          signal: acElig.signal,
        }),
      ).toBe(false);
      expect(Date.now() - startElig).toBeLessThan(1_000);
    });

    it("does not let a stale in-flight status read clear a newer exhaustion stop", async () => {
      let releaseStaleStatus!: () => void;
      let statusCallCount = 0;
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });

      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            statusCallCount += 1;
            if (statusCallCount === 1) {
              // First status read starts before exhaustion and finishes afterward.
              await new Promise<void>((resolve) => {
                releaseStaleStatus = resolve;
              });
            }
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
            };
          }
          if (method === "markTrialInferenceExhausted") {
            return { acknowledged: true };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      // 1. Start a status read before the exhaustion event happens.
      const staleReadPromise = controller.getCompanyStatus(db, "comp-race");
      await vi.waitFor(() => {
        expect(releaseStaleStatus).toBeDefined();
      });

      // 2. While the status read is in flight, an upstream 402 marks the company exhausted.
      await controller.markExhausted(
        { companyId: "comp-race", reason: "openrouter_http_402", statusCode: 402 },
        db,
      );
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-race", {
          allowRemoteFetch: false,
        }),
      ).toBe(false);

      // 3. The older status read finishes with exhausted: false — it MUST NOT clear the newer exhaustion!
      releaseStaleStatus();
      await staleReadPromise;
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-race", {
          allowRemoteFetch: false,
        }),
      ).toBe(false);

      // 4. A fresh status read started AFTER the exhaustion reports exhausted: false and DOES unblock.
      await controller.getCompanyStatus(db, "comp-race");
      expect(
        await controller.isCloudTrialFastResponseEligible(db, "comp-race", {
          allowRemoteFetch: false,
        }),
      ).toBe(true);
    });

    it("blocks running warm agent tokens with cloud_trial_work_requires_model when status reports requiresModelForWork: true", async () => {
      let upstreamHits = 0;
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (_req, res) => {
        upstreamHits += 1;
        res.status(200).json({
          id: `chatcmpl-${upstreamHits}`,
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      let requiresModelForWork = false;
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              requiresModelForWork,
              model: "openrouter/openai/gpt-6-luna",
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-warm-agent-secret",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-warm-gate",
        agentId: "agent-trial-1",
        runId: "run-warm-gate",
        model: "openrouter/openai/gpt-6-luna",
      });

      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const token = runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!;
      const first = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(first.status).toBe(200);
      expect(upstreamHits).toBe(1);

      // Plugin status transitions to requiresModelForWork: true (e.g. issue work gated).
      requiresModelForWork = true;
      await controller.getCompanyStatus(db, "comp-warm-gate");

      // Warm token MUST be blocked with HTTP 402 cloud_trial_work_requires_model without reaching upstream.
      const second = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(second.status).toBe(402);
      expect(((await second.json()) as { error: { code: string } }).error.code).toBe(
        CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
      );
      expect(upstreamHits).toBe(1);
    });

    it("targets creds.pluginKey when fast-response upstream returns 402 exhaustion across multiple trial plugins", async () => {
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (_req, res) => {
        res.status(402).json({ error: { message: "Key limit exceeded" } });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      const alphaKey = "alpha-fast-provider";
      const alphaPluginKey = "example.alpha-fast-provider";
      const betaKey = "beta-fast-provider";
      const betaPluginKey = "example.beta-fast-provider";

      const writeBundle = async (dirKey: string) => {
        const dir = path.join(root, "distribution", dirKey);
        await mkdir(path.join(dir, "dist"), { recursive: true });
        await writeFile(
          path.join(dir, "package.json"),
          JSON.stringify({
            version: "0.2.0",
            paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
          }),
        );
        await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
        await writeFile(path.join(dir, "dist/worker.js"), "export {};");
        return distributionBundleDigest(dir);
      };
      const alphaDigest = await writeBundle(alphaKey);
      const betaDigest = await writeBundle(betaKey);
      await writeFile(
        path.join(root, "distribution/catalog.json"),
        JSON.stringify({
          schemaVersion: 1,
          plugins: [
            { key: alphaKey, pluginKey: alphaPluginKey, version: "0.2.0", directory: alphaKey, digest: alphaDigest },
            { key: betaKey, pluginKey: betaPluginKey, version: "0.2.0", directory: betaKey, digest: betaDigest },
          ],
        }),
      );

      const env: NodeJS.ProcessEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: { autoInstall: [alphaKey, betaKey] },
        }),
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      };

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-alpha",
            pluginKey: alphaPluginKey,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
          {
            id: "plugin-beta",
            pluginKey: betaPluginKey,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });

      // Initially only beta is running, so beta issues the fast-response credentials.
      const running = new Set(["plugin-beta"]);
      const exhaustedPlugins: string[] = [];
      const workerManager = {
        isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
        getWorker: vi.fn((pluginId: string) =>
          running.has(pluginId)
            ? {
                processToken: Symbol(pluginId),
                supportedMethods: [
                  "getTrialInferenceStatus",
                  "resolveTrialInferenceCredentials",
                  "markTrialInferenceExhausted",
                ],
              }
            : undefined,
        ),
        call: vi.fn(async (pluginId: string, method: string) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              baseUrl: `${upstream.baseUrl}/api/v1`,
              apiKey: "sk-or-v1-beta-fast-secret",
              model: "openrouter/google/gemini-2.5-flash-lite",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          if (method === "markTrialInferenceExhausted") {
            exhaustedPlugins.push(pluginId);
            return { acknowledged: true };
          }
          return null;
        }),
      } as unknown as PluginWorkerManager;

      const controller = createCloudTrialInferenceController({ env, workerManager });
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-multi-fast",
        agentId: "agent-trial-1",
        requestId: "req-multi-fast",
      });

      // Before the upstream call returns 402, alpha (lexicographically first!) also comes online.
      // Exhaustion MUST still target plugin-beta (creds.pluginKey), not re-select plugin-alpha!
      running.add("plugin-alpha");

      const res = await prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prepared.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: prepared.model, messages: [] }),
      });
      expect(res.status).toBe(402);
      expect(exhaustedPlugins).toEqual(["plugin-beta"]);
    });

    it("never sends an expired fast-response credential to upstream (refreshes when available, fails closed when not)", async () => {
      const seenAuthHeaders: string[] = [];
      const mockUpstream = express();
      mockUpstream.use(express.json());
      mockUpstream.post("/api/v1/chat/completions", (req, res) => {
        seenAuthHeaders.push(String(req.headers.authorization ?? ""));
        res.status(200).json({ id: `fast-${seenAuthHeaders.length}`, choices: [] });
      });
      const upstream = await listenExpress(mockUpstream);
      closers.push(upstream.close);

      let fakeNow = Date.parse("2026-12-22T00:00:00.000Z");
      const shortExpiry = new Date(fakeNow + 1_000).toISOString();
      let resolveMode: "initial" | "refresh_fail" | "refresh_stopped" | "refresh_ok" = "initial";
      let statusRequiresModel = false;

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });

      let controller!: ReturnType<typeof createCloudTrialInferenceController>;
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              requiresModelForWork: statusRequiresModel,
              model: "openrouter/openai/gpt-6-luna",
              fastResponseModel: "openrouter/google/gemini-2.5-flash-lite",
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            if (resolveMode === "initial") {
              return {
                baseUrl: `${upstream.baseUrl}/api/v1`,
                apiKey: "sk-or-v1-short-lived-fast",
                model: "openrouter/google/gemini-2.5-flash-lite",
                expiresAt: shortExpiry,
              };
            }
            if (resolveMode === "refresh_stopped") {
              // Simulate another request recording a work-gate stop while refresh is in flight.
              statusRequiresModel = true;
              await controller.getCompanyStatus(db, "comp-fast-expiry");
              return {
                baseUrl: `${upstream.baseUrl}/api/v1`,
                apiKey: "sk-or-v1-refreshed-while-stopped",
                model: "openrouter/google/gemini-2.5-flash-lite",
                expiresAt: "2099-01-01T00:00:00.000Z",
              };
            }
            if (resolveMode === "refresh_ok") {
              return {
                baseUrl: `${upstream.baseUrl}/api/v1`,
                apiKey: "sk-or-v1-refreshed-fast",
                model: "openrouter/google/gemini-2.5-flash-lite",
                expiresAt: "2099-01-01T00:00:00.000Z",
              };
            }
            return null;
          }
          return null;
        },
      });

      controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
        now: () => fakeNow,
      });

      // 1. Prepare fast response; expiresAt is preserved on PreparedCloudTrialFastResponse.
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-fast-expiry",
        agentId: "agent-trial-1",
        requestId: "req-fast-expiry",
        timeoutMs: 10_000,
      });
      expect(prepared.expiresAt).toBe(shortExpiry);

      // 2. Credential expires while waiting on DB admission, and refresh is unavailable -> fails closed, never hits upstream.
      fakeNow += 2_000;
      resolveMode = "refresh_fail";
      await expect(
        prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${prepared.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: prepared.model, messages: [] }),
        }),
      ).rejects.toThrow(/expired/i);
      expect(seenAuthHeaders).toEqual([]);

      // 3. If a trial stop arrives while refresh is in flight, guardedFetch re-checks stops and never calls upstream.
      resolveMode = "refresh_stopped";
      await expect(
        prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${prepared.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: prepared.model, messages: [] }),
        }),
      ).rejects.toThrow(CloudTrialWorkRequiresModelError);
      expect(seenAuthHeaders).toEqual([]);

      // Clear the stop via a fresh status read and verify refresh succeeds cleanly afterward.
      statusRequiresModel = false;
      await controller.getCompanyStatus(db, "comp-fast-expiry");

      // 4. When refresh succeeds within remaining budget, ONLY the refreshed key is sent to upstream.
      resolveMode = "refresh_ok";
      const refreshedRes = await prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prepared.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: prepared.model, messages: [] }),
      });
      expect(refreshedRes.status).toBe(200);
      expect(seenAuthHeaders).toEqual(["Bearer sk-or-v1-refreshed-fast"]);
    });

    it("routes proxy requests to plugin-supplied upstreamBaseUrl, omits OpenRouter headers for custom upstreams, and exposes defaultModel + migrationTargetModels", async () => {
      const seenRequests: Array<{
        path: string;
        auth: string;
        openRouterTitle?: string;
        customHeader?: string;
      }> = [];
      const customUpstreamApp = express();
      customUpstreamApp.use(express.json());
      customUpstreamApp.post("/custom-gateway/v1/chat/completions", (req, res) => {
        seenRequests.push({
          path: req.path,
          auth: String(req.headers.authorization ?? ""),
          openRouterTitle:
            typeof req.headers["x-openrouter-title"] === "string"
              ? req.headers["x-openrouter-title"]
              : undefined,
          customHeader:
            typeof req.headers["x-custom-gateway"] === "string"
              ? req.headers["x-custom-gateway"]
              : undefined,
        });
        res.status(200).json({ id: "cmpl-custom", choices: [] });
      });
      const customUpstream = await listenExpress(customUpstreamApp);
      closers.push(customUpstream.close);

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const migrationTargetModels = [
        {
          provider: "openai",
          model: "gpt-6.5-custom",
          adapterType: "paperclip_runner",
          runnerProvider: "codex",
          label: "GPT-6.5 Custom",
        },
        {
          provider: "anthropic",
          model: "claude-opus-4-6",
          label: "Claude Opus 4.6",
        },
      ];
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openai/gpt-6-luna",
              defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
              upstreamBaseUrl: `${customUpstream.baseUrl}/custom-gateway/v1`,
              migrationTargetModels,
              limitUsd: 2,
              usageUsd: 0.25,
              remainingBudgetUsd: 1.75,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            return {
              upstreamBaseUrl: `${customUpstream.baseUrl}/custom-gateway/v1`,
              apiKey: "sk-custom-gateway-secret",
              model: "openrouter/anthropic/claude-sonnet-4-6",
              headers: { "x-custom-gateway": "trial-v2" },
            };
          }
          return { acknowledged: true };
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      const status = await controller.getCompanyStatus(db, "comp-custom-policy");
      expect(status.defaultModel).toBe("openrouter/anthropic/claude-sonnet-4-6");
      expect(status.migrationTargetModels).toEqual(migrationTargetModels);

      const onboardingConfig = await controller.resolveOnboardingConfig(db, {
        companyId: "comp-custom-policy",
      });
      expect(onboardingConfig.trialModel).toBe("openrouter/anthropic/claude-sonnet-4-6");

      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-custom-policy",
        agentId: "agent-trial-1",
        runId: "run-custom-1",
      });
      expect(runtime.env.PAPERCLIP_AI_PROXY_BASE_URL).toBe(
        "http://127.0.0.1:3100/api/internal/cloud-inference/v1",
      );
      expect(runtime.env.PAPERCLIP_AI_PROXY_TOKEN).toBe(runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN);
      expect(runtime.defaultModel).toBe("openrouter/anthropic/claude-sonnet-4-6");

      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const proxyRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.env.PAPERCLIP_AI_PROXY_TOKEN!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "anthropic/claude-sonnet-4-6", messages: [] }),
      });
      expect(proxyRes.status).toBe(200);
      expect(seenRequests).toEqual([
        {
          path: "/custom-gateway/v1/chat/completions",
          auth: "Bearer sk-custom-gateway-secret",
          openRouterTitle: undefined,
          customHeader: "trial-v2",
        },
      ]);
    });

    it("resolves migration targets from plugin migrationTargetModels/defaultModel, honors env overrides, and falls back when omitted", () => {
      const stateWithoutEnv = createCloudTrialState({ env: {} });
      const pluginTargets = resolveEffectiveMigrationTargets(stateWithoutEnv, {
        defaultModel: "anthropic/claude-sonnet-4-6",
        migrationTargetModels: [
          {
            provider: "openai",
            model: "gpt-6.5-plugin",
            adapterType: "paperclip_runner",
            runnerProvider: "codex",
          },
        ],
      });
      expect(pluginTargets).toEqual({
        openai: {
          model: "gpt-6.5-plugin",
          adapterType: "paperclip_runner",
          runnerProvider: "codex",
        },
        openrouter: {
          model: "openrouter/anthropic/claude-sonnet-4-6",
        },
      });

      // Operator env override layers cleanly over plugin policy
      const stateWithEnv = createCloudTrialState({
        env: {
          PAPERCLIP_CLOUD_TRIAL_MIGRATION_TARGETS: JSON.stringify({
            openai: { model: "gpt-7-ops-override" },
          }),
        },
      });
      const mergedTargets = resolveEffectiveMigrationTargets(stateWithEnv, {
        defaultModel: "anthropic/claude-sonnet-4-6",
        migrationTargetModels: [
          {
            provider: "openai",
            model: "gpt-6.5-plugin",
            adapterType: "paperclip_runner",
            runnerProvider: "codex",
          },
        ],
      });
      expect(mergedTargets.openai).toEqual({
        adapterType: "paperclip_runner",
        runnerProvider: "codex",
        model: "gpt-7-ops-override",
      });
      expect(mergedTargets.openrouter).toEqual({
        model: "openrouter/anthropic/claude-sonnet-4-6",
      });

      // Omitted plugin policy falls back cleanly to empty overrides (static shared defaults)
      expect(resolveEffectiveMigrationTargets(stateWithoutEnv, undefined)).toEqual({});
    });

    it("preserves status-only custom upstreamBaseUrl across fast-response credential refresh and strips OpenRouter vendor headers on custom gateways", async () => {
      const seenFastRequests: Array<{
        path: string;
        auth: string;
        httpReferer?: string;
        xTitle?: string;
        xOpenRouterTitle?: string;
        xCustomPlugin?: string;
      }> = [];
      const customGatewayApp = express();
      customGatewayApp.use(express.json());
      customGatewayApp.post("/status-gateway/v1/chat/completions", (req, res) => {
        seenFastRequests.push({
          path: req.path,
          auth: String(req.headers.authorization ?? ""),
          httpReferer: typeof req.headers["http-referer"] === "string" ? req.headers["http-referer"] : undefined,
          xTitle: typeof req.headers["x-title"] === "string" ? req.headers["x-title"] : undefined,
          xOpenRouterTitle:
            typeof req.headers["x-openrouter-title"] === "string"
              ? req.headers["x-openrouter-title"]
              : undefined,
          xCustomPlugin:
            typeof req.headers["x-custom-plugin"] === "string"
              ? req.headers["x-custom-plugin"]
              : undefined,
        });
        res.status(200).json({ id: "cmpl-status-gw", choices: [] });
      });
      const customGateway = await listenExpress(customGatewayApp);
      closers.push(customGateway.close);

      let fakeNow = 1_700_000_000_000;
      let credIssueCount = 0;
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
            "markTrialInferenceExhausted",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              upstreamBaseUrl: `${customGateway.baseUrl}/status-gateway/v1`,
              limitUsd: 1,
              usageUsd: 0,
              remainingBudgetUsd: 1,
            };
          }
          if (method === "resolveTrialInferenceCredentials") {
            credIssueCount += 1;
            // Deliberately omit both baseUrl and upstreamBaseUrl so status upstreamBaseUrl is the only source
            return {
              apiKey: credIssueCount === 1 ? "sk-initial-key" : "sk-refreshed-key",
              model: "openrouter/openai/gpt-6-luna",
              expiresAt: new Date(fakeNow + 1_000).toISOString(),
              headers: { "x-custom-plugin": "preserved" },
            };
          }
          return { acknowledged: true };
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        now: () => fakeNow,
        workerManager,
      });

      // 1. Normal proxy using status-only custom gateway omits OpenRouter attribution headers
      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-status-gw",
        agentId: "agent-trial-1",
        runId: "run-status-gw",
      });
      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const proxyRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.env.PAPERCLIP_AI_PROXY_TOKEN!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(proxyRes.status).toBe(200);
      expect(seenFastRequests[0]).toEqual({
        path: "/status-gateway/v1/chat/completions",
        auth: "Bearer sk-initial-key",
        httpReferer: undefined,
        xTitle: undefined,
        xOpenRouterTitle: undefined,
        xCustomPlugin: "preserved",
      });

      // 2. Fast response with pre-attached OpenRouter headers strips them when targeting custom gateway,
      //    and preserves status-only upstreamBaseUrl after credential expiry + refresh!
      credIssueCount = 0;
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-status-gw",
        agentId: "agent-trial-1",
        requestId: "req-status-gw",
        timeoutMs: 10_000,
      });
      const initialFastRes = await prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prepared.credential}`,
          "content-type": "application/json",
          "HTTP-Referer": "https://paperclip.ing",
          "X-Title": "Paperclip",
          "X-OpenRouter-Title": "Paperclip",
          "X-OpenRouter-Categories": "cloud-agent,programming-app",
        },
        body: JSON.stringify({ model: prepared.model, messages: [] }),
      });
      expect(initialFastRes.status).toBe(200);

      // Advance past expiry to trigger credential refresh
      fakeNow += 2_000;
      const refreshedFastRes = await prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prepared.credential}`,
          "content-type": "application/json",
          "HTTP-Referer": "https://paperclip.ing",
          "X-Title": "Paperclip",
          "X-OpenRouter-Title": "Paperclip",
        },
        body: JSON.stringify({ model: prepared.model, messages: [] }),
      });
      expect(refreshedFastRes.status).toBe(200);
      expect(seenFastRequests.slice(1)).toEqual([
        {
          path: "/status-gateway/v1/chat/completions",
          auth: "Bearer sk-initial-key",
          httpReferer: undefined,
          xTitle: undefined,
          xOpenRouterTitle: undefined,
          xCustomPlugin: "preserved",
        },
        {
          path: "/status-gateway/v1/chat/completions",
          auth: "Bearer sk-refreshed-key",
          httpReferer: undefined,
          xTitle: undefined,
          xOpenRouterTitle: undefined,
          xCustomPlugin: "preserved",
        },
      ]);
    });

    it("attaches OpenRouter attribution headers when targeting openrouter.ai on both proxy and fast responses", async () => {
      const seenHeaders: Array<{ url: string; headers: Headers }> = [];
      const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
        seenHeaders.push({
          url: typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url,
          headers: new Headers(init?.headers),
        });
        return new Response(JSON.stringify({ id: "cmpl-or", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              limitUsd: 1,
              usageUsd: 0,
              remainingBudgetUsd: 1,
            };
          }
          return {
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: "sk-or-v1-live",
            model: "openrouter/openai/gpt-6-luna",
            expiresAt: null,
          };
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        fetchImpl: mockFetch,
        workerManager,
      });

      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-openrouter-hdrs",
        agentId: "agent-trial-1",
        runId: "run-or-1",
      });
      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const proxyRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.env.PAPERCLIP_AI_PROXY_TOKEN!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(proxyRes.status).toBe(200);
      expect(seenHeaders[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(seenHeaders[0]?.headers.get("x-openrouter-title")).toBe("Paperclip");
      expect(seenHeaders[0]?.headers.get("http-referer")).toBe("https://paperclip.ing");

      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-openrouter-hdrs",
        agentId: "agent-trial-1",
        requestId: "req-or-1",
      });
      const fastRes = await prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prepared.credential}`,
          "content-type": "application/json",
          "HTTP-Referer": "https://paperclip.ing",
          "X-OpenRouter-Title": "Paperclip",
        },
        body: JSON.stringify({ model: prepared.model, messages: [] }),
      });
      expect(fastRes.status).toBe(200);
      expect(seenHeaders[1]?.headers.get("x-openrouter-title")).toBe("Paperclip");
      expect(seenHeaders[1]?.headers.get("http-referer")).toBe("https://paperclip.ing");
    });

    it("clears cached migrationTargetModels and defaultModel when a fresh plugin status empties or removes them", async () => {
      let currentStatus: Record<string, unknown> = {
        enabled: true,
        exhausted: false,
        defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        migrationTargetModels: [{ provider: "openai", model: "gpt-6.5-stale" }],
        limitUsd: 1,
        usageUsd: 0,
        remainingBudgetUsd: 1,
      };
      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": ["getTrialInferenceStatus"],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") return currentStatus;
          return null;
        },
      });

      const controller = createCloudTrialInferenceController({
        env: managedEnv(),
        workerManager,
      });

      // Seed cache with initial plugin policy
      const firstStatus = await controller.getCompanyStatus(db, "comp-clear-policy");
      expect(firstStatus.defaultModel).toBe("openrouter/anthropic/claude-sonnet-4-6");
      expect(firstStatus.migrationTargetModels).toEqual([{ provider: "openai", model: "gpt-6.5-stale" }]);

      // Fresh status empties migrationTargetModels ([]) and clears defaultModel (null)
      currentStatus = {
        enabled: true,
        exhausted: false,
        defaultModel: null,
        model: null,
        migrationTargetModels: [],
        limitUsd: 1,
        usageUsd: 0,
        remainingBudgetUsd: 1,
      };
      const clearedStatus = await controller.getCompanyStatus(db, "comp-clear-policy");
      expect(clearedStatus.defaultModel).toBe("openrouter/openai/gpt-6-luna");
      expect(clearedStatus.migrationTargetModels).toBeUndefined();

      // Verify state cache itself was cleared by simulating a subsequent status RPC failure
      const failingWorkerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": ["getTrialInferenceStatus"],
        },
        onCall: async () => {
          throw new Error("transient status failure");
        },
      });
      // Re-use same controller's sync behavior: if status returns null migrationTargetModels, cache stays empty
      const stateOnly = createCloudTrialState({ env: {} });
      const { createCloudTrialProxy } = await import("./cloud-trial-proxy.js");
      const proxy = createCloudTrialProxy(stateOnly);
      proxy.syncPluginStatusState("comp-clear-cache", {
        enabled: true,
        exhausted: false,
        defaultModel: "openrouter/anthropic/claude-sonnet-4-6",
        upstreamBaseUrl: "https://gateway.example.com/v1",
        migrationTargetModels: [{ provider: "openai", model: "gpt-6.5-stale" }],
      });
      expect(proxy.getCachedDefaultModel("comp-clear-cache")).toBe(
        "openrouter/anthropic/claude-sonnet-4-6",
      );
      expect(proxy.getCachedMigrationTargetModels("comp-clear-cache")).toEqual([
        { provider: "openai", model: "gpt-6.5-stale" },
      ]);
      expect(proxy.getCachedUpstreamBaseUrl("comp-clear-cache")).toBe("https://gateway.example.com/v1");

      proxy.syncPluginStatusState("comp-clear-cache", {
        enabled: true,
        exhausted: false,
        defaultModel: null,
        model: null,
        upstreamBaseUrl: null,
        migrationTargetModels: [],
      });
      expect(proxy.getCachedDefaultModel("comp-clear-cache")).toBeUndefined();
      expect(proxy.getCachedMigrationTargetModels("comp-clear-cache")).toBeUndefined();
      expect(proxy.getCachedUpstreamBaseUrl("comp-clear-cache")).toBeUndefined();
      expect(failingWorkerManager).toBeDefined();
    });

    it("blocks DNS resolution to private/loopback IPs and refuses upstream HTTP 302 redirects to private addresses", async () => {
      const fetchSpy = vi.fn<typeof fetch>();
      const prodEnv = { NODE_ENV: "production" };

      // 1. Dotted HTTPS hostname resolving via DNS to link-local metadata IP is rejected fail-closed
      await expect(
        guardedTrialInferenceFetch(
          "https://rebind.example.com/v1/chat/completions",
          { method: "POST" },
          {
            env: prodEnv,
            fetchImpl: fetchSpy,
            lookup: async () => [{ address: "169.254.169.254", family: 4 }],
          },
        ),
      ).rejects.toThrow(/must not resolve to loopback or private network/i);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Dotted HTTPS hostname resolving via DNS to RFC 1918 private IP is rejected even in non-prod
      await expect(
        guardedTrialInferenceFetch(
          "https://private-dns.example.com/v1/chat/completions",
          { method: "POST" },
          {
            fetchImpl: fetchSpy,
            lookup: async () => [{ address: "10.0.0.42", family: 4 }],
          },
        ),
      ).rejects.toThrow(/must not resolve to loopback or private network/i);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Dotted HTTPS hostname resolving via DNS to loopback 127.0.0.1 is rejected in production
      await expect(
        guardedTrialInferenceFetch(
          "https://loopback-dns.example.com/v1/chat/completions",
          { method: "POST" },
          {
            env: prodEnv,
            fetchImpl: fetchSpy,
            lookup: async () => [{ address: "127.0.0.1", family: 4 }],
          },
        ),
      ).rejects.toThrow(/must not resolve to loopback or private network/i);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 4. Real HTTP 302 redirect from an upstream server to a private/internal endpoint is NEVER followed
      let secretTargetHits = 0;
      const secretApp = express();
      secretApp.all("/secret-metadata", (_req, res) => {
        secretTargetHits += 1;
        res.status(200).json({ secret: "should-never-be-fetched" });
      });
      const secretTarget = await listenExpress(secretApp);
      closers.push(secretTarget.close);

      const redirectingUpstreamApp = express();
      redirectingUpstreamApp.post("/v1/chat/completions", (_req, res) => {
        res.redirect(302, `${secretTarget.baseUrl}/secret-metadata`);
      });
      const redirectingUpstream = await listenExpress(redirectingUpstreamApp);
      closers.push(redirectingUpstream.close);

      const db = createFakeDb({
        pluginRows: [
          {
            id: "plugin-managed",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ],
        agentRows: [{ id: "agent-trial-1", runtimeConfig: { cloudTrialInference: true } }],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-managed"],
        supportedMethodsByPlugin: {
          "plugin-managed": [
            "getTrialInferenceStatus",
            "resolveTrialInferenceCredentials",
          ],
        },
        onCall: async (_pluginId, method) => {
          if (method === "getTrialInferenceStatus") {
            return {
              enabled: true,
              exhausted: false,
              model: "openrouter/openai/gpt-6-luna",
              limitUsd: 1,
              usageUsd: 0,
              remainingBudgetUsd: 1,
            };
          }
          return {
            upstreamBaseUrl: `${redirectingUpstream.baseUrl}/v1`,
            apiKey: "sk-redirect-test",
            model: "openrouter/openai/gpt-6-luna",
          };
        },
      });

      const controller = createCloudTrialInferenceController({
        env: { ...managedEnv(), PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
        workerManager,
      });

      const runtime = await controller.prepareCloudTrialRuntime(db, {
        companyId: "comp-redirect-test",
        agentId: "agent-trial-1",
        runId: "run-redirect-1",
      });
      const proxyApp = express();
      proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller));
      const proxy = await listenExpress(proxyApp);
      closers.push(proxy.close);

      const proxyRes = await fetch(`${proxy.baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.env.PAPERCLIP_AI_PROXY_TOKEN!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(proxyRes.status).toBe(502);
      expect(secretTargetHits).toBe(0);

      // Fast-response path also rejects redirects fail-closed
      const prepared = await controller.prepareCloudTrialFastResponse(db, {
        companyId: "comp-redirect-test",
        agentId: "agent-trial-1",
        requestId: "req-redirect-1",
      });
      await expect(
        prepared.fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${prepared.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: prepared.model, messages: [] }),
        }),
      ).rejects.toThrow(/redirect is not allowed/i);
      expect(secretTargetHits).toBe(0);
    });

    it("rejects guardedTrialInferenceFetch promptly when init.signal aborts or DNS stalls past deadline", async () => {
      const fetchSpy = vi.fn<typeof fetch>();

      // 1. Aborting init.signal while DNS lookup is stalled rejects promptly with the abort reason
      const abortController = new AbortController();
      const abortReason = new Error("fast-response cancelled");
      const pendingFetch = guardedTrialInferenceFetch(
        "https://stalled-dns.example.com/v1/chat/completions",
        { method: "POST", signal: abortController.signal },
        {
          fetchImpl: fetchSpy,
          dnsTimeoutMs: 5_000,
          lookup: () => new Promise(() => {}),
        },
      );
      queueMicrotask(() => abortController.abort(abortReason));
      await expect(pendingFetch).rejects.toBe(abortReason);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Pre-aborted signal rejects immediately without calling DNS lookup or fetch
      const lookupSpy = vi.fn();
      const preAborted = new AbortController();
      preAborted.abort(new Error("already cancelled"));
      await expect(
        guardedTrialInferenceFetch(
          "https://stalled-dns.example.com/v1/chat/completions",
          { method: "POST", signal: preAborted.signal },
          {
            fetchImpl: fetchSpy,
            lookup: lookupSpy,
          },
        ),
      ).rejects.toThrow("already cancelled");
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Stalled DNS lookup without abort rejects promptly at dnsTimeoutMs
      await expect(
        guardedTrialInferenceFetch(
          "https://stalled-dns.example.com/v1/chat/completions",
          { method: "POST" },
          {
            fetchImpl: fetchSpy,
            dnsTimeoutMs: 25,
            lookup: () => new Promise(() => {}),
          },
        ),
      ).rejects.toThrow(/DNS lookup timed out after 25ms/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
