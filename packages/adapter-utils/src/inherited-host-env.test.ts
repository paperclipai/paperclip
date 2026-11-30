import { describe, expect, it } from "vitest";
import { projectInheritedHostEnvironment } from "./inherited-host-env.js";

// Fixture values only. Every key the server process may hold, host context and
// credentials alike, so each profile's projection is visible as a key list.
const FAKE_SERVER_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  HOME: "/home/fixture",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  HTTPS_PROXY: "http://proxy.fixture:8443",
  DATABASE_URL: "fake-db",
  BETTER_AUTH_SECRET: "fake-auth-secret",
  GH_TOKEN: "fake-gh",
  GITHUB_TOKEN: "fake-github",
  PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
  PAPERCLIP_AGENT_JWT_SECRET: "fake-jwt-secret",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-oauth",
  ANTHROPIC_API_KEY: "fake-anthropic",
  OPENAI_API_KEY: "fake-openai",
  CODEX_API_KEY: "fake-codex",
  CODEX_HOME: "/home/fixture/.codex",
  OPENROUTER_API_KEY: "fake-openrouter",
  DEEPSEEK_API_KEY: "fake-deepseek",
  GEMINI_API_KEY: "fake-gemini",
  KIMI_API_KEY: "fake-kimi",
  XAI_API_KEY: "fake-xai",
  GROK_HOME: "/home/fixture/.grok",
  CURSOR_API_KEY: "fake-cursor",
  ZAI_API_KEY: "fake-zai",
  MINIMAX_API_KEY: "fake-minimax",
};

const HOST_KEYS = ["HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "PATH"];

function projectedKeys(profile?: string | null): string[] {
  return Object.keys(projectInheritedHostEnvironment(FAKE_SERVER_ENV, profile)).sort();
}

describe("projectInheritedHostEnvironment", () => {
  it.each([
    [undefined, []],
    [null, []],
    ["", []],
    ["process", []],
    ["unknown-profile", []],
    ["claude", ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]],
    ["codex", ["CODEX_API_KEY", "OPENAI_API_KEY"]],
    ["opencode", ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]],
    ["pi", ["OPENROUTER_API_KEY"]],
    ["gemini", ["GEMINI_API_KEY"]],
    ["kimi", ["KIMI_API_KEY"]],
    ["grok", ["GROK_HOME", "XAI_API_KEY"]],
    ["cursor", ["CURSOR_API_KEY"]],
    ["hermes", ["ANTHROPIC_API_KEY", "KIMI_API_KEY", "MINIMAX_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ZAI_API_KEY"]],
  ])("projects host context plus the %s provider keys", (profile, providerKeys) => {
    expect(projectedKeys(profile)).toEqual([...HOST_KEYS, ...providerKeys].sort());
  });

  it.each([
    "claude", "codex", "opencode", "pi", "gemini", "kimi", "grok", "cursor", "hermes",
    "constructor", "__proto__", "toString", "hasOwnProperty",
  ])("never projects server-only secrets for the %s profile", (profile) => {
    const keys = projectedKeys(profile);
    for (const key of ["DATABASE_URL", "BETTER_AUTH_SECRET", "GH_TOKEN", "GITHUB_TOKEN"]) {
      expect(keys).not.toContain(key);
    }
    expect(keys.filter((key) => key.startsWith("PAPERCLIP_"))).toEqual([]);
  });

  it("matches keys case-insensitively, keeps their original spelling, and drops non-string values", () => {
    const projected = projectInheritedHostEnvironment({
      Path: "C:\\Windows",
      https_proxy: "http://proxy.fixture:8443",
      lc_time: "C",
      openrouter_api_key: "fake-openrouter",
      HOME: undefined,
      DEEPSEEK_API_KEY: undefined,
    }, "opencode");

    expect(projected).toEqual({
      Path: "C:\\Windows",
      https_proxy: "http://proxy.fixture:8443",
      lc_time: "C",
      openrouter_api_key: "fake-openrouter",
    });
  });
});
