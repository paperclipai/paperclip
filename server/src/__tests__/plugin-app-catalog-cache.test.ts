import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, plugins, type Db } from "@paperclipai/db";
import {
  getConnectableAppDefinition,
  pluginAppSlug,
  pluginManifestV1Schema,
  setPluginAppDefinitions,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { loadPluginAppCatalog } from "../services/plugin-app-catalog.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

function makePluginManifest(pluginKey: string, displayName: string): PaperclipPluginManifestV1 {
  return pluginManifestV1Schema.parse({
    id: pluginKey,
    apiVersion: 1,
    version: "1.0.0",
    displayName,
    description: `${displayName} tools`,
    author: "Tests",
    categories: ["connector"],
    capabilities: ["agent.tools.register"],
    entrypoints: { worker: "worker.js" },
    tools: [
      {
        name: "ping",
        displayName: "Ping",
        description: `${displayName} ping`,
        parametersSchema: { type: "object" },
      },
    ],
  }) as PaperclipPluginManifestV1;
}

describeDatabase("loadPluginAppCatalog SQL-digest cache and in-flight coalescing", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: Db;
  let siblingDb: Db;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-plugin-catalog-cache-");
    db = createDb(temp.connectionString);
    siblingDb = createDb(temp.connectionString);
  }, 60_000);

  afterAll(async () => {
    await temp?.cleanup();
  });

  afterEach(async () => {
    setPluginAppDefinitions([]);
    await db.delete(plugins);
  });

  it("coalesces concurrent loads, skips manifestJson on warm reads, and freezes cached definitions", async () => {
    const pluginKey = `example.warm-${randomUUID().slice(0, 8)}`;
    const slug = pluginAppSlug(pluginKey, "default");
    await db.insert(plugins).values({
      pluginKey,
      packageName: `@test/${pluginKey}`,
      version: "1.0.0",
      manifestJson: makePluginManifest(pluginKey, "Warm Alpha"),
      status: "ready",
    });

    const selectedFieldSets: Array<string[]> = [];
    const originalSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      selectedFieldSets.push(fields ? Object.keys(fields).sort() : []);
      return originalSelect(fields as never);
    }) as typeof db.select);

    try {
      const [c1, c2, c3] = await Promise.all([
        loadPluginAppCatalog(db),
        loadPluginAppCatalog(db),
        loadPluginAppCatalog(db),
      ]);

      expect(c1).toBe(c2);
      expect(c2).toBe(c3);
      expect(c1.definitions.map((d) => d.slug)).toEqual([slug]);
      expect(c1.isAvailable(slug)).toBe(true);
      expect(getConnectableAppDefinition(slug)?.name).toBe("Warm Alpha");
      expect(selectedFieldSets).toEqual([
        ["manifestDigest", "pluginKey", "status"],
        ["manifestDigest", "manifestJson", "pluginKey", "status"],
      ]);

      expect(Object.isFrozen(c1)).toBe(true);
      expect(Object.isFrozen(c1.definitions)).toBe(true);
      expect(Object.isFrozen(c1.definitions[0])).toBe(true);
      expect(() => {
        (c1.definitions as unknown[]).push({});
      }).toThrow(TypeError);

      selectedFieldSets.length = 0;
      const warm = await loadPluginAppCatalog(db);
      expect(warm).toBe(c1);
      expect(selectedFieldSets).toEqual([["manifestDigest", "pluginKey", "status"]]);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("reflects registry status changes and sibling-connection SQL updates immediately with zero staleness", async () => {
    const pluginKey = `example.sync-${randomUUID().slice(0, 8)}`;
    const slug = pluginAppSlug(pluginKey, "default");
    const [inserted] = await db.insert(plugins).values({
      pluginKey,
      packageName: `@test/${pluginKey}`,
      version: "1.0.0",
      manifestJson: makePluginManifest(pluginKey, "Sync V1"),
      status: "ready",
    }).returning();

    const initial = await loadPluginAppCatalog(db);
    expect(initial.isAvailable(slug)).toBe(true);
    expect(getConnectableAppDefinition(slug)?.name).toBe("Sync V1");

    await pluginRegistryService(db).updateStatus(inserted.id, { status: "disabled" });
    const afterRegistryDisable = await loadPluginAppCatalog(db);
    expect(afterRegistryDisable.isAvailable(slug)).toBe(false);
    expect(getConnectableAppDefinition(slug)).toBeNull();

    await siblingDb
      .update(plugins)
      .set({
        status: "ready",
        manifestJson: makePluginManifest(pluginKey, "Sync V2"),
      })
      .where(eq(plugins.id, inserted.id));

    const afterSiblingUpdate = await loadPluginAppCatalog(db);
    expect(afterSiblingUpdate.isAvailable(slug)).toBe(true);
    expect(afterSiblingUpdate.definitions.find((d) => d.slug === slug)?.name).toBe("Sync V2");
    expect(getConnectableAppDefinition(slug)?.name).toBe("Sync V2");

    await siblingDb.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, inserted.id));
    const afterSiblingDisable = await loadPluginAppCatalog(db);
    expect(afterSiblingDisable.isAvailable(slug)).toBe(false);
    expect(getConnectableAppDefinition(slug)).toBeNull();
  });

  it("evicts rejected in-flight loads immediately so subsequent calls retry cleanly", async () => {
    let shouldFail = true;
    let queryCount = 0;
    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => {
              queryCount += 1;
              if (shouldFail) throw new Error("transient db failure");
              return [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    await expect(loadPluginAppCatalog(mockDb)).rejects.toThrow("transient db failure");
    expect(queryCount).toBe(1);

    shouldFail = false;
    const recovered = await loadPluginAppCatalog(mockDb);
    expect(queryCount).toBe(2);
    expect(recovered.definitions).toEqual([]);
  });
});
