import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildInheritedChildProcessEnv,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
} from "./server-utils.js";

describe("sanitizeInheritedPaperclipEnv", () => {
  it("drops the host-only Paperclip CLI command pointer", () => {
    expect(sanitizeInheritedPaperclipEnv({
      PAPERCLIPAI_CMD: "node /missing/paperclipai/dist/index.js",
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });
});

// Fake server environment. Values are fixtures only; the child reports key
// names, never values.
const FAKE_SERVER_ENV = {
  DATABASE_URL: "fake-db",
  BETTER_AUTH_SECRET: "fake-auth-secret",
  GH_TOKEN: "fake-gh-token",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-oauth",
  OPENROUTER_API_KEY: "fake-openrouter",
  DEEPSEEK_API_KEY: "fake-deepseek",
  OPENAI_API_KEY: "fake-openai",
  SSH_AUTH_SOCK: "/tmp/fake-ssh-agent.sock",
  LANG: "C.UTF-8",
  LC_TIME: "C.UTF-8",
  PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
  PAPERCLIP_LISTEN_PORT: "3100",
  PAPERCLIP_AGENT_JWT_SECRET: "fake-jwt-secret",
  PAPERCLIP_FAKE_SERVER_ONLY: "fake-server-only",
} as const;

const SERVER_ONLY_KEYS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "GH_TOKEN",
  "SSH_AUTH_SOCK",
  "PAPERCLIP_AGENT_JWT_SECRET",
  "PAPERCLIP_FAKE_SERVER_ONLY",
];
const HOST_CONTEXT_KEYS = ["PATH", "HOME", "LANG", "LC_TIME", "PAPERCLIP_RUNTIME_API_URL", "PAPERCLIP_LISTEN_PORT"];

async function childEnvKeys(input: {
  env?: Record<string, string>;
  inheritedEnvProfile?: string | null;
}): Promise<string[]> {
  const result = await runChildProcess(
    randomUUID(),
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"],
    {
      cwd: process.cwd(),
      env: input.env ?? {},
      timeoutSec: 15,
      graceSec: 1,
      onLog: async () => {},
      ...(input.inheritedEnvProfile !== undefined ? { inheritedEnvProfile: input.inheritedEnvProfile } : {}),
    },
  );
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout) as string[];
}

describe("runChildProcess inherited environment", () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(FAKE_SERVER_ENV)) vi.stubEnv(key, value);
    if (!process.env.HOME) vi.stubEnv("HOME", "/tmp/paperclip-fake-home");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes only host context and the Paperclip runtime URL when no profile is set", async () => {
    const keys = await childEnvKeys({});

    for (const key of [...SERVER_ONLY_KEYS, "CLAUDE_CODE_OAUTH_TOKEN", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) {
      expect(keys).not.toContain(key);
    }
    for (const key of HOST_CONTEXT_KEYS) expect(keys).toContain(key);
  });

  it("adds the claude provider keys for the claude profile", async () => {
    const keys = await childEnvKeys({ inheritedEnvProfile: "claude" });

    expect(keys).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    for (const key of [...SERVER_ONLY_KEYS, "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) {
      expect(keys).not.toContain(key);
    }
    for (const key of HOST_CONTEXT_KEYS) expect(keys).toContain(key);
  });

  it("adds the opencode provider keys for the opencode profile", async () => {
    const keys = await childEnvKeys({ inheritedEnvProfile: "opencode" });

    for (const key of ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) expect(keys).toContain(key);
    for (const key of [...SERVER_ONLY_KEYS, "CLAUDE_CODE_OAUTH_TOKEN"]) expect(keys).not.toContain(key);
    for (const key of HOST_CONTEXT_KEYS) expect(keys).toContain(key);
  });

  it.each([undefined, null, "claude", "opencode", "unknown-profile"])(
    "always passes explicitly configured env (profile=%s)",
    async (inheritedEnvProfile) => {
      const keys = await childEnvKeys({
        inheritedEnvProfile,
        env: { GH_TOKEN: "fake-configured-gh", GATEWAY_API_KEY: "fake-gateway-key" },
      });

      expect(keys).toContain("GH_TOKEN");
      expect(keys).toContain("GATEWAY_API_KEY");
      expect(keys).not.toContain("DATABASE_URL");
      expect(keys).not.toContain("BETTER_AUTH_SECRET");
    },
  );
});

describe("buildInheritedChildProcessEnv", () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(FAKE_SERVER_ENV)) vi.stubEnv(key, value);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("projects a local child onto host context, the profile keys, and the kept Paperclip runtime keys", () => {
    const keys = Object.keys(buildInheritedChildProcessEnv("codex"));

    expect(keys).toContain("OPENAI_API_KEY");
    expect(keys).toContain("PAPERCLIP_RUNTIME_API_URL");
    expect(keys).toContain("PAPERCLIP_LISTEN_PORT");
    for (const key of [...SERVER_ONLY_KEYS, "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      expect(keys).not.toContain(key);
    }
  });

  it("keeps the sanitized server env for the local SSH client of a remote run", () => {
    // The SSH client is not the agent: the remote command receives only the
    // explicit env, and the client may need host SSH context.
    expect(buildInheritedChildProcessEnv("opencode", true)).toEqual(sanitizeInheritedPaperclipEnv(process.env));
    expect(buildInheritedChildProcessEnv(null, true)).toHaveProperty("SSH_AUTH_SOCK");
  });
});
