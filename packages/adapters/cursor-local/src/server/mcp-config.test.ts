import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  cursorMcpEntryName,
  cursorMcpTokenEnvKey,
  prepareCursorNativeMcp,
  writeCursorWorkspaceMcpConfig,
} from "./mcp-config.js";

const execFileAsync = promisify(execFile);

const agentA = {
  name: "paperclip-assigned",
  url: "http://127.0.0.1:3100/mcp/gateways/gw_aaaaaaaa",
  token: "run-token-a",
  connectionId: "assignment:aaaa",
};
const agentB = {
  name: "paperclip-assigned",
  url: "http://127.0.0.1:3100/mcp/gateways/gw_bbbbbbbb",
  token: "run-token-b",
  connectionId: "assignment:bbbb",
};

const roots: string[] = [];
async function tempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-mcp-config-"));
  roots.push(dir);
  return dir;
}
async function readConfig(dir: string) {
  return JSON.parse(await fs.readFile(path.join(dir, ".cursor", "mcp.json"), "utf8"));
}
async function writeConfig(dir: string, value: unknown) {
  await fs.mkdir(path.join(dir, ".cursor"), { recursive: true });
  await fs.writeFile(path.join(dir, ".cursor", "mcp.json"), JSON.stringify(value));
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("writeCursorWorkspaceMcpConfig", () => {
  it("writes an env placeholder, never the token, and returns the token as env", async () => {
    const dir = await tempWorkspace();
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    if (result.status === "skipped") throw new Error("unexpected skip");

    const name = cursorMcpEntryName(agentA);
    const key = cursorMcpTokenEnvKey(name);
    expect(result.status).toBe("written");
    expect(result.serverNames).toEqual([name]);
    expect(result.env).toEqual({ [key]: "run-token-a" });
    const text = await fs.readFile(path.join(dir, ".cursor", "mcp.json"), "utf8");
    expect(text).not.toContain("run-token-a");
    expect((await readConfig(dir)).mcpServers[name]).toEqual({
      url: agentA.url,
      headers: { Authorization: `Bearer \${env:${key}}` },
    });
  });

  it("gives every entry a unique env key, even when names normalise the same way", () => {
    const names = ["grafana-mcp", "grafana_mcp", "Grafana MCP", "grafana.mcp"];
    const keys = new Set(names.map((name) => cursorMcpTokenEnvKey(name)));
    expect(keys.size).toBe(names.length);
    for (const key of keys) expect(key).toMatch(/^PAPERCLIP_MCP_TOKEN_[0-9A-F]{16}$/);
  });

  it("gives two agents with the same server name different entries", async () => {
    expect(cursorMcpEntryName(agentA)).not.toBe(cursorMcpEntryName(agentB));
  });

  it("keeps the entry of another agent that shares the workspace", async () => {
    const dir = await tempWorkspace();
    const now = 1_000_000;
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA], now });
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentB], now: now + 1_000 });
    if (result.status === "skipped") throw new Error("unexpected skip");

    const servers = (await readConfig(dir)).mcpServers;
    expect(Object.keys(servers).sort()).toEqual([cursorMcpEntryName(agentA), cursorMcpEntryName(agentB)].sort());
    // Run B only gets its own token. The entry of agent A cannot authenticate in run B.
    expect(Object.values(result.env)).toEqual(["run-token-b"]);
  });

  it("removes the entry of another run after its lease expires", async () => {
    const dir = await tempWorkspace();
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA], now: 0, leaseMs: 1_000 });
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentB], now: 5_000, leaseMs: 1_000 });

    expect(Object.keys((await readConfig(dir)).mcpServers)).toEqual([cursorMcpEntryName(agentB)]);
    const leases = JSON.parse(await fs.readFile(path.join(dir, ".cursor", "paperclip-mcp-leases.json"), "utf8"));
    expect(Object.keys(leases)).toEqual([cursorMcpEntryName(agentB)]);
  });

  it("removes managed entries that have no lease, for example from an older version", async () => {
    const dir = await tempWorkspace();
    await writeConfig(dir, {
      mcpServers: {
        old: { url: "http://x/mcp", headers: { Authorization: "Bearer ${env:PAPERCLIP_MCP_TOKEN_OLD}" } },
      },
    });
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    expect(Object.keys((await readConfig(dir)).mcpServers)).toEqual([cursorMcpEntryName(agentA)]);
  });

  it("is stable across runs of one agent with different tokens", async () => {
    const dir = await tempWorkspace();
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA], now: 0 });
    const second = await writeCursorWorkspaceMcpConfig({
      workspaceDir: dir,
      servers: [{ ...agentA, token: "next-token" }],
      now: 0,
    });
    if (second.status === "skipped") throw new Error("unexpected skip");
    expect(second.status).toBe("unchanged");
    expect(Object.values(second.env)).toEqual(["next-token"]);
  });

  it("serialises concurrent writers so no entry is lost", async () => {
    const dir = await tempWorkspace();
    const servers = Array.from({ length: 8 }, (_, index) => ({
      ...agentA,
      url: `${agentA.url}${index}`,
      connectionId: `assignment:${index}`,
      token: `token-${index}`,
    }));
    await Promise.all(servers.map((server) => writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [server] })));
    expect(Object.keys((await readConfig(dir)).mcpServers).sort()).toEqual(
      servers.map((server) => cursorMcpEntryName(server)).sort(),
    );
    await expect(fs.stat(path.join(dir, ".cursor", "paperclip-mcp-lock"))).rejects.toThrow();
  });

  it("breaks a stale lock left by a crashed writer", async () => {
    const dir = await tempWorkspace();
    const lockPath = path.join(dir, ".cursor", "paperclip-mcp-lock");
    await fs.mkdir(lockPath, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    expect(result.status).toBe("written");
  });

  it("keeps user servers and other top-level keys", async () => {
    const dir = await tempWorkspace();
    await writeConfig(dir, { mcpServers: { mine: { command: "my-mcp" } }, extra: true });
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    const config = await readConfig(dir);
    expect(config.extra).toBe(true);
    expect(config.mcpServers.mine).toEqual({ command: "my-mcp" });
  });

  it("does not replace a user server with the same name", async () => {
    const dir = await tempWorkspace();
    const name = cursorMcpEntryName(agentA);
    await writeConfig(dir, { mcpServers: { [name]: { command: "mine" } } });
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    if (result.status === "skipped") throw new Error("unexpected skip");
    expect(result.serverNames).toEqual([]);
    expect((await readConfig(dir)).mcpServers[name]).toEqual({ command: "mine" });
  });

  it("creates nothing when there are no servers and no file", async () => {
    const dir = await tempWorkspace();
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [] });
    expect(result.status).toBe("skipped");
    await expect(fs.stat(path.join(dir, ".cursor"))).rejects.toThrow();
  });

  it("leaves an invalid file untouched", async () => {
    const dir = await tempWorkspace();
    await fs.mkdir(path.join(dir, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(dir, ".cursor", "mcp.json"), "{not json");
    const result = await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    expect(result.status).toBe("skipped");
    expect(await fs.readFile(path.join(dir, ".cursor", "mcp.json"), "utf8")).toBe("{not json");
  });

  it("keeps the generated files out of git status in a git checkout", async () => {
    const dir = await tempWorkspace();
    await execFileAsync("git", ["init", "-q"], { cwd: dir });
    await writeCursorWorkspaceMcpConfig({ workspaceDir: dir, servers: [agentA] });
    const { stdout } = await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir });
    expect(stdout.trim()).toBe("");
  });
});

describe("prepareCursorNativeMcp", () => {
  const logs: string[] = [];
  const onLog = async (_stream: "stdout" | "stderr", chunk: string) => {
    logs.push(chunk);
  };
  afterEach(() => {
    logs.length = 0;
  });

  it("adds --approve-mcps and --trust when servers are written", async () => {
    const dir = await tempWorkspace();
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, workspaceDir: dir, servers: [agentA],
      trustWorkspace: true, extraArgs: [], onLog,
    });
    expect(setup.args).toEqual(["--approve-mcps", "--trust"]);
    expect(Object.values(setup.env)).toEqual(["run-token-a"]);
  });

  it("does not repeat flags that extraArgs already has", async () => {
    const dir = await tempWorkspace();
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, workspaceDir: dir, servers: [agentA],
      trustWorkspace: true, extraArgs: ["--approve-mcps", "--trust"], onLog,
    });
    expect(setup.args).toEqual([]);
  });

  it("does not add --trust when nativeMcpTrustWorkspace is false", async () => {
    const dir = await tempWorkspace();
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, workspaceDir: dir, servers: [agentA],
      trustWorkspace: false, extraArgs: [], onLog,
    });
    expect(setup.args).toEqual(["--approve-mcps"]);
    expect(setup.notes.join("\n")).toContain("nativeMcpTrustWorkspace is false");
  });

  it("does nothing when disabled", async () => {
    const dir = await tempWorkspace();
    const setup = await prepareCursorNativeMcp({
      enabled: false, executionTargetIsRemote: false, workspaceDir: dir, servers: [agentA],
      trustWorkspace: true, extraArgs: [], onLog,
    });
    expect(setup).toEqual({ env: {}, args: [], notes: [] });
    await expect(fs.stat(path.join(dir, ".cursor"))).rejects.toThrow();
  });

  it("skips remote targets with a log line and writes no file", async () => {
    const dir = await tempWorkspace();
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: true, workspaceDir: dir, servers: [agentA],
      trustWorkspace: true, extraArgs: [], onLog,
    });
    expect(setup.args).toEqual([]);
    expect(logs.join("")).toContain("not available on remote execution targets");
    await expect(fs.stat(path.join(dir, ".cursor"))).rejects.toThrow();
  });

  it("logs a warning and continues when the config cannot be written", async () => {
    const dir = await tempWorkspace();
    await fs.writeFile(path.join(dir, ".cursor"), "a file, not a directory");
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, workspaceDir: dir, servers: [agentA],
      trustWorkspace: true, extraArgs: [], onLog,
    });
    expect(setup).toEqual({ env: {}, args: [], notes: [] });
    expect(logs.join("")).toContain("could not write Cursor MCP config");
  });
});
