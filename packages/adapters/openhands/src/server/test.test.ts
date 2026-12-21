import { describe, expect, it } from "vitest";
import { HttpError } from "@openhands/typescript-client/client/http-client";
import type { AdapterEnvironmentTestContext } from "@paperclipai/adapter-utils";
import { testEnvironment } from "./test.js";

function ctx(config: Record<string, unknown>): AdapterEnvironmentTestContext {
  return { companyId: "c1", adapterType: "openhands_agent_server", config } as AdapterEnvironmentTestContext;
}

const reachable = () => ({
  getHealth: async () => ({ status: "ok" }),
  getServerInfo: async () => ({ version: "1.73.1" }),
});

describe("openhands testEnvironment", () => {
  it("passes for a reachable loopback server with a model and key", async () => {
    const result = await testEnvironment(
      ctx({ serverUrl: "http://127.0.0.1:8000", model: "openai/gpt-5", env: { LLM_API_KEY: "k" } }),
      { createServerClient: reachable },
    );
    expect(result.status).toBe("pass");
    expect(result.checks.map((check) => check.code)).toEqual(["openhands_server_ok"]);
  });

  it("warns about plain HTTP and a missing session key on remote hosts", async () => {
    const result = await testEnvironment(
      ctx({ serverUrl: "http://agents.internal:8000", agentProfileId: "p1" }),
      { createServerClient: reachable },
    );
    expect(result.status).toBe("warn");
    expect(result.checks.map((check) => check.code)).toEqual(
      expect.arrayContaining(["openhands_server_plain_http", "openhands_session_key_missing"]),
    );
  });

  it("fails without a server URL or an agent source", async () => {
    const result = await testEnvironment(ctx({}), { createServerClient: reachable });
    expect(result.status).toBe("fail");
    expect(result.checks.map((check) => check.code)).toEqual(
      expect.arrayContaining(["openhands_server_url_missing", "openhands_agent_config_missing"]),
    );
  });

  it("reports a rejected session key", async () => {
    const result = await testEnvironment(
      ctx({ serverUrl: "https://agents.example.com", model: "openai/gpt-5", env: { LLM_API_KEY: "k", OPENHANDS_SESSION_API_KEY: "bad" } }),
      {
        createServerClient: () => ({
          getHealth: async () => ({ status: "ok" }),
          getServerInfo: async () => {
            throw new HttpError(401, "Unauthorized");
          },
        }),
      },
    );
    expect(result.status).toBe("fail");
    expect(result.checks.map((check) => check.code)).toContain("openhands_server_auth_failed");
  });
});
