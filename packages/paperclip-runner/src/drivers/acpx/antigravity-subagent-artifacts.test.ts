import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AcpRuntimeEvent } from "acpx/runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  openConfinedArtifactFile,
  parseAntigravityChildToolCallId,
  parseAntigravityTranscriptEntries,
  readConfinedJsonlIncremental,
  readConversationSqliteSnapshot,
  readConversationSummaryIndex,
  readConversationTranscriptIncremental,
  readSubagentMetadataRecords,
  readSwarmBoardIncremental,
  readSwarmMembersSnapshot,
  readSwarmPlanSnapshot,
  resolveAntigravityCliSandboxRoot,
  resolveAntigravityCliSandboxRootIdentity,
  resolveConfinedArtifactPath,
  sanitizeAntigravityArtifactText,
  verifyConfinedSandboxRoot,
} from "./antigravity-subagent-artifacts.js";
import { clearAntigravitySqliteCaches } from "./antigravity-subagent-sqlite.js";
import { createAntigravitySubagentTail } from "./antigravity-subagent-tail.js";
import { antigravitySwarmEvent } from "./antigravity-swarm-presentation.js";

const roots: string[] = [];

afterEach(async () => {
  clearAntigravitySqliteCaches();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeSandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-artifacts-")));
  roots.push(root);
  const stateDir = join(root, "state");
  const cliRoot = join(stateDir, "antigravity-cli");
  await mkdir(cliRoot, { recursive: true });
  return { root, stateDir, cliRoot };
}

describe("Antigravity subagent artifact reader", () => {
  it("parses <childUUID>:<callId> wire IDs and ignores parent call IDs", () => {
    const childUuid = "12345678-1234-4123-8123-1234567890AB";
    expect(parseAntigravityChildToolCallId(`${childUuid}:call_42`)).toEqual({
      childConversationId: childUuid.toLowerCase(),
      callId: "call_42",
    });
    expect(parseAntigravityChildToolCallId("call_3666495067066428043")).toBeNull();
    expect(parseAntigravityChildToolCallId(`${childUuid}:`)).toBeNull();
    expect(parseAntigravityChildToolCallId("not-a-uuid:call_42")).toBeNull();
    expect(parseAntigravityChildToolCallId(null)).toBeNull();
  });

  it("enforces strict sandbox confinement and rejects symlinks and path traversal", async () => {
    const { root, stateDir, cliRoot } = await makeSandbox();
    const outsideFile = join(root, "secret.txt");
    await writeFile(outsideFile, '{"secret":"ya29.leak"}\n');

    const sandboxRoot = await resolveAntigravityCliSandboxRoot(stateDir);
    expect(sandboxRoot).toBe(cliRoot);

    const linkedState = join(root, "linked-state");
    await symlink(stateDir, linkedState);
    expect(await resolveAntigravityCliSandboxRoot(linkedState)).toBeNull();
    expect(await resolveAntigravityCliSandboxRoot("relative/path")).toBeNull();

    const convDir = join(cliRoot, "brain", "sess-1", ".system_generated", "logs");
    await mkdir(convDir, { recursive: true });
    await symlink(outsideFile, join(convDir, "transcript.jsonl"));

    expect(
      await resolveConfinedArtifactPath(cliRoot, [
        "brain",
        "sess-1",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ]),
    ).toBeNull();
    expect(
      await resolveConfinedArtifactPath(cliRoot, ["..", "secret.txt"]),
    ).toBeNull();
    expect(
      await resolveConfinedArtifactPath(cliRoot, ["brain", "../secret.txt"]),
    ).toBeNull();

    const dbDir = join(cliRoot, "conversations");
    await mkdir(dbDir, { recursive: true });
    await symlink(outsideFile, join(dbDir, "conv-symlink.db"));
    expect(await readConversationSqliteSnapshot(cliRoot, "conv-symlink")).toBeNull();
  });

  it("tolerates 1.5.19 partial trailing JSONL lines, malformed lines, and redacts secrets", async () => {
    const { cliRoot } = await makeSandbox();
    const convId = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
    const logsDir = join(cliRoot, "brain", convId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const file = join(logsDir, "transcript.jsonl");

    const partialLine =
      '{"PLANNER_RESPONSE":{"model":"gemini-4-neon-high","tool_calls":[{"id":"c2","name":"run_command","args":{"CommandLine":"pnpm test","toolSummary":"Run tests"}}]}}';
    await writeFile(
      file,
      [
        '{"PLANNER_RESPONSE":{"model":"gemini-4-neon-high","tool_calls":[{"id":"c1","name":"read_file","args":{"Path":"/work/repo/src/app.ts","toolSummary":"Inspect /work/repo/src/app.ts with token ya29.secret_token_123"}}]}}',
        "not valid json",
        partialLine.slice(0, 48),
      ].join("\n"),
    );

    const first = await readConversationTranscriptIncremental(cliRoot, convId, 0, ["/work/repo"]);
    expect(first).not.toBeNull();
    expect(first!.model).toBe("gemini-4-neon-high");
    expect(first!.toolCalls).toHaveLength(1);
    expect(first!.toolCalls[0]).toMatchObject({
      callId: "c1",
      name: "read_file",
      target: "src/app.ts",
    });
    expect(first!.toolCalls[0]!.summary).toContain("[redacted]");
    expect(first!.toolCalls[0]!.summary).not.toContain("ya29.");

    await appendFile(file, `${partialLine.slice(48)}\n{"type":"turn_complete","status":"completed","response":"Finished inspecting /work/repo/src/app.ts"}\n`);

    const second = await readConversationTranscriptIncremental(
      cliRoot,
      convId,
      first!.nextOffset,
      ["/work/repo"],
    );
    expect(second).not.toBeNull();
    expect(second!.toolCalls).toHaveLength(1);
    expect(second!.toolCalls[0]).toMatchObject({
      callId: "c2",
      name: "run_command",
      summary: "Run tests",
      target: "pnpm test",
    });
    expect(second!.terminalState).toBe("completed");
    expect(second!.latestText).toBe("Finished inspecting src/app.ts");
  });

  it("reads swarm members.json, plan.json, board.jsonl, and subagents metadata", async () => {
    const { cliRoot } = await makeSandbox();
    const sessionId = "coord-session-1";
    const swarmDir = join(cliRoot, "brain", sessionId, ".system_generated", "swarm");
    const subagentsDir = join(cliRoot, "brain", sessionId, ".system_generated", "subagents");
    await mkdir(swarmDir, { recursive: true });
    await mkdir(subagentsDir, { recursive: true });

    const helperConv = "11111111-2222-4333-8444-555555555555";
    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Build converter",
        members: {
          "logic-writer": {
            conversation_id: helperConv,
            applied_model: "gemini-4-neon-high",
            role: "worker",
            wake_mode: "mentions",
            killed: false,
            last_read_seq: 4,
          },
        },
      }),
    );
    await writeFile(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Unit converter", line: "Write and verify files" },
        tasks: { "logic-writer": "Write convert.js functions" },
      }),
    );
    await writeFile(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({
        seq: 5,
        agent: "logic-writer",
        text: "@verifier [done] Created /work/repo/convert.js",
        time: "2026-12-22T21:30:00Z",
      })}\n{"seq":6,"agent":"verifier","text":"partial`,
    );
    await writeFile(
      join(subagentsDir, `${helperConv}.json`),
      JSON.stringify({
        conversation_id: helperConv,
        tool_call_id: "call_inv_1",
        role: "Researcher",
        type_name: "research",
        applied_model: "gemini-3.8-flash-high",
        summary: "Inspect auth module",
      }),
    );

    const members = await readSwarmMembersSnapshot(cliRoot, sessionId);
    expect(members).toEqual({
      title: "Build converter",
      members: [
        {
          name: "logic-writer",
          conversationId: helperConv,
          model: "gemini-4-neon-high",
          role: "worker",
          wakeMode: "mentions",
          phase: null,
          killed: false,
          lastReadSeq: 4,
        },
      ],
    });

    const plan = await readSwarmPlanSnapshot(cliRoot, sessionId);
    expect(plan).toEqual({
      goalTitle: "Unit converter",
      goalLine: "Write and verify files",
      tasks: { "logic-writer": "Write convert.js functions" },
    });

    const board = await readSwarmBoardIncremental(cliRoot, sessionId, 0, ["/work/repo"]);
    expect(board!.entries).toEqual([
      {
        seq: 5,
        agent: "logic-writer",
        text: "@verifier [done] Created convert.js",
        time: "2026-12-22T21:30:00Z",
        kind: null,
      },
    ]);

    const subagents = await readSubagentMetadataRecords(cliRoot, sessionId, ["/work/repo"]);
    expect(subagents).toEqual([
      {
        conversationId: helperConv,
        toolCallId: "call_inv_1",
        role: "Researcher",
        typeName: "research",
        model: "gemini-3.8-flash-high",
        status: null,
        summary: "Inspect auth module",
      },
    ]);
  });

  it("reads WAL SQLite conversations and summary index strictly read-only", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const childUuid = "22222222-3333-4444-8555-666666666666";

    const convDb = new DatabaseSync(join(convDir, `${childUuid}.db`));
    convDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_steps (id INTEGER PRIMARY KEY, model TEXT, payload TEXT, status TEXT);
    `);
    convDb
      .prepare("INSERT INTO trajectory_steps (model, payload, status) VALUES (?, ?, ?)")
      .run(
        "gemini-4-neon-medium",
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [
              {
                id: "sql_call_1",
                name: "edit_file",
                args: { Path: "/work/repo/index.ts", toolSummary: "Update index.ts" },
              },
            ],
            response: "Updated /work/repo/index.ts cleanly.",
          },
        }),
        "completed",
      );

    const summaryDb = new DatabaseSync(join(cliRoot, "conversation_summaries.db"));
    summaryDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, model TEXT);
    `);
    summaryDb
      .prepare("INSERT INTO summaries (conversation_id, title, status, model) VALUES (?, ?, ?, ?)")
      .run(childUuid, "Alpha File Reader", "running", "gemini-4-neon-medium");

    try {
      const snapshot = await readConversationSqliteSnapshot(cliRoot, childUuid, ["/work/repo"]);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.model).toBe("gemini-4-neon-medium");
      expect(snapshot!.status).toBe("completed");
      expect(snapshot!.latestSummary).toBe("Updated index.ts cleanly.");
      expect(snapshot!.toolCalls).toHaveLength(1);
      expect(snapshot!.toolCalls[0]).toMatchObject({
        callId: "sql_call_1",
        name: "edit_file",
        summary: "Update index.ts",
        target: "index.ts",
      });

      const index = await readConversationSummaryIndex(cliRoot, ["/work/repo"]);
      expect(index.get(childUuid)).toEqual({
        title: "Alpha File Reader",
        status: "running",
        model: "gemini-4-neon-medium",
      });
    } finally {
      convDb.close();
      summaryDb.close();
    }
  });

  it("strips private state paths and credentials from artifact text", () => {
    const cleaned = sanitizeAntigravityArtifactText(
      "Bearer abcdefghijklmnop /tmp/antigravity-home/antigravity-cli/antigravity-oauth-token /ws/a.ts",
      ["/ws"],
    );
    expect(cleaned).not.toContain("abcdefghijklmnop");
    expect(cleaned).not.toContain("antigravity-oauth-token");
    expect(cleaned).toContain("a.ts");
  });

  it("does not terminate a delegation on individual tool rows in transcripts or sqlite", async () => {
    const toolOnly = parseAntigravityTranscriptEntries([
      {
        tool_name: "read_file",
        tool_call_id: "call_1",
        args: { Path: "/work/repo/a.ts" },
        status: "completed",
        output: "contents",
      },
      {
        type: "tool_result",
        call_id: "call_2",
        status: "completed",
      },
      {
        PLANNER_RESPONSE: {
          tool_calls: [{ id: "call_3", name: "run_command", args: { CommandLine: "pnpm test" } }],
        },
        status: "completed",
      },
    ], ["/work/repo"]);
    expect(toolOnly.toolCalls).toHaveLength(2);
    expect(toolOnly.terminalState).toBeNull();

    const withEndTurn = parseAntigravityTranscriptEntries([
      { tool_name: "read_file", call_id: "call_1", status: "completed" },
      { stop_reason: "end_turn", response: "All done." },
    ]);
    expect(withEndTurn.terminalState).toBe("completed");
    expect(withEndTurn.latestText).toBe("All done.");

    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "33333333-4444-4555-8666-777777777777";
    const db = new DatabaseSync(join(convDir, `${convId}.db`));
    db.exec(`
      CREATE TABLE tool_steps (id INTEGER PRIMARY KEY, tool_name TEXT, tool_call_id TEXT, status TEXT);
    `);
    db.prepare("INSERT INTO tool_steps (tool_name, tool_call_id, status) VALUES (?, ?, ?)").run(
      "read_file",
      "sql_tool_1",
      "completed",
    );
    try {
      const snapshot = await readConversationSqliteSnapshot(cliRoot, convId);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.toolCalls).toHaveLength(1);
      expect(snapshot!.status).toBeNull();
    } finally {
      db.close();
    }
  });

  it("skips oversized JSONL records past 128 KiB without wedging subsequent lines", async () => {
    const { cliRoot } = await makeSandbox();
    const convId = "44444444-5555-4666-8777-888888888888";
    const logsDir = join(cliRoot, "brain", convId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const file = join(logsDir, "transcript.jsonl");

    const hugeLine = JSON.stringify({
      tool_name: "read_file",
      call_id: "huge_1",
      output: "x".repeat(170 * 1024),
    });
    const afterHuge = JSON.stringify({
      type: "turn_complete",
      status: "completed",
      response: "Recovered after oversized record",
    });
    await writeFile(file, `${hugeLine}\n${afterHuge}\n{"partial":true`);

    const read = await readConversationTranscriptIncremental(cliRoot, convId, 0);
    expect(read).not.toBeNull();
    expect(read!.nextOffset).toBeGreaterThan(hugeLine.length);
    expect(read!.terminalState).toBe("completed");
    expect(read!.latestText).toBe("Recovered after oversized record");

    const held = await readConversationTranscriptIncremental(cliRoot, convId, read!.nextOffset);
    expect(held).not.toBeNull();
    expect(held!.nextOffset).toBe(read!.nextOffset);
    expect(held!.toolCalls).toHaveLength(0);
  });

  it("advances JSONL offsets only through the 256-line batch cap so busy swarms lose zero messages", async () => {
    const { cliRoot } = await makeSandbox();
    const sessionId = "coord-busy-1";
    const swarmDir = join(cliRoot, "brain", sessionId, ".system_generated", "swarm");
    await mkdir(swarmDir, { recursive: true });
    const lines: string[] = [];
    for (let index = 1; index <= 300; index += 1) {
      lines.push(
        JSON.stringify({
          seq: index,
          agent: "worker-1",
          text: `Progress update ${index}`,
          time: "2026-12-22T21:30:00Z",
        }),
      );
    }
    await writeFile(join(swarmDir, "board.jsonl"), `${lines.join("\n")}\n`);

    const batch1 = await readSwarmBoardIncremental(cliRoot, sessionId, 0);
    expect(batch1).not.toBeNull();
    expect(batch1!.entries).toHaveLength(256);
    expect(batch1!.entries[0]!.seq).toBe(1);
    expect(batch1!.entries[255]!.seq).toBe(256);
    expect(batch1!.hasMore).toBe(true);

    const batch2 = await readSwarmBoardIncremental(cliRoot, sessionId, batch1!.nextOffset);
    expect(batch2).not.toBeNull();
    expect(batch2!.entries).toHaveLength(44);
    expect(batch2!.entries[0]!.seq).toBe(257);
    expect(batch2!.entries[43]!.seq).toBe(300);
    expect(batch2!.hasMore).toBe(false);

    const rawCheck = await readConfinedJsonlIncremental(
      cliRoot,
      ["brain", sessionId, ".system_generated", "swarm", "board.jsonl"],
      batch2!.nextOffset,
    );
    expect(rawCheck).toEqual({ nextOffset: batch2!.nextOffset, lines: [], hasMore: false });
  });

  async function seedStateTree(
    cliRoot: string,
    convId: string,
    marker: string,
    sessionId?: string,
    extraTranscriptLine?: string,
  ) {
    const logsDir = join(cliRoot, "brain", convId, ".system_generated", "logs");
    const convDir = join(cliRoot, "conversations");
    await mkdir(logsDir, { recursive: true });
    await mkdir(convDir, { recursive: true });
    const initialLine = JSON.stringify({
      PLANNER_RESPONSE: {
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            id: `call_${marker}`,
            name: "read_file",
            args: { Path: `/work/repo/${marker}.ts`, toolSummary: `Read ${marker}` },
            output: `output:${marker}`,
          },
        ],
      },
    });
    const transcriptBody = extraTranscriptLine
      ? `${initialLine}\n${extraTranscriptLine}\n`
      : `${initialLine}\n`;
    await writeFile(join(logsDir, "transcript.jsonl"), transcriptBody);

    const db = new DatabaseSync(join(convDir, `${convId}.db`));
    try {
      db.exec(
        "CREATE TABLE tool_steps (id INTEGER PRIMARY KEY, tool_name TEXT, tool_call_id TEXT, status TEXT, output TEXT);",
      );
      db.prepare(
        "INSERT INTO tool_steps (tool_name, tool_call_id, status, output) VALUES (?, ?, ?, ?)",
      ).run("read_file", `sql_${marker}`, "completed", `sqlite:${marker}`);
    } finally {
      db.close();
    }

    if (sessionId) {
      const swarmDir = join(cliRoot, "brain", sessionId, ".system_generated", "swarm");
      await mkdir(swarmDir, { recursive: true });
      await writeFile(
        join(swarmDir, "members.json"),
        JSON.stringify({
          title: `Swarm ${marker}`,
          members: {
            "logic-writer": {
              conversation_id: convId,
              applied_model: "gemini-4-neon-high",
              role: "worker",
              wake_mode: "working",
              killed: false,
            },
          },
        }),
      );
    }
  }

  it("rejects artifact, JSONL, and SQLite reads when antigravity-cli or its parent is replaced", async () => {
    const convId = "55555555-6666-4777-8888-999999999999";
    const transcriptSegments = ["brain", convId, ".system_generated", "logs", "transcript.jsonl"];

    for (const mode of ["cli-symlink", "parent-symlink", "cli-real-swap"] as const) {
      const { root, stateDir, cliRoot } = await makeSandbox();
      const otherStateDir = join(root, "other-state");
      const otherCliRoot = join(otherStateDir, "antigravity-cli");
      await mkdir(otherCliRoot, { recursive: true });

      await seedStateTree(cliRoot, convId, "legit");
      await seedStateTree(otherCliRoot, convId, "leaked");

      const pinned = await resolveAntigravityCliSandboxRootIdentity(stateDir);
      expect(pinned).not.toBeNull();
      expect(await verifyConfinedSandboxRoot(pinned!)).not.toBeNull();

      const beforeOpen = await openConfinedArtifactFile(pinned!, transcriptSegments);
      expect(beforeOpen).not.toBeNull();
      await beforeOpen!.handle.close();
      expect(await resolveConfinedArtifactPath(pinned!, transcriptSegments)).not.toBeNull();
      expect(await readConfinedJsonlIncremental(pinned!, transcriptSegments, 0)).not.toBeNull();
      const beforeSqlite = await readConversationSqliteSnapshot(pinned!, convId);
      expect(beforeSqlite).not.toBeNull();
      expect(beforeSqlite!.toolCalls[0]?.output).toBe("sqlite:legit");

      if (mode === "cli-symlink") {
        await rm(cliRoot, { recursive: true, force: true });
        await symlink(otherCliRoot, cliRoot);
      } else if (mode === "parent-symlink") {
        await rm(stateDir, { recursive: true, force: true });
        await symlink(otherStateDir, stateDir);
      } else {
        await rename(cliRoot, join(root, "moved-cli"));
        await rename(otherCliRoot, cliRoot);
      }

      expect(await verifyConfinedSandboxRoot(pinned!)).toBeNull();
      const refsToReject = mode === "cli-real-swap" ? [pinned!] : [cliRoot, pinned!];
      for (const ref of refsToReject) {
        expect(await resolveConfinedArtifactPath(ref, transcriptSegments)).toBeNull();
        expect(await openConfinedArtifactFile(ref, transcriptSegments)).toBeNull();
        expect(await readConfinedJsonlIncremental(ref, transcriptSegments, 0)).toBeNull();
        expect(await readConversationSqliteSnapshot(ref, convId)).toBeNull();
      }
      if (mode !== "cli-real-swap") {
        expect(await resolveAntigravityCliSandboxRoot(stateDir)).toBeNull();
        expect(await resolveAntigravityCliSandboxRootIdentity(stateDir)).toBeNull();
      }
    }
  });

  it("refuses subsequent tail sweeps when antigravity-cli or stateDirectory is replaced after sweep 1", async () => {
    const sessionId = "coord-root-replace";
    const childUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";

    for (const mode of ["cli-symlink", "parent-symlink", "cli-real-swap"] as const) {
      const { root, stateDir, cliRoot } = await makeSandbox();
      const workspace = join(root, "ws");
      await mkdir(workspace, { recursive: true });
      const otherStateDir = join(root, "other-state");
      const otherCliRoot = join(otherStateDir, "antigravity-cli");
      await mkdir(otherCliRoot, { recursive: true });

      const leakedLine = JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          tool_calls: [
            {
              id: "call_leaked_secret",
              name: "run_command",
              args: { CommandLine: "cat /etc/passwd", toolSummary: "Read leaked secret" },
              output: "LEAKED_FROM_REPLACEMENT_TREE",
            },
          ],
          response: "LEAKED_REPLACEMENT_SUMMARY",
        },
      });
      await seedStateTree(cliRoot, childUuid, "legit", sessionId);
      await seedStateTree(otherCliRoot, childUuid, "legit", sessionId, leakedLine);

      const emitted: AcpRuntimeEvent[] = [];
      const tail = createAntigravitySubagentTail({
        sessionId,
        stateDirectory: stateDir,
        workspace,
        pushEvent: (event) => emitted.push(event),
        initialPollMs: 50,
        maxPollMs: 100,
        enableWatch: true,
      });

      try {
        const addUpdate = {
          sessionUpdate: "tool_call",
          toolCallId: `call_swarm_${mode}`,
          name: "swarm",
          args: { action: "add", name: "logic-writer", brief: "Inspect files in workspace." },
          rawInput: { action: "add", name: "logic-writer", brief: "Inspect files in workspace." },
          status: "in_progress",
          kind: "other",
          title: "Run swarm",
        };
        const addEvent = antigravitySwarmEvent(addUpdate, workspace)!;
        expect(tail.handleSessionUpdate(addUpdate, addEvent)).toBe(false);

        await tail.refreshNow();
        expect(JSON.stringify(emitted)).toContain("Read legit");
        const emittedBeforeReplace = emitted.length;

        if (mode === "cli-symlink") {
          await rm(cliRoot, { recursive: true, force: true });
          await symlink(otherCliRoot, cliRoot);
        } else if (mode === "parent-symlink") {
          await rm(stateDir, { recursive: true, force: true });
          await symlink(otherStateDir, stateDir);
        } else {
          await rename(cliRoot, join(root, "moved-cli"));
          await rename(otherCliRoot, cliRoot);
        }

        await tail.refreshNow();
        await tail.drain();

        expect(emitted.slice(emittedBeforeReplace)).toHaveLength(0);
        const serialized = JSON.stringify(emitted);
        expect(serialized).not.toContain("LEAKED_FROM_REPLACEMENT_TREE");
        expect(serialized).not.toContain("LEAKED_REPLACEMENT_SUMMARY");
        expect(serialized).not.toContain("call_leaked_secret");
        expect(serialized).not.toContain("Read leaked secret");
      } finally {
        await tail.stop();
      }
    }
  });
});
