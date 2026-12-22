import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { environments } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adapterStartsNoHostProcess, findServerAdapter, registerServerAdapter, unregisterServerAdapter,
} from "../adapters/index.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { permittedInstructionsConfig } from "../services/agent-instructions-policy.js";
import { agentService } from "../services/agents.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
import {
  db, externalDatabaseUrl, fixture, support, useWorkspacePreparationHarness,
} from "../services/heartbeat/__tests__/workspace-preparation-harness.js";
import { prepareHeartbeatWorkspace } from "../services/heartbeat/workspace-preparation.js";
import { permittedWorkingFolderConfig, setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";

const OUTBOUND = ["http", "openclaw_gateway", "hermes_gateway", "cursor_cloud", "headless"];
const HOST = ["process", "acpx_local", "hermes_local", "vibe_local", "unknown_adapter"];
const REFUSED = { status: 422, details: { code: "managed_sandbox_requires_remote_execution_target" } };

const ENVIRONMENTS = {
  sandbox: { driver: "sandbox", config: { provider: "fake", image: "ubuntu:24.04", reuseLease: false } },
  computer: { driver: "plugin", config: { pluginKey: "example.agent-computer", driverKey: "tasks", driverConfig: {} } },
} as const;

describe.skipIf(!support.supported && !externalDatabaseUrl)("run placement when the managed sandbox is required", () => {
  useWorkspacePreparationHarness();

  async function prepare(adapterType: string, kind: keyof typeof ENVIRONMENTS, managedSandboxOnly = true, adapterConfig?: Record<string, unknown>, restore?: (agentId: string) => Promise<Record<string, unknown>>) {
    const { input } = await fixture();
    const [row] = await db.insert(environments).values({ name: `Managed ${randomUUID()}`, status: "active", ...ENVIRONMENTS[kind] }).returning();
    const environment = (await environmentService(db).getById(row!.id))!;
    const runtime = {
      supportsTasks: async () => true,
      supportsSync: async () => false,
      resolveCapabilities: async () => null,
      realizeWorkspace: async () => ({ cwd: "/workspace", metadata: {} }),
      acquireRunLease: async () => {
        const lease = await environmentService(db).acquireLease({ companyId: input.agent.companyId, environmentId: environment.id,
          heartbeatRunId: input.run.id, issueId: input.task.issueId, leasePolicy: "ephemeral", provider: environment.driver,
          providerLeaseId: randomUUID(), metadata: { driver: environment.driver, remoteCwd: "/workspace", agentId: input.agent.id } });
        return { environment, lease, leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } };
      },
      releaseRunLeases: async () => [],
    } as unknown as EnvironmentRuntimeService;
    input.services.envOrchestrator = environmentRunOrchestrator(db, { environmentRuntime: runtime });
    input.agent.adapterType = adapterType;
    if (adapterConfig) input.agent.adapterConfig = { ...(input.agent.adapterConfig as Record<string, unknown>), ...adapterConfig };
    if (restore) {
      const restored = await restore(input.agent.id);
      input.agent.adapterConfig = restored;
      input.config.mergedConfig = { ...input.config.mergedConfig, ...restored };
    }
    input.environment.selectedEnvironmentId = environment.id;
    input.environment.selectedEnvironmentForConfig = environment;
    input.environment.environmentResolution = { environmentId: environment.id, source: "managed" };
    input.policy.executionPolicy = { executionMode: "any", managedSandboxOnly };
    return prepareHeartbeatWorkspace(db, input);
  }

  it.each(["sandbox", "computer"] as const)("runs a Paperclip Runner agent on a managed %s", async (kind) => {
    const result = await prepare("paperclip_runner", kind);
    expect(result.executionTarget).toMatchObject({ kind: "remote", transport: "sandbox" });
  }, 30_000);

  it.each(OUTBOUND.flatMap((adapter) => [[adapter, "sandbox"], [adapter, "computer"]] as const))(
    "still runs %s, which starts no host process, on a managed %s", async (adapter, kind) => {
      expect((await prepare(adapter, kind)).executionTarget).toBeNull();
    }, 30_000);

  it.each([["aws_agentcore"], ["antigravity"], ["cursor"]] as const)(
    "runs a Paperclip Runner %s provider on a managed sandbox", async (provider) => {
      const config = provider === "antigravity" || provider === "cursor"
        ? { provider: "acpx", acpxAgent: provider } : { provider };
      expect((await prepare("paperclip_runner", "sandbox", true, config)).executionTarget)
        .toMatchObject({ kind: "remote", transport: "sandbox" });
    }, 30_000);

  it.each([
    [{ provider: "some_unlisted_provider" }],
    [{ provider: "acpx", acpxAgent: "some_unlisted_agent" }],
    [{ provider: "headless" }],
    [{}],
  ])(
    "runs a Paperclip Runner whose provider is not in the telemetry list (the \"other\" bucket) on a managed sandbox: %o", async (config) => {
      expect((await prepare("paperclip_runner", "sandbox", true, config)).executionTarget)
        .toMatchObject({ kind: "remote", transport: "sandbox" });
    }, 30_000);

  it.each([...HOST.map((adapter) => [adapter, "sandbox"] as const), ["process", "computer"] as const, ["claude_local", "computer"] as const])(
    "refuses %s, which would start a host process, on a managed %s", async (adapter, kind) => {
      await expect(prepare(adapter, kind)).rejects.toMatchObject(REFUSED);
    }, 30_000);

  it.each(["cwd", "command"] as const)(
    "rolls back to a revision with a saved %s, then neither places nor starts it on the host", async (key) => {
      const folder = await realpath(await mkdtemp(path.join(tmpdir(), "paperclip-restored-")));
      const started = path.join(folder, "started");
      const script = path.join(folder, "tool.sh");
      await writeFile(script, `#!/bin/sh\ntouch "${started}"\n`, { mode: 0o755 });
      const saved = key === "cwd" ? { command: "/bin/sh", args: ["tool.sh"], cwd: folder } : { command: script };
      let restored: Record<string, unknown> = {};
      const restore = async (agentId: string) => {
        const service = agentService(db);
        await service.update(agentId, { adapterConfig: saved }, { recordRevision: { source: "test" } });
        const [revision] = await service.listConfigRevisions(agentId);
        await service.update(agentId, { adapterConfig: { command: "/usr/bin/true" } });
        expect((await service.getById(agentId))?.adapterConfig).not.toHaveProperty(key, saved[key as keyof typeof saved]);
        restored = (await service.rollbackConfigRevision(agentId, revision!.id, {}))!.adapterConfig as Record<string, unknown>;
        expect(restored).toMatchObject(saved);
        return restored;
      };
      const run = () => findServerAdapter("process")!.execute({
        runId: randomUUID(), agent: { id: randomUUID(), companyId: randomUUID(), name: "Agent", adapterType: "process", adapterConfig: restored },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: restored, context: {}, onLog: async () => {},
      });
      let required = true;
      const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: required }) });
      try {
        await expect(prepare("process", "sandbox", true, undefined, restore)).rejects.toMatchObject(REFUSED);
        expect(await run()).toMatchObject({ exitCode: 1, errorMessage: "This instance runs agent commands only in the managed sandbox." });
        expect(existsSync(started)).toBe(false);
        required = false;
        expect(await run()).toMatchObject({ exitCode: 0 });
        expect(existsSync(started), "the same saved values start when the managed sandbox is not required").toBe(true);
      } finally { restoreFloor(); await rm(folder, { recursive: true, force: true }); }
    }, 30_000);

  it("leaves placement alone when the managed sandbox is not required", async () => {
    expect((await prepare("process", "sandbox", false)).executionTarget).toBeNull();
  }, 30_000);
});

describe("adapterStartsNoHostProcess", () => {
  it("covers exactly the shipped adapters that only make outbound calls", () => {
    for (const type of OUTBOUND) expect(adapterStartsNoHostProcess(type), type).toBe(true);
    for (const type of [...HOST, "claude_local", "codex_local", "paperclip_runner", "opencode_local"]) {
      expect(adapterStartsNoHostProcess(type), type).toBe(false);
    }
  });

  it.each(["http", "example_plugin"])("ignores the declaration on a plugin registered as %s", (type) => {
    registerServerAdapter({ ...findServerAdapter("http")!, type, startsNoHostProcess: true });
    try { expect(adapterStartsNoHostProcess(type)).toBe(false); }
    finally { unregisterServerAdapter(type); }
  });

  it("is declared only by sources that use no process helper", async () => {
    const repository = path.resolve(import.meta.dirname, "../../..");
    const roots = ["server/src/adapters/http", "packages/adapters/openclaw-gateway/src/server",
      "packages/adapters/hermes/src/gateway/server", "packages/adapters/cursor-cloud/src/server"];
    for (const root of roots) {
      const files = (await readdir(path.join(repository, root))).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
      expect(files.length, root).toBeGreaterThan(0);
      for (const file of files) {
        expect(await readFile(path.join(repository, root, file), "utf8"), `${root}/${file}`)
          .not.toMatch(/child_process|runChildProcess|runAdapterExecutionTarget|\bspawn\(/);
      }
    }
  });
});

describe("permittedInstructionsConfig", () => {
  let restore = () => {};
  afterEach(() => { restore(); restore = () => {}; vi.unstubAllEnvs(); });

  let required = true;
  async function agentWithFiles(managedSandboxOnly: boolean) {
    required = managedSandboxOnly;
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "paperclip-instructions-")));
    vi.stubEnv("PAPERCLIP_HOME", root);
    restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: required }) });
    const agent = { id: randomUUID(), companyId: randomUUID(), name: "Agent", adapterConfig: {} };
    const managed = resolveManagedInstructionsRoot(agent);
    await mkdir(managed, { recursive: true });
    await writeFile(path.join(managed, "AGENTS.md"), "managed");
    const outside = path.join(root, "notes.md");
    await writeFile(outside, "outside");
    return { agent, managed, outside };
  }

  it("keeps a managed path unchanged", async () => {
    const { agent, managed } = await agentWithFiles(true);
    const config = { instructionsBundleMode: "managed", instructionsRootPath: managed,
      instructionsEntryFile: "AGENTS.md", instructionsFilePath: path.join(managed, "AGENTS.md") };
    const result = await permittedInstructionsConfig(agent, config);
    expect(result).toEqual({ config, omitted: false, blocked: false });
    expect(result.config).toBe(config);
  });

  it("blocks the run when a host path outside managed storage holds instructions", async () => {
    const { agent, managed, outside } = await agentWithFiles(true);
    const linked = path.join(managed, "linked.md");
    await symlink(outside, linked);
    for (const file of [outside, linked]) {
      expect(await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: file }), file)
        .toEqual({ config: { model: "m" }, omitted: false, blocked: true });
    }
  });

  it("carries on when an outside path has no instruction content to load", async () => {
    const { agent, outside } = await agentWithFiles(true);
    expect(await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: `${outside}.missing` }))
      .toEqual({ config: { model: "m" }, omitted: true, blocked: false });
  });

  it("loads instructions saved elsewhere under the same company's managed area", async () => {
    const { agent, managed } = await agentWithFiles(true);
    const companyRoot = path.resolve(managed, "..", "..", "..");
    const otherRoot = path.join(companyRoot, "agents", randomUUID(), "instructions");
    await mkdir(otherRoot, { recursive: true });
    await writeFile(path.join(otherRoot, "AGENTS.md"), "company-managed");
    const config = { instructionsBundleMode: "external", instructionsRootPath: otherRoot,
      instructionsEntryFile: "AGENTS.md", instructionsFilePath: path.join(otherRoot, "AGENTS.md") };
    const result = await permittedInstructionsConfig(agent, config);
    expect(result).toEqual({ config, omitted: false, blocked: false });
    expect(result.config).toBe(config);
  });

  it("uses the managed copy when the saved folder belongs to an earlier host, or names another file", async () => {
    const { agent, managed, outside } = await agentWithFiles(true);
    const earlier = `/earlier-host/companies/${agent.companyId}/agents/${agent.id}/instructions`;
    for (const [rootPath, file] of [[earlier, `${earlier}/AGENTS.md`], [managed, outside]]) {
      expect(await permittedInstructionsConfig(agent, { instructionsBundleMode: "managed", instructionsRootPath: rootPath,
        instructionsEntryFile: "AGENTS.md", instructionsFilePath: file })).toEqual({ omitted: false, blocked: false, config: {
        instructionsBundleMode: "managed", instructionsRootPath: managed, instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: path.join(managed, "AGENTS.md") } });
    }
  });

  it("blocks an agentsMdPath that points at an outside host file at run time", async () => {
    const { agent, outside } = await agentWithFiles(true);
    expect(await permittedInstructionsConfig(agent, { model: "m", agentsMdPath: outside }))
      .toEqual({ config: { model: "m" }, omitted: false, blocked: true });
  });

  it("blocks an outside path held under the adapter's declared instruction key", async () => {
    const { agent, outside } = await agentWithFiles(true);
    expect(await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: outside }, "cursor"))
      .toEqual({ config: { model: "m" }, omitted: false, blocked: true });
  });

  it.each([
    ["a relative path with no cwd", { instructionsFilePath: "AGENTS.md" }],
    ["a relative path with a relative cwd", { instructionsFilePath: "AGENTS.md", cwd: "rel/dir" }],
    ["a malformed non-string value", { instructionsFilePath: 123 }],
    ["a malformed agentsMdPath value", { agentsMdPath: { nested: true } }],
  ])("never leaves %s pointing at a host file in the returned run config", async (_label, extra) => {
    const { agent } = await agentWithFiles(true);
    const result = await permittedInstructionsConfig(agent, { model: "m", ...extra });
    expect(result.config).not.toHaveProperty("instructionsFilePath");
    expect(result.config).not.toHaveProperty("agentsMdPath");
    expect((result.config as Record<string, unknown>).model).toBe("m");
  });

  it("drops a relative traversal that escapes the managed cwd from the returned run config", async () => {
    const { agent, managed } = await agentWithFiles(true);
    const result = await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: "../../../../etc/passwd", cwd: managed });
    expect(result.config).not.toHaveProperty("instructionsFilePath");
    expect((result.config as Record<string, unknown>).model).toBe("m");
  });

  it("rewrites a managed bundle to managed storage and removes an outside agentsMdPath", async () => {
    const { agent, managed } = await agentWithFiles(true);
    const earlier = `/earlier-host/companies/${agent.companyId}/agents/${agent.id}/instructions`;
    const result = await permittedInstructionsConfig(agent, {
      instructionsBundleMode: "managed", instructionsRootPath: earlier, instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: `${earlier}/AGENTS.md`, agentsMdPath: "/srv/outside/AGENTS.md",
    });
    expect(result).toMatchObject({ omitted: false, blocked: false });
    expect(result.config).not.toHaveProperty("agentsMdPath");
    expect(result.config).toMatchObject({
      instructionsBundleMode: "managed", instructionsRootPath: managed,
      instructionsEntryFile: "AGENTS.md", instructionsFilePath: path.join(managed, "AGENTS.md"),
    });
  });

  it("keeps a server file out of the prompt of a Cursor cloud run, however the path is written", async () => {
    const { agent, managed, outside } = await agentWithFiles(true);
    const marker = `server-file-${randomUUID()}`;
    await writeFile(outside, marker);
    const promptFor = async (config: Record<string, unknown>) => {
      let prompt = "";
      const beforeFirstRequest = new Error("stop before the first Cursor request");
      await expect(findServerAdapter("cursor_cloud")!.execute({
        runId: randomUUID(), agent: { ...agent, adapterType: "cursor_cloud" },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config, context: {}, onLog: async () => {},
        onMeta: async (meta) => { prompt = meta.prompt ?? ""; throw beforeFirstRequest; },
      })).rejects.toBe(beforeFirstRequest);
      return prompt;
    };
    for (const location of [
      { instructionsFilePath: path.relative(process.cwd(), outside) },
      { instructionsFilePath: outside },
      { instructionsFilePath: ` ${outside}`, cwd: managed },
    ]) {
      const config = { env: { CURSOR_API_KEY: "example" }, repoUrl: "https://example.com/repo.git", promptTemplate: "Do the work", ...location };
      expect(await promptFor(config), "the adapter reads this path when nothing removes it").toContain(marker);
      const prompt = await promptFor((await permittedInstructionsConfig(agent, config, "cursor_cloud")).config);
      expect(prompt).toContain("Do the work");
      expect(prompt, JSON.stringify(location)).not.toContain(marker);
    }
    const inManaged = { env: { CURSOR_API_KEY: "example" }, repoUrl: "https://example.com/repo.git", promptTemplate: "Do the work",
      instructionsFilePath: "AGENTS.md", cwd: managed };
    expect(await promptFor((await permittedInstructionsConfig(agent, inManaged, "cursor_cloud")).config)).toContain("managed");
  });

  it("hands a permitted relative path to the adapter as the full path that was checked", async () => {
    const { agent, managed } = await agentWithFiles(true);
    const result = await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: " AGENTS.md ", cwd: managed }, "cursor_cloud");
    expect(result).toEqual({ omitted: false, blocked: false, config: { model: "m", instructionsFilePath: path.join(managed, "AGENTS.md"), cwd: managed } });
  });

  it.each(["instructionsFilePath", "agentsMdPath", "instructionsRootPath", "customPathKey"].flatMap((key) =>
    [" OUT", "OUT ", "\t\nOUT", "~/x/AGENTS.md", " ~/x/AGENTS.md", "IN ", " IN"].map((written) => [key, written] as const)))(
    "keeps only checked full paths for %s written as %j", async (key, written) => {
      const { agent, managed, outside } = await agentWithFiles(true);
      registerServerAdapter({ ...findServerAdapter("http")!, type: "example_custom_key", instructionsPathKey: "customPathKey" });
      try {
        const inside = key === "instructionsRootPath" ? managed : path.join(managed, "AGENTS.md");
        const value = written.replace("OUT", key === "instructionsRootPath" ? path.dirname(outside) : outside).replace("IN", inside);
        const config = { model: "m", cwd: managed, [key]: value };
        const result = await permittedInstructionsConfig(agent, config, "example_custom_key");
        expect(result.config).toEqual(written.includes("IN") ? { ...config, [key]: inside } : { model: "m", cwd: managed });
        required = false;
        expect((await permittedInstructionsConfig(agent, config, "example_custom_key")).config).toBe(config);
      } finally { unregisterServerAdapter("example_custom_key"); }
    });

  it.each(["instructionsFilePath", "agentsMdPath", "instructionsRootPath", "customPathKey"].flatMap((key) =>
    [undefined, null, "", "  \t"].flatMap((blank) => [false, true].map((besidePermitted) => [key, blank, besidePermitted] as const))))(
    "treats a blank %s (%j) as not set, beside a permitted path: %s", async (key, blank, besidePermitted) => {
      const { agent, managed } = await agentWithFiles(true);
      registerServerAdapter({ ...findServerAdapter("http")!, type: "example_custom_key", instructionsPathKey: "customPathKey" });
      try {
        const config = { model: "m", ...(besidePermitted
          ? { [key === "instructionsFilePath" ? "agentsMdPath" : "instructionsFilePath"]: path.join(managed, "AGENTS.md") } : {}), [key]: blank };
        const result = await permittedInstructionsConfig(agent, config, "example_custom_key");
        expect(result).toEqual({ config, omitted: false, blocked: false });
        expect(result.config).toBe(config);
      } finally { unregisterServerAdapter("example_custom_key"); }
    });

  it("changes nothing when the managed sandbox is not required", async () => {
    const { agent, outside } = await agentWithFiles(false);
    const config = { instructionsFilePath: outside };
    expect((await permittedInstructionsConfig(agent, config)).config).toBe(config);
  });

  it("leaves a relative path with no cwd untouched on a self-hosted instance", async () => {
    const { agent } = await agentWithFiles(false);
    const config = { model: "m", instructionsFilePath: "AGENTS.md" };
    expect((await permittedInstructionsConfig(agent, config)).config).toBe(config);
  });
});

describe("saved working folder of a managed sandbox run", () => {
  let restore = () => {};
  const folders: string[] = [];
  afterEach(async () => {
    restore();
    vi.unstubAllEnvs();
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  });
  async function setup(managedSandboxOnly = true) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "paperclip-working-folder-")));
    folders.push(root);
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "home"));
    vi.stubEnv("HOME", path.join(root, "user"));
    restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: managedSandboxOnly }) });
    const agent = { id: randomUUID(), companyId: randomUUID(), name: "Agent", adapterConfig: {} };
    const own = resolveDefaultAgentWorkspaceDir(agent.id);
    await mkdir(own, { recursive: true });
    return { root, agent, own, owner: { companyId: agent.companyId, agentId: agent.id } };
  }

  function uploadOnlySandbox(remote: string) {
    return { execute: async (input: { command: string; args?: string[]; cwd?: string; stdin?: string }) => {
      const result = { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: null };
      if (![input.command, ...(input.args ?? [])].some((part) => part.includes(remote))) return result;
      return await new Promise<typeof result>((resolve) => {
        const child = spawn(input.command, input.args ?? [], { cwd: remote, env: { PATH: "/usr/bin:/bin", HOME: remote } });
        let stdout = "", stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => resolve({ ...result, exitCode: 127, stderr: String(error) }));
        child.on("close", (code) => resolve({ ...result, exitCode: code ?? 1, stdout, stderr }));
        child.stdin.on("error", () => {});
        child.stdin.end(input.stdin ?? "");
      });
    } };
  }

  it.each([
    ["claude_local", "cli"], ["codex_local", "cli"], ["cursor", "cli"], ["gemini_local", "cli"], ["grok_local", "cli"],
    ["kimi_local", "cli"], ["opencode_local", "cli"], ["pi_local", "cli"],
    ["claude_local", "acp"], ["codex_local", "acp"], ["gemini_local", "acp"], ["kimi_local", "acp"],
  ])("%s (%s) sends the folder Core chose, never a refused saved folder", async (type, engine) => {
    const { root, agent, own, owner } = await setup();
    const saved = path.join(root, "saved");
    await mkdir(saved);
    await writeFile(path.join(saved, "saved-folder.txt"), "x");
    await writeFile(path.join(own, "core-folder.txt"), "x");
    const sentFiles = async (config: Record<string, unknown>) => {
      const remote = path.join(root, `remote-${randomUUID()}`);
      await mkdir(remote);
      await findServerAdapter(type)!.execute({
        runId: randomUUID(), agent: { ...agent, adapterType: type },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config, onLog: async () => {}, authToken: "example",
        context: { paperclipWorkspace: { cwd: own, source: "agent_home", agentHome: own } },
        executionTarget: { kind: "remote", transport: "sandbox", providerKey: "example", remoteCwd: remote,
          runner: uploadOnlySandbox(remote) } as never,
      }).catch(() => undefined);
      return new Set((await readdir(remote, { recursive: true })).map((file) => path.basename(file)).filter((file) => file === "saved-folder.txt" || file === "core-folder.txt"));
    };
    const config = { engine, command: "example-cli", agentCommand: "example-cli", model: "openai/example", timeoutSec: 20, cwd: saved,
      env: { OPENAI_API_KEY: "example", ANTHROPIC_API_KEY: "example", GEMINI_API_KEY: "example", KIMI_API_KEY: "example" } };
    expect(await sentFiles(config), "this adapter sends the saved folder when Core passes it on").toEqual(new Set(["saved-folder.txt"]));
    expect(await sentFiles(await permittedWorkingFolderConfig(config, owner))).toEqual(new Set(["core-folder.txt"]));
  }, 60_000);

  it("covers every adapter that prefers a saved folder over the agent's own", async () => {
    const adapters = path.resolve(import.meta.dirname, "../../../packages/adapters");
    const found: string[] = [];
    for (const name of await readdir(adapters)) {
      const source = await readFile(path.join(adapters, name, "src/server/execute.ts"), "utf8").catch(() => "");
      if (source.includes("useConfiguredInsteadOfAgentHome")) found.push(name);
    }
    expect(found.sort()).toEqual(["claude-local", "codex-local", "cursor-local", "gemini-local", "grok-local", "kimi-local", "opencode-local", "pi-local", "vibe-local"]);
  });

  it("rejects Vibe remote execution before workspace placement", async () => {
    const { root, agent, own } = await setup();
    const saved = path.join(root, "saved");
    const remote = path.join(root, "remote-vibe");
    await mkdir(saved);
    await mkdir(remote);
    await writeFile(path.join(own, "core-folder.txt"), "x");
    await writeFile(path.join(saved, "saved-folder.txt"), "x");
    const result = await findServerAdapter("vibe_local")!.execute({
      runId: randomUUID(),
      agent: { ...agent, adapterType: "vibe_local" },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: path.join(root, "must-not-run"), cwd: saved },
      onLog: async () => {},
      context: { paperclipWorkspace: { cwd: own, source: "agent_home", agentHome: own } },
      executionTarget: { kind: "remote", transport: "sandbox", providerKey: "example", remoteCwd: remote,
        runner: uploadOnlySandbox(remote) } as never,
    });
    expect(result).toMatchObject({ exitCode: 1, errorCode: "remote_target_unsupported", usageComplete: false });
    expect(await readdir(remote)).toEqual([]);
  });

  it("keeps a permitted folder, hands on only the checked path, and drops the rest", async () => {
    const { root, own, owner } = await setup();
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(own, "linked"));
    const result = async (cwd: unknown) => permittedWorkingFolderConfig({ model: "m", cwd }, owner);
    expect(await result(own)).toEqual({ model: "m", cwd: own });
    expect(await result(` ${own}/repo `)).toEqual({ model: "m", cwd: path.join(own, "repo") });
    for (const cwd of [outside, ` ${outside}`, `${own}/../../../outside`, path.join(own, "linked"), "relative", "~/x", 7, { a: 1 }, "  "]) {
      expect(await result(cwd), JSON.stringify(cwd)).toEqual({ model: "m" });
    }
    for (const cwd of [undefined, null, ""]) expect(await result(cwd)).toEqual({ model: "m", cwd });
  });

  it("leaves every saved folder alone when the managed sandbox is not required", async () => {
    const { root, owner } = await setup(false);
    for (const cwd of [root, "relative", "~/x", 7]) {
      const config = { model: "m", cwd };
      expect(await permittedWorkingFolderConfig(config, owner)).toBe(config);
    }
  });
});
