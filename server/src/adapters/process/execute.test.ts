import { afterEach, describe, expect, it, vi } from "vitest";
import { execute } from "./execute.js";

describe("process adapter inherited environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives the child host context and its configured env, not the server env", async () => {
    // Fixture values only; the child prints key names, never values.
    vi.stubEnv("DATABASE_URL", "fake-db");
    vi.stubEnv("BETTER_AUTH_SECRET", "fake-auth-secret");
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "fake-jwt-secret");

    const result = await execute({
      runId: "run-process-env",
      agent: { id: "agent-1", companyId: "company-1", name: "Process", adapterType: "process", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: process.execPath,
        args: ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"],
        cwd: process.cwd(),
        env: { GATEWAY_API_KEY: "fake-gateway-key" },
        timeoutSec: 15,
      },
      context: {},
      onLog: async () => {},
    } as never);

    expect(result.exitCode).toBe(0);
    const keys = JSON.parse(String((result.resultJson as { stdout: string }).stdout)) as string[];
    expect(keys).toContain("PATH");
    expect(keys).toContain("GATEWAY_API_KEY");
    expect(keys).toContain("PAPERCLIP_RUN_ID");
    // The process adapter passes no profile, so no provider key is inherited.
    for (const key of ["DATABASE_URL", "BETTER_AUTH_SECRET", "OPENROUTER_API_KEY", "PAPERCLIP_AGENT_JWT_SECRET"]) {
      expect(keys).not.toContain(key);
    }
  });
});
