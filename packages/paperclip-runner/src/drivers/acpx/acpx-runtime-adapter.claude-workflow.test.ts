import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAcpRuntime } from "acpx/runtime";
import { expect, it, vi } from "vitest";

import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import { acpxOpaqueToolItemId } from "../../claude-subagent-lineage.js";
import type { CanonicalProviderEvent } from "../../provider-events.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

type Block = { type: string; text?: string };
type Message = { role: string; content: string | Block[] };

const textOf = (content: string | Block[] | undefined): string => typeof content === "string" ? content
  : (content ?? []).map(block => block.text ?? "").join("\n");
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const SCRIPT = `export const meta = { name: 'review-changes', description: 'Review the change', phases: [{ title: 'Build' }, { title: 'Critique' }] }
phase('Build')
const built = await parallel([() => agent('SUBAGENT one', { label: 'build-a', phase: 'Build' }), () => agent('SUBAGENT two', { label: 'build-b', phase: 'Build' })])
phase('Critique')
return [built, await agent('SUBAGENT three', { label: 'critic', phase: 'Critique' })]`;

it("keeps a workflow alive after its turn and reports its phases and agents, through the real Claude ACP stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-workflow-"));
  const home = join(root, "home"), cwd = join(root, "workspace"), config = join(home, ".claude");
  await Promise.all([mkdir(config, { recursive: true }), mkdir(cwd)]);
  let releaseAgents!: () => void;
  const agentsReleased = new Promise<void>((resolve) => { releaseAgents = resolve; });
  let notifications = 0;
  let sequence = 0;
  const api = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const json = (body: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.method === "GET") return json({ data: [], has_more: false });
    if (request.url?.includes("count_tokens")) return json({ input_tokens: 1 });
    const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; messages?: Message[]; tools?: Array<{ name: string }> };
    const model = body.model ?? "claude-sonnet-5";
    if (body.stream !== true) {
      return json({ id: "msg_fixture", type: "message", role: "assistant", model, content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    }
    const last = (body.messages ?? []).filter(message => message.role === "user" || message.role === "assistant").at(-1)?.content;
    const frames: Array<Record<string, unknown>> = [{ type: "message_start", message: { id: `msg_${++sequence}`, type: "message",
      role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }];
    const text = (value: string) => frames.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    if (/<task-notification>/.test(textOf(last))) {
      notifications += 1;
      text("The workflow finished.");
    } else if (body.tools?.length && !body.tools.some(tool => tool.name === "Workflow")) {
      // Only a workflow's own agents run without the Workflow tool.
      await agentsReleased;
      text("Reviewed.");
    } else if (Array.isArray(last) && last.some(block => block.type === "tool_result")) {
      text("Started.");
    } else if ((body.tools ?? []).some(tool => tool.name === "Workflow") && /START-WORKFLOW/.test(textOf(last))) {
      frames.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_01Workflow", name: "Workflow", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ script: SCRIPT }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 2 } });
    } else {
      text("Nothing to run.");
    }
    frames.push({ type: "message_stop" });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of frames) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  const address = api.address() as { port: number };
  const entry = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/dist/index.js");
  const command: VerifiedAcpxCommandLease = {
    spawn: (args, input) => spawn(process.execPath, [entry, ...(args ?? [])], { ...input, detached: true, stdio: ["pipe", "pipe", "pipe"] }),
    close: async () => undefined,
  };
  const options = {
    command,
    profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5"),
    cwd,
    stateDirectory: join(root, "state"),
    providerSessionKey: "claude-workflow",
    permissionMode: "approve-all",
    permissionPolicy: { autoApprove: ["read", "write", "execute", "other"], defaultAction: "approve" },
    launchEnvironment: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: "/usr/bin:/bin", TMPDIR: root,
      ANTHROPIC_API_KEY: "local-fixture-only", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", ENABLE_TOOL_SEARCH: "false" },
    credentialFenceFds: [42, 43] as const,
    activateCredentialFenceOwner: async () => undefined,
    systemInstructions: "Run the requested workflow.",
    mcpServers: [],
    retainFailedAdmissionCleanup: vi.fn(),
  } as AcpxRuntimePortOpenOptions;
  let port: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | undefined;
  try {
    port = await openQualifiedAcpxRuntime(options, {
      awaitProviderOwnership: async () => undefined,
      awaitProviderExit: child => new Promise<void>(resolve => child.once("exit", () => resolve())),
      createRuntime: createAcpRuntime,
    });
    const cycles = port.providerCycles!()!;
    const reports: Array<{ afterTurn: boolean; event: CanonicalProviderEvent }> = [];
    let turnEnded = false, started = 0, ended = 0;
    cycles.onWorkflow!((event) => reports.push({ afterTurn: turnEnded, event }));
    void (async () => {
      for (let item = await cycles.next(); item !== null; item = await cycles.next()) {
        if (item.type === "started") {
          started += 1;
          cycles.adopt({ onPermissionRequest: async () => ({ outcome: "allow_once" }), busy: () => false });
        }
        if (item.type === "ended") ended += 1;
      }
    })();
    const turn = port.startTurn({ text: "START-WORKFLOW: review the change.", requestId: "turn-1",
      onPermissionRequest: async () => ({ outcome: "allow_once" }) });
    for await (const _event of turn.events) void _event;
    expect(await turn.result).toMatchObject({ status: "completed" });
    turnEnded = true;
    expect(port.backgroundTaskState?.()).toEqual({ live: 1 });
    expect(started).toBe(0);
    releaseAgents();
    await vi.waitFor(() => expect(ended).toBe(1), { timeout: 30_000, interval: 50 });
    expect(notifications).toBe(1);
    const last = reports.at(-1)!;
    expect(last).toMatchObject({ afterTurn: true, event: { eventType: "delegation.completed", payload: {
      status: "completed",
      workflow: { name: "review-changes", phases: [{ title: "Build", total: 2, done: 2 }, { title: "Critique", total: 1, done: 1 }],
        agents: { total: 3, running: 0, completed: 3, failed: 0 } } } } });
    expect((last.event.payload.children as Array<{ summary: string; status: string }>).map(child => [child.summary, child.status]))
      .toEqual([["build-a", "completed"], ["build-b", "completed"], ["critic", "completed"]]);
    expect(new Set(reports.map(report => report.event.itemId))).toEqual(new Set([acpxOpaqueToolItemId("toolu_01Workflow")]));
  } finally {
    try { await port?.close({ reason: "workflow verified" }); }
    finally {
      api.closeAllConnections();
      await new Promise<void>(resolve => api.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}, 60_000);
