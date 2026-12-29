import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AcpRuntimeEvent } from "acpx/runtime";
import { describe, expect, it, vi } from "vitest";

import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

// Valid 1x1 red PNG and 1x1 blue PNG for deterministic inline image scenarios.
const RED_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const BLUE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";

type SseFrame = Record<string, unknown>;

async function runClaudeInlineImageScenario(
  buildFrames: (model: string, seq: number) => SseFrame[],
) {
  const root = await mkdtemp(join(tmpdir(), "claude-inline-images-acp-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const config = join(home, ".claude");
  await Promise.all([mkdir(config, { recursive: true }), mkdir(cwd)]);
  let sequence = 0;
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
    const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean };
    const model = body.model ?? "claude-sonnet-5";
    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "OK" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
      return;
    }
    const frames = buildFrames(model, ++sequence);
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of frames) {
      response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
    }
    response.end();
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address() as { port: number };

  const entry = createRequire(import.meta.url).resolve(
    "@agentclientprotocol/claude-agent-acp/dist/index.js",
  );
  const command: VerifiedAcpxCommandLease = {
    spawn: (args, input) =>
      spawn(process.execPath, [entry, ...(args ?? [])], {
        ...input,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    close: async () => undefined,
  };
  const options: AcpxRuntimePortOpenOptions = {
    command,
    profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5"),
    cwd,
    stateDirectory: join(root, "state"),
    providerSessionKey: "claude-inline-images",
    permissionMode: "approve-all",
    permissionPolicy: {
      autoApprove: ["read", "write", "execute", "other"],
      defaultAction: "approve",
    },
    launchEnvironment: {
      HOME: home,
      CLAUDE_CONFIG_DIR: config,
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
    systemInstructions: "Return inline images between text.",
    mcpServers: [],
    retainFailedAdmissionCleanup: vi.fn(),
  } as AcpxRuntimePortOpenOptions;

  let port: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | undefined;
  try {
    port = await openQualifiedAcpxRuntime(options, {
      awaitProviderOwnership: async () => undefined,
      awaitProviderExit: (child) =>
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
    });
    const turn = port.startTurn({
      text: "Show me before and after screenshots inline.",
      requestId: "turn-inline-images",
      onPermissionRequest: async () => ({ outcome: "allow_once" }),
    });
    const events: AcpRuntimeEvent[] = [];
    for await (const event of turn.events) events.push(event);
    const result = await turn.result;
    const outputText = events
      .filter(
        (event): event is Extract<AcpRuntimeEvent, { type: "text_delta" }> =>
          event.type === "text_delta" && event.stream !== "thought",
      )
      .map((event) => event.text)
      .join("");
    // Read any materialized workspace inline image files before cleanup.
    const materializedFiles = new Map<string, Buffer>();
    for (const match of outputText.matchAll(
      /!\[[^\]]*\]\((\.paperclip\/inline-images\/[^)\s]+)\)/g,
    )) {
      const rel = match[1]!;
      materializedFiles.set(rel, await readFile(join(cwd, rel)));
    }
    return { result, events, outputText, materializedFiles };
  } finally {
    try {
      await port?.close({ reason: "inline image scenario verified" });
    } finally {
      api.closeAllConnections();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

describe("Claude Code ACP inline images between text", () => {
  it("preserves base64 inline images interleaved between text blocks in exact order", async () => {
    const { result, outputText, materializedFiles } =
      await runClaudeInlineImageScenario((model, seq) => [
        {
          type: "message_start",
          message: {
            id: `msg_${seq}`,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Here is the before screenshot:" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: RED_PNG_BASE64 },
          },
        },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "text_delta", text: "And here is the after screenshot:" },
        },
        { type: "content_block_stop", index: 2 },
        {
          type: "content_block_start",
          index: 3,
          content_block: {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: BLUE_PNG_BASE64 },
          },
        },
        { type: "content_block_stop", index: 3 },
        { type: "content_block_start", index: 4, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 4,
          delta: { type: "text_delta", text: "Both screenshots are verified." },
        },
        { type: "content_block_stop", index: 4 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 12 },
        },
        { type: "message_stop" },
      ]);

    expect(result).toMatchObject({ status: "completed", stopReason: "end_turn" });

    const matches = Array.from(
      outputText.matchAll(/!\[[^\]]*\]\((\.paperclip\/inline-images\/[^)\s]+)\)/g),
    );
    expect(matches).toHaveLength(2);

    const beforeIdx = outputText.indexOf("Here is the before screenshot:");
    const img1Idx = matches[0]!.index!;
    const afterIdx = outputText.indexOf("And here is the after screenshot:");
    const img2Idx = matches[1]!.index!;
    const endIdx = outputText.indexOf("Both screenshots are verified.");

    expect(beforeIdx).toBeGreaterThanOrEqual(0);
    expect(img1Idx).toBeGreaterThan(beforeIdx);
    expect(afterIdx).toBeGreaterThan(img1Idx);
    expect(img2Idx).toBeGreaterThan(afterIdx);
    expect(endIdx).toBeGreaterThan(img2Idx);

    // The materialized files must match the exact decoded PNG bytes.
    expect(materializedFiles.get(matches[0]![1]!)).toEqual(
      Buffer.from(RED_PNG_BASE64, "base64"),
    );
    expect(materializedFiles.get(matches[1]![1]!)).toEqual(
      Buffer.from(BLUE_PNG_BASE64, "base64"),
    );
  }, 60_000);

  it("preserves URL-backed inline images between text and ignores unsafe schemes or SVG", async () => {
    const { result, outputText } = await runClaudeInlineImageScenario((model, seq) => [
      {
        type: "message_start",
        message: {
          id: `msg_${seq}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Chart preview:" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "image",
          source: { type: "url", url: "https://cdn.example.test/chart.png" },
        },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: {
          type: "image",
          source: { type: "base64", media_type: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
        },
      },
      { type: "content_block_stop", index: 2 },
      { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 3,
        delta: { type: "text_delta", text: "End of report." },
      },
      { type: "content_block_stop", index: 3 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 8 },
      },
      { type: "message_stop" },
    ]);

    expect(result).toMatchObject({ status: "completed", stopReason: "end_turn" });
    const startIdx = outputText.indexOf("Chart preview:");
    const imgIdx = outputText.indexOf("![image](https://cdn.example.test/chart.png)");
    const endIdx = outputText.indexOf("End of report.");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(imgIdx).toBeGreaterThan(startIdx);
    expect(endIdx).toBeGreaterThan(imgIdx);
    expect(outputText).not.toContain("svg");
  }, 60_000);
});
