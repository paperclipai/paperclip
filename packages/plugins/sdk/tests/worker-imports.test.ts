import { expect, it, vi } from "vitest";

vi.mock("@paperclipai/shared/app-definitions.generated", () => {
  throw new Error("Worker startup loaded the app catalog");
});

it("loads the worker SDK and initializes a plugin without the app catalog", async () => {
  const { createTestHarness, definePlugin, PLUGIN_API_VERSION } = await import("../src/index.js");
  const { ctx } = createTestHarness({
    manifest: {
      id: "paperclip.test-startup",
      apiVersion: PLUGIN_API_VERSION,
      version: "1.0.0",
      displayName: "Startup",
      description: "Worker startup",
      author: "Tests",
      categories: ["automation"],
      capabilities: [],
      entrypoints: { worker: "worker.js" },
    },
  });
  const plugin = definePlugin({
    async setup(context) {
      expect(context.manifest.id).toBe("paperclip.test-startup");
    },
  });
  await plugin.definition.setup(ctx);
});
