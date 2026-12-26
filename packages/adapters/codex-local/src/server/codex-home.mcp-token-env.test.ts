import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { buildInvocationEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
import { codexShellEnvironmentKeys } from "@paperclipai/adapter-utils/codex-shell-environment";
import { managedCodexMcpTokenEnvVar, writeManagedCodexMcpConfig } from "./codex-home.js";
import { execute } from "./execute.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const root = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-mcp-token-"));
  roots.push(dir);
  return dir;
};
it("keeps bindings stable across order changes and sanitized-name collisions, rotates values and clears removed gateways", async () => {
  const home = await root();
  const a = { name: "A B", endpointPath: "/mcp/a", bearerToken: "fixture-token-a" };
  const b = { name: "A@B", endpointPath: "/mcp/b", bearerToken: "fixture-token-b" };
  const write = (gateways: typeof a[]) => writeManagedCodexMcpConfig({ codexHome: home, apiBaseUrl: "https://paperclip.example.test", gateways });
  await fs.writeFile(path.join(home, "config.toml"), 'model = "fixture-model"\n');
  const first = await write([a, b]);
  const second = await write([b, { ...a, bearerToken: "fixture-rotated-a" }]);
  const ka = managedCodexMcpTokenEnvVar(a.name), kb = managedCodexMcpTokenEnvVar(b.name);
  expect(ka).not.toBe(kb);
  expect(Object.keys(first.env).sort()).toEqual(Object.keys(second.env).sort());
  expect(second.env[ka] === "fixture-rotated-a").toBe(true);
  const config = await fs.readFile(first.configPath, "utf8");
  expect(config).toContain('model = "fixture-model"');
  expect(config).toContain(`bearer_token_env_var = "${ka}"`);
  expect(config).not.toContain("fixture-token");
  expect(config).not.toContain("fixture-rotated");
  expect(config).not.toContain("approval_mode");
  expect(config).not.toContain("http_headers");
  expect((await fs.stat(first.configPath)).mode & 0o777).toBe(0o600);
  const logged = buildInvocationEnvForLogs(second.env);
  expect(logged[ka]).toBe("***REDACTED***");
  expect(codexShellEnvironmentKeys(second.env, {}, false)).not.toContain(ka);
  expect(codexShellEnvironmentKeys(second.env, second.env, false)).not.toContain(ka);
  const cleared = await write([]);
  expect(cleared.env).toEqual({});
  expect(await fs.readFile(cleared.configPath, "utf8")).not.toContain("mcp_servers");
});
it("rejects ambiguous duplicate names before overwriting a home", async () => {
  const home = await root();
  const config = path.join(home, "config.toml");
  await fs.writeFile(config, 'model = "fixture-model"\n');
  await expect(writeManagedCodexMcpConfig({
    codexHome: home, apiBaseUrl: "https://paperclip.example.test",
    gateways: [
      { name: "same", endpointPath: "/mcp/a", bearerToken: "fixture-a" },
      { name: "same", endpointPath: "/mcp/b", bearerToken: "fixture-b" },
    ],
  })).rejects.toThrow("names must be unique");
  expect(await fs.readFile(config, "utf8")).toBe('model = "fixture-model"\n');
});
it("binds only the current run's tokens to an actual adapter child and redacts invocation metadata", async () => {
  const dir = await root();
  const home = path.join(dir, "home");
  const captured = path.join(dir, "probe.json");
  const tokenKey = managedCodexMcpTokenEnvVar("fixture-gateway");
  const foreignKey = managedCodexMcpTokenEnvVar("other-gateway");
  const command = path.join(dir, "fake-codex");
  vi.stubEnv("PAPERCLIP_HOME", dir);
  vi.stubEnv("PAPERCLIP_API_URL", "https://paperclip.example.test");
  vi.stubEnv("CODEX_HOME", path.join(dir, "shared-home"));
  const ambientBefore = process.env[tokenKey];
  await fs.writeFile(command, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
process.stdin.resume();process.stdin.on('end',()=>{
 const config=fs.readFileSync(path.join(process.env.CODEX_HOME,'config.toml'),'utf8');
 fs.writeFileSync(${JSON.stringify(captured)},JSON.stringify({
  bound:process.env[${JSON.stringify(tokenKey)}]==='fixture-current-token',
  foreign:typeof process.env[${JSON.stringify(foreignKey)}]!=='undefined',
  configClean:!config.includes('fixture-current-token'),
  configRef:config.includes(${JSON.stringify(tokenKey)})
 }));
 console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-session'}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});
`, { mode: 0o700 });
  const metadata: unknown[] = [];
  const result = await execute({
    runId: randomUUID(),
    agent: { id: randomUUID(), companyId: randomUUID(), adapterType: "codex_local", name: "Token fixture", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    context: {},
    config: { engine: "cli", command, cwd: dir, outputInactivityTimeoutMs: null,
      env: { CODEX_HOME: home, OPENAI_API_KEY: "fake-provider-key", [tokenKey]: "configured-stale-token" },
      paperclipSkillSync: { desiredSkills: [] } },
    runtimeMcp: { getServers: () => [{ name: "fixture-gateway", url: "https://paperclip.example.test/mcp/fixture", token: "fixture-current-token" }] },
    onLog: async () => {}, onMeta: async (value: unknown) => { metadata.push(value); },
  } as never);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(await fs.readFile(captured, "utf8"))).toEqual({ bound: true, foreign: false, configClean: true, configRef: true });
  expect(JSON.stringify(metadata)).not.toContain("fixture-current-token");
  expect(process.env[tokenKey] === ambientBefore).toBe(true);
});
