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
  process.stderr.write("Error: unknown session unknown-session-id\\n");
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
    session_id: sessionId,
    usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 10 },
    cost_usd: 0.01,
    outcome: "completed",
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

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-local-execute-test-"));
    command = path.join(root, "fake-vibe.mjs");
    await fs.writeFile(command, FAKE_VIBE_SOURCE, { mode: 0o755 });
    cwd = path.join(root, "work");
    await fs.mkdir(cwd, { recursive: true });
    capturePath = path.join(root, "capture.ndjson");
    previousPaperclipHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
  });

  afterEach(async () => {
    if (previousPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = previousPaperclipHome;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  async function readCapture(): Promise<CaptureEntry[]> {
    const raw = await fs.readFile(capturePath, "utf8").catch(() => "");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as CaptureEntry);
  }

  function makeCtx(overrides: {
    agentId?: string;
    config?: Record<string, unknown>;
    sessionParams?: Record<string, unknown> | null;
    context?: Record<string, unknown>;
    runtimeTools?: AdapterExecutionContext["runtimeTools"];
    authToken?: string;
    getFreshSessionHandoff?: () => Promise<string | null>;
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
      config: { model: "my-local-model", thinking: "max" },
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toBeNull();
    expect(result.summary).toBe("fake assistant reply");
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 10 });
    expect(result.costUsd).toBe(0.01);
    expect(result.model).toBe("my-local-model");

    const capture = await readCapture();
    expect(capture).toHaveLength(1);
    const argv = capture[0].argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe("my-local-model");
    expect(argv[argv.indexOf("--thinking") + 1]).toBe("max");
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
    expect(capture[0].PAPERCLIP_RUN_ID).toBe("run-1");
    expect(capture[0].PAPERCLIP_AGENT_ID).toBe("agent-1");
    const homeStats = await fs.stat(expectedHome);
    expect(homeStats.mode & 0o777).toBe(0o700);

    expect(result.sessionParams?.cwd).toBe(cwd);
    expect(result.sessionParams?.vibeHome).toBe(expectedHome);
    expect(typeof result.sessionParams?.sessionId).toBe("string");
    expect(result.clearSession).toBe(false);

    expect(metas).toHaveLength(1);
    const metaArgs = (metas[0].commandArgs as string[]) ?? [];
    expect(metaArgs[metaArgs.indexOf("--thinking") + 1]).toBe("max");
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

  it("resumes a stored session only when cwd and VIBE_HOME match", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const resumed = makeCtx({
      config: { model: "my-local-model", thinking: "max" },
      sessionParams: { sessionId: "saved-session", cwd, vibeHome },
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

  it("retries fresh after an unknown session, keeps the replacement session, and reselects fresh prompt sections", async () => {
    const vibeHome = path.join(root, "paperclip-home", "instances", "default", "companies", "company-1", "vibe", "agents", "agent-1", "home");
    const fixture = createPromptContextFixture();
    const { ctx, logs } = makeCtx({
      context: { ...fixture },
      sessionParams: { sessionId: "unknown-session-id", cwd, vibeHome },
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.clearSession).toBe(false);
    const capture = await readCapture();
    expect(capture).toHaveLength(2);
    expect(capture[0].argv[capture[0].argv.indexOf("--resume") + 1]).toBe("unknown-session-id");
    expect(capture[1].argv).not.toContain("--resume");
    expect(capture[1].argv).toContain("--session-id");
    const replacementId = capture[1].argv[capture[1].argv.indexOf("--session-id") + 1];
    expect(result.sessionId).toBe(replacementId);
    expect(result.sessionParams?.sessionId).toBe(replacementId);
    expect(result.sessionParams?.cwd).toBe(cwd);
    expect(result.sessionParams?.vibeHome).toBe(vibeHome);
    expect(logs.join("")).toContain("retrying with a fresh session");
    expect(capture[0].prompt).toContain("## Compact assignment");
    expect(capture[1].prompt).toContain("Keep this deliberate repetition");
    expect(capture[1].prompt).toContain("You are agent agent-1");
  });

  it("clears the session when the fresh retry also fails without a replacement id", async () => {
    const alwaysFail = path.join(root, "fake-vibe-always-fail.mjs");
    await fs.writeFile(
      alwaysFail,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--resume")) {
  process.stderr.write("Error: unknown session saved-session\\n");
} else {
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
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    const capture = await readCapture();
    expect(capture[0].argv).toContain("--resume");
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
