import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_ADAPTER_TYPES } from "@paperclipai/shared";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { HOST_PROCESS_RESTRICTED_CODE, setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { buildExecutionWorkspaceAdapterConfig, parseIssueAssigneeAdapterOverrides } from "../services/execution-workspace-policy.js";
import { BUILTIN_ADAPTER_TYPES } from "../adapters/builtin-adapter-types.js";
import {
  getServerAdapter,
  listServerAdapters,
  requireServerAdapter,
} from "../adapters/registry.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fakeVibe(version = "3.2.7", includeThinking = true): Promise<{ command: string; cwd: string }> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-local-probe-test-"));
  roots.push(cwd);
  const command = path.join(cwd, "vibe");
  const flags = ["--prompt-file", "--output", "--output-dir", "--workdir", "--approval-policy", "--trust", "--model", "--resume", "--session-id",
    ...(includeThinking ? ["--thinking"] : [])].join(" ");
  await fs.writeFile(command, `#!/usr/bin/env node
if (process.argv.includes("--version")) console.log(${JSON.stringify(version)});
else if (process.argv.includes("--help")) console.log(${JSON.stringify(flags)});
`, { mode: 0o755 });
  return { command, cwd };
}

describe("vibe_local server registration", () => {
  it("is a builtin adapter type visible in the server registry", () => {
    expect(BUILTIN_ADAPTER_TYPES.has("vibe_local")).toBe(true);
    expect(AGENT_ADAPTER_TYPES).toContain("vibe_local");
    expect(listServerAdapters().some((adapter) => adapter.type === "vibe_local")).toBe(true);
  });

  it("exposes the execute, testEnvironment and session codec contract", () => {
    const adapter = requireServerAdapter("vibe_local");
    expect(adapter.type).toBe("vibe_local");
    expect(typeof adapter.execute).toBe("function");
    expect(typeof adapter.testEnvironment).toBe("function");
    expect(adapter.sessionCodec).toBeDefined();
    expect(adapter.sessionManagement?.supportsSessionResume).toBe(true);
    expect(adapter.models).toEqual([]);
    expect(adapter.supportsInstructionsBundle).toBe(true);
    expect(adapter.instructionsPathKey).toBe("instructionsFilePath");
    expect(adapter.requiresMaterializedRuntimeSkills).toBe(true);
    expect(typeof adapter.listSkills).toBe("function");
    expect(typeof adapter.syncSkills).toBe("function");
    expect(adapter.agentConfigurationDoc).toContain("vibe_local");
    expect(getServerAdapter("vibe_local")).toBe(adapter);
  });

  it("reports local environment diagnostics and verifies version and flags without network calls", async () => {
    const adapter = requireServerAdapter("vibe_local");
    const fake = await fakeVibe();
    const result = await adapter.testEnvironment({
      companyId: "company-1",
      adapterType: "vibe_local",
      config: fake,
    });
    expect(result.adapterType).toBe("vibe_local");
    expect(result.status).toBe("pass");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("vibe_cwd_valid");
    expect(codes).toContain("vibe_command_resolvable");
    expect(codes).toContain("vibe_version_supported");
    expect(codes).toContain("vibe_flags_supported");
    expect(codes).toContain("vibe_home_isolated");
    expect(codes).toContain("vibe_approval_policy");
    const approval = result.checks.find((check) => check.code === "vibe_approval_policy");
    expect(approval?.message).toContain("accept-edits");
  });

  it("probes with config.env PATH and the same adapter-owned isolation env as execution", async () => {
    const adapter = requireServerAdapter("vibe_local");
    const fake = await fakeVibe();
    const capture = path.join(fake.cwd, "probe-env.json");
    const configuredHome = path.join(fake.cwd, "configured-home");
    const flags = "--prompt-file --output --output-dir --workdir --approval-policy --trust --model --thinking --resume --session-id";
    await fs.writeFile(fake.command, `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv.includes("--version")) {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
    VIBE_HOME: process.env.VIBE_HOME,
    AGENTS_HOME: process.env.AGENTS_HOME,
    VIBE_TEST_DISABLE_KEYRING: process.env.VIBE_TEST_DISABLE_KEYRING,
    VIBE_ENABLE_SUBAGENTS: process.env.VIBE_ENABLE_SUBAGENTS,
    VIBE_EXPERIMENTAL_SHARED_APP_SERVER: process.env.VIBE_EXPERIMENTAL_SHARED_APP_SERVER,
    VIBE_APP_SERVER_CMD: process.env.VIBE_APP_SERVER_CMD,
    CUSTOM_PROBE: process.env.CUSTOM_PROBE,
  }));
  console.log("3.2.7");
} else if (process.argv.includes("--help")) {
  console.log(${JSON.stringify(flags)});
}
`, { mode: 0o755 });
    expect(process.env.PATH?.split(path.delimiter)).not.toContain(fake.cwd);
    const result = await adapter.testEnvironment({
      companyId: "company-1",
      adapterType: "vibe_local",
      config: {
        command: "vibe",
        cwd: fake.cwd,
        vibeHome: configuredHome,
        env: {
          PATH: [fake.cwd, path.dirname(process.execPath)].join(path.delimiter),
          VIBE_HOME: "/hostile/home",
          AGENTS_HOME: "/hostile/agents",
          VIBE_TEST_DISABLE_KEYRING: "0",
          VIBE_ENABLE_SUBAGENTS: "true",
          VIBE_EXPERIMENTAL_SHARED_APP_SERVER: "1",
          VIBE_APP_SERVER_CMD: "hostile-server",
          CUSTOM_PROBE: "from-config",
        },
      },
    });
    expect(result.status).toBe("pass");
    const env = JSON.parse(await fs.readFile(capture, "utf8")) as Record<string, string>;
    expect(env).toEqual({
      VIBE_HOME: configuredHome,
      AGENTS_HOME: path.join(configuredHome, "agents-home"),
      VIBE_TEST_DISABLE_KEYRING: "1",
      VIBE_ENABLE_SUBAGENTS: "false",
      VIBE_EXPERIMENTAL_SHARED_APP_SERVER: "0",
      VIBE_APP_SERVER_CMD: "",
      CUSTOM_PROBE: "from-config",
    });
  });

  it("fails before invoking the CLI when host processes are restricted", async () => {
    const adapter = requireServerAdapter("vibe_local");
    const fake = await fakeVibe();
    const marker = path.join(fake.cwd, "invoked");
    await fs.writeFile(fake.command, `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(marker)}, "invoked");
`, { mode: 0o755 });
    const restore = setHostProcessRestriction(() => true);
    try {
      const result = await adapter.testEnvironment({
        companyId: "company-1",
        adapterType: "vibe_local",
        config: fake,
      });
      expect(result.status).toBe("fail");
      expect(result.checks.map((check) => check.code)).toEqual([HOST_PROCESS_RESTRICTED_CODE]);
      expect(await fs.readFile(marker, "utf8").catch(() => null)).toBeNull();
    } finally {
      restore();
    }
  });

  it("fails the probe for an old CLI, missing flags, and remote targets", async () => {
    const adapter = requireServerAdapter("vibe_local");
    const old = await fakeVibe("3.2.6", false);
    const oldResult = await adapter.testEnvironment({ companyId: "company-1", adapterType: "vibe_local", config: old });
    expect(oldResult.status).toBe("fail");
    expect(oldResult.checks.map((check) => check.code)).toEqual(expect.arrayContaining(["vibe_version_unsupported", "vibe_flags_unsupported"]));
    const remoteResult = await adapter.testEnvironment({
      companyId: "company-1",
      adapterType: "vibe_local",
      config: old,
      executionTarget: { kind: "remote" } as never,
    });
    expect(remoteResult.status).toBe("fail");
    expect(remoteResult.checks.map((check) => check.code)).toEqual(["vibe_remote_target_unsupported"]);
  });

  it("keeps a malicious stored vibeHome override away from the execution filesystem sink", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-local-override-test-"));
    roots.push(root);
    const cwd = path.join(root, "work");
    const command = path.join(root, "vibe");
    const capture = path.join(root, "capture.json");
    const operatorHome = path.join(root, "operator-home");
    const sentinelHome = path.join(root, "agent-controlled-home");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(command, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const get = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const outputDir = get("--output-dir");
fs.mkdirSync(outputDir, { recursive: true });
const sessionId = get("--session-id") ?? "session-1";
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ VIBE_HOME: process.env.VIBE_HOME, argv: args }));
fs.writeFileSync(path.join(outputDir, "export.json"), JSON.stringify({
  schema_version: 1,
  exit_code: 0,
  session_id: sessionId,
  usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 },
  cost_usd: 0,
  outcome: "finished",
}));
`, { mode: 0o755 });
    const overrides = parseIssueAssigneeAdapterOverrides({
      adapterConfig: { vibeHome: sentinelHome, model: "task-model" },
    });
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        command,
        cwd,
        vibeHome: operatorHome,
        env: { CAPTURE_PATH: capture },
      },
      adapterConfigOverrides: overrides?.adapterConfig,
      projectPolicy: null,
      issueSettings: null,
      mode: "agent_default",
      legacyUseProjectWorkspace: null,
    });
    expect(config.vibeHome).toBe(operatorHome);
    expect(config.model).toBe("task-model");
    const ctx: AdapterExecutionContext = {
      runId: "run-security",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Vibe Agent",
        adapterType: "vibe_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config,
      context: {},
      onLog: async () => {},
    };

    const result = await requireServerAdapter("vibe_local").execute(ctx);

    expect(result.exitCode).toBe(0);
    const observed = JSON.parse(await fs.readFile(capture, "utf8")) as { VIBE_HOME: string };
    expect(observed.VIBE_HOME).toBe(operatorHome);
    expect((await fs.stat(operatorHome)).mode & 0o777).toBe(0o700);
    await expect(fs.access(sentinelHome)).rejects.toThrow();
  });
});
