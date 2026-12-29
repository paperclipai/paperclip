import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import kubernetes from "../../../packages/plugins/sandbox-providers/kubernetes/src/manifest.js";
import {
  ensureBundledPlugins,
  resolveBundledPluginInstalls,
  type BundledPluginProvisionerDeps,
} from "../services/bundled-plugins.js";

const CATALOG_ROOT = "/app/packages/plugins";

describe("retired bundled plugin aliases and lease handover", () => {
  it("aliases retired azure-foundry auto-install keys to distribution byoc and hands over leases before retiring the legacy row", async () => {
    const byocDistribution = {
      key: "byoc",
      pluginKey: "paperclip-cloud.plugin-byoc",
      version: "0.1.0",
      directory: "byoc",
      digest: `sha256:${"a".repeat(64)}`,
      localPath: path.join(CATALOG_ROOT, "distribution/byoc"),
      entrypoints: { worker: "dist/worker.js" },
    };
    expect(
      resolveBundledPluginInstalls(["azure-foundry", "byoc"], {
        catalogRoot: CATALOG_ROOT,
        env: {},
        enforceCatalogRoot: true,
        distributionPlugins: [byocDistribution],
      }),
    ).toEqual([
      {
        key: "byoc",
        pluginKey: "paperclip-cloud.plugin-byoc",
        localPath: byocDistribution.localPath,
        distribution: byocDistribution,
      },
    ]);

    // When an image has no `byoc` distribution bundle, retired `azure-foundry` skips cleanly without crashing boot.
    expect(
      resolveBundledPluginInstalls(["azure-foundry"], {
        catalogRoot: CATALOG_ROOT,
        env: {},
        enforceCatalogRoot: true,
        distributionPlugins: [],
      }),
    ).toEqual([]);

    const byocManifest: PaperclipPluginManifestV1 = {
      ...kubernetes,
      id: "paperclip-cloud.plugin-byoc",
      version: "0.1.0",
      environmentDrivers: [
        {
          driverKey: "azure-foundry",
          kind: "sandbox_provider",
          displayName: "Azure Foundry (Hosted Agents & BYO AKS)",
          configSchema: { type: "object" },
        },
      ],
    };

    const callOrder: string[] = [];
    const handoverSandboxProviderState = vi.fn(async () => {
      callOrder.push("handover");
      return { leasesUpdated: 1, creationOperationsUpdated: 1 };
    });
    const updateStatus = vi.fn(async (id: string, input: { status: "ready" | "uninstalled"; lastError: string | null }) => {
      callOrder.push(`updateStatus:${id}:${input.status}`);
      return undefined;
    });
    const rows = new Map([
      [
        "paperclip.azure-foundry-sandbox-provider",
        {
          id: "legacy-foundry-id",
          pluginKey: "paperclip.azure-foundry-sandbox-provider",
          status: "ready",
          version: "0.1.0",
          manifestJson: { ...byocManifest, id: "paperclip.azure-foundry-sandbox-provider" },
        },
      ],
      [
        "paperclip-cloud.plugin-byoc",
        {
          id: "byoc-id",
          pluginKey: "paperclip-cloud.plugin-byoc",
          status: "ready",
          version: "0.1.0",
          manifestJson: byocManifest,
          packagePath: byocDistribution.localPath,
        },
      ],
    ]);

    const deps: BundledPluginProvisionerDeps = {
      registry: {
        getByKey: vi.fn(async (pluginKey: string) => rows.get(pluginKey) ?? null),
        update: vi.fn(async () => undefined),
        updateStatus,
      },
      loader: {
        installPlugin: vi.fn(async () => ({ manifest: { id: "paperclip-cloud.plugin-byoc" } })),
        loadManifest: vi.fn(async () => byocManifest),
      },
      lifecycle: {
        load: vi.fn(async () => undefined),
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
      bundleManifestExists: () => true,
      handoverSandboxProviderState,
    };

    await ensureBundledPlugins(
      [
        {
          key: "byoc",
          pluginKey: "paperclip-cloud.plugin-byoc",
          localPath: byocDistribution.localPath,
          distribution: byocDistribution,
        },
      ],
      deps,
      { reinstallUninstalled: true },
    );

    expect(handoverSandboxProviderState).toHaveBeenCalledWith({
      driverKey: "azure-foundry",
      fromPluginId: "legacy-foundry-id",
      fromPluginKey: "paperclip.azure-foundry-sandbox-provider",
      toPluginId: "byoc-id",
      toPluginKey: "paperclip-cloud.plugin-byoc",
    });
    expect(updateStatus).toHaveBeenCalledWith("legacy-foundry-id", {
      status: "uninstalled",
      lastError: null,
    });
    expect(callOrder).toEqual(["handover", "updateStatus:legacy-foundry-id:uninstalled"]);
  });
});
