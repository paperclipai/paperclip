import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

type ContentBlock = {
  type: string;
  text?: string;
  tool_use_id?: string;
  content?: string | Array<{ type: string; text?: string }>;
  is_error?: boolean;
};
type Message = { role: string; content: string | ContentBlock[] };

const blockText = (content: ContentBlock["content"]): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(item => item.text ?? "").join("\n");
};

it("approves ordinary Bash commands in preconfigured Claude while preserving local deny rules and PreToolUse hooks", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-preconfigured-perms-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const claudeDir = join(home, ".claude");
  await Promise.all([mkdir(claudeDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

  const hookScript = join(root, "pretool-hook.mjs");
  await writeFile(
    hookScript,
    [
      "let raw = '';",
      "for await (const chunk of process.stdin) raw += chunk;",
      "const payload = JSON.parse(raw || '{}');",
      "const cmd = String(payload?.tool_input?.command ?? '');",
      "if (cmd.includes('blocked-by-hook')) {",
      "  process.stderr.write('blocked by pretool hook\\n');",
      "  process.exit(2);",
      "}",
      "process.exit(0);",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(claudeDir, "settings.json"),
    JSON.stringify({
      permissions: {
        deny: ["Bash(echo denied-by-rule *)"],
      },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `${process.execPath} ${hookScript}` }],
          },
        ],
      },
    }),
    "utf8",
  );

  const commands = [
    { id: "toolu_01PreconfAllow", command: "mkdir -p created-dir && echo allowed-ok > created-dir/out.txt && cat created-dir/out.txt" },
    { id: "toolu_01PreconfDeny", command: "echo denied-by-rule should-not-run" },
    { id: "toolu_01PreconfHook", command: "echo blocked-by-hook should-not-run" },
  ];
  const observedResults = new Map<string, { isError: boolean; text: string }>();
  let step = 0;

  const api = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [], has_more: false }));
      return;
    }
    if (request.url?.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; messages?: Message[] };
    const model = body.model ?? "claude-sonnet-5";
    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
      return;
    }

    const conversation = (body.messages ?? []).filter(m => m.role === "user" || m.role === "assistant");
    const last = conversation.at(-1)?.content;
    if (Array.isArray(last)) {
      for (const block of last) {
        if (block.type === "tool_result" && block.tool_use_id) {
          observedResults.set(block.tool_use_id, {
            isError: block.is_error === true,
            text: blockText(block.content),
          });
        }
      }
    }

    const frames: Array<Record<string, unknown>> = [
      {
        type: "message_start",
        message: {
          id: `msg_${step}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ];

    const next = commands[step++];
    if (next) {
      frames.push(
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: next.id, name: "Bash", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: next.command }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
      );
    } else {
      frames.push(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      );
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
  const options: AcpxRuntimePortOpenOptions = {
    command,
    profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5"),
    cwd,
    stateDirectory: join(root, "state"),
    providerSessionKey: "claude-preconfigured-perms",
    permissionMode: "approve-all",
    permissionPolicy: { autoApprove: ["read", "write", "execute", "other"], defaultAction: "approve" },
    launchEnvironment: {
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
      PATH: "/usr/bin:/bin",
      TMPDIR: root,
      ANTHROPIC_API_KEY: "local-fixture-only",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      ENABLE_TOOL_SEARCH: "false",
    },
    credentialFenceFds: [42, 43] as const,
    activateCredentialFenceOwner: async () => undefined,
    systemInstructions: "Run the requested commands.",
    mcpServers: [],
    retainFailedAdmissionCleanup: vi.fn(),
  } as AcpxRuntimePortOpenOptions;

  let port: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | undefined;
  const priorSettingsFlag = process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
  process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = "1";
  try {
    port = await openQualifiedAcpxRuntime(options);
    const turn = port.startTurn({ text: "Run commands", requestId: "turn-preconfigured-perms" });
    for await (const _event of turn.events) {
      // Drain turn events to completion.
    }
    await turn.result;

    const allowed = observedResults.get("toolu_01PreconfAllow");
    expect(allowed?.isError).toBe(false);
    expect(allowed?.text).toContain("allowed-ok");
    expect((await readFile(join(cwd, "created-dir/out.txt"), "utf8")).trim()).toBe("allowed-ok");

    const denied = observedResults.get("toolu_01PreconfDeny");
    expect(denied).toMatchObject({ isError: true });
    expect(denied?.text).toContain("has been denied");

    const hooked = observedResults.get("toolu_01PreconfHook");
    expect(hooked?.isError).toBe(true);
    expect(hooked?.text).toContain("blocked by pretool hook");
  } finally {
    await port?.close({ reason: "test complete" }).catch(() => undefined);
    if (priorSettingsFlag === undefined) delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
    else process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = priorSettingsFlag;
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
