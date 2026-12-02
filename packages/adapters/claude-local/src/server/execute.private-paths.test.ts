import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runProcess, executeAcp } = vi.hoisted(() => ({ runProcess: vi.fn(), executeAcp: vi.fn(async () => ({ exitCode: 0 })) }));
vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>("@paperclipai/adapter-utils/execution-target");
  return { ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => {}),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => {}),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => process.execPath),
    runAdapterExecutionTargetProcess: runProcess,
  };
});
vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => executeAcp,
  resolveClaudeExecutionEngineForRun: async (ctx: { config: Record<string, unknown> }) => ({ engine: ctx.config.engine === "acp" ? "acp" : "cli", explicit: true }),
}));
import { execute } from "./execute.js";

describe("claude private-source boundary at adapter startup", () => {
  let cwd: string;
  let privateRoot: "present" | "missing" | "refused";
  let probe: { actor: string; denials: string[]; workspace: boolean };
  beforeEach(async () => {
    vi.clearAllMocks();
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "adapter-private-mask-"));
    privateRoot = "present";
    vi.stubEnv("PAPERCLIP_HOME", cwd);
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation((async (name: string, ...args: unknown[]) => {
      if (name === "/run/paperclip-private") {
        if (privateRoot !== "present") throw Object.assign(new Error("private root stat"), { code: privateRoot === "missing" ? "ENOENT" : "EACCES" });
        return stat(cwd);
      }
      return (stat as Function)(name, ...args);
    }) as typeof fs.stat);
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>("@paperclipai/adapter-utils/execution-target");
    runProcess.mockImplementation(async (runId, target, _command, _args, options) => {
      if (_args.includes("--version")) return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)\n", stderr: "" };
      // Substitute only the provider CLI: execute() still selects the real sandbox,
      // and the real execution-target/runChildProcess/bwrap launch consumes it.
      const script = `const fs=require('fs');const rows=[];for(const p of ['credential.json','broker.sock']){try{const fd=fs.openSync('/run/paperclip-private/'+p,'r');fs.closeSync(fd);rows.push('OPEN');}catch(e){rows.push(e.code);}}fs.writeFileSync('own-fixture','adapter fixture');console.log(JSON.stringify({actor:process.env.PAPERCLIP_AGENT_ID,denials:rows,workspace:fs.readFileSync('own-fixture','utf8')==='adapter fixture'}));`;
      const result = await actual.runAdapterExecutionTargetProcess(runId, target, process.execPath, ["-e", script], {
        ...options, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PAPERCLIP_AGENT_ID: options.env.PAPERCLIP_AGENT_ID }, stdin: "", timeoutSec: 15,
        onLog: async () => {},
      });
      expect(result.exitCode, result.stderr).toBe(0);
      probe = JSON.parse(result.stdout.trim());
      return { ...result, stdout: "" };
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(cwd, { recursive: true, force: true });
  });
  const start = (config: Record<string, unknown> = {}, executionTarget?: unknown) => execute({
    executionTarget,
    runId: "own-adapter-test-run",
    agent: { id: "own-adapter-test", companyId: "boundary-test-company", name: "Foreign worker", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { cwd, engine: "cli", outputInactivityTimeoutMs: null, ...config },
    context: {}, onLog: async () => {},
  } as never);

  it.runIf(Boolean(process.env.PAPERCLIP_TEST_BWRAP)).each([{}, { filesystemScope: "workspace" }])("denies private sources and retains own workspace with scopes %j", async config => {
    await start(config);
    expect(runProcess.mock.calls.filter(call => !call[3].includes("--version"))).toHaveLength(1);
    expect(probe.actor).toBe("own-adapter-test");
    expect(probe.denials).toEqual(["ENOENT", "ENOENT"]);
    expect(runProcess.mock.calls.find(call => !call[3].includes("--version"))![4].localProcessSandbox.protectServerPrivatePaths).toBe(true);
    expect(probe.workspace).toBe(true);
  });
  it.runIf(Boolean(process.env.PAPERCLIP_TEST_BWRAP))("retains unscoped stock execution when the private root is absent", async () => {
    privateRoot = "missing";
    await start();
    expect(runProcess.mock.calls.find(call => !call[3].includes("--version"))![4].localProcessSandbox).toBeNull();
    expect(probe.workspace).toBe(true);
  });
  it("refuses local ACP before an unconfined provider can start", async () => {
    const result = await start({ engine: "acp" });
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(result.errorMessage).toContain("confinement requires engine=cli");
    expect(runProcess).not.toHaveBeenCalled();
  });
  it("keeps local ACP when there is no server-private root", async () => {
    privateRoot = "missing";
    await start({ engine: "acp" });
    expect(executeAcp).toHaveBeenCalledTimes(1);
    expect(runProcess).not.toHaveBeenCalled();
  });
  it("does not apply the local private-root rule to a remote ACP target", async () => {
    privateRoot = "refused";
    await start({ engine: "acp" }, { kind: "remote", transport: "ssh", remoteCwd: "/workspace", spec: { host: "example.test", username: "fixture", port: 22, remoteCwd: "/workspace", remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true } });
    expect(executeAcp).toHaveBeenCalledTimes(1);
    expect(runProcess).not.toHaveBeenCalled();
  });
  it("fails closed on private-root inspection errors before starting a provider", async () => {
    privateRoot = "refused";
    await expect(start()).rejects.toThrow("private root stat");
    expect(runProcess).not.toHaveBeenCalled();
  });
});
