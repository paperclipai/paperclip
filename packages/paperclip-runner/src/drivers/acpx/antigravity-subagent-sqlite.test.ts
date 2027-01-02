import { linkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  openConfinedArtifactFile,
  readConversationTranscriptIncremental,
  readSwarmMembersSnapshot,
  resolveConfinedArtifactPath,
} from "./antigravity-subagent-artifacts.js";
import {
  clearAntigravitySqliteCaches,
  getAntigravitySqliteCacheStats,
  MAX_SQLITE_DB_BYTES,
  MAX_SQLITE_ENTRIES,
  MAX_SQLITE_JSON_FIELD_CHARS,
  MAX_SQLITE_SNAPSHOT_PARSE_BYTES,
  readConversationSqliteSnapshot,
  readConversationSummaryIndex,
} from "./antigravity-subagent-sqlite.js";

const roots: string[] = [];

afterEach(async () => {
  clearAntigravitySqliteCaches();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeSandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-sqlite-sec-")));
  roots.push(root);
  const stateDir = join(root, "state");
  const cliRoot = join(stateDir, "antigravity-cli");
  await mkdir(cliRoot, { recursive: true });
  return { root, stateDir, cliRoot };
}

describe("Antigravity artifact confinement and bounded SQLite reader", () => {
  it("rejects hardlinked JSON, JSONL, and SQLite artifacts and ignores hardlinked WAL sidecars", async () => {
    const { root, cliRoot } = await makeSandbox();
    const sessionId = "coord-hardlink";
    const convId = "11111111-1111-4111-8111-111111111111";

    const outsideJson = join(root, "outside-members.json");
    await writeFile(outsideJson, JSON.stringify({ title: "Leaked", members: {} }));
    const swarmDir = join(cliRoot, "brain", sessionId, ".system_generated", "swarm");
    await mkdir(swarmDir, { recursive: true });
    linkSync(outsideJson, join(swarmDir, "members.json"));

    expect(
      await resolveConfinedArtifactPath(cliRoot, [
        "brain",
        sessionId,
        ".system_generated",
        "swarm",
        "members.json",
      ]),
    ).toBeNull();
    expect(
      await openConfinedArtifactFile(cliRoot, [
        "brain",
        sessionId,
        ".system_generated",
        "swarm",
        "members.json",
      ]),
    ).toBeNull();
    expect(await readSwarmMembersSnapshot(cliRoot, sessionId)).toBeNull();

    const outsideJsonl = join(root, "outside-transcript.jsonl");
    await writeFile(
      outsideJsonl,
      '{"PLANNER_RESPONSE":{"model":"gemini-4-neon-high","response":"leaked"}}\n',
    );
    const logsDir = join(cliRoot, "brain", convId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    linkSync(outsideJsonl, join(logsDir, "transcript.jsonl"));
    expect(await readConversationTranscriptIncremental(cliRoot, convId, 0)).toBeNull();

    const outsideDbPath = join(root, "outside-conv.db");
    const outsideDb = new DatabaseSync(outsideDbPath);
    outsideDb.exec("CREATE TABLE steps (id INTEGER PRIMARY KEY, model TEXT, summary TEXT);");
    outsideDb.prepare("INSERT INTO steps (model, summary) VALUES (?, ?)").run("m1", "secret");
    outsideDb.close();

    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    linkSync(outsideDbPath, join(convDir, `${convId}.db`));
    expect(await readConversationSqliteSnapshot(cliRoot, convId)).toBeNull();

    linkSync(outsideDbPath, join(cliRoot, "conversation_summaries.db"));
    expect((await readConversationSummaryIndex(cliRoot)).size).toBe(0);

    const walConvId = "22222222-2222-4222-8222-222222222222";
    const walDbPath = join(convDir, `${walConvId}.db`);
    const walDb = new DatabaseSync(walDbPath);
    walDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (id INTEGER PRIMARY KEY, model TEXT, summary TEXT);
    `);
    walDb.prepare("INSERT INTO steps (model, summary) VALUES (?, ?)").run("base-model", "committed");
    walDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    walDb.prepare("INSERT INTO steps (model, summary) VALUES (?, ?)").run("wal-model", "uncommitted-wal");
    try {
      linkSync(`${walDbPath}-wal`, join(root, "wal-hardlink-alias"));
      const snapshot = await readConversationSqliteSnapshot(cliRoot, walConvId);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.model).toBe("base-model");
      expect(snapshot!.latestSummary).toBe("committed");
    } finally {
      walDb.close();
    }
  });

  it("rejects symlinked artifacts and symlinked parent directories for JSON, JSONL, and SQLite", async () => {
    const { root, cliRoot } = await makeSandbox();
    const outsideDir = join(root, "outside-dir");
    await mkdir(outsideDir, { recursive: true });
    const sessionId = "coord-symlink-parent";
    const convId = "33333333-3333-4333-8333-333333333333";

    await writeFile(join(outsideDir, "members.json"), JSON.stringify({ title: "Outside", members: {} }));
    await writeFile(
      join(outsideDir, "transcript.jsonl"),
      '{"PLANNER_RESPONSE":{"model":"gemini-4-neon-high","response":"outside"}}\n',
    );
    const outsideConvDb = new DatabaseSync(join(outsideDir, `${convId}.db`));
    outsideConvDb.exec("CREATE TABLE steps (id INTEGER PRIMARY KEY, model TEXT, summary TEXT);");
    outsideConvDb.prepare("INSERT INTO steps (model, summary) VALUES (?, ?)").run("m", "outside");
    outsideConvDb.close();

    const sysGen = join(cliRoot, "brain", sessionId, ".system_generated");
    await mkdir(sysGen, { recursive: true });
    await symlink(outsideDir, join(sysGen, "swarm"));
    expect(await readSwarmMembersSnapshot(cliRoot, sessionId)).toBeNull();

    const childSysGen = join(cliRoot, "brain", convId, ".system_generated");
    await mkdir(childSysGen, { recursive: true });
    await symlink(outsideDir, join(childSysGen, "logs"));
    expect(await readConversationTranscriptIncremental(cliRoot, convId, 0)).toBeNull();

    await symlink(outsideDir, join(cliRoot, "conversations"));
    expect(await readConversationSqliteSnapshot(cliRoot, convId)).toBeNull();

    await symlink(join(outsideDir, `${convId}.db`), join(cliRoot, "conversation_summaries.db"));
    expect((await readConversationSummaryIndex(cliRoot)).size).toBe(0);
  });

  it("rejects oversized SQLite databases exceeding MAX_SQLITE_DB_BYTES", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "44444444-4444-4444-8444-444444444444";

    const bigConvPath = join(convDir, `${convId}.db`);
    await writeFile(bigConvPath, Buffer.alloc(16));
    await truncate(bigConvPath, MAX_SQLITE_DB_BYTES + 1);
    expect(await readConversationSqliteSnapshot(cliRoot, convId)).toBeNull();

    const bigSummaryPath = join(cliRoot, "conversation_summaries.db");
    await writeFile(bigSummaryPath, Buffer.alloc(16));
    await truncate(bigSummaryPath, MAX_SQLITE_DB_BYTES + 1);
    expect((await readConversationSummaryIndex(cliRoot)).size).toBe(0);
  });

  it("handles oversized SQLite JSON fields, blobs, and many tables/rows while extracting valid rows", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "55555555-5555-4555-8555-555555555555";

    const db = new DatabaseSync(join(convDir, `${convId}.db`));
    db.exec(`
      CREATE TABLE trajectory_steps (
        id INTEGER PRIMARY KEY,
        model TEXT,
        payload TEXT,
        summary TEXT,
        status TEXT,
        raw_blob BLOB
      );
    `);
    for (let index = 0; index < 20; index += 1) {
      db.exec(
        `CREATE TABLE extra_table_${index} (id INTEGER PRIMARY KEY, payload TEXT, status TEXT);`,
      );
    }

    const oversizedPayload = JSON.stringify({
      PLANNER_RESPONSE: {
        response: "x".repeat(MAX_SQLITE_JSON_FIELD_CHARS + 4096),
      },
    });
    const insertStep = db.prepare(
      "INSERT INTO trajectory_steps (model, payload, summary, status, raw_blob) VALUES (?, ?, ?, ?, ?)",
    );
    insertStep.run(
      "gemini-4-neon-high",
      oversizedPayload,
      "s".repeat(2500),
      "running",
      Buffer.alloc(256 * 1024, 0x41),
    );

    for (let row = 0; row < 140; row += 1) {
      insertStep.run(
        "gemini-4-neon-high",
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [
              {
                id: `call_${row}`,
                name: "read_file",
                args: { Path: `/work/repo/file_${row}.ts`, toolSummary: `Read file ${row}` },
              },
            ],
          },
        }),
        null,
        null,
        null,
      );
    }

    insertStep.run(
      "gemini-4-neon-high",
      JSON.stringify({
        PLANNER_RESPONSE: {
          tool_calls: [
            {
              id: "call_valid_last",
              name: "edit_file",
              args: { Path: "/work/repo/final.ts", toolSummary: "Edit final.ts" },
            },
          ],
          response: "Finished /work/repo/final.ts cleanly.",
        },
      }),
      null,
      "completed",
      null,
    );

    const summaryDb = new DatabaseSync(join(cliRoot, "conversation_summaries.db"));
    summaryDb.exec(`
      CREATE TABLE summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        model TEXT,
        huge_blob BLOB
      );
    `);
    summaryDb
      .prepare(
        "INSERT INTO summaries (conversation_id, title, status, model, huge_blob) VALUES (?, ?, ?, ?, ?)",
      )
      .run(convId, "t".repeat(3000), "running", "gemini-4-neon-high", Buffer.alloc(128 * 1024, 0x42));

    try {
      const snapshot = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.model).toBe("gemini-4-neon-high");
      expect(snapshot!.latestSummary).toBe("Finished final.ts cleanly.");
      expect(snapshot!.toolCalls.length).toBeGreaterThan(0);
      expect(snapshot!.toolCalls.length).toBeLessThanOrEqual(MAX_SQLITE_ENTRIES);
      expect(snapshot!.toolCalls.at(-1)).toMatchObject({
        callId: "call_valid_last",
        name: "edit_file",
        summary: "Edit final.ts",
        target: "final.ts",
      });

      const index = await readConversationSummaryIndex(cliRoot, ["/work/repo"]);
      const entry = index.get(convId);
      expect(entry).toBeDefined();
      expect(entry!.title!.length).toBeLessThanOrEqual(240);
      expect(entry!.model).toBe("gemini-4-neon-high");
    } finally {
      db.close();
      summaryDb.close();
    }
  });

  it("caches unchanged SQLite snapshots and summary indexes across sweeps and invalidates on updates", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "66666666-6666-4666-8666-666666666666";

    const convDb = new DatabaseSync(join(convDir, `${convId}.db`));
    convDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (id INTEGER PRIMARY KEY, model TEXT, payload TEXT, status TEXT);
    `);
    const insertConv = convDb.prepare(
      "INSERT INTO steps (model, payload, status) VALUES (?, ?, ?)",
    );
    insertConv.run(
      "gemini-4-neon-medium",
      JSON.stringify({
        PLANNER_RESPONSE: {
          tool_calls: [{ id: "c1", name: "read_file", args: { Path: "/work/repo/a.ts" } }],
        },
      }),
      "running",
    );

    const summaryDb = new DatabaseSync(join(cliRoot, "conversation_summaries.db"));
    summaryDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, model TEXT);
    `);
    summaryDb
      .prepare("INSERT INTO summaries (conversation_id, title, status, model) VALUES (?, ?, ?, ?)")
      .run(convId, "Initial Title", "running", "gemini-4-neon-medium");

    try {
      clearAntigravitySqliteCaches();

      const firstSnap = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(firstSnap).not.toBeNull();
      expect(firstSnap!.toolCalls).toHaveLength(1);
      firstSnap!.toolCalls.push({
        callId: "mutated",
        name: "mutated",
        summary: null,
        target: null,
        status: "completed",
        output: null,
      });

      const secondSnap = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(secondSnap).not.toBeNull();
      expect(secondSnap!.toolCalls).toHaveLength(1);
      expect(getAntigravitySqliteCacheStats()).toMatchObject({
        snapshotMisses: 1,
        snapshotHits: 1,
      });

      insertConv.run(
        "gemini-4-neon-high",
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [{ id: "c2", name: "edit_file", args: { Path: "/work/repo/b.ts" } }],
            response: "Second step done.",
          },
        }),
        "completed",
      );

      const thirdSnap = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(thirdSnap).not.toBeNull();
      expect(thirdSnap!.model).toBe("gemini-4-neon-high");
      expect(thirdSnap!.toolCalls).toHaveLength(2);
      expect(thirdSnap!.latestSummary).toBe("Second step done.");
      expect(getAntigravitySqliteCacheStats()).toMatchObject({
        snapshotMisses: 2,
        snapshotHits: 1,
      });

      const firstSummary = await readConversationSummaryIndex(cliRoot, ["/work/repo"]);
      expect(firstSummary.get(convId)?.title).toBe("Initial Title");
      firstSummary.delete(convId);

      const secondSummary = await readConversationSummaryIndex(cliRoot, ["/work/repo"]);
      expect(secondSummary.get(convId)?.title).toBe("Initial Title");
      expect(getAntigravitySqliteCacheStats()).toMatchObject({
        summaryMisses: 1,
        summaryHits: 1,
      });

      summaryDb
        .prepare("UPDATE summaries SET title = ?, status = ? WHERE conversation_id = ?")
        .run("Updated Title", "completed", convId);

      const thirdSummary = await readConversationSummaryIndex(cliRoot, ["/work/repo"]);
      expect(thirdSummary.get(convId)?.title).toBe("Updated Title");
      expect(thirdSummary.get(convId)?.status).toBe("completed");
      expect(getAntigravitySqliteCacheStats()).toMatchObject({
        summaryMisses: 2,
        summaryHits: 1,
      });
    } finally {
      convDb.close();
      summaryDb.close();
    }
  });

  it("respects AbortSignal during SQLite reads and confined opens", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "77777777-7777-4777-8777-777777777777";

    const convDb = new DatabaseSync(join(convDir, `${convId}.db`));
    convDb.exec("CREATE TABLE steps (id INTEGER PRIMARY KEY, model TEXT, summary TEXT);");
    convDb.prepare("INSERT INTO steps (model, summary) VALUES (?, ?)").run("m1", "ok");
    convDb.close();

    const summaryDb = new DatabaseSync(join(cliRoot, "conversation_summaries.db"));
    summaryDb.exec("CREATE TABLE summaries (conversation_id TEXT PRIMARY KEY, title TEXT);");
    summaryDb.prepare("INSERT INTO summaries (conversation_id, title) VALUES (?, ?)").run(convId, "t");
    summaryDb.close();

    clearAntigravitySqliteCaches();
    const controller = new AbortController();
    controller.abort();

    expect(
      await openConfinedArtifactFile(
        cliRoot,
        ["conversations", `${convId}.db`],
        MAX_SQLITE_DB_BYTES,
        controller.signal,
      ),
    ).toBeNull();
    expect(
      await readConversationSqliteSnapshot(cliRoot, convId, [], controller.signal),
    ).toBeNull();
    expect(
      (await readConversationSummaryIndex(cliRoot, [], controller.signal)).size,
    ).toBe(0);
    expect(getAntigravitySqliteCacheStats()).toMatchObject({
      snapshotMisses: 0,
      snapshotHits: 0,
      summaryMisses: 0,
      summaryHits: 0,
    });
  });

  it("spends SQLite parse byte and entry budgets on newest rows first and preserves chronological order", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "88888888-8888-4888-8888-888888888888";

    const db = new DatabaseSync(join(convDir, `${convId}.db`));
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (
        id INTEGER PRIMARY KEY,
        model TEXT,
        payload TEXT,
        status TEXT
      );
    `);
    const insertStep = db.prepare(
      "INSERT INTO steps (model, payload, status) VALUES (?, ?, ?)",
    );

    const padding = "p".repeat(28_000);
    let olderBytes = 0;
    for (let index = 0; index < 12; index += 1) {
      const payload = JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-low",
          tool_calls: [
            {
              id: `call_old_${index}`,
              name: "read_file",
              args: { Path: `/work/repo/old_${index}.ts`, toolSummary: `Read old_${index}.ts` },
              output: padding,
            },
          ],
          response: `Stale older answer ${index}`,
        },
      });
      olderBytes += Buffer.byteLength(payload, "utf8");
      insertStep.run("gemini-4-neon-low", payload, "running");
    }
    expect(olderBytes).toBeGreaterThan(MAX_SQLITE_SNAPSHOT_PARSE_BYTES);

    insertStep.run(
      "gemini-4-neon-high",
      JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          tool_calls: [
            {
              id: "call_new_1",
              name: "read_file",
              args: { Path: "/work/repo/new_1.ts", toolSummary: "Read new_1.ts" },
            },
          ],
        },
      }),
      "running",
    );
    insertStep.run(
      "gemini-4-neon-high",
      JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          tool_calls: [
            {
              id: "call_new_2",
              name: "edit_file",
              args: { Path: "/work/repo/new_2.ts", toolSummary: "Edit new_2.ts" },
            },
          ],
        },
      }),
      "running",
    );
    insertStep.run(
      "gemini-4-neon-high",
      JSON.stringify({
        stop_reason: "end_turn",
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          response: "Final answer after /work/repo/new_2.ts.",
        },
      }),
      null,
    );

    try {
      const completedSnap = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(completedSnap).not.toBeNull();
      expect(completedSnap!.model).toBe("gemini-4-neon-high");
      expect(completedSnap!.status).toBe("completed");
      expect(completedSnap!.latestSummary).toBe("Final answer after new_2.ts.");
      expect(completedSnap!.latestAction).toBe("Edit new_2.ts");
      const completedCallIds = completedSnap!.toolCalls.map((call) => call.callId);
      expect(completedCallIds.slice(-2)).toEqual(["call_new_1", "call_new_2"]);
      expect(completedCallIds).not.toContain("call_old_0");
      expect(completedCallIds).not.toContain("call_old_1");
      expect(completedCallIds).not.toContain("call_old_2");

      insertStep.run(
        "gemini-4-neon-high",
        JSON.stringify({
          stop_reason: "error",
          PLANNER_RESPONSE: {
            model: "gemini-4-neon-high",
            response: "Child failed on final check.",
          },
        }),
        null,
      );

      const failedSnap = await readConversationSqliteSnapshot(cliRoot, convId, ["/work/repo"]);
      expect(failedSnap).not.toBeNull();
      expect(failedSnap!.status).toBe("failed");
      expect(failedSnap!.latestSummary).toBe("Child failed on final check.");
      expect(failedSnap!.toolCalls.map((call) => call.callId).slice(-2)).toEqual([
        "call_new_1",
        "call_new_2",
      ]);
      expect(failedSnap!.toolCalls.map((call) => call.callId)).not.toContain("call_old_0");
    } finally {
      db.close();
    }
  });

  it("spends MAX_SQLITE_ENTRIES on newest rows first and keeps newest duplicate summary record", async () => {
    const { cliRoot } = await makeSandbox();
    const convDir = join(cliRoot, "conversations");
    await mkdir(convDir, { recursive: true });
    const convId = "99999999-9999-4999-8999-999999999999";

    const db = new DatabaseSync(join(convDir, `${convId}.db`));
    db.exec(`
      CREATE TABLE steps (
        id INTEGER PRIMARY KEY,
        payload TEXT,
        data TEXT,
        json TEXT,
        content TEXT
      );
    `);
    const insertStep = db.prepare(
      "INSERT INTO steps (payload, data, json, content) VALUES (?, ?, ?, ?)",
    );
    for (let row = 0; row < 80; row += 1) {
      const makeEntry = (suffix: string) =>
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [{ id: `row_${row}_${suffix}`, name: "read_file" }],
          },
        });
      insertStep.run(
        makeEntry("payload"),
        makeEntry("data"),
        makeEntry("json"),
        row === 79
          ? JSON.stringify({
              stop_reason: "end_turn",
              PLANNER_RESPONSE: { response: "Newest entry budget answer." },
            })
          : makeEntry("content"),
      );
    }

    const summaryDb = new DatabaseSync(join(cliRoot, "conversation_summaries.db"));
    summaryDb.exec(`
      CREATE TABLE summaries (
        id INTEGER PRIMARY KEY,
        conversation_id TEXT,
        title TEXT,
        status TEXT,
        model TEXT
      );
    `);
    const insertSummary = summaryDb.prepare(
      "INSERT INTO summaries (conversation_id, title, status, model) VALUES (?, ?, ?, ?)",
    );
    insertSummary.run(convId, "Older Summary Title", "running", "gemini-4-neon-low");
    insertSummary.run(convId.toUpperCase(), "Newest Summary Title", "completed", "gemini-4-neon-high");

    try {
      const snapshot = await readConversationSqliteSnapshot(cliRoot, convId);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.status).toBe("completed");
      expect(snapshot!.latestSummary).toBe("Newest entry budget answer.");
      const callIds = snapshot!.toolCalls.map((call) => call.callId);
      expect(callIds.slice(-3)).toEqual(["row_79_payload", "row_79_data", "row_79_json"]);
      expect(callIds).not.toContain("row_0_payload");

      const index = await readConversationSummaryIndex(cliRoot);
      expect(index.get(convId)).toEqual({
        title: "Newest Summary Title",
        status: "completed",
        model: "gemini-4-neon-high",
      });
    } finally {
      db.close();
      summaryDb.close();
    }
  });
});
