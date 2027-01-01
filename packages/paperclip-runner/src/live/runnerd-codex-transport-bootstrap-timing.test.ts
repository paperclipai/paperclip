import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createCapabilityRunnerdCodexTransport, defaultCapabilityRunnerdBinary } from "./runnerd-codex-transport.js";

const fakeCodex = resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server");

describe("runnerd-codex-transport bootstrapTiming diagnostic", () => {
  it("emits codex_bootstrap_timing diagnostic from the nested session.open StoredCommandResult", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-bootstrap-timing-"));
    const diagnostics: string[] = [];
    const bundle = createCapabilityRunnerdCodexTransport({
      runnerBinary: defaultCapabilityRunnerdBinary(),
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", join(stateDirectory, "fake-codex-state.json")],
      stateDirectory,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    bundle.transport.setServerRequestHandler(async () => ({
      success: true,
      contentItems: [],
    }));
    try {
      await bundle.transport.request("thread/start", {
        cwd: tmpdir(),
        dynamicTools: [],
      });
      const timingLine = diagnostics.find((line) => line.startsWith("codex_bootstrap_timing "));
      expect(timingLine).toBeDefined();
      const parsed = JSON.parse(timingLine!.slice("codex_bootstrap_timing ".length)) as Record<string, unknown>;
      expect(parsed.provider).toBe("codex");
      for (const field of ["spawnMs", "initializeMs", "threadOpenMs", "threadReadMs", "goalProbeMs", "totalMs"]) {
        expect(typeof parsed[field]).toBe("number");
      }
    } finally {
      await bundle.transport.close().catch(() => undefined);
      await rm(stateDirectory, { recursive: true, force: true });
    }
  }, 30_000);
});
