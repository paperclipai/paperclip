import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { execute } from "./execute.js";

const CAPTURED_ENV_KEYS = [
  "PAPERCLIP_AGENT_ID",
  "PAPERCLIP_COMPANY_ID",
  "PAPERCLIP_API_URL",
  "PAPERCLIP_RUN_ID",
  "PAPERCLIP_API_KEY",
  "PAPERCLIP_TASK_ID",
  "PAPERCLIP_WAKE_REASON",
  "PAPERCLIP_WAKE_COMMENT_ID",
  "PAPERCLIP_APPROVAL_ID",
  "PAPERCLIP_APPROVAL_STATUS",
  "PAPERCLIP_LINKED_ISSUE_IDS",
  "PAPERCLIP_ISSUE_WORK_MODE",
  "PAPERCLIP_WORKSPACE_CWD",
  "PAPERCLIP_WORKSPACE_ID",
  "PAPERCLIP_WAKE_PAYLOAD_JSON",
  "PAPERCLIP_AGENT_PRIVATE_KEY",
  "PAPERCLIP_RUNTIME_TOOLS_MCP_URL",
  "PAPERCLIP_RUNTIME_TOOLS_TOKEN",
  "VIBE_HOME",
  "AGENTS_HOME",
  "VIBE_TEST_DISABLE_KEYRING",
  "VIBE_ENABLE_SUBAGENTS",
  "VIBE_EXPERIMENTAL_SHARED_APP_SERVER",
  "VIBE_APP_SERVER_CMD",
  "VIBE_APP_SERVER_BUILD",
  "CUSTOM_SURVIVES",
];

const FAKE_VIBE_SOURCE = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const getArg = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};
const capture = process.env.FAKE_VIBE_CAPTURE;
if (capture) {
  const promptFile = getArg("--prompt-file");
  let prompt = null;
  try {
    prompt = promptFile ? fs.readFileSync(promptFile, "utf8") : null;
  } catch {
    prompt = null;
  }
  const env = {};
  for (const key of ${JSON.stringify(CAPTURED_ENV_KEYS)}) {
    env[key] = process.env[key] ?? null;
  }
  fs.appendFileSync(capture, JSON.stringify({
    argv: args,
    prompt,
    env,
    VIBE_HOME: process.env.VIBE_HOME ?? null,
    PAPERCLIP_RUN_ID: process.env.PAPERCLIP_RUN_ID ?? null,
    PAPERCLIP_AGENT_ID: process.env.PAPERCLIP_AGENT_ID ?? null,
  }) + "\\n");
}
const resume = getArg("--resume");
if (resume === "unknown-session-id") {
  const unknownExport = process.env.FAKE_VIBE_UNKNOWN_EXPORT;
  const outputDir = getArg("--output-dir");
  if (unknownExport && outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "export.json"), unknownExport);
  }
  if (!process.env.FAKE_VIBE_UNKNOWN_SILENT) {
    process.stderr.write("Error: unknown session unknown-session-id\\n");
  }
  process.exit(1);
}
if (resume === "stdout-session-id") {
  process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: "Error: Session not found: stdout-session-id" }] }) + "\\n");
  process.exit(1);
}
const sessionId = resume ?? getArg("--session-id") ?? "fake-session-default";
const lines = [
  JSON.stringify({ type: "message", role: "user", sessionId, content: [{ type: "text", text: "prompt" }] }),
  JSON.stringify({ type: "message", role: "assistant", sessionId, content: [{ type: "text", text: "fake assistant reply" }] }),
];
process.stdout.write(lines.join("\\n") + "\\n");
const outputDir = getArg("--output-dir");
if (outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "export.json"), JSON.stringify({
    schema_version: 1,
    exit_code: 0,
    session_id: sessionId,
    usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 10 },
    cost_usd: 0.01,
    outcome: "finished",
    stop_reason: "end_turn",
  }));
}
process.exit(0);
`;

interface CaptureEntry {
  argv: string[];
  prompt: string | null;
  env: Record<string, string | null>;
  VIBE_HOME: string | null;
  PAPERCLIP_RUN_ID: string | null;
  PAPERCLIP_AGENT_ID: string | null;
}

describe("execute with a fake vibe CLI", () => {
  let root: string;
  let command: string;
  let cwd: string;
  let capturePath: string;
  let previousPaperclipHome: string | undefined;
  let variantCounter = 0;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-local-execute-test-"));
    command = path.join(root, "fake-vibe.mjs");
    await fs.writeFile(command, FAKE_VIBE_SOURCE, { mode: 0o755 });
    cwd = path.join(root, "work");
    await fs.mkdir(cwd, { recursive: true });
    capturePath = path.join(root, "capture.ndjson");
    variantCounter = 0;
    previousPaperclipHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  });

  afterEach(async () => {
    if (previousPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = previousPaperclipHome;
    }
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function readCapture(): Promise<CaptureEntry[]> {
    const raw = await fs.readFile(capturePath, "utf8").catch(() => "");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as CaptureEntry);
  }

  async function variantCommand(exportJson: string | null, exitCode = 0, stderr = "", addEnvelope = true): Promise<string> {
    let envelopedExportJson = exportJson;
    if (addEnvelope && exportJson !== null) {
      try {
        const parsed = JSON.parse(exportJson) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          envelopedExportJson = JSON.stringify({ schema_version: 1, exit_code: exitCode, ...parsed });
        }
      } catch {
      }
    }
    const variant = path.join(root, `fake-vibe-variant-${++variantCounter}.mjs`);
    await fs.writeFile(variant, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const get = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const sessionId = get("--resume") ?? get("--session-id") ?? "variant-session";
process.stdout.write(JSON.stringify({ type: "message", role: "assistant", sessionId, content: [{ type: "text", text: "variant reply" }] }) + "\\n");
const exportJson = ${JSON.stringify(envelopedExportJson)};
if (exportJson !== null) {
  const outputDir = get("--output-dir");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "export.json"), exportJson);
}
if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)});
process.exit(${exitCode});
`, { mode: 0o755 });
    return variant;
  }

  function makeCtx(overrides: {
    agentId?: string;
    config?: Record<string, unknown>;
    sessionParams?: Record<string, unknown> | null;
    context?: Record<string, unknown>;
    runtimeTools?: AdapterExecutionContext["runtimeTools"];
    authToken?: string;
    getFreshSessionHandoff?: () => Promise<string | null>;
    onUsage?: AdapterExecutionContext["onUsage"];
    executionTarget?: AdapterExecutionContext["executionTarget"];
    executionTransport?: AdapterExecutionContext["executionTransport"];
  }): { ctx: AdapterExecutionContext; logs: string[]; metas: Array<Record<string, unknown>> } {
    const logs: string[] = [];
    const metas: Array<Record<string, unknown>> = [];
    const agentId = overrides.agentId ?? "agent-1";
    const ctx: AdapterExecutionContext = {
      runId: "run-1",
      agent: {
        id: agentId,
        companyId: "company-1",
        name: "Vibe Agent",
        adapterType: "vibe_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: overrides.sessionParams ?? null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command,
        cwd,
        ...overrides.config,
        env: {
          FAKE_VIBE_CAPTURE: capturePath,
          ...((overrides.config?.env ?? {}) as Record<string, unknown>),
        },
      },
      context: overrides.context ?? {},
      runtimeTools: overrides.runtimeTools,
      authToken: overrides.authToken,
      getFreshSessionHandoff: overrides.getFreshSessionHandoff,
      onUsage: overrides.onUsage,
      executionTarget: overrides.executionTarget,
      executionTransport: overrides.executionTransport,
      onLog: async (stream, chunk) => {
        logs.push(`${stream}:${chunk}`);
      },
      onMeta: async (meta) => {
        metas.push(meta as unknown as Record<string, unknown>);
      },
    };
    return { ctx, logs, metas };
  }

  it("runs headless with generic model alias, thinking max and per-agent VIBE_HOME", async () => {
    const { ctx, metas } = makeCtx({
      config: { model: "my-local-model", thinking: "max", extraArgs: ["--max-turns", "4"] },
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toBeNull();
    expect(result.summary).toBe("fake assistant reply");
    expect(result.usage).toEqual({ inputTokens: 110, outputTokens: 30, cachedInputTokens: 10 });
    expect(result.costUsd).toBe(0.01);
    expect(result.usageComplete).toBe(true);
    expect(result.costStatus).toBe("reported");
    expect(result.model).toBe("my-local-model");

    const capture = await readCapture();
    expect(capture).toHaveLength(1);
    const argv = capture[0].argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe("my-local-model");
    expect(argv[argv.indexOf("--thinking") + 1]).toBe("max");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("4");
    expect(argv[argv.indexOf("--approval-policy") + 1]).toBe("accept-edits");
    expect(argv).not.toContain("auto-approve");
    expect(argv[argv.indexOf("--output") + 1]).toBe("streaming");
    expect(argv).toContain("--trust");
    expect(argv[argv.indexOf("--workdir") + 1]).toBe(cwd);
    expect(argv[argv.indexOf("--session-id") + 1]).toBeTruthy();
    expect(argv.join(" ")).not.toContain("mistral");

    const expectedHome = path.join(
      process.env.PAPERCLIP_HOME as string,
      "instances",
      "default",
      "companies",
      "company-1",
      "vibe",
      "agents",
      "agent-1",
      "home",
    );
    expect(capture[0].VIBE_HOME).toBe(expectedHome);
    expect(capture[0].env.AGENTS_HOME).toBe(path.join(expectedHome, "agents-home"));
    expect(capture[0].env.VIBE_TEST_DISABLE_KEYRING).toBe("1");
    expect(capture[0].env.VIBE_ENABLE_SUBAGENTS).toBe("false");
    expect(capture[0].env.VIBE_EXPERIMENTAL_SHARED_APP_SERVER).toBe("0");
    expect(capture[0].env.VIBE_APP_SERVER_CMD).toBe("");
    expect(capture[0].env.VIBE_APP_SERVER_BUILD).toBe("");
    expect(capture[0].PAPERCLIP_RUN_ID).toBe("run-1");
    expect(capture[0].PAPERCLIP_AGENT_ID).toBe("agent-1");
    const homeStats = await fs.stat(expectedHome);
    expect(homeStats.mode & 0o777).toBe(0o700);

    expect(result.sessionParams?.cwd).toBe(cwd);
    expect(result.sessionParams?.vibeHome).toBe(expectedHome);
    expect(result.sessionParams?.model).toBe("my-local-model");
    expect(result.sessionParams?.thinking).toBe("max");
    expect(typeof result.sessionParams?.sessionId).toBe("string");
    expect(result.clearSession).toBe(false);

    expect(metas).toHaveLength(1);
    const metaArgs = (metas[0].commandArgs as string[]) ?? [];
    expect(metaArgs[metaArgs.indexOf("--thinking") + 1]).toBe("max");
  });

  it("publishes a complete final usage receipt for a valid root-only export", async () => {
    const onUsage = vi.fn(async () => {});
    const { ctx } = makeCtx({ onUsage });
    const result = await execute(ctx);
    expect(result.usageComplete).toBe(true);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      attemptId: expect.any(String),
      usage: { inputTokens: 110, outputTokens: 30, cachedInputTokens: 10 },
      usageBasis: "per_run",
      costUsd: 0.01,
      costStatus: "reported",
      complete: true,
    }));
  });

  it.each([
    { name: "missing export", exportJson: null, reason: "missing_or_invalid_export" },
    { name: "malformed export", exportJson: "{", reason: "missing_or_invalid_export" },
    { name: "missing usage", exportJson: JSON.stringify({ outcome: "finished" }), reason: "missing_or_invalid_usage" },
    { name: "mistyped usage", exportJson: JSON.stringify({ outcome: "finished", usage: { input_tokens: "many", output_tokens: 1, cached_input_tokens: 0 } }), reason: "missing_or_invalid_usage" },
    { name: "invalid error", exportJson: JSON.stringify({ outcome: "finished", error: "bad", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "invalid_error" },
    { name: "error with finished outcome", exportJson: JSON.stringify({ outcome: "finished", error: { message: "bad", code: null }, usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "error_outcome_mismatch" },
    { name: "invalid cost", exportJson: JSON.stringify({ outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 }, cost_usd: "free" }), reason: "invalid_cost" },
    { name: "invalid subagents", exportJson: JSON.stringify({ outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 }, subagents: {} }), reason: "invalid_subagents" },
    { name: "subagent usage", exportJson: JSON.stringify({ outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 }, cost_usd: 0, subagents: [{ session_id: "child-1" }] }), reason: "subagent_usage_not_included" },
  ])("fails accounting closed for $name", async ({ exportJson, reason }) => {
    const command = await variantCommand(exportJson);
    const onUsage = vi.fn(async () => {});
    const { ctx } = makeCtx({ config: { command }, onUsage });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(reason === "error_outcome_mismatch" ? 1 : 0);
    expect(result.usageComplete).toBe(false);
    expect(result.costStatus).toBe("unpriced");
    expect(result.resultJson?.accountingIncomplete).toBe(reason);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, costStatus: "unpriced" }));
  });

  it.each([
    { name: "missing schema", exportJson: JSON.stringify({ exit_code: 0, outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "unsupported_export_schema" },
    { name: "unsupported schema", exportJson: JSON.stringify({ schema_version: 2, exit_code: 0, outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "unsupported_export_schema" },
    { name: "missing export exit code", exportJson: JSON.stringify({ schema_version: 1, outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "missing_or_invalid_export_exit_code" },
    { name: "mismatched export exit code", exportJson: JSON.stringify({ schema_version: 1, exit_code: 99, outcome: "finished", usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } }), reason: "export_exit_code_mismatch" },
  ])("fails accounting closed for $name", async ({ exportJson, reason }) => {
    const command = await variantCommand(exportJson, 0, "", false);
    const { ctx } = makeCtx({ config: { command } });
    const result = await execute(ctx);
    expect(result.usageComplete).toBe(false);
    expect(result.resultJson?.accountingIncomplete).toBe(reason);
  });

  it.each([
    ["turn_limit", null],
    ["token_limit", "provider_quota"],
    ["price_limit", "provider_quota"],
    ["deadline", null],
    ["terminated", null],
    ["length", null],
    ["refusal", "model_refusal"],
  ] as const)("preserves the structured %s outcome", async (outcome, errorFamily) => {
    const command = await variantCommand(JSON.stringify({
      session_id: "limited-session",
      outcome,
      error: { message: `${outcome} detail`, code: null },
      usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 1 },
      cost_usd: 0.01,
    }), 3);
    const { ctx } = makeCtx({ config: { command } });
    const result = await execute(ctx);
    expect(result).toMatchObject({
      exitCode: 3,
      errorCode: outcome,
      errorFamily,
      errorMessage: `${outcome} detail`,
      usageComplete: true,
      resultJson: { outcome },
    });
    expect(result.resultJson?.accountingIncomplete).toBeUndefined();
  });

  it("give each agent an isolated VIBE_HOME", async () => {
    const first = makeCtx({ agentId: "agent-1" });
    const second = makeCtx({ agentId: "agent-2" });
    await execute(first.ctx);
    await execute(second.ctx);
    const capture = await readCapture();
    expect(capture).toHaveLength(2);
    expect(capture[0].VIBE_HOME).toBeTruthy();
    expect(capture[1].VIBE_HOME).toBeTruthy();
    expect(capture[0].VIBE_HOME).not.toBe(capture[1].VIBE_HOME);
    expect(capture[0].VIBE_HOME).toContain(path.join("agents", "agent-1"));
    expect(capture[1].VIBE_HOME).toContain(path.join("agents", "agent-2"));
  });

  it("resumes a stored session only when cwd, VIBE_HOME, model and thinking match", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const resumed = makeCtx({
      config: { model: "my-local-model", thinking: "max" },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome, model: "my-local-model", thinking: "max" },
    });
    const result = await execute(resumed.ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv[capture[0].argv.indexOf("--resume") + 1]).toBe("saved-session");
    expect(capture[0].argv).not.toContain("--session-id");
    expect(capture[0].argv).not.toContain("--model");
    expect(capture[0].argv).not.toContain("--thinking");
    expect(result.sessionParams?.sessionId).toBe("saved-session");
    expect(result.clearSession).toBe(false);
  });

  it("starts fresh when required resume pins are missing", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const cases = [
      { sessionId: "saved-session" },
      { sessionId: "saved-session", cwd },
      { sessionId: "saved-session", vibeHome },
      { sessionId: "saved-session", cwd: "", vibeHome: "" },
    ];
    for (const sessionParams of cases) {
      await fs.rm(capturePath, { force: true });
      const { ctx, logs } = makeCtx({ sessionParams });
      const result = await execute(ctx);
      expect(result.exitCode).toBe(0);
      const capture = await readCapture();
      expect(capture[0].argv).not.toContain("--resume");
      expect(capture[0].argv).toContain("--session-id");
      expect(logs.join("")).toContain("will not be resumed");
    }
  });

  it("starts fresh when the stored session belongs to a different cwd", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx, logs } = makeCtx({
      sessionParams: { sessionId: "saved-session", cwd: path.join(root, "elsewhere"), vibeHome },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv).not.toContain("--resume");
    expect(capture[0].argv).toContain("--session-id");
    expect(logs.join("")).toContain("will not be resumed");
  });

  it.each([
    { model: "new-model", thinking: "max" },
    { model: "old-model", thinking: "high" },
  ])("starts fresh when model or thinking changes: %o", async ({ model, thinking }) => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx } = makeCtx({
      config: { model, thinking },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome, model: "old-model", thinking: "max" },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv).not.toContain("--resume");
    expect(capture[0].argv).toContain("--session-id");
    expect(capture[0].argv[capture[0].argv.indexOf("--model") + 1]).toBe(model);
    expect(capture[0].argv[capture[0].argv.indexOf("--thinking") + 1]).toBe(thinking);
  });

  it("clears an unknown session without another process when its export is missing", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const fixture = createPromptContextFixture();
    const onUsage = vi.fn(async () => {});
    const { ctx } = makeCtx({
      context: { ...fixture },
      sessionParams: { sessionId: "unknown-session-id", cwd, vibeHome },
      onUsage,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.clearSession).toBe(true);
    expect(result.sessionId).toBeNull();
    expect(result.sessionParams).toBeNull();
    expect(result.errorFamily).toBeNull();
    expect(result.executionRecovery).toBeUndefined();
    expect(await readCapture()).toHaveLength(1);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: undefined,
      usageBasis: null,
      costUsd: null,
      costStatus: "unpriced",
      complete: false,
    }));
  });

  it("clears a structured unknown session without certifying null usage as zero", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const onUsage = vi.fn(async () => {});
    const unknownExport = JSON.stringify({
      schema_version: 1,
      exit_code: 1,
      session_id: null,
      outcome: "usage_error",
      error: { message: "Session not found: unknown-session-id", code: null },
      usage: null,
      cost_usd: null,
    });
    const { ctx } = makeCtx({
      config: { env: { FAKE_VIBE_UNKNOWN_EXPORT: unknownExport, FAKE_VIBE_UNKNOWN_SILENT: "1" } },
      sessionParams: { sessionId: "unknown-session-id", cwd, vibeHome },
      onUsage,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.clearSession).toBe(true);
    expect(result.sessionId).toBeNull();
    expect(result.sessionParams).toBeNull();
    expect(result.errorFamily).toBe("configuration");
    expect(result.executionRecovery).toBeUndefined();
    expect(result.usageComplete).toBe(false);
    expect(result.costStatus).toBe("unpriced");
    expect(await readCapture()).toHaveLength(1);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: undefined,
      usageBasis: null,
      costUsd: null,
      costStatus: "unpriced",
      complete: false,
    }));
  });

  it("starts the next manual run fresh after clearing an unknown session", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const first = makeCtx({ sessionParams: { sessionId: "unknown-session-id", cwd, vibeHome } });
    const failed = await execute(first.ctx);
    expect(failed.exitCode).toBe(1);
    expect(failed.clearSession).toBe(true);
    expect(failed.sessionParams).toBeNull();
    expect(await readCapture()).toHaveLength(1);

    const next = makeCtx({ sessionParams: failed.sessionParams });
    const result = await execute(next.ctx);
    const capture = await readCapture();
    expect(result.exitCode).toBe(0);
    expect(capture).toHaveLength(2);
    expect(capture[1].argv).not.toContain("--resume");
    expect(capture[1].argv).toContain("--session-id");
  });

  it("does not retry or overwrite nonzero usage on a contradictory unknown-session failure", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const onUsage = vi.fn(async () => {});
    const unknownExport = JSON.stringify({
      schema_version: 1,
      exit_code: 1,
      session_id: null,
      outcome: "usage_error",
      error: { message: "Session not found: unknown-session-id", code: null },
      usage: { input_tokens: 12, output_tokens: 3, cached_input_tokens: 2 },
      cost_usd: 0.02,
    });
    const { ctx } = makeCtx({
      config: { env: { FAKE_VIBE_UNKNOWN_EXPORT: unknownExport, FAKE_VIBE_UNKNOWN_SILENT: "1" } },
      sessionParams: { sessionId: "unknown-session-id", cwd, vibeHome },
      onUsage,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 3, cachedInputTokens: 2 });
    expect(result.costUsd).toBe(0.02);
    expect(result.usageComplete).toBe(true);
    expect(result.sessionId).toBe("unknown-session-id");
    expect(await readCapture()).toHaveLength(1);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 2 },
      costUsd: 0.02,
      costStatus: "reported",
      complete: true,
    }));
  });

  it("does not retry when only assistant stdout mentions an unknown session", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const onUsage = vi.fn(async () => {});
    const { ctx, logs } = makeCtx({
      sessionParams: { sessionId: "stdout-session-id", cwd, vibeHome },
      onUsage,
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.sessionId).toBe("stdout-session-id");
    expect(result.clearSession).toBe(false);
    expect(await readCapture()).toHaveLength(1);
    expect(logs.join("")).not.toContain("retrying with a fresh session");
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, costStatus: "unpriced" }));
  });

  it("does not start a fresh process when unknown-session evidence is only stderr", async () => {
    const alwaysFail = path.join(root, "fake-vibe-always-fail.mjs");
    const freshMarker = path.join(root, "fresh-process-started");
    await fs.writeFile(
      alwaysFail,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--resume")) {
  process.stderr.write("Error: unknown session saved-session\\n");
} else {
  fs.writeFileSync(${JSON.stringify(freshMarker)}, "started");
  process.stderr.write("Error: backend unavailable\\n");
}
process.exit(1);
`,
      { mode: 0o755 },
    );
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx } = makeCtx({
      config: { command: alwaysFail },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.clearSession).toBe(true);
    expect(result.sessionId).toBeNull();
    expect(result.sessionParams).toBeNull();
    expect(result.errorFamily).toBeNull();
    expect(result.executionRecovery).toBeUndefined();
    await expect(fs.access(freshMarker)).rejects.toThrow();
  });

  it("prepends instructionsFilePath contents with the path directive on a fresh run", async () => {
    await fs.writeFile(path.join(cwd, "AGENTS.md"), "INSTRUCTIONS-MARKER\n", "utf8");
    const { ctx } = makeCtx({ config: { instructionsFilePath: "AGENTS.md" } });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].prompt).toContain("INSTRUCTIONS-MARKER");
    expect(capture[0].prompt).toContain("Resolve any relative file references from");
    expect(capture[0].prompt).toContain(path.join(cwd, "AGENTS.md"));
  });

  it("prepends instructionsFilePath contents on a resumed run as well", async () => {
    await fs.writeFile(path.join(cwd, "AGENTS.md"), "INSTRUCTIONS-MARKER\n", "utf8");
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx } = makeCtx({
      config: { instructionsFilePath: "AGENTS.md" },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv).toContain("--resume");
    expect(capture[0].prompt).toContain("INSTRUCTIONS-MARKER");
  });

  it("warns and continues without instructions when the file is unreadable", async () => {
    const { ctx, logs } = makeCtx({ config: { instructionsFilePath: "missing-AGENTS.md" } });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(logs.join("")).toContain("could not read agent instructions file");
    const capture = await readCapture();
    expect(capture[0].prompt).not.toContain("Resolve any relative file references from");
  });

  it("sends the full task brief, wake payload, and guidance on a fresh run", async () => {
    const fixture = createPromptContextFixture();
    const { ctx } = makeCtx({ context: { ...fixture } });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].prompt).toContain("## Owned assignment");
    expect(capture[0].prompt).toContain("Keep this deliberate repetition");
    expect(capture[0].prompt).toContain("Explain the next step before starting work.");
    expect(capture[0].prompt).toContain("comment-first");
    expect(capture[0].prompt).toContain("You are agent agent-1");
  });

  it("sends the compact brief and wake delta without the full template on a resumed run", async () => {
    const fixture = createPromptContextFixture();
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx } = makeCtx({
      context: { ...fixture },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
      runtimeTools: {
        version: 1,
        guidance: "use current tools",
        mcpEndpoint: "http://tools.example/current-mcp",
        rest: { connectionsSearch: "http://tools.example/current-search", connectionRequest: "http://tools.example/current-request" },
        bearerToken: "current-tools-token",
        expiresAt: "2026-12-21T00:00:00.000Z",
        tools: ["connections_search", "connection_request"],
      },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv).toContain("--resume");
    expect(capture[0].env.PAPERCLIP_RUNTIME_TOOLS_MCP_URL).toBe("http://tools.example/current-mcp");
    expect(capture[0].env.PAPERCLIP_RUNTIME_TOOLS_TOKEN).toBe("current-tools-token");
    expect(capture[0].prompt).toContain("## Paperclip Resume Delta");
    expect(capture[0].prompt).toContain("## Compact assignment");
    expect(capture[0].prompt).toContain("issue description: omitted from this resume delta");
    expect(capture[0].prompt).toContain('"id":"comment-second"');
    expect(capture[0].prompt).not.toContain('"id":"comment-first"');
    expect(capture[0].prompt).not.toContain("## Owned assignment");
    expect(capture[0].prompt).not.toContain("You are agent agent-1");
  });

  it("hydrates getFreshSessionHandoff only on fresh attempts", async () => {
    const freshHandoff = vi.fn(async () => "HANDOFF-MARKER");
    const fresh = makeCtx({ getFreshSessionHandoff: freshHandoff });
    await execute(fresh.ctx);
    expect(freshHandoff).toHaveBeenCalledTimes(1);
    const freshCapture = await readCapture();
    expect(freshCapture[0].prompt).toContain("HANDOFF-MARKER");

    await fs.rm(capturePath, { force: true });
    const resumedHandoff = vi.fn(async () => "HANDOFF-MARKER");
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const resumed = makeCtx({
      getFreshSessionHandoff: resumedHandoff,
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
    });
    await execute(resumed.ctx);
    expect(resumedHandoff).not.toHaveBeenCalled();
    const resumedCapture = await readCapture();
    expect(resumedCapture[0].prompt).not.toContain("HANDOFF-MARKER");
  });

  it("lets managed Paperclip and runtime values beat hostile config env and drops forbidden keys", async () => {
    const { ctx } = makeCtx({
      authToken: "real-auth-token",
      context: {
        taskId: "task-1",
        wakeReason: "issue_assigned",
        wakeCommentId: "comment-1",
        approvalId: "approval-1",
        approvalStatus: "approved",
        issueIds: ["issue-1", "issue-2"],
      },
      runtimeTools: {
        version: 1,
        guidance: "use tools",
        mcpEndpoint: "http://tools.example/mcp",
        rest: { connectionsSearch: "http://tools.example/search", connectionRequest: "http://tools.example/request" },
        bearerToken: "tools-token",
        expiresAt: "2026-12-21T00:00:00.000Z",
        tools: ["connections_search", "connection_request"],
      },
      config: {
        env: {
          PAPERCLIP_AGENT_ID: "hostile-agent",
          PAPERCLIP_COMPANY_ID: "hostile-company",
          PAPERCLIP_API_URL: "http://hostile.example",
          PAPERCLIP_RUN_ID: "hostile-run",
          PAPERCLIP_API_KEY: "hostile-key",
          PAPERCLIP_TASK_ID: "hostile-task",
          PAPERCLIP_WAKE_REASON: "hostile-reason",
          PAPERCLIP_WAKE_PAYLOAD_JSON: "{}",
          PAPERCLIP_AGENT_PRIVATE_KEY: "hostile-private-key",
          PAPERCLIP_RUNTIME_TOOLS_MCP_URL: "http://hostile-tools.example/mcp",
          PAPERCLIP_RUNTIME_TOOLS_TOKEN: "hostile-tools-token",
          VIBE_HOME: "/hostile/home",
          AGENTS_HOME: "/hostile/agents",
          VIBE_TEST_DISABLE_KEYRING: "0",
          VIBE_ENABLE_SUBAGENTS: "true",
          VIBE_EXPERIMENTAL_SHARED_APP_SERVER: "1",
          VIBE_APP_SERVER_CMD: "hostile-shared-server",
          VIBE_APP_SERVER_BUILD: "hostile-shared-build",
          CUSTOM_SURVIVES: "yes",
        },
      },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    const env = capture[0].env;
    expect(env.PAPERCLIP_AGENT_ID).toBe("agent-1");
    expect(env.PAPERCLIP_COMPANY_ID).toBe("company-1");
    expect(env.PAPERCLIP_API_URL).not.toBe("http://hostile.example");
    expect(env.PAPERCLIP_RUN_ID).toBe("run-1");
    expect(env.PAPERCLIP_API_KEY).toBe("real-auth-token");
    expect(env.PAPERCLIP_TASK_ID).toBe("task-1");
    expect(env.PAPERCLIP_WAKE_REASON).toBe("issue_assigned");
    expect(env.PAPERCLIP_WAKE_COMMENT_ID).toBe("comment-1");
    expect(env.PAPERCLIP_APPROVAL_ID).toBe("approval-1");
    expect(env.PAPERCLIP_APPROVAL_STATUS).toBe("approved");
    expect(env.PAPERCLIP_LINKED_ISSUE_IDS).toBe("issue-1,issue-2");
    expect(env.PAPERCLIP_WAKE_PAYLOAD_JSON).toBeNull();
    expect(env.PAPERCLIP_AGENT_PRIVATE_KEY).toBeNull();
    expect(env.VIBE_HOME).toBe(capture[0].VIBE_HOME);
    expect(env.VIBE_HOME).not.toBe("/hostile/home");
    expect(env.AGENTS_HOME).toBe(path.join(capture[0].VIBE_HOME as string, "agents-home"));
    expect(env.AGENTS_HOME).not.toBe("/hostile/agents");
    expect(env.VIBE_TEST_DISABLE_KEYRING).toBe("1");
    expect(env.VIBE_ENABLE_SUBAGENTS).toBe("false");
    expect(env.VIBE_EXPERIMENTAL_SHARED_APP_SERVER).toBe("0");
    expect(env.VIBE_APP_SERVER_CMD).toBe("");
    expect(env.VIBE_APP_SERVER_BUILD).toBe("");
    expect(env.PAPERCLIP_RUNTIME_TOOLS_MCP_URL).toBe("http://tools.example/mcp");
    expect(env.PAPERCLIP_RUNTIME_TOOLS_TOKEN).toBe("tools-token");
    expect(env.CUSTOM_SURVIVES).toBe("yes");
  });

  it("prefers the assigned workspace cwd over config cwd and sets PAPERCLIP_WORKSPACE_CWD", async () => {
    const workspaceDir = path.join(root, "assigned-workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const { ctx } = makeCtx({
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "workspace",
          workspaceId: "ws-1",
          repoUrl: "https://example.example/repo.git",
          repoRef: "main",
        },
      },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv[capture[0].argv.indexOf("--workdir") + 1]).toBe(workspaceDir);
    expect(capture[0].env.PAPERCLIP_WORKSPACE_CWD).toBe(workspaceDir);
    expect(capture[0].env.PAPERCLIP_WORKSPACE_ID).toBe("ws-1");
    expect(result.sessionParams?.cwd).toBe(workspaceDir);
  });

  it("prefers explicit config cwd over an agent_home workspace like the other local adapters", async () => {
    const agentHome = path.join(root, "agent-home");
    await fs.mkdir(agentHome, { recursive: true });
    const { ctx } = makeCtx({
      context: {
        paperclipWorkspace: {
          cwd: agentHome,
          source: "agent_home",
          agentHome,
          workspaceId: "ws-agent-home",
        },
      },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv[capture[0].argv.indexOf("--workdir") + 1]).toBe(cwd);
    expect(capture[0].env.PAPERCLIP_WORKSPACE_CWD).toBeNull();
    expect(result.sessionParams?.cwd).toBe(cwd);
  });

  it("rejects direct and legacy remote targets before starting Vibe", async () => {
    const spec = { host: "example.test", port: 22, username: "agent", remoteCwd: "/tmp/remote" };
    const direct = makeCtx({
      executionTarget: { kind: "remote", transport: "ssh", remoteCwd: "/tmp/remote", spec } as never,
    });
    const legacy = makeCtx({ executionTransport: { remoteExecution: spec } });
    for (const { ctx } of [direct, legacy]) {
      const result = await execute(ctx);
      expect(result).toMatchObject({
        exitCode: 1,
        errorCode: "remote_target_unsupported",
        usageComplete: false,
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      });
    }
    expect(await fs.readFile(capturePath, "utf8").catch(() => "")).toBe("");
  });

  it("returns an error result when the vibe command cannot start", async () => {
    const { ctx, logs } = makeCtx({
      config: { command: path.join(root, "no-such-vibe-binary") },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toContain("Vibe cannot start");
    expect(logs.join("")).toContain("Vibe cannot start");
  });

  it("does not retry fresh for non-session failures, names the real error, and preserves the stored session", async () => {
    const failingCommand = path.join(root, "fake-vibe-fail.mjs");
    await fs.writeFile(
      failingCommand,
      `#!/usr/bin/env node
import fs from "node:fs";
const capture = process.env.FAKE_VIBE_CAPTURE;
if (capture) {
  fs.appendFileSync(capture, JSON.stringify({ argv: process.argv.slice(2), env: {}, prompt: null, VIBE_HOME: null, PAPERCLIP_RUN_ID: null, PAPERCLIP_AGENT_ID: null }) + "\\n");
}
process.stderr.write("Reading API keys from the system keyring...\\n");
process.stderr.write("Error: invalid API key\\n");
process.exit(1);
`,
      { mode: 0o755 },
    );
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const { ctx } = makeCtx({
      config: { command: failingCommand },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.clearSession).toBe(false);
    expect(result.errorMessage).toContain("invalid API key");
    expect(result.errorMessage).not.toContain("Reading API keys");
    expect(result.sessionId).toBe("saved-session");
    expect(result.sessionParams?.sessionId).toBe("saved-session");
    const capture = await readCapture();
    expect(capture).toHaveLength(1);
  });
});
