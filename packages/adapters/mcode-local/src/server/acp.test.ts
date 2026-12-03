import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMcodeAcpConfig, firstShellWord, mcodeAcpUnavailableReason, resolveMcodeAcpCommand } from "./acp.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";

describe("buildMcodeAcpConfig", () => {
  it("targets the mcode agent and derives the `mcode acp` command from `command`", () => {
    const out = buildMcodeAcpConfig({ command: "mcode", cwd: "/work" });
    expect(out).toMatchObject({ agent: "mcode", agentCommand: "mcode acp", mode: "persistent", cwd: "/work" });
  });

  it("appends shell-quoted extraArgs to the ACP command", () => {
    expect(resolveMcodeAcpCommand({ extraArgs: ["--append-system-prompt", "it's fine"] }))
      .toBe(`mcode acp '--append-system-prompt' 'it'"'"'s fine'`);
  });

  it("shell-quotes a command path with spaces", () => {
    expect(resolveMcodeAcpCommand({ command: "/opt/MiniMax Code/mcode" })).toBe("'/opt/MiniMax Code/mcode' acp");
  });

  it("passes the runtime tools env and lets user env win", () => {
    const runtimeTools = {
      mcpEndpoint: "https://tools.example.test/mcp",
      bearerToken: "tool-token",
      expiresAt: "2030-01-01T00:00:00.000Z",
      rest: { connectionsSearch: "https://tools.example.test/search", connectionRequest: "https://tools.example.test/request" },
      tools: ["search"],
      guidance: "use tools",
    } as never;
    const env = buildMcodeAcpConfig({ env: { PAPERCLIP_RUNTIME_TOOLS_TOKEN: "user-token", A: "1" } }, runtimeTools).env;
    expect(env).toMatchObject({
      PAPERCLIP_RUNTIME_TOOLS_MCP_URL: "https://tools.example.test/mcp",
      PAPERCLIP_RUNTIME_TOOLS_TOKEN: "user-token",
      A: "1",
    });
  });

  it("prefers an explicit agentCommand override", () => {
    expect(buildMcodeAcpConfig({ agentCommand: "/opt/mcode acp" }).agentCommand).toBe("/opt/mcode acp");
  });

  it("drops the default model and keeps any other", () => {
    expect("model" in buildMcodeAcpConfig({ model: "m:minimax:MiniMax-M3.1-Flash:v:thinking" })).toBe(false);
    expect(buildMcodeAcpConfig({ model: "m:minimax:MiniMax-M3:v:" }).model).toBe("m:minimax:MiniMax-M3:v:");
  });

  it("keeps the thinking effort only for models that advertise it", () => {
    expect(buildMcodeAcpConfig({ effort: "high" }).effort).toBe("high");
    expect(buildMcodeAcpConfig({ model: "m:minimax:MiniMax-M3.1-Flash:v:", effort: "high" }).effort).toBe("high");
    expect("effort" in buildMcodeAcpConfig({ model: "m:minimax:MiniMax-M3:v:thinking", effort: "high" })).toBe(false);
  });
});

describe("firstShellWord", () => {
  it.each([
    ["mcode acp", "mcode"],
    ["'/opt/MiniMax Code/mcode' acp", "/opt/MiniMax Code/mcode"],
    ['"/opt/MiniMax Code/mcode" acp', "/opt/MiniMax Code/mcode"],
    ["/opt/MiniMax\\ Code/mcode acp", "/opt/MiniMax Code/mcode"],
  ])("reads the executable from %s", (command, expected) => {
    expect(firstShellWord(command)).toBe(expected);
  });
});

describe("mcode availability", () => {
  const missing = { command: "/nonexistent/paperclip-test/mcode" };
  const tempDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("accepts an executable whose path contains spaces", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcode test "));
    tempDirs.push(dir);
    const command = path.join(dir, "mcode");
    await fs.writeFile(command, "#!/bin/sh\n", { mode: 0o755 });
    await expect(mcodeAcpUnavailableReason({ config: { command, cwd: dir } })).resolves.toBeNull();
    await expect(mcodeAcpUnavailableReason({ config: { agentCommand: `"${command}" acp`, cwd: dir } })).resolves.toBeNull();
  });

  it("reports a missing command", async () => {
    await expect(mcodeAcpUnavailableReason({ config: missing })).resolves.toContain("not available");
  });

  it("rejects a remote target", async () => {
    const executionTarget = {
      kind: "remote" as const,
      transport: "ssh" as const,
      remoteCwd: "/remote/workspace",
      workspaceRealization: { mode: "in_place" as const, authoritativeRoot: "/remote/workspace", pathAliases: [], outboundRestorePaths: [] },
      spec: { useHostAuth: true, host: "ssh.example.test", port: 22, username: "fixture", remoteCwd: "/remote/workspace",
        remoteWorkspacePath: "/remote/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true },
    };
    await expect(mcodeAcpUnavailableReason({ config: {}, executionTarget })).resolves.toContain("local environment only");
  });

  it("fails the run before starting a process when the command is missing", async () => {
    const onSpawn = vi.fn();
    await expect(execute({ config: missing, onSpawn } as never)).resolves.toMatchObject({
      exitCode: 1,
      errorCode: "adapter_engine_unavailable",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it("fails the environment test when the command is missing", async () => {
    const result = await testEnvironment({ adapterType: "mcode_local", config: missing } as never);
    expect(result.status).toBe("fail");
    expect(result.checks).toContainEqual(expect.objectContaining({ code: "mcode_command_missing", level: "error" }));
  });
});
