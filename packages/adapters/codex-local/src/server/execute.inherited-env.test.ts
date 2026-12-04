import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";
import { execute as executeCodex } from "./execute.js";

describe("codex_local inherited environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the server environment out of the observability version check", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-version-env-"));
    const companyId = randomUUID();
    const home = path.join(root, "instances", "default", "companies", companyId, "codex-home");
    const captured = path.join(root, "version-env.json");
    try {
      vi.stubEnv("PAPERCLIP_HOME", root);
      vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
      vi.stubEnv("CODEX_HOME", path.join(root, "source-home"));
      // Fixture values only. The fake CLI records env key names, never values.
      vi.stubEnv("DATABASE_URL", "fake-db");
      vi.stubEnv("BETTER_AUTH_SECRET", "fake-auth-secret");
      await fs.mkdir(home, { recursive: true });
      const command = path.join(root, "fake-codex");
      await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify(Object.keys(process.env)));
  console.log("codex-cli 0.170.0");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "fixture-session" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
});
`, { mode: 0o700 });

      const result = await executeCodex({
        runId: randomUUID(),
        agent: { id: randomUUID(), companyId, adapterType: "codex_local", name: "Env fixture", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        context: {},
        config: {
          engine: "cli", command, cwd: root,
          env: { CODEX_HOME: home, OPENAI_API_KEY: "fake-provider-key", GATEWAY_API_KEY: "fake-gateway-key" },
          paperclipSkillSync: { desiredSkills: [] },
        },
        observability: buildProviderObservabilityLaunch({ kind: "codex", companyId, agentId: "fixture-agent", revision: "revision", compatibilityKey: "fixture",
          enabled: true, capture: { userPrompts: false, assistantResponses: false, toolDetails: false, toolContent: false },
          logsEndpoint: "https://collector.example/v1/logs", tracesEndpoint: "https://collector.example/v1/traces", headers: {} }),
        onLog: async () => {}, onMeta: async () => {},
      });

      expect(result.exitCode).toBe(0);
      const keys = JSON.parse(await fs.readFile(captured, "utf8")) as string[];
      expect(keys).not.toContain("DATABASE_URL");
      expect(keys).not.toContain("BETTER_AUTH_SECRET");
      expect(keys).toContain("GATEWAY_API_KEY");
      expect(keys).toContain("PATH");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
