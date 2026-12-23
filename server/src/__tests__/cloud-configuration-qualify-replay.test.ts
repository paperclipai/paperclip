import { instanceSettings, plugins } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudConfigurationMigrationService, type CloudConfigurationDb } from "../services/cloud-configuration-migration.js";

vi.mock("../services/cloud-runtime-config.js", () => ({
  cloudRuntimeConfigService: () => ({ inspectStored: async () => ({ version: 1, revision: 1, config: {} }) }),
  readLegacyCloudRuntimeConfig: async () => null,
}));
vi.mock("../services/cloud-package-qualification.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/cloud-package-qualification.js")>()),
  inspectCloudPackages: async () => ({ blockers: [], packages: [], packageEvidenceDigest: "sha256:packages", packageInspectionDurationMs: 1 }),
}));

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
const managedEnv = { PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-fixture" };

function droppedConnectionError(query: string) {
  const cause = Object.assign(new Error("write CONNECTION_CLOSED pooled-db-host:5432"), { code: "CONNECTION_CLOSED" });
  return new Error(`Failed query: ${query}\nparams: adapter-settings:v1,1`, { cause });
}

type ReadKind = "adapterSettings" | "plugins";
let failures: Record<ReadKind, unknown[]>;
let reads: Record<ReadKind, number>;

function query(table: unknown, fields?: Record<string, unknown>) {
  const kind: ReadKind | null = table === plugins ? "plugins"
    : table === instanceSettings && fields && "general" in fields ? "adapterSettings" : null;
  const resolve = async () => {
    if (kind) {
      reads[kind] += 1;
      const failure = failures[kind].shift();
      if (failure) throw failure;
    }
    if (kind === "plugins") return [];
    if (kind === "adapterSettings") return [{ general: { version: 1, revision: 1, disabledTypes: [] } }];
    if (fields) return [{ id: "configuration" }];
    return [{ id: "receipt", general: structuredClone(receipt) }];
  };
  const chain = {
    where: () => chain, orderBy: () => chain, limit: () => chain, for: () => resolve(),
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => resolve().then(onFulfilled, onRejected),
  };
  return chain;
}

const db = {
  select: (fields?: Record<string, unknown>) => ({ from: (table: unknown) => query(table, fields) }),
  update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "receipt" }] }) }) }),
  insert: () => { throw new Error("unexpected insert"); },
  transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
} as unknown as CloudConfigurationDb;

function qualify() {
  return cloudConfigurationMigrationService(db, { runtimeEnv: managedEnv }).qualify({ installs: [], loadManifest: async () => null });
}

beforeEach(() => {
  failures = { adapterSettings: [], plugins: [] };
  reads = { adapterSettings: 0, plugins: 0 };
});

describe("cloud configuration qualification reads", () => {
  it("replays the adapter settings read after a dropped pooled connection", async () => {
    failures.adapterSettings.push(droppedConnectionError('select "general" from "instance_settings"'));

    await expect(qualify()).resolves.toMatchObject({ configurationPackagesEligible: true, blockers: [] });
    // One dropped read, its replay, then the locked read inside the transaction.
    expect(reads.adapterSettings).toBe(3);
  });

  it("replays the plugin registration snapshot after a dropped pooled connection", async () => {
    failures.plugins.push(droppedConnectionError('select "plugin_key" from "plugins"'));

    await expect(qualify()).resolves.toMatchObject({ configurationPackagesEligible: true, blockers: [] });
    expect(reads.plugins).toBe(3);
  });

  it("propagates a persistent connection failure after the replay budget", async () => {
    const error = droppedConnectionError('select "general" from "instance_settings"');
    failures.adapterSettings.push(error, error, error);

    await expect(qualify()).rejects.toBe(error);
    expect(reads.adapterSettings).toBe(3);
  });

  it("does not replay a failure that is not a connection failure", async () => {
    const error = new Error('Failed query: select "general" from "instance_settings"', {
      cause: Object.assign(new Error("permission denied for table instance_settings"), { code: "42501" }),
    });
    failures.adapterSettings.push(error);

    await expect(qualify()).rejects.toBe(error);
    expect(reads.adapterSettings).toBe(1);
  });
});
