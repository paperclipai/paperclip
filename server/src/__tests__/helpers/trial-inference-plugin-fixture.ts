import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { plugins, type Db } from "@paperclipai/db";
import { FAST_RESPONSE_DEFAULT_MODEL } from "@paperclipai/shared";
import { vi } from "vitest";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../services/bundled-plugins.js";
import { createCloudTrialInferenceController } from "../../services/cloud-trial-inference.js";
import { distributionBundleDigest } from "../../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../../services/managed-config.js";
import type { PluginWorkerManager } from "../../services/plugin-worker-manager.js";

/**
 * Creates a temporary bundled distribution catalog containing a single
 * operator-managed plugin entry and returns the env vars required by
 * `isOperatorTrustedTrialInferencePlugin`.
 */
export async function createManagedTrialPluginEnv(
  catalogKey: string,
  pluginKey: string,
): Promise<{
  root: string;
  managedConfig: string;
  env: Record<string, string>;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "trial-inference-catalog-"));
  const directory = path.join(root, "distribution", catalogKey);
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
          key: catalogKey,
          pluginKey,
          version: "0.2.0",
          directory: catalogKey,
          digest: distributionBundleDigest(directory),
        },
      ],
    }),
  );

  const managedConfig = JSON.stringify({
    v: 1,
    mode: "cloud",
    catalogVersion: "1",
    features: {},
    plugins: {
      autoInstall: [catalogKey],
    },
  });

  return {
    root,
    managedConfig,
    env: {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: managedConfig,
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export interface SeedTrialInferencePluginOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fastResponseModel?: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  extraEnv?: Record<string, string>;
}

/**
 * Inserts a ready operator-managed `ai.trial.provide` plugin row, creates a
 * matching temporary distribution catalog, and returns the workerManager,
 * managed env, and trial controller.
 */
export async function seedTrialInferencePluginFixture(
  db: Db,
  opts: SeedTrialInferencePluginOptions = {},
) {
  const pluginId = randomUUID();
  const suffix = pluginId.slice(0, 8);
  const catalogKey = `trial-provider-${suffix}`;
  const pluginKey = `fixture.trial-provider-${suffix}`;
  const model = opts.model ?? "openrouter/openai/gpt-6-luna";
  const fastResponseModel = opts.fastResponseModel ?? FAST_RESPONSE_DEFAULT_MODEL;
  const baseUrl = (opts.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const apiKey = opts.apiKey ?? "sk-or-v1-test-trial-key";
  let exhausted = false;

  const catalog = await createManagedTrialPluginEnv(catalogKey, pluginKey);

  await db.insert(plugins).values({
    id: pluginId,
    pluginKey,
    packageName: `@fixture/${pluginKey}`,
    version: "0.2.0",
    status: "ready",
    manifestJson: {
      id: pluginKey,
      apiVersion: 1,
      version: "0.2.0",
      displayName: "Fixture Trial Provider",
      description: "Test trial inference provider",
      author: "Tests",
      categories: ["connector"],
      capabilities: ["ai.trial.provide"],
      entrypoints: { worker: "worker.js" },
    },
  });

  const workerManager = {
    isRunning: vi.fn((id: string) => id === pluginId),
    getWorker: vi.fn((id: string) =>
      id === pluginId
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
        return {
          enabled: true,
          exhausted,
          model,
          fastResponseModel,
          limitUsd: 1.0,
          usageUsd: exhausted ? 1.0 : 0.05,
          remainingBudgetUsd: exhausted ? 0 : 0.95,
        };
      }
      if (method === "resolveTrialInferenceCredentials") {
        if (exhausted) return null;
        const purpose = (params as { purpose?: string } | undefined)?.purpose;
        return {
          baseUrl,
          apiKey,
          model: purpose === "fast_response" ? fastResponseModel : model,
          expiresAt: null,
        };
      }
      if (method === "markTrialInferenceExhausted") {
        exhausted = true;
        return { acknowledged: true };
      }
      if (method === "notifyTrialAgentsMigrated") {
        return { acknowledged: true };
      }
      throw new Error(`Unexpected trial plugin RPC method: ${method}`);
    }),
  } as unknown as PluginWorkerManager;

  const env: Record<string, string> = {
    ...catalog.env,
    ...(opts.apiUrl ? { PAPERCLIP_API_URL: opts.apiUrl } : {}),
    ...(opts.extraEnv ?? {}),
  };

  const controller = createCloudTrialInferenceController({
    env,
    fetchImpl: opts.fetchImpl,
    workerManager,
  });

  return {
    pluginId,
    pluginKey,
    catalogKey,
    catalogRoot: catalog.root,
    managedConfig: catalog.managedConfig,
    env,
    workerManager,
    controller,
    cleanup: async () => {
      await db.delete(plugins).where(eq(plugins.id, pluginId));
      await catalog.cleanup();
    },
  };
}
