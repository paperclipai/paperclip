import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

import type { PersistedHarnessSession } from "../../contracts/harness-driver.js";
import { validatePrpEvent, type PrpEvent } from "../../protocol/replay-contract.js";
import { harnessStateSessionDirectoryName } from "../harness-state-directory.js";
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

type MockChatStep =
  | { kind: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
  | { kind: "text"; content: string };

async function startMockOpenRouterServer(script: MockChatStep[]): Promise<{
  proxyUrl: string;
  close(): Promise<void>;
}> {
  let step = 0;
  const server = createHttpServer((request, response) => {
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
            choices: [{ index: 0, delta: { role: "assistant", content: "OpenCode test" }, finish_reason: "stop" }],
          })}data: [DONE]\n\n`,
        );
        return;
      }
      const action = script[step] ?? { kind: "text", content: "Done." };
      step += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (action.kind === "tool_call") {
        response.write(
          sse({
            id: `chatcmpl-step-${step}`,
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
                      id: action.id,
                      type: "function",
                      function: {
                        name: action.name,
                        arguments: JSON.stringify(action.arguments),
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
            id: `chatcmpl-step-${step}`,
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
          id: `chatcmpl-step-${step}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek/deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: { role: "assistant", content: action.content }, finish_reason: null }],
        }),
      );
      response.write(
        sse({
          id: `chatcmpl-step-${step}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek/deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind mock upstream");
  return {
    proxyUrl: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function initGitWorkspace(workspace: string): Promise<void> {
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace, stdio: "ignore" });
  await writeFile(join(workspace, "tracked.txt"), "baseline\n", "utf8");
  execFileSync("git", ["add", "tracked.txt"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });
}

async function createLegacySnapshotEnabledSession(input: {
  root: string;
  workspace: string;
  harnessStateDirectory: string;
  normalizedSessionId: string;
  proxyUrl: string;
}): Promise<PersistedHarnessSession> {
  const sessionStateRoot = join(
    input.harnessStateDirectory,
    "opencode",
    harnessStateSessionDirectoryName(input.normalizedSessionId),
  );
  const dataHome = join(sessionStateRoot, "data");
  const configHome = join(input.root, "legacy-config");
  const cacheHome = join(input.root, "legacy-cache");
  const isolatedHome = join(input.root, "legacy-home");
  await Promise.all([
    mkdir(join(configHome, "opencode"), { recursive: true, mode: 0o700 }),
    mkdir(dataHome, { recursive: true, mode: 0o700 }),
    mkdir(cacheHome, { recursive: true, mode: 0o700 }),
    mkdir(isolatedHome, { recursive: true, mode: 0o700 }),
  ]);
  await writeFile(join(sessionStateRoot, "workspace"), `${input.workspace}\n`, { mode: 0o600 });
  await writeFile(
    join(configHome, "opencode", "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      small_model: "openrouter/deepseek/deepseek-v4-flash-0731",
      share: "disabled",
      autoupdate: false,
      instructions: [],
      plugin: [],
      provider: {
        openrouter: {
          npm: "@ai-sdk/openai-compatible",
          name: "OpenRouter",
          options: { baseURL: input.proxyUrl, apiKey: "legacy-proxy-token" },
          models: {
            "deepseek/deepseek-v4-flash-0731": { name: "deepseek/deepseek-v4-flash-0731" },
          },
        },
      },
      permission: { "*": "allow" },
    }),
    { mode: 0o600 },
  );

  const child = spawn(
    resolvePinnedOpenCodeCommand(),
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: input.workspace,
      env: {
        PATH: process.env.PATH,
        HOME: isolatedHome,
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: dataHome,
        XDG_CACHE_HOME: cacheHome,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_SERVER_USERNAME: "paperclip",
        OPENCODE_SERVER_PASSWORD: "legacy-password",
        NO_PROXY: "127.0.0.1,localhost",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-16_384);
  });
  child.stderr?.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-16_384);
  });
  const exited = once(child, "exit");
  try {
    let baseUrl: string | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      baseUrl = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (baseUrl) break;
      await delay(50);
    }
    if (!baseUrl) throw new Error(`Legacy OpenCode failed to start: ${output}`);

    const headers = {
      Authorization: `Basic ${Buffer.from("paperclip:legacy-password").toString("base64")}`,
      "Content-Type": "application/json",
    };
    const created = await (
      await fetch(`${baseUrl}/session`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Legacy snapshot session" }),
      })
    ).json() as { id: string };

    await fetch(`${baseUrl}/session/${encodeURIComponent(created.id)}/prompt_async`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash-0731" },
        parts: [{ type: "text", text: "Initial legacy turn." }],
      }),
    });

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const messages = await (
        await fetch(`${baseUrl}/session/${encodeURIComponent(created.id)}/message`, { headers })
      ).json() as Array<{ info?: { role?: string; finish?: string } }>;
      if (messages.some((message) => message.info?.role === "assistant" && message.info?.finish === "stop")) {
        break;
      }
      await delay(50);
    }

    return {
      driverKind: "opencode_server",
      driverSessionId: created.id,
      providerSessionId: created.id,
      runId: "run-upgrade-1",
      normalizedSessionId: input.normalizedSessionId,
      harnessStateDirectory: input.harnessStateDirectory,
      activeTurnId: null,
      lastSourceSequence: 0,
      semanticResult: null,
      terminalTurns: [],
    };
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
}

describe("OpenCodeServerDriver snapshot disabling", () => {
  it("does not compute workspace git snapshots or emit oversized session.diff SSE events when untracked files are created in cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-snapshot-"));
    const workspace = join(root, "workspace");
    const runtimeDirectory = join(root, "runtime");
    roots.push(root);

    await mkdir(workspace, { recursive: true });
    await mkdir(runtimeDirectory, { recursive: true });
    await initGitWorkspace(workspace);

    const createUntrackedCommand =
      'node -e "const fs=require(\'fs\'),p=require(\'path\');fs.mkdirSync(\'.review-tmp\',{recursive:true});const line=\'x\'.repeat(99)+\'\\n\';const body=line.repeat(1000);for(let i=0;i<30;i++)fs.writeFileSync(p.join(\'.review-tmp\',\'file-\'+i+\'.txt\'),body);"';
    const upstream = await startMockOpenRouterServer([
      {
        kind: "tool_call",
        id: "call_create_untracked",
        name: "bash",
        arguments: {
          command: createUntrackedCommand,
          description: "Create untracked temp files inside workspace",
        },
      },
      {
        kind: "tool_call",
        id: "call_list_untracked",
        name: "bash",
        arguments: {
          command: "ls -1 .review-tmp | wc -l",
          description: "Count untracked temp files on subsequent step",
        },
      },
      { kind: "text", content: "Created temp files cleanly." },
    ]);

    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory,
        environment: {
          PATH: process.env.PATH,
          PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl,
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

      const opencodeDataDir = join(runtimeDirectory, "snapshot-disabled", "data", "opencode");
      expect(await readdir(opencodeDataDir)).toContain("opencode.db");
      await expect(stat(join(opencodeDataDir, "snapshot"))).rejects.toMatchObject({ code: "ENOENT" });

      const config = JSON.parse(
        await readFile(join(runtimeDirectory, "snapshot-disabled", "config", "opencode", "opencode.json"), "utf8"),
      );
      expect(config.snapshot).toBe(false);
      expect(config.permission.external_directory["*"]).toBe("deny");
    } finally {
      await session?.close({ reason: "snapshot disabled regression test complete" });
      await upstream.close();
    }
  }, 30_000);

  it("still emits workspace.change.updated and workspace.diff.recorded from OpenCode write and edit tool executions with snapshot disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-edit-diff-"));
    const workspace = join(root, "workspace");
    const runtimeDirectory = join(root, "runtime");
    roots.push(root);

    await mkdir(workspace, { recursive: true });
    await mkdir(runtimeDirectory, { recursive: true });
    await initGitWorkspace(workspace);

    const upstream = await startMockOpenRouterServer([
      {
        kind: "tool_call",
        id: "call_write_file",
        name: "write",
        arguments: {
          filePath: join(workspace, "created.txt"),
          content: "hello\n",
        },
      },
      {
        kind: "tool_call",
        id: "call_edit_file",
        name: "edit",
        arguments: {
          filePath: join(workspace, "tracked.txt"),
          oldString: "baseline",
          newString: "updated",
        },
      },
      { kind: "text", content: "Edited workspace files." },
    ]);

    let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const driver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory,
        environment: {
          PATH: process.env.PATH,
          PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl,
          PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token",
        },
      });
      session = await driver.openSession({
        runId: "run-edit-diff",
        normalizedSessionId: "edit-diff",
        workingDirectory: workspace,
      });

      await session.startTurn({ message: { role: "user", text: "Write created.txt and edit tracked.txt." } });
      const events = await collectTurnEvents(session.events());

      expect(events.at(-1)?.eventType).toBe("turn.completed");
      const changeEvents = events.filter((event) => event.eventType === "workspace.change.updated");
      const diffEvents = events.filter((event) => event.eventType === "workspace.diff.recorded");

      expect(changeEvents.length).toBeGreaterThanOrEqual(2);
      expect(diffEvents).toHaveLength(1);
      for (const event of [...changeEvents, ...diffEvents]) {
        expect(validatePrpEvent(event).ok).toBe(true);
      }
      expect(diffEvents[0]?.payload).toMatchObject({
        schema: "paperclip.workspace.diff.v1",
        source: "harness_reported",
        complete: true,
        totals: { files: 2 },
      });
      expect(diffEvents[0]?.payload.files).toEqual([
        expect.objectContaining({
          path: "created.txt",
          operation: "create",
        }),
        expect.objectContaining({
          path: "tracked.txt",
          operation: "modify",
          additions: 1,
          deletions: 1,
        }),
      ]);
    } finally {
      await session?.close({ reason: "edit diff regression test complete" });
      await upstream.close();
    }
  }, 30_000);

  it("recovers a persisted session saved under legacy snapshot-enabled settings and completes subsequent and mid-run turns under snapshot: false", async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), "paperclip-opencode-upgrade-"));
    roots.push(rawRoot);
    const root = await realpath(rawRoot);
    const workspace = join(root, "workspace");
    const runtimeDirectory = join(root, "runtime");
    const harnessStateDirectory = join(root, "harness-state");

    await mkdir(workspace, { recursive: true });
    await mkdir(runtimeDirectory, { recursive: true });
    await mkdir(harnessStateDirectory, { recursive: true });
    await initGitWorkspace(workspace);

    const upstream = await startMockOpenRouterServer([
      { kind: "text", content: "Legacy snapshot turn complete." },
      { kind: "text", content: "Recovered turn complete." },
      { kind: "text", content: "Mid-run cutover turn complete." },
    ]);

    let recoveredSession: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    let midRunSession: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    let continuedSession: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
    try {
      const legacySnapshot = await createLegacySnapshotEnabledSession({
        root,
        workspace,
        harnessStateDirectory,
        normalizedSessionId: "upgrade-session",
        proxyUrl: upstream.proxyUrl,
      });

      const legacySnapshotDir = join(
        harnessStateDirectory,
        "opencode",
        harnessStateSessionDirectoryName("upgrade-session"),
        "data",
        "opencode",
        "snapshot",
      );
      expect((await stat(legacySnapshotDir)).isDirectory()).toBe(true);

      const upgradedDriver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory,
        harnessStateDirectory,
        environment: {
          PATH: process.env.PATH,
          PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl,
          PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token",
        },
      });
      const recovery = await upgradedDriver.recoverSession(legacySnapshot);
      expect(recovery.recovered).toBe(true);
      recoveredSession = recovery.session;
      const configPath = join(runtimeDirectory, "upgrade-session", "config", "opencode", "opencode.json");
      const rewrittenConfig = JSON.parse(await readFile(configPath, "utf8"));
      expect(rewrittenConfig.snapshot).toBe(false);

      await recoveredSession!.startTurn({ message: { role: "user", text: "Turn after upgrade." } });
      const recoveredEvents = await collectTurnEvents(recoveredSession!.events());
      expect(recoveredEvents.at(-1)?.eventType).toBe("turn.completed");
      const midRunSnapshot = await recoveredSession!.snapshot();
      await recoveredSession!.close({ reason: "simulate mid-run cutover restart", force: true });
      recoveredSession = undefined;

      const inFlightSnapshot = {
        ...midRunSnapshot,
        activeTurnId: "turn-in-flight-cutover",
      };
      const midRunDriver = new OpenCodeServerDriver({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        command: resolvePinnedOpenCodeCommand(),
        runtimeDirectory,
        harnessStateDirectory,
        environment: {
          PATH: process.env.PATH,
          PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl,
          PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token",
        },
      });
      const midRunRecovery = await midRunDriver.recoverSession(inFlightSnapshot);
      expect(midRunRecovery.recovered).toBe(true);
      midRunSession = midRunRecovery.session;
      expect((await midRunSession!.snapshot()).activeTurnId).toBe("turn-in-flight-cutover");
      expect(await midRunSession!.reconcile?.()).toMatchObject({
        sessionId: legacySnapshot.providerSessionId,
      });
      await midRunSession!.close({ reason: "reconciled mid-run session" });
      midRunSession = undefined;

      const postReconcileRecovery = await midRunDriver.recoverSession({
        ...inFlightSnapshot,
        activeTurnId: null,
      });
      expect(postReconcileRecovery.recovered).toBe(true);
      continuedSession = postReconcileRecovery.session;
      await continuedSession!.startTurn({ message: { role: "user", text: "Continue after mid-run cutover." } });
      const midRunEvents = await collectTurnEvents(continuedSession!.events());
      expect(midRunEvents.at(-1)?.eventType).toBe("turn.completed");
    } finally {
      await recoveredSession?.close({ reason: "cleanup" });
      await midRunSession?.close({ reason: "cleanup" });
      await continuedSession?.close({ reason: "cleanup" });
      await upstream.close();
    }
  }, 45_000);
});
