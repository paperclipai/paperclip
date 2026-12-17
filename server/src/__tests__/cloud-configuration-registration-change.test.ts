import { instanceSettings, plugins } from "@paperclipai/db";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudConfigurationMigrationService, type CloudConfigurationDb } from "../services/cloud-configuration-migration.js";

vi.mock("../services/adapter-settings.js", () => ({
  adapterSettingsService: () => ({ inspectStored: async () => ({ revision: 1, disabledTypes: [] }) }),
  readLegacyAdapterSettings: async () => null,
}));
vi.mock("../services/cloud-runtime-config.js", () => ({
  cloudRuntimeConfigService: () => ({ inspectStored: async () => ({ revision: 1, config: {} }) }),
  readLegacyCloudRuntimeConfig: async () => null,
}));
vi.mock("../services/cloud-package-qualification.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/cloud-package-qualification.js")>()),
  inspectCloudPackages: async (input: { loadManifest: (root: string) => Promise<unknown> }) => {
    await input.loadManifest("/catalog/plugin-sandbox");
    return { blockers: [], packages: [], packageEvidenceDigest: "sha256:packages", packageInspectionDurationMs: 1 };
  },
}));

type PluginRow = { pluginKey: string; packageName: string; version: string; manifestJson: unknown; status: string };
const sandbox: PluginRow = {
  pluginKey: "paperclip.sandbox", packageName: "@paperclipai/plugin-sandbox", version: "1.2.0",
  manifestJson: { id: "paperclip.sandbox", version: "1.2.0" }, status: "installed",
};
const receipt = {
  version: 1, revision: 0,
  migration: {
    completedAt: "2026-12-15T21:40:20.000Z",
    adapter: { authority: "database", sourceDigest: "sha256:a", importedRevision: 1 },
    config: { authority: "database", sourceDigest: "sha256:c", importedRevision: 1 },
    externalRegistrations: { sourceLocatorDigest: "sha256:l", sourceDigest: "sha256:s", state: "missing", adapterTypes: [], blocker: null },
  },
  qualification: null, lastPackageMismatch: null,
};

let rows: PluginRow[] = [];

function query(table: unknown, fields?: Record<string, unknown>) {
  const resolve = () => {
    if (table === instanceSettings) return [{ id: "receipt", general: structuredClone(receipt) }];
    if (table !== plugins) return [];
    const keys = fields ? Object.keys(fields) : Object.keys(sandbox);
    return rows.filter((row) => row.status !== "uninstalled").map((row) => Object.fromEntries(keys.map((key) => [key, row[key as keyof PluginRow]])));
  };
  const chain = {
    where: () => chain, orderBy: () => chain, for: async () => resolve(),
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
  };
  return chain;
}

const db = {
  select: (fields?: Record<string, unknown>) => ({ from: (table: unknown) => query(table, fields) }),
  update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "receipt" }] }) }) }),
  insert: () => { throw new Error("unexpected insert"); },
  transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
} as unknown as CloudConfigurationDb;

async function qualifyWhile(change: () => void) {
  const service = cloudConfigurationMigrationService(db, { runtimeEnv: { PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-fixture" } });
  const result = await service.qualify({ installs: [], loadManifest: async () => { change(); return null; } });
  return result.blockers.map((blocker) => blocker.code);
}

beforeEach(() => { rows = [{ ...sandbox }]; });

it("qualifies when startup activation changes only plugin status during image inspection", async () => {
  await expect(qualifyWhile(() => { rows[0]!.status = "ready"; })).resolves.not.toContain("configuration_changed_during_inspection");
  rows = [{ ...sandbox, status: "ready" }];
  await expect(qualifyWhile(() => { rows[0]!.status = "error"; })).resolves.not.toContain("configuration_changed_during_inspection");
});

it("blocks when a registration identity changes or is uninstalled during image inspection", async () => {
  await expect(qualifyWhile(() => { rows[0]!.version = "1.3.0"; })).resolves.toContain("configuration_changed_during_inspection");
  rows = [{ ...sandbox }];
  await expect(qualifyWhile(() => { rows[0]!.manifestJson = { id: "paperclip.sandbox", version: "1.2.0", description: "new" }; })).resolves.toContain("configuration_changed_during_inspection");
  rows = [{ ...sandbox }];
  await expect(qualifyWhile(() => { rows[0]!.status = "uninstalled"; })).resolves.toContain("configuration_changed_during_inspection");
});
