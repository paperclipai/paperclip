import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyPendingMigrations, closeRegisteredClients, createDb, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { pluginLoader } from "../services/plugin-loader.js";
import { pluginLifecycleManager } from "../services/plugin-lifecycle.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import {
  ensureLocalPluginAutoInstalls,
  parseLocalPluginAutoInstallPaths,
} from "../services/local-plugin-autoinstall.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("parseLocalPluginAutoInstallPaths", () => {
  it("splits on ':' and drops blanks and repeats", () => {
    expect(parseLocalPluginAutoInstallPaths({})).toEqual([]);
    expect(parseLocalPluginAutoInstallPaths({ PAPERCLIP_LOCAL_PLUGIN_AUTOINSTALL: " /a : :/b:/a:relative " }))
      .toEqual(["/a", "/b", "relative"]);
  });
});

const roots: string[] = [];
function pluginFolder(id: string, version = "1.0.0"): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "local-plugin-")));
  roots.push(root);
  const manifest: PaperclipPluginManifestV1 = {
    id, apiVersion: 1, version, displayName: id, description: "Local plugin fixture", author: "Fixture",
    categories: ["automation"], capabilities: ["issues.read"], entrypoints: { worker: "dist/worker.js" },
  };
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: `${id}-plugin`, version, type: "module", paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
  }));
  writeFileSync(path.join(root, "dist", "manifest.js"), `export default ${JSON.stringify(manifest)};`);
  writeFileSync(path.join(root, "dist", "worker.js"), "export {};\n");
  return root;
}

const externalDatabaseUrl = process.env.PAPERCLIP_BUNDLED_PLUGIN_TEST_DATABASE_URL?.trim();
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("ensureLocalPluginAutoInstalls in PostgreSQL", () => {
  let database: { connectionString: string; cleanup: () => Promise<void> | void };
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      database = { connectionString: externalDatabaseUrl, cleanup: () => closeRegisteredClients(externalDatabaseUrl) };
    } else {
      database = await startEmbeddedPostgresTestDatabase("local-plugin-autoinstall-");
    }
    db = createDb(database.connectionString);
  }, 90_000);
  afterEach(async () => {
    await db.delete(plugins);
  });
  afterAll(async () => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    await database?.cleanup();
  });

  function boot(paths: string[]) {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const registry = pluginRegistryService(db);
    const loader = pluginLoader(db, { enableLocalFilesystem: false, enableNpmDiscovery: false });
    const lifecycle = pluginLifecycleManager(db);
    return { logger, done: ensureLocalPluginAutoInstalls(paths, { registry, loader, lifecycle, logger }) };
  }

  async function rows() {
    return (await db.select().from(plugins)).sort((a, b) => a.pluginKey.localeCompare(b.pluginKey));
  }

  it("installs each folder as ready on an empty database and skips bad entries", async () => {
    const first = pluginFolder("rob.fixture-one");
    const second = pluginFolder("rob.fixture-two");
    const { logger, done } = boot([first, "relative/path", path.join(first, "missing"), second]);
    await done;
    expect((await rows()).map((row) => [row.pluginKey, row.status, row.packagePath]))
      .toEqual([["rob.fixture-one", "ready", first], ["rob.fixture-two", "ready", second]]);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("changes nothing when the plugins are already ready at the same version", async () => {
    const paths = [pluginFolder("rob.fixture-one"), pluginFolder("rob.fixture-two")];
    await boot(paths).done;
    const before = await rows();
    const { logger, done } = boot(paths);
    await done;
    expect(await rows()).toEqual(before);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("updates the stored manifest on a new version and moves error back to ready", async () => {
    const folder = pluginFolder("rob.fixture-one");
    await boot([folder]).done;
    const registry = pluginRegistryService(db);
    const [row] = await rows();
    await registry.updateStatus(row!.id, { status: "error", lastError: "init timed out" });
    const next = pluginFolder("rob.fixture-one", "1.1.0");
    await boot([next]).done;
    const [after] = await rows();
    expect([after!.id, after!.version, after!.manifestJson.version, after!.status, after!.lastError])
      .toEqual([row!.id, "1.1.0", "1.1.0", "ready", null]);
  });

  it("leaves an uninstalled plugin alone", async () => {
    const folder = pluginFolder("rob.fixture-one");
    await boot([folder]).done;
    const [row] = await rows();
    await pluginRegistryService(db).updateStatus(row!.id, { status: "uninstalled" });
    const before = await rows();
    await boot([folder]).done;
    expect(await rows()).toEqual(before);
  });
});
