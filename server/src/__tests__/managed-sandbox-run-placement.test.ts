import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { environments } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adapterStartsNoHostProcess, findServerAdapter, registerServerAdapter, unregisterServerAdapter,
} from "../adapters/index.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { permittedInstructionsConfig } from "../services/agent-instructions-policy.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
import {
  db, externalDatabaseUrl, fixture, support, useWorkspacePreparationHarness,
} from "../services/heartbeat/__tests__/workspace-preparation-harness.js";
import { prepareHeartbeatWorkspace } from "../services/heartbeat/workspace-preparation.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";

const OUTBOUND = ["http", "openclaw_gateway", "hermes_gateway", "cursor_cloud", "headless"];
const HOST = ["process", "acpx_local", "hermes_local", "unknown_adapter"];
const REFUSED = { status: 422, details: { code: "managed_sandbox_requires_remote_execution_target" } };

const ENVIRONMENTS = {
  sandbox: { driver: "sandbox", config: { provider: "fake", image: "ubuntu:24.04", reuseLease: false } },
  computer: { driver: "plugin", config: { pluginKey: "example.agent-computer", driverKey: "tasks", driverConfig: {} } },
} as const;

describe.skipIf(!support.supported && !externalDatabaseUrl)("run placement when the managed sandbox is required", () => {
  useWorkspacePreparationHarness();

  async function prepare(adapterType: string, kind: keyof typeof ENVIRONMENTS, managedSandboxOnly = true, adapterConfig?: Record<string, unknown>) {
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

  it.each([["cwd", { cwd: "/srv/outside" }], ["command", { command: "/usr/bin/host-tool" }]] as const)(
    "refuses a restored revision whose host adapter config still carries a saved %s, so nothing runs on the host", async (_key, saved) => {
      await expect(prepare("process", "sandbox", true, saved)).rejects.toMatchObject(REFUSED);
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
    const { readdir } = await import("node:fs/promises");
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

  async function agentWithFiles(required: boolean) {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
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

  it("does not pass a cursor_cloud legacy instruction file on the host into the run config", async () => {
    const { agent, outside } = await agentWithFiles(true);
    const relative = await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: "AGENTS.md" }, "cursor_cloud");
    expect(relative.config).not.toHaveProperty("instructionsFilePath");
    const absolute = await permittedInstructionsConfig(agent, { model: "m", instructionsFilePath: outside }, "cursor_cloud");
    expect(absolute).toMatchObject({ blocked: true });
    expect(absolute.config).not.toHaveProperty("instructionsFilePath");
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
