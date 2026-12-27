import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";
import { sessionCodec } from "./index.js";

const SESSION_ID = "20261006_200000_abcdef";
const INSTRUCTIONS = "Synthetic governance marker: request approval before governed actions.";

interface Invocation {
  args: string[];
  systemPrompt: string | null;
  runId: string;
}

describe("Hermes managed instruction delivery (real capture process)", () => {
  let dir: string;
  let command: string;
  let instructionsFilePath: string;
  let capturePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-instructions-"));
    command = path.join(dir, "hermes.cjs");
    instructionsFilePath = path.join(dir, "instructions.md");
    capturePath = path.join(dir, "invocations.jsonl");
    await fs.writeFile(instructionsFilePath, INSTRUCTIONS);
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  args,
  systemPrompt: process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT ?? null,
  runId: process.env.PAPERCLIP_RUN_ID,
}) + "\\n");
if (process.env.FIXTURE_STDOUT) console.log(process.env.FIXTURE_STDOUT);
if (args.includes("missing-session")) {
  console.error("\\u001b[1;31mSession missing-session not found.\\u001b[0m");
  process.exit(1);
}
if (process.env.FIXTURE_PROVIDER_ERROR) {
  console.error(process.env.FIXTURE_PROVIDER_ERROR);
  process.exit(1);
}
console.log("Fixture completed\\nsession_id: ${SESSION_ID}");
`, { mode: 0o700 });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-fresh",
      agent: {
        id: "agent-synthetic", companyId: "company-synthetic", name: "Hermes fixture",
        adapterType: "hermes_local", adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-synthetic" },
      config: {
        hermesCommand: command, provider: "openrouter", model: "fixture-model", cwd: dir,
        instructionsFilePath, env: { CAPTURE_PATH: capturePath }, timeoutSec: 10, graceSec: 1,
      },
      context: {
        issueId: "task-synthetic",
        paperclipTaskMarkdownAssignment: "Complete current synthetic task.",
        paperclipTaskMarkdownCompact: "Current synthetic task.",
        paperclipWake: {
          reason: "issue_commented",
          issue: { id: "task-synthetic", title: "Synthetic task", status: "in_progress" },
          comments: [{ id: "comment-synthetic", body: "Fresh human direction." }],
          commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
          fallbackFetchNeeded: false,
        },
      },
      onLog: async () => {},
      ...overrides,
    };
  }

  async function invocations(): Promise<Invocation[]> {
    return (await fs.readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  }

  function query(invocation: Invocation): string {
    return invocation.args[invocation.args.indexOf("-q") + 1];
  }

  it("rejects a missing managed home during environment checks", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fixture-host-key");
    const fixture = context();
    const result = await testEnvironment({
      companyId: fixture.agent.companyId,
      adapterType: "hermes_local",
      config: { ...fixture.config, managedGateway: true, provider: "openrouter" },
    });
    expect(result.status).toBe("fail");
    expect(result.checks).toContainEqual(expect.objectContaining({
      level: "error",
      code: "hermes_managed_gateway_home_invalid",
    }));
  });

  it("starts a dedicated gateway per run and preserves the session between launches", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fixture-host-key");
    const home = path.join(dir, "runtime");
    await fs.mkdir(home, { mode: 0o700 });
    await fs.writeFile(path.join(home, "paperclip-gateway-owner.json"), JSON.stringify({
      companyId: "company-synthetic", agentId: "agent-synthetic",
    }));
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HERMES_HOME;
const state = path.join(home, "gateway_state.json");
const args = process.argv.slice(2);
if (process.env.OPENAI_API_KEY) process.exit(1);
if (args.includes("gateway")) {
  if (process.env.PAPERCLIP_AGENT_JWT_SECRET || process.env.BETTER_AUTH_SECRET) process.exit(1);
  fs.writeFileSync(state, JSON.stringify({
    hermes_home: home, pid: process.pid, gateway_state: "running",
    fixtureRunId: process.env.PAPERCLIP_RUN_ID,
  }));
  process.on("SIGTERM", () => {
    fs.unlinkSync(state);
    process.exit(0);
  });
  setInterval(() => {}, 1000);
} else {
  const gateway = JSON.parse(fs.readFileSync(state, "utf8"));
  if (gateway.fixtureRunId !== process.env.PAPERCLIP_RUN_ID) process.exit(1);
  fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args, pid: gateway.pid }) + "\\n");
  if (process.env.BLOCK_TURN) setInterval(() => {}, 1000);
  else console.log("session_id: ${SESSION_ID}");
}
`);
    const first = context();
    first.config = {
      ...first.config, managedGateway: true,
      env: { CAPTURE_PATH: capturePath, HERMES_HOME: home,
        PAPERCLIP_AGENT_JWT_SECRET: "fixture-signing-key", BETTER_AUTH_SECRET: "fixture-auth-key" },
    };

    let checkedContention = false;
    first.onLog = async (_stream, message) => {
      if (!message.startsWith("[hermes] Starting Hermes Agent")) return;
      const contender = await execute({ ...first, runId: "overlap" });
      expect(contender.errorMessage).toContain("already has a Paperclip run");
      checkedContention = true;
    };
    const result = await execute(first);
    expect(checkedContention).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.sessionParams).toEqual({ sessionId: SESSION_ID });
    await expect(fs.stat(path.join(home, "gateway_state.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const second = await execute({
      ...first, runId: "run-resume", onLog: async () => {},
      runtime: { ...first.runtime, sessionParams: result.sessionParams ?? null },
    });
    expect(second.exitCode).toBe(0);
    const [started, resumed] = (await fs.readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(started.pid).not.toBe(resumed.pid);
    expect(resumed.args).toContain(SESSION_ID);

    const timedOut = await execute({
      ...first, runId: "run-timeout", onLog: async () => {},
      config: { ...first.config, timeoutSec: 1, graceSec: 5, env: { ...first.config.env as object, BLOCK_TURN: "1" } },
    });
    expect(timedOut.timedOut).toBe(true);
    for (const removed of ["gateway_state.json", ".paperclip-gateway.lock"]) {
      await expect(fs.stat(path.join(home, removed))).rejects.toMatchObject({ code: "ENOENT" });
    }

    const otherCompany = await execute({
      ...first, agent: { ...first.agent, companyId: "different-company" }, onLog: async () => {},
    });
    expect(otherCompany.errorMessage).toContain("not provisioned");
  });

  it.each([false, true])("keeps instructions out of fresh and resumed user turns (conversation=%s)", async (conversationMode) => {
    const fresh = context();
    fresh.context.conversationMode = conversationMode;
    const first = await execute(fresh);
    const params = sessionCodec.deserialize(sessionCodec.serialize(first.sessionParams ?? null));
    expect(params?.sessionId).toBe(SESSION_ID);
    await execute({ ...fresh, runId: "run-resumed", runtime: { ...fresh.runtime, sessionParams: params } });

    const [initial, resumed] = await invocations();
    expect(initial.args).not.toContain("--resume");
    expect(resumed.args.slice(resumed.args.indexOf("--resume"))).toEqual(["--resume", SESSION_ID]);
    for (const invocation of [initial, resumed]) {
      expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
      expect(invocation.systemPrompt).toContain(`Resolve any relative file references from ${dir}/`);
      expect(query(invocation)).not.toContain(INSTRUCTIONS);
      expect(query(invocation)).not.toContain("Safe multiline update pattern:");
      expect(query(invocation)).toContain("Fresh human direction.");
      expect(query(invocation)).toContain(invocation.runId);
      expect(query(invocation)).toContain("company-synthetic");
      expect(invocation.systemPrompt).toContain("$PAPERCLIP_API_KEY");
      expect(invocation.systemPrompt).toContain('-H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID"');
      expect(invocation.systemPrompt).toContain("body=$(cat <<'MD'");
      expect(invocation.systemPrompt).toContain("--data-binary @-");
      expect(invocation.systemPrompt).toContain('$api/issues/$PAPERCLIP_TASK_ID');
      expect(invocation.systemPrompt).not.toContain(invocation.runId);
    }
  });

  it("reapplies current instructions after edits and a session reset", async () => {
    const ctx = context();
    await execute(ctx);
    await fs.writeFile(instructionsFilePath, "Updated governance marker.");
    await execute({ ...ctx, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    await execute({ ...ctx, runId: "run-reset" });
    const [, edited, reset] = await invocations();
    for (const invocation of [edited, reset]) {
      expect(invocation.systemPrompt).toContain("Updated governance marker.");
      expect(invocation.systemPrompt).not.toContain(INSTRUCTIONS);
      expect(query(invocation)).not.toContain("Updated governance marker.");
    }
    expect(reset.args).not.toContain("--resume");
  });

  it("uses fresh wake context when persistence is disabled despite stored session params", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, persistSession: false }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [invocation] = await invocations();
    expect(invocation.args).not.toContain("--resume");
    expect(query(invocation)).toContain("## Paperclip Wake Payload");
    expect(query(invocation)).not.toContain("## Paperclip Resume Delta");
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
    expect(result.sessionParams).toBeUndefined();
  });

  it("keeps custom templates and quiet mode dynamic while preserving a configured system overlay", async () => {
    const ctx = context();
    await execute({ ...ctx, config: {
      ...ctx.config, quiet: true, promptTemplate: "Current custom direction for {{runId}}.",
      env: { CAPTURE_PATH: capturePath, HERMES_EPHEMERAL_SYSTEM_PROMPT: "User configured system guidance." },
    }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [invocation] = await invocations();
    expect(invocation.args).toContain("-Q");
    expect(query(invocation)).toContain("Current custom direction for run-fresh.");
    expect(query(invocation)).not.toContain(INSTRUCTIONS);
    expect(invocation.systemPrompt).toContain("User configured system guidance.");
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
  });

  it.each([false, true])("keeps an empty wake runnable with current identity (conversation=%s)", async (conversationMode) => {
    await execute(context({ context: { conversationMode } }));
    const [invocation] = await invocations();
    expect(query(invocation)).toContain("run-fresh");
    expect(query(invocation)).not.toContain(INSTRUCTIONS);
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
  });

  it("surfaces a missing session without automatically restarting work", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, runtime: { ...ctx.runtime, sessionParams: { sessionId: "missing-session" } } });
    const calls = await invocations();
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("--resume");
    expect(calls[0].systemPrompt).toContain(INSTRUCTIONS);
    expect(result.exitCode).toBe(1);
    expect(result.sessionParams).toBeUndefined();
  });

  it("does not retry provider failures as a missing session", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, env: { CAPTURE_PATH: capturePath, FIXTURE_PROVIDER_ERROR: "Error: provider unavailable" } }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    expect(await invocations()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe("Error: provider unavailable");
  });

  it("preserves failed work even when its output contains a missing-session diagnostic", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, env: {
      CAPTURE_PATH: capturePath,
      FIXTURE_STDOUT: `Already updated the task.\nSession ${SESSION_ID} not found.`,
      FIXTURE_PROVIDER_ERROR: "Error: provider unavailable after tool execution",
    } }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    expect(await invocations()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Already updated the task.");
    expect(result.errorMessage).toBe("Error: provider unavailable after tool execution");
  });

  it("removes an obsolete instruction overlay when the bundle is removed", async () => {
    const ctx = context();
    await execute(ctx);
    await execute({ ...ctx, config: { ...ctx.config, instructionsFilePath: undefined }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [, resumed] = await invocations();
    expect(resumed.systemPrompt).not.toContain(INSTRUCTIONS);
    expect(resumed.systemPrompt).toContain("Paperclip API guidance:");
    expect(query(resumed)).toContain("Fresh human direction.");
  });
});
