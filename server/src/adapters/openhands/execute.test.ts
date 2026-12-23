import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OpenHandsHttpError } from "./api.js";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute, isOperatorEnvSecret, isSensitiveEnv, type OpenHandsConversationApi } from "./execute.js";

type FakeEvent = Record<string, unknown> & { id: string; timestamp: string; kind: string; source: string };

type FakeOptions = {
  existing?: string[];
  statuses?: string[];
  runEvents?: FakeEvent[];
  statsBefore?: Record<string, unknown>;
  statsAfter?: Record<string, unknown>;
  interrupt404?: boolean;
  send429?: boolean;
  runFailures?: number[];
};

function metrics(model: string, prompt: number, completion: number, cacheRead: number, cost: number) {
  return {
    model_name: model,
    accumulated_cost: cost,
    accumulated_token_usage: {
      model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      cache_read_tokens: cacheRead,
      cache_write_tokens: 0,
    },
  };
}

function createFake(options: FakeOptions = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const events = new Map<string, FakeEvent[]>();
  const existing = new Set(options.existing ?? []);
  for (const id of existing) {
    events.set(id, [{ id: "old-1", timestamp: "2026-01-01T00:00:00.000001+00:00", kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } }]);
  }
  const statuses = [...(options.statuses ?? ["running", "finished"])];
  const runFailures = [...(options.runFailures ?? [])];
  let status = existing.size > 0 ? "finished" : "idle";
  let sent = false;
  let stats = options.statsBefore ?? { usage_to_metrics: {} };
  let clock = 1000;

  const api: OpenHandsConversationApi = {
    async createConversation(payload) {
      calls.push({ method: "createConversation", args: [payload] });
      const id = "conv-new";
      existing.add(id);
      events.set(id, []);
      return { id, execution_status: "idle" };
    },
    async getConversation(id) {
      calls.push({ method: "getConversation", args: [id] });
      if (!existing.has(id)) throw new OpenHandsHttpError(404, "Not Found", null);
      if (sent && statuses.length > 0) status = statuses.shift()!;
      if (status === "finished" && sent) stats = options.statsAfter ?? stats;
      return { id, execution_status: status, stats };
    },
    async searchEvents(id, query) {
      calls.push({ method: "searchEvents", args: [id, query] });
      const all = [...(events.get(id) ?? [])].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      if (query.sort_order === "TIMESTAMP_DESC") return { items: all.reverse().slice(0, query.limit ?? 100), next_page_id: null };
      const filtered = query.timestamp__gte ? all.filter((event) => event.timestamp >= query.timestamp__gte!) : all;
      const offset = query.page_id ? Number(query.page_id) : 0;
      const limit = query.limit ?? 100;
      const items = filtered.slice(offset, offset + limit);
      return { items, next_page_id: offset + limit < filtered.length ? String(offset + limit) : null };
    },
    async sendEvent(id, event, sendOptions) {
      calls.push({ method: "sendEvent", args: [id, event, sendOptions] });
      sent = !options.send429;
      const list = events.get(id) ?? [];
      list.push({ id: `user-${clock}`, timestamp: `2026-06-01T00:00:00.${String(clock++).padStart(6, "0")}+00:00`, kind: "MessageEvent", source: "user", llm_message: { role: "user", content: [{ type: "text", text: "prompt" }] } });
      for (const runEvent of options.runEvents ?? []) list.push(runEvent);
      events.set(id, list);
      if (options.send429) throw new OpenHandsHttpError(429, "Too Many Requests", "Message saved but server run capacity is full", 1000);
    },
    async runConversation(id) {
      calls.push({ method: "runConversation", args: [id] });
      const failure = runFailures.shift();
      if (failure) throw new OpenHandsHttpError(failure, "Too Many Requests", "Server conversation run capacity is full", 1000);
      sent = true;
      return { success: true };
    },
    async pauseConversation(id) {
      calls.push({ method: "pauseConversation", args: [id] });
      status = "paused";
      return { success: true };
    },
    async interruptConversation(id) {
      calls.push({ method: "interruptConversation", args: [id] });
      if (options.interrupt404) throw new OpenHandsHttpError(404, "Not Found", null);
      status = "paused";
      return { success: true };
    },
    async uploadFile(filePath, data) {
      calls.push({ method: "uploadFile", args: [filePath, Buffer.from(data).toString("utf8")] });
      return { file_size: data.byteLength };
    },
    async updateSecrets(id, request) {
      calls.push({ method: "updateSecrets", args: [id, request] });
      return { success: true };
    },
  };
  return { api, calls };
}

function makeCtx(overrides: Partial<AdapterExecutionContext> = {}, config: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const ctx: AdapterExecutionContext = {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Builder", adapterType: "openhands_agent_server", adapterConfig: {} } as AdapterExecutionContext["agent"],
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null } as AdapterExecutionContext["runtime"],
    config: {
      serverUrl: "http://127.0.0.1:8000/",
      model: "anthropic/claude-sonnet-4-5",
      workingDir: "/work/repo",
      promptTemplate: "Do the task.",
      env: { OPENHANDS_SESSION_API_KEY: "session-key-123", LLM_API_KEY: "llm-key-456", GITHUB_TOKEN: "gh-token-789", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: "Authorization: Basic abcdefgh1234" },
      ...config,
    },
    context: { taskId: "issue-9" },
    authToken: "run-jwt-abcdef",
    onLog: async (_stream, chunk) => {
      logs.push(chunk);
    },
    ...overrides,
  };
  return { ctx, logs };
}

const fastDeps = (api: OpenHandsConversationApi) => {
  let now = 0;
  return {
    createClient: () => api,
    sleep: async (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
};

const agentEvents: FakeEvent[] = [
  { id: "a1", timestamp: "2026-06-01T00:00:01.000000+00:00", kind: "ActionEvent", source: "agent", tool_name: "terminal", tool_call_id: "call-1", action: { kind: "TerminalAction", command: "ls" }, summary: "list files" },
  { id: "o1", timestamp: "2026-06-01T00:00:02.000000+00:00", kind: "ObservationEvent", source: "environment", tool_name: "terminal", tool_call_id: "call-1", observation: { is_error: false, content: [{ type: "text", text: "README.md" }] } },
  { id: "s1", timestamp: "2026-06-01T00:00:02.000000+00:00", kind: "ConversationStateUpdateEvent", source: "environment" },
  { id: "m1", timestamp: "2026-06-01T00:00:03.000000+00:00", kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "All done with gh-token-789 hidden" }] } },
];

describe("openhands execute", () => {
  it("creates a conversation, runs the prompt, and reports per-run usage", async () => {
    const fake = createFake({
      runEvents: agentEvents,
      statsAfter: { usage_to_metrics: { agent: metrics("anthropic/claude-sonnet-4-5", 1000, 200, 600, 0.02) } },
    });
    const { ctx, logs } = makeCtx();
    const result = await execute(ctx, fastDeps(fake.api));

    expect(result.exitCode).toBe(0);
    expect(result.sessionParams).toEqual({ conversationId: "conv-new", serverUrl: "http://127.0.0.1:8000", workingDir: "/work/repo" });
    expect(result.usage).toEqual({ inputTokens: 400, outputTokens: 200, cachedInputTokens: 600, cacheWriteTokens: 0 });
    expect(result.usageBasis).toBe("per_run");
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(result.provider).toBe("anthropic");
    expect(result.summary).toBe("All done with [redacted] hidden");

    const create = fake.calls.find((call) => call.method === "createConversation")!.args[0] as Record<string, any>;
    expect(create.agent_settings.llm).toMatchObject({ model: "anthropic/claude-sonnet-4-5", api_key: "llm-key-456" });
    expect(create.workspace).toEqual({ working_dir: "/work/repo" });
    expect(Object.keys(create.secrets).sort()).toEqual(["GITHUB_TOKEN", "GIT_CONFIG_VALUE_0", "PAPERCLIP_API_KEY"]);
    expect(create.secrets.PAPERCLIP_API_KEY).toMatchObject({ kind: "StaticSecret", value: "run-jwt-abcdef" });
    expect(create.secrets.OPENHANDS_SESSION_API_KEY).toBeUndefined();

    const send = fake.calls.find((call) => call.method === "sendEvent")!.args as [string, any, any];
    const prompt = send[1].content[0].text as string;
    expect(send[2]).toEqual({ run: true });
    expect(prompt).toContain("PAPERCLIP_TASK_ID=issue-9");
    expect(prompt).toContain("GIT_CONFIG_COUNT=1");
    expect(prompt).toContain("GIT_CONFIG_KEY_0=http.extraheader");
    expect(prompt).not.toContain("abcdefgh1234");
    expect(prompt).not.toContain("run-jwt-abcdef");
    expect(prompt).not.toContain("gh-token-789");

    const joined = logs.join("");
    expect(joined).toContain("\"kind\":\"ActionEvent\"");
    expect(joined).not.toContain("ConversationStateUpdateEvent");
    expect(joined).not.toContain("gh-token-789");
    expect(joined.match(/"id":"a1"/g)).toHaveLength(1);
  });

  it("resumes a stored conversation, updates its secrets, and logs only new events", async () => {
    const fake = createFake({
      existing: ["conv-old"],
      runEvents: [agentEvents[3]!],
      statsBefore: { usage_to_metrics: { agent: metrics("openai/gpt-5", 5000, 500, 0, 0.5) } },
      statsAfter: { usage_to_metrics: { agent: metrics("openai/gpt-5", 5600, 550, 100, 0.56) } },
    });
    const { ctx, logs } = makeCtx({
      runtime: {
        sessionId: "conv-old",
        sessionParams: { conversationId: "conv-old", serverUrl: "http://127.0.0.1:8000", workingDir: "/work/repo" },
        sessionDisplayId: "conv-old",
        taskKey: null,
      } as AdapterExecutionContext["runtime"],
    });
    const result = await execute(ctx, fastDeps(fake.api));

    expect(result.exitCode).toBe(0);
    expect(fake.calls.some((call) => call.method === "createConversation")).toBe(false);
    expect(fake.calls.some((call) => call.method === "updateSecrets")).toBe(true);
    expect(result.usage).toEqual({ inputTokens: 500, outputTokens: 50, cachedInputTokens: 100, cacheWriteTokens: 0 });
    expect(result.costUsd).toBeCloseTo(0.06);
    expect(logs.join("")).not.toContain("old answer");
  });

  it("starts a new conversation when the stored one is gone", async () => {
    const fake = createFake();
    const { ctx } = makeCtx({
      runtime: {
        sessionId: "conv-missing",
        sessionParams: { conversationId: "conv-missing" },
        sessionDisplayId: "conv-missing",
        taskKey: null,
      } as AdapterExecutionContext["runtime"],
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe("conv-new");
  });

  it("does not resume a conversation from another server", async () => {
    const fake = createFake({ existing: ["conv-old"] });
    const { ctx } = makeCtx({
      runtime: {
        sessionId: "conv-old",
        sessionParams: { conversationId: "conv-old", serverUrl: "http://other:8000" },
        sessionDisplayId: "conv-old",
        taskKey: null,
      } as AdapterExecutionContext["runtime"],
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.sessionId).toBe("conv-new");
  });

  it("interrupts the conversation when the run is cancelled", async () => {
    const fake = createFake({ statuses: ["running", "running", "running"] });
    const controller = new AbortController();
    const { ctx } = makeCtx({ signal: controller.signal });
    const deps = fastDeps(fake.api);
    let polls = 0;
    const result = await execute(ctx, {
      ...deps,
      sleep: async (ms) => {
        polls += 1;
        if (polls === 2) controller.abort();
        await deps.sleep(ms);
      },
    });
    expect(result.errorCode).toBe("openhands_cancelled");
    expect(result.signal).toBe("SIGTERM");
    expect(fake.calls.some((call) => call.method === "interruptConversation")).toBe(true);
  });

  it("falls back to pause on servers without interrupt and reports a timeout", async () => {
    const fake = createFake({ statuses: Array(100).fill("running"), interrupt404: true });
    const { ctx } = makeCtx({}, { timeoutSec: 5 });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBe("openhands_timeout");
    expect(fake.calls.some((call) => call.method === "pauseConversation")).toBe(true);
  });

  it("reports stuck and error states as failures", async () => {
    for (const status of ["stuck", "error"]) {
      const fake = createFake({
        statuses: ["running", status],
        runEvents: [{ id: "e1", timestamp: "2026-06-01T00:00:05.000000+00:00", kind: "ConversationErrorEvent", source: "environment", code: "LLMError", detail: "rate limited" }],
      });
      const { ctx } = makeCtx();
      const result = await execute(ctx, fastDeps(fake.api));
      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe(`openhands_${status}`);
      if (status === "error") expect(result.errorMessage).toContain("rate limited");
    }
  });

  it("uses an agent profile instead of inline LLM settings", async () => {
    const fake = createFake();
    const { ctx } = makeCtx({}, { model: "", agentProfileId: "11111111-2222-3333-4444-555555555555" });
    await execute(ctx, fastDeps(fake.api));
    const create = fake.calls.find((call) => call.method === "createConversation")!.args[0] as Record<string, unknown>;
    expect(create.agent_profile_id).toBe("11111111-2222-3333-4444-555555555555");
    expect(create.agent_settings).toBeUndefined();
  });

  it("rejects missing or unsafe configuration before any request", async () => {
    const fake = createFake();
    const missing = await execute(makeCtx({}, { serverUrl: "" }).ctx, fastDeps(fake.api));
    expect(missing.errorCode).toBe("openhands_server_url_missing");
    const withCredentials = await execute(makeCtx({}, { serverUrl: "http://user:pass@host:8000" }).ctx, fastDeps(fake.api));
    expect(withCredentials.errorCode).toBe("openhands_server_url_invalid");
    const noAgent = await execute(makeCtx({}, { model: "" }).ctx, fastDeps(fake.api));
    expect(noAgent.errorCode).toBe("openhands_agent_config_missing");
    expect(fake.calls).toHaveLength(0);
  });

  it("maps authentication failures", async () => {
    const fake = createFake();
    fake.api.createConversation = async () => {
      throw new OpenHandsHttpError(401, "Unauthorized", null);
    };
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.errorCode).toBe("openhands_auth_failed");
  });
  it("registers for cancellation before any request and stops when already cancelled", async () => {
    const fake = createFake();
    const controller = new AbortController();
    const order: string[] = [];
    const { ctx } = makeCtx({
      signal: controller.signal,
      onCancellationReady: async () => {
        order.push(`ready:${fake.calls.length}`);
        controller.abort();
      },
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(order).toEqual(["ready:0"]);
    expect(fake.calls).toHaveLength(0);
    expect(result.errorCode).toBe("openhands_cancelled");
    expect(result.executionRecovery).toEqual({ kind: "bootstrap", providerWorkStarted: false });
  });

  it("aborts a hung poll request when the run is cancelled", async () => {
    const fake = createFake({ statuses: Array(10).fill("running") });
    const controller = new AbortController();
    let hung = false;
    const original = fake.api.getConversation.bind(fake.api);
    fake.api.getConversation = async (id, options) => {
      if (fake.calls.some((call) => call.method === "sendEvent") && !hung) {
        hung = true;
        setTimeout(() => controller.abort(), 10);
        return new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return original(id, options);
    };
    const { ctx } = makeCtx({ signal: controller.signal });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.errorCode).toBe("openhands_cancelled");
    expect(fake.calls.some((call) => call.method === "interruptConversation")).toBe(true);
  });

  it("stops the conversation when a request fails after the prompt is sent", async () => {
    const fake = createFake({ statuses: Array(10).fill("running") });
    let polls = 0;
    fake.api.searchEvents = async () => {
      polls += 1;
      if (polls > 1) throw new OpenHandsHttpError(500, "Internal Server Error", "boom");
      return { items: [], next_page_id: null };
    };
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.errorCode).toBe("openhands_request_failed");
    expect(result.errorMessage).toContain("boom");
    expect(fake.calls.some((call) => call.method === "interruptConversation")).toBe(true);
  });

  it("sends the selected Paperclip skills to OpenHands", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openhands-skills-"));
    const skillDir = path.join(root, "release-notes");
    await fs.mkdir(skillDir);
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: release-notes\ndescription: \"Write release notes\"\n---\n\n# Release notes\nUse the changelog.\n",
    );
    const fake = createFake();
    const { ctx } = makeCtx({}, {
      paperclipRuntimeSkills: [
        { key: "acme/release-notes", runtimeName: "release-notes", source: skillDir },
        { key: "acme/unused", runtimeName: "unused", source: path.join(root, "unused") },
      ],
      paperclipSkillSync: { desiredSkills: ["acme/release-notes"] },
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(0);
    const create = fake.calls.find((call) => call.method === "createConversation")!.args[0] as Record<string, any>;
    expect(create.agent_launch_additions.skills).toEqual([
      {
        name: "release-notes",
        content: "# Release notes\nUse the changelog.",
        description: "Write release notes",
        is_agentskills_format: true,
        trigger: null,
      },
    ]);
  });

  it("copies the supporting files of a skill to the Agent Server before it starts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openhands-skills-"));
    const skillDir = path.join(root, "deploy");
    await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(skillDir, ".git"));
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\ndescription: Deploy\n---\nRun scripts/deploy.sh.\n");
    await fs.writeFile(path.join(skillDir, "scripts", "deploy.sh"), "echo deploy\n");
    await fs.writeFile(path.join(skillDir, ".git", "HEAD"), "ref\n");
    const fake = createFake();
    const { ctx } = makeCtx({}, {
      paperclipRuntimeSkills: [{ key: "acme/deploy", runtimeName: "deploy", source: skillDir }],
      paperclipSkillSync: { desiredSkills: ["acme/deploy"] },
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(0);
    const uploads = fake.calls.filter((call) => call.method === "uploadFile").map((call) => call.args);
    const dir = /^\/tmp\/paperclip-skills\/deploy-[0-9a-f]{16}\//.exec(uploads[0]![0] as string)![0];
    expect(uploads).toEqual([
      [`${dir}SKILL.md`, "---\ndescription: Deploy\n---\nRun scripts/deploy.sh.\n"],
      [`${dir}scripts/deploy.sh`, "echo deploy\n"],
    ]);
    const firstUpload = fake.calls.findIndex((call) => call.method === "uploadFile");
    const create = fake.calls.findIndex((call) => call.method === "createConversation");
    expect(firstUpload).toBeLessThan(create);
    const payload = fake.calls[create]!.args[0] as Record<string, any>;
    expect(payload.agent_launch_additions.skills[0].source).toBe(`${dir}SKILL.md`);

    await fs.writeFile(path.join(skillDir, "scripts", "deploy.sh"), "echo deploy v2\n");
    const second = createFake();
    await execute(makeCtx({}, ctx.config).ctx, fastDeps(second.api));
    const secondPath = second.calls.find((call) => call.method === "uploadFile")!.args[0] as string;
    expect(secondPath.startsWith(dir)).toBe(false);

    const resumed = createFake({ existing: ["conv-old"] });
    await execute(
      makeCtx({ runtime: { sessionId: "conv-old", sessionParams: { conversationId: "conv-old", serverUrl: "http://127.0.0.1:8000", workingDir: "/work/repo" }, sessionDisplayId: "conv-old", taskKey: null } as AdapterExecutionContext["runtime"] }, ctx.config).ctx,
      fastDeps(resumed.api),
    );
    expect(resumed.calls.some((call) => call.method === "uploadFile")).toBe(false);
  });

  it("keeps usage and cost when a run fails after the prompt is sent", async () => {
    const fake = createFake({
      statuses: Array(10).fill("running"),
      statsBefore: { usage_to_metrics: { agent: metrics("anthropic/claude-sonnet-4-5", 100, 10, 0, 0.5) } },
    });
    let polls = 0;
    const getConversation = fake.api.getConversation;
    fake.api.getConversation = async (id, opts) => {
      const info = await getConversation(id, opts);
      return polls > 0 ? { ...info, stats: { usage_to_metrics: { agent: metrics("anthropic/claude-sonnet-4-5", 400, 50, 0, 1.75) } } } : info;
    };
    fake.api.searchEvents = async () => {
      polls += 1;
      if (polls > 1) throw new OpenHandsHttpError(500, "Internal Server Error", "boom");
      return { items: [], next_page_id: null };
    };
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.errorCode).toBe("openhands_request_failed");
    expect(result.costUsd).toBeCloseTo(1.25);
    expect(result.usage).toMatchObject({ inputTokens: 300, outputTokens: 40 });
    expect(result.usageBasis).toBe("per_run");
  });

  it("refuses to start when a selected skill is missing", async () => {
    const fake = createFake();
    const { ctx } = makeCtx({}, {
      paperclipRuntimeSkills: [
        { key: "acme/gone", runtimeName: "gone", source: "", sourceStatus: "missing", missingDetail: "Skill gone was deleted." },
      ],
      paperclipSkillSync: { desiredSkills: ["acme/gone"] },
    });
    const result = await execute(ctx, fastDeps(fake.api));
    expect(result.errorCode).toBe("openhands_skills_unavailable");
    expect(result.errorMessage).toContain("Skill gone was deleted.");
    expect(fake.calls).toHaveLength(0);
  });

  it("treats operator env values as secrets unless they are trivial", () => {
    expect(isOperatorEnvSecret("GITHUB_PAT", "abcdefghijklmnop")).toBe(true);
    expect(isOperatorEnvSecret("DATABASE_URL", "postgres://app:pw@db/app")).toBe(true);
    expect(isOperatorEnvSecret("CUSTOM_VALUE", "some-opaque-string")).toBe(true);
    expect(isOperatorEnvSecret("FEATURE_ENABLED", "true")).toBe(false);
    expect(isOperatorEnvSecret("WORKERS", "4")).toBe(false);
    expect(isOperatorEnvSecret("SERVICE_PASSWORD", "12345678")).toBe(true);
    expect(isOperatorEnvSecret("API_TOKEN", "true")).toBe(true);
    expect(isOperatorEnvSecret("GIT_CONFIG_KEY_0", "http.extraheader")).toBe(false);
    expect(isSensitiveEnv("PAPERCLIP_NOTE", "ghp_abcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(isSensitiveEnv("SERVICE_PAT", "x")).toBe(true);
    expect(isSensitiveEnv("PAPERCLIP_TASK_ID", "issue-9")).toBe(false);
  });
  it("takes the final answer from the finish tool", async () => {
    const fake = createFake({
      runEvents: [
        agentEvents[3]!,
        { id: "f1", timestamp: "2026-06-01T00:00:04.000000+00:00", kind: "ActionEvent", source: "agent", tool_name: "finish", tool_call_id: "call-9", action: { kind: "FinishAction", message: "Final answer from finish" } },
      ],
    });
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Final answer from finish");
  });

  it("keeps the last message when the finish tool has no message", async () => {
    const fake = createFake({
      runEvents: [
        agentEvents[3]!,
        { id: "f1", timestamp: "2026-06-01T00:00:04.000000+00:00", kind: "ActionEvent", source: "agent", tool_name: "finish", tool_call_id: "call-9", action: { kind: "FinishAction", message: "" } },
      ],
    });
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.summary).toBe("All done with [redacted] hidden");
  });

  it("does not treat idle as success and starts the run again once", async () => {
    const fake = createFake({ statuses: Array(200).fill("idle") });
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("openhands_run_not_started");
    expect(fake.calls.filter((call) => call.method === "runConversation")).toHaveLength(1);
  });

  it("reports idle after a run as an incomplete run", async () => {
    const fake = createFake({ statuses: ["running", ...Array(20).fill("idle")] });
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("openhands_idle");
  });

  it("retries /run instead of resending the message after a 429", async () => {
    const fake = createFake({ send429: true, runFailures: [429] });
    const result = await execute(makeCtx().ctx, fastDeps(fake.api));
    expect(result.exitCode).toBe(0);
    expect(fake.calls.filter((call) => call.method === "sendEvent")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.method === "runConversation")).toHaveLength(2);
  });
  it("limits the 429 retry wait to the run deadline", async () => {
    const fake = createFake({ send429: true, runFailures: Array(50).fill(429) });
    const waits: number[] = [];
    const deps = fastDeps(fake.api);
    const result = await execute(makeCtx({}, { timeoutSec: 3 }).ctx, {
      ...deps,
      sleep: async (ms) => {
        waits.push(ms);
        await deps.sleep(ms);
      },
    });
    expect(result.errorCode).toBe("openhands_timeout");
    expect(result.timedOut).toBe(true);
    expect(Math.max(...waits.slice(0, 1))).toBeLessThanOrEqual(3000);
    expect(fake.calls.some((call) => call.method === "interruptConversation")).toBe(true);
  });
});
