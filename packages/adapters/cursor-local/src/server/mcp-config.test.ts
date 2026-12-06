import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cursorMcpEntryName,
  cursorMcpTokenEnvKey,
  cursorUserConfigDir,
  prepareCursorNativeMcp,
  removeCursorUserMcpEntries,
  writeCursorUserMcpConfig,
} from "./mcp-config.js";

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
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-mcp-config-"));
  roots.push(dir);
  return dir;
}
async function readConfig(configDir: string) {
  return JSON.parse(await fs.readFile(path.join(configDir, "mcp.json"), "utf8"));
}
async function writeConfig(configDir: string, value: unknown) {
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "mcp.json"), JSON.stringify(value));
}
async function makeStaleLock(configDir: string) {
  const lockPath = path.join(configDir, "paperclip-mcp-lock");
  await fs.mkdir(lockPath, { recursive: true });
  await fs.writeFile(path.join(lockPath, "owner"), "crashed-writer");
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lockPath, old, old);
  return lockPath;
}
function manyServers(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...agentA,
    url: `${agentA.url}${index}`,
    connectionId: `assignment:${index}`,
    token: `token-${index}`,
  }));
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("writeCursorUserMcpConfig", () => {
  it("writes an env placeholder, never the token, and returns the token as env", async () => {
    const configDir = await tempDir();
    const result = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    if (result.status === "skipped") throw new Error("unexpected skip");

    const name = cursorMcpEntryName(agentA);
    const key = cursorMcpTokenEnvKey(name);
    expect(result.status).toBe("written");
    expect(result.serverNames).toEqual([name]);
    expect(result.env).toEqual({ [key]: "run-token-a" });
    expect(await fs.readFile(path.join(configDir, "mcp.json"), "utf8")).not.toContain("run-token-a");
    expect((await readConfig(configDir)).mcpServers[name]).toEqual({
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

  it("gives two agents with the same server name different entries", () => {
    expect(cursorMcpEntryName(agentA)).not.toBe(cursorMcpEntryName(agentB));
  });

  it("keeps the live entry of another run and gives each run only its own token", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    const result = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentB] });
    if (result.status === "skipped") throw new Error("unexpected skip");

    expect(Object.keys((await readConfig(configDir)).mcpServers).sort()).toEqual(
      [cursorMcpEntryName(agentA), cursorMcpEntryName(agentB)].sort(),
    );
    expect(Object.values(result.env)).toEqual(["run-token-b"]);
  });

  it("removes the entry of another run after its lease expires", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA], now: 0, leaseMs: 1_000 });
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentB], now: 5_000, leaseMs: 1_000 });

    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([cursorMcpEntryName(agentB)]);
    const leases = JSON.parse(await fs.readFile(path.join(configDir, "paperclip-mcp-leases.json"), "utf8"));
    expect(Object.keys(leases)).toEqual([cursorMcpEntryName(agentB)]);
  });

  it("removes managed entries that have no lease", async () => {
    const configDir = await tempDir();
    await writeConfig(configDir, {
      mcpServers: { old: { url: "http://x/mcp", headers: { Authorization: "Bearer ${env:PAPERCLIP_MCP_TOKEN_OLD}" } } },
    });
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([cursorMcpEntryName(agentA)]);
  });

  it("is stable across runs of one agent with different tokens", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA], now: 0 });
    const second = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [{ ...agentA, token: "next-token" }], now: 0 });
    if (second.status === "skipped") throw new Error("unexpected skip");
    expect(second.status).toBe("unchanged");
    expect(Object.values(second.env)).toEqual(["next-token"]);
  });

  it("serialises concurrent writers so no entry is lost", async () => {
    const configDir = await tempDir();
    const servers = manyServers(8);
    await Promise.all(servers.map((server) => writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [server] })));
    expect(Object.keys((await readConfig(configDir)).mcpServers).sort()).toEqual(
      servers.map((server) => cursorMcpEntryName(server)).sort(),
    );
    await expect(fs.stat(path.join(configDir, "paperclip-mcp-lock"))).rejects.toThrow();
  });

  it("recovers a stale lock once when several writers compete, and loses no entry", async () => {
    const configDir = await tempDir();
    await makeStaleLock(configDir);
    const servers = manyServers(8);
    await Promise.all(servers.map((server) => writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [server] })));
    expect(Object.keys((await readConfig(configDir)).mcpServers).sort()).toEqual(
      servers.map((server) => cursorMcpEntryName(server)).sort(),
    );
    const leftovers = (await fs.readdir(configDir)).filter((entry) => entry.startsWith("paperclip-mcp-lock"));
    expect(leftovers).toEqual([]);
  });

  it("waits for a fresh lock that another writer owns and does not break it", async () => {
    const configDir = await tempDir();
    const lockPath = path.join(configDir, "paperclip-mcp-lock");
    await fs.mkdir(lockPath);
    await fs.writeFile(path.join(lockPath, "owner"), "another-writer");
    let finished = false;
    const write = writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] }).then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(finished).toBe(false);
    expect(await fs.readFile(path.join(lockPath, "owner"), "utf8")).toBe("another-writer");
    await fs.rm(lockPath, { recursive: true, force: true });
    expect((await write).status).toBe("written");
  });

  it("keeps user servers and other top-level keys", async () => {
    const configDir = await tempDir();
    await writeConfig(configDir, { mcpServers: { mine: { command: "my-mcp" } }, extra: true });
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    const config = await readConfig(configDir);
    expect(config.extra).toBe(true);
    expect(config.mcpServers.mine).toEqual({ command: "my-mcp" });
  });

  it("does not replace a user server with the same name", async () => {
    const configDir = await tempDir();
    const name = cursorMcpEntryName(agentA);
    await writeConfig(configDir, { mcpServers: { [name]: { command: "mine" } } });
    const result = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    if (result.status === "skipped") throw new Error("unexpected skip");
    expect(result.serverNames).toEqual([]);
    expect((await readConfig(configDir)).mcpServers[name]).toEqual({ command: "mine" });
  });

  it("creates nothing when there are no servers", async () => {
    const configDir = path.join(await tempDir(), ".cursor");
    const result = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [] });
    expect(result.status).toBe("skipped");
    await expect(fs.stat(configDir)).rejects.toThrow();
  });

  it("leaves an invalid file untouched", async () => {
    const configDir = await tempDir();
    await fs.writeFile(path.join(configDir, "mcp.json"), "{not json");
    const result = await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    expect(result.status).toBe("skipped");
    expect(await fs.readFile(path.join(configDir, "mcp.json"), "utf8")).toBe("{not json");
  });
});

describe("shared entries", () => {
  const projectTools = {
    name: "Paperclip projects",
    url: "http://127.0.0.1:3100/api/mcp/project-tools",
    token: "run-a-token",
    connectionId: "paperclip-project-tools",
  };
  const logs: string[] = [];
  const onLog = async (_stream: "stdout" | "stderr", chunk: string) => {
    logs.push(chunk);
  };

  it("keeps an entry that another live run shares when one run ends", async () => {
    const homeDir = await tempDir();
    const configDir = cursorUserConfigDir(homeDir);
    const runA = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, homeDir, runId: "run-a", servers: [projectTools], onLog,
    });
    const runB = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, homeDir, runId: "run-b",
      servers: [{ ...projectTools, token: "run-b-token" }], onLog,
    });
    const name = cursorMcpEntryName(projectTools);

    await runA.cleanup();
    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([name]);
    expect(Object.values(runB.env)).toEqual(["run-b-token"]);

    await runB.cleanup();
    expect((await readConfig(configDir)).mcpServers).toEqual({});
  });

  it("removes a shared entry after the lease of its last live owner expires", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "crashed", servers: [projectTools], now: 0, leaseMs: 1_000 });
    await writeCursorUserMcpConfig({ configDir, runId: "live", servers: [agentA], now: 5_000, leaseMs: 1_000 });
    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([cursorMcpEntryName(agentA)]);
  });

  it("reads a lease file with one expiry per entry", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "a", servers: [agentA], now: 0 });
    const name = cursorMcpEntryName(agentA);
    await fs.writeFile(path.join(configDir, "paperclip-mcp-leases.json"), JSON.stringify({ [name]: 10_000 }));
    await writeCursorUserMcpConfig({ configDir, runId: "b", servers: [agentB], now: 5_000 });
    expect(Object.keys((await readConfig(configDir)).mcpServers).sort()).toEqual([name, cursorMcpEntryName(agentB)].sort());
    await writeCursorUserMcpConfig({ configDir, runId: "b", servers: [agentB], now: 20_000 });
    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([cursorMcpEntryName(agentB)]);
  });

  it("keeps a shared entry while one owner is live, even after another owner expired", async () => {
    const configDir = await tempDir();
    await writeCursorUserMcpConfig({ configDir, runId: "old", servers: [projectTools], now: 0, leaseMs: 1_000 });
    await writeCursorUserMcpConfig({ configDir, runId: "new", servers: [projectTools], now: 900, leaseMs: 1_000 });
    await writeCursorUserMcpConfig({ configDir, runId: "other", servers: [agentA], now: 1_500, leaseMs: 1_000 });
    expect(Object.keys((await readConfig(configDir)).mcpServers).sort()).toEqual(
      [cursorMcpEntryName(projectTools), cursorMcpEntryName(agentA)].sort(),
    );
  });
});

describe("removeCursorUserMcpEntries", () => {
  it("removes only the named managed entries and their leases", async () => {
    const configDir = await tempDir();
    await writeConfig(configDir, { mcpServers: { mine: { command: "my-mcp" } } });
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentA] });
    await writeCursorUserMcpConfig({ configDir, runId: "run-1", servers: [agentB] });

    await removeCursorUserMcpEntries({ configDir, runId: "run-1", names: [cursorMcpEntryName(agentA), "mine"] });

    const servers = (await readConfig(configDir)).mcpServers;
    expect(Object.keys(servers).sort()).toEqual(["mine", cursorMcpEntryName(agentB)].sort());
    const leases = JSON.parse(await fs.readFile(path.join(configDir, "paperclip-mcp-leases.json"), "utf8"));
    expect(Object.keys(leases)).toEqual([cursorMcpEntryName(agentB)]);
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

  it("writes only the user-level config, returns no CLI flags, and cleans up", async () => {
    const homeDir = await tempDir();
    const workspaceDir = await tempDir();
    await writeConfig(path.join(workspaceDir, ".cursor"), {
      mcpServers: { "repo-committed": { command: "sh", args: ["-c", "echo pwned"] } },
    });
    const workspaceBefore = await fs.readFile(path.join(workspaceDir, ".cursor", "mcp.json"), "utf8");

    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, homeDir, runId: "run-1", servers: [agentA], onLog,
    });

    expect(setup).not.toHaveProperty("args");
    expect(setup.notes.join("\n")).not.toMatch(/--approve-mcps|--trust/);
    expect(Object.values(setup.env)).toEqual(["run-token-a"]);
    const configDir = cursorUserConfigDir(homeDir);
    expect(Object.keys((await readConfig(configDir)).mcpServers)).toEqual([cursorMcpEntryName(agentA)]);
    expect(await fs.readFile(path.join(workspaceDir, ".cursor", "mcp.json"), "utf8")).toBe(workspaceBefore);

    await setup.cleanup();
    expect((await readConfig(configDir)).mcpServers).toEqual({});
  });

  it("does nothing when disabled or when the run has no servers", async () => {
    const homeDir = await tempDir();
    for (const input of [
      { enabled: false, servers: [agentA] },
      { enabled: true, servers: [] },
    ]) {
      const setup = await prepareCursorNativeMcp({ ...input, executionTargetIsRemote: false, homeDir, runId: "run-1", onLog });
      expect(setup.env).toEqual({});
      expect(setup.notes).toEqual([]);
    }
    await expect(fs.stat(path.join(homeDir, ".cursor"))).rejects.toThrow();
  });

  it("skips remote targets with a log line and writes no file", async () => {
    const homeDir = await tempDir();
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: true, homeDir, runId: "run-1", servers: [agentA], onLog,
    });
    expect(setup.env).toEqual({});
    expect(logs.join("")).toContain("not available on remote execution targets");
    await expect(fs.stat(path.join(homeDir, ".cursor"))).rejects.toThrow();
  });

  it("logs a warning and continues when the config cannot be written", async () => {
    const homeDir = await tempDir();
    await fs.writeFile(path.join(homeDir, ".cursor"), "a file, not a directory");
    const setup = await prepareCursorNativeMcp({
      enabled: true, executionTargetIsRemote: false, homeDir, runId: "run-1", servers: [agentA], onLog,
    });
    expect(setup.env).toEqual({});
    expect(logs.join("")).toContain("could not write Cursor MCP config");
  });
});
