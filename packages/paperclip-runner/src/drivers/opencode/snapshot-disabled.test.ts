import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { PrpEvent } from "../../protocol/replay-contract.js";
import { OpenCodeServerDriver, resolvePinnedOpenCodeCommand } from "./opencode-server-driver.js";

const TURN_TERMINAL_EVENT_TYPES = new Set([
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
  "turn.cancelled",
]);

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function collectTurnEvents(events: AsyncIterable<PrpEvent>): Promise<PrpEvent[]> {
  const collected: PrpEvent[] = [];
  for await (const event of events) {
    collected.push(event);
    if (TURN_TERMINAL_EVENT_TYPES.has(event.eventType)) break;
  }
  return collected;
}

describe("OpenCodeServerDriver snapshot disabling", () => {
  it("does not compute workspace git snapshots or emit oversized session.diff SSE events when untracked files are created in cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-snapshot-"));
    const workspace = join(root, "workspace");
    const runtimeDirectory = join(root, "runtime");
    roots.push(root);

    await mkdir(workspace, { recursive: true });
    await mkdir(runtimeDirectory, { recursive: true });
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace, stdio: "ignore" });
    await writeFile(join(workspace, "tracked.txt"), "baseline\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });

    let step = 0;
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
        if (rawBody.includes("title generator")) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            `${sse({
              id: "chatcmpl-title",
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [{ index: 0, delta: { role: "assistant", content: "Snapshot test" }, finish_reason: "stop" }],
            })}data: [DONE]\n\n`,
          );
          return;
        }
        step += 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (step === 1) {
          // Create ~3 MB of untracked files inside cwd (like extracting an archive into .review-tmp)
          // which exceeds OPENCODE_SSE_LIMITS.compactedChars (2 MiB) if OpenCode diffs the working tree.
          const command =
            'node -e "const fs=require(\'fs\'),p=require(\'path\');fs.mkdirSync(\'.review-tmp\',{recursive:true});const line=\'x\'.repeat(99)+\'\\n\';const body=line.repeat(1000);for(let i=0;i<30;i++)fs.writeFileSync(p.join(\'.review-tmp\',\'file-\'+i+\'.txt\'),body);"';
          response.write(
            sse({
              id: "chatcmpl-step1",
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_create_untracked",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({
                            command,
                            description: "Create untracked temp files inside workspace",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          );
          response.write(
            sse({
              id: "chatcmpl-step1",
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            }),
          );
          response.end("data: [DONE]\n\n");
          return;
        }
        if (step === 2) {
          response.write(
            sse({
              id: "chatcmpl-step2",
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_list_untracked",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({
                            command: "ls -1 .review-tmp | wc -l",
                            description: "Count untracked temp files on subsequent step",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          );
          response.write(
            sse({
              id: "chatcmpl-step2",
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            }),
          );
          response.end("data: [DONE]\n\n");
          return;
        }
        response.write(
          sse({
            id: "chatcmpl-step3",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek/deepseek-v4-flash-0731",
            choices: [
              { index: 0, delta: { role: "assistant", content: "Created temp files cleanly." }, finish_reason: null },
            ],
          }),
        );
        response.write(
          sse({
            id: "chatcmpl-step3",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek/deepseek-v4-flash-0731",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
        );
        response.end("data: [DONE]\n\n");
      })().catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Could not bind mock upstream");

    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory,
        environment: {
          PATH: process.env.PATH,
          PAPERCLIP_OPENROUTER_PROXY_URL: `http://127.0.0.1:${address.port}/v1`,
          PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token",
        },
      });
      session = await driver.openSession({
        runId: "run-snapshot-disabled",
        normalizedSessionId: "snapshot-disabled",
        workingDirectory: workspace,
      });

      await session.startTurn({ message: { role: "user", text: "Create temp files and finish." } });
      const events = await collectTurnEvents(session.events());

      const diagnostics = events.filter((event) => event.eventType === "harness.diagnostic");
      const sseBoundDiagnostics = diagnostics.filter(
        (event) =>
          event.payload.code === "opencode_sse_event_omitted" ||
          event.payload.code === "opencode_sse_event_compacted",
      );
      expect(sseBoundDiagnostics).toEqual([]);
      expect(events.at(-1)?.eventType).toBe("turn.completed");
      expect(await readdir(join(workspace, ".review-tmp"))).toHaveLength(30);

      const snapshotEntries = await readdir(
        join(runtimeDirectory, "snapshot-disabled", "data", "opencode", "snapshot"),
      ).catch(() => []);
      expect(snapshotEntries).toEqual([]);

      const config = JSON.parse(
        await readFile(join(runtimeDirectory, "snapshot-disabled", "config", "opencode", "opencode.json"), "utf8"),
      );
      expect(config.snapshot).toBe(false);
      expect(config.permission.external_directory["*"]).toBe("deny");
    } finally {
      await session?.close({ reason: "snapshot disabled regression test complete" });
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }, 30_000);
});
