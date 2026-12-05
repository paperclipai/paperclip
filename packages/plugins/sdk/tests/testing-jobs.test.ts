import { describe, expect, it } from "vitest";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginJobResult } from "../src/types.js";

const manifest = {
  id: "fixture.jobs",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Jobs",
  description: "Job fixture",
  author: "Tests",
  categories: ["automation"],
  capabilities: ["jobs.schedule"],
  entrypoints: { worker: "./worker.js" },
} satisfies PaperclipPluginManifestV1;

describe("createTestHarness jobs", () => {
  it("returns the normalized result of a registered job handler", async () => {
    const harness = createTestHarness({ manifest });
    harness.ctx.jobs.register("report", async (job): Promise<PluginJobResult> => ({
      kind: "paperclip.job-result.v1",
      logs: [`Completed ${job.runId}`, "with\u0000NUL", "x".repeat(1025), ...Array<string>(100).fill("Details")],
    }));

    await expect(harness.runJob("report", { runId: "run-1" })).resolves.toEqual({
      kind: "paperclip.job-result.v1",
      logs: ["Completed run-1", "with\uFFFDNUL", "x".repeat(1024), ...Array<string>(97).fill("Details")],
    });
  });

  it("preserves void returns and propagates job errors", async () => {
    const harness = createTestHarness({ manifest });
    const error = new Error("Job failed");
    harness.ctx.jobs.register("legacy", async () => {});
    harness.ctx.jobs.register("failing", async () => {
      throw error;
    });

    await expect(harness.runJob("legacy")).resolves.toBeNull();
    await expect(harness.runJob("failing")).rejects.toBe(error);
  });
});
