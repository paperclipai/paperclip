import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  listConfigs: vi.fn(async () => []),
  update: vi.fn(),
  updateStatus: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) =>
      !/[\\/]cli[\\/]node_modules[\\/]/.test(String(target)) && actual.existsSync(target),
  };
});

import { pluginLoader } from "../services/plugin-loader.js";
import type { PluginRuntimeServices } from "../services/plugin-loader.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("local plugin worker runtime", () => {
  it("runs TypeScript plugin sources when the CLI dependencies are not installed", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "local-typescript-plugin-")));
    roots.push(root);
    mkdirSync(path.join(root, "src"));
    const manifest = {
      id: "example.local-plugin",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Local Plugin",
      description: "Fixture",
      author: "Test",
      categories: ["automation"],
      capabilities: ["issues.read"],
      entrypoints: { worker: "src/worker.ts" },
    };
    writeFileSync(path.join(root, "package.json"), JSON.stringify({
      name: "@example/local-plugin",
      version: "1.0.0",
      type: "module",
      paperclipPlugin: { manifest: "manifest.js", worker: "src/worker.ts" },
    }));
    writeFileSync(path.join(root, "manifest.js"), `export default ${JSON.stringify(manifest)};`);
    writeFileSync(path.join(root, "src/message.ts"), 'export const message: string = "worker ready";');
    writeFileSync(path.join(root, "src/worker.ts"), 'import { message } from "./message.js"; process.stdout.write(message);');

    mockRegistry.getById.mockResolvedValue({
      id: "plugin-1",
      pluginKey: manifest.id,
      packageName: "@example/local-plugin",
      packagePath: root,
      version: "1.0.0",
      apiVersion: 1,
      categories: manifest.categories,
      status: "ready",
      lastError: null,
      installOrder: 1,
      manifestJson: manifest,
    });
    const startWorker = vi.fn(async (_pluginId: string, _options: { entrypointPath: string; execArgv?: string[] }) => {
      throw new Error("stop after the worker options");
    });
    const loader = pluginLoader(
      {} as Db,
      { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
      {
        lifecycleManager: { markError: vi.fn() },
        workerManager: { startWorker },
        eventBus: {},
        jobScheduler: {},
        jobStore: {},
        toolDispatcher: {},
        buildHostHandlers: vi.fn(() => ({})),
        instanceInfo: { hostVersion: "0.0.0-test" },
      } as unknown as PluginRuntimeServices,
    );

    const result = await loader.loadSingle("plugin-1");
    expect(result.error).toContain("stop after the worker options");

    const options = startWorker.mock.calls[0]![1];
    const output = execFileSync(process.execPath, [...options.execArgv ?? [], options.entrypointPath], { encoding: "utf8" });
    expect(output).toBe("worker ready");
  });
});
