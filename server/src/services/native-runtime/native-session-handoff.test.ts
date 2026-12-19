import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { agents, applyPendingMigrations, companies, createDb, issueComments, issues } from "@paperclipai/db";
import { MODEL_HIDDEN_RUN_ID_KEYS, withoutModelHiddenRunIds } from "@paperclipai/adapter-utils/model-facing-history";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeSessionHandoff, renderNativeSessionHandoff, SQL_ASCII_BODY_MAX_BYTES, SQL_ASCII_BODY_OMITTED } from "./native-session-handoff.js";

const modelFacingHistorySources = [
  "../../../../packages/shared/src/types/execution-continuation.ts",
  "../execution-continuation.ts",
  "../source-trust.ts",
  "./child-review-outcomes.ts",
  "./native-session-handoff.ts",
];

describe("model-facing history run ids", () => {
  it("decides every run-id field in the sources that feed the continuation and fresh-session history", () => {
    const names = new Set(modelFacingHistorySources.flatMap((source) =>
      readFileSync(new URL(source, import.meta.url), "utf8").match(/\b(?:runId|[a-z][A-Za-z]*RunId)\b/g) ?? []));
    expect([...names].filter((name) => !MODEL_HIDDEN_RUN_ID_KEYS.has(name)).sort()).toEqual([]);
  });

  it("hides the reviewer run of a child review outcome", () => {
    const outcome = { id: "interaction-1", kind: "request_confirmation", status: "accepted",
      result: { sourceRunId: "run-a", reviewerRunId: "run-b", decision: "approved", resolvedAt: null } };
    expect(withoutModelHiddenRunIds(outcome)).toEqual({ id: "interaction-1", kind: "request_confirmation", status: "accepted",
      result: { decision: "approved", resolvedAt: null } });
  });
});

const swarmRunId = "5a1d0c2e-7f3b-4c41-9b0a-0d3c8e9f1a21";
const reply = "Both requested files have been created in the task folder and verified.";

describe("renderNativeSessionHandoff", () => {
  it("keeps retrievable source ids and names no run ids", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "issue-48",
      generation: null,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "comment-request", body: "Create w1.txt and w2.txt.", author: "user" },
        { kind: "document", id: "document-summary", key: "continuation-summary", body: "# Continuation Summary" },
        { kind: "run_summary", id: swarmRunId, status: "succeeded", body: reply, sourceTrust: null },
        { kind: "agent_reply", id: "11171", runId: swarmRunId, body: reply, sourceTrust: {
          preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceRunId: swarmRunId, sourceAgentId: "agent-1",
        } },
      ],
    });
    expect(packet).not.toContain(swarmRunId);
    expect(packet).not.toContain("11171");
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries.map(({ kind, id }) => [kind, id])).toEqual([
      ["original_request", "comment-request"],
      ["document", "document-summary"],
      ["run_summary", undefined],
      ["agent_reply", undefined],
    ]);
    expect(entries[2]).toMatchObject({ status: "succeeded", body: reply, truncated: false });
    expect(entries[3]!.sourceTrust).toEqual({
      preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceAgentId: "agent-1",
    });
  });

  it("preserves other_agent author labels alongside agent and user entries", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "chat-1",
      generation: 0,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "c-user", body: "Plan the launch", author: "user" },
        { kind: "message", id: "c-peer", body: "PEER NOTE", author: "other_agent", authorAgentId: "agent-peer" },
        { kind: "message", id: "c-own", body: "OWN REPLY", author: "agent", authorAgentId: "agent-self" },
      ],
    });
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "c-user", author: "user", body: "Plan the launch" }),
      expect.objectContaining({ id: "c-peer", author: "other_agent", authorAgentId: "agent-peer", body: "PEER NOTE" }),
      expect.objectContaining({ id: "c-own", author: "agent", authorAgentId: "agent-self", body: "OWN REPLY" }),
    ]));
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("handoff history encoding", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let asciiDb: ReturnType<typeof createDb> | undefined;
  let asciiDatabaseName: string | undefined;
  const companyId = randomUUID(), agentId = randomUUID();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-native-handoff-");
    db = createDb(database.connectionString);
    asciiDatabaseName = `legacy_ascii_${randomUUID().replaceAll("-", "")}`;
    await db.execute(sql.raw(`CREATE DATABASE "${asciiDatabaseName}" TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C'`));
    const url = new URL(database.connectionString);
    url.pathname = `/${asciiDatabaseName}`;
    await applyPendingMigrations(url.toString());
    asciiDb = createDb(url.toString());
    await asciiDb.insert(companies).values({ id: companyId, name: "Handoff", issuePrefix: "HAND" });
    await asciiDb.insert(agents).values({ id: agentId, companyId, name: "Dickens", role: "general", adapterType: "paperclip_runner" });
  }, 120_000);
  afterAll(async () => {
    await asciiDb?.$client.end();
    if (db && asciiDatabaseName) await db.execute(sql.raw(`DROP DATABASE IF EXISTS "${asciiDatabaseName}" WITH (FORCE)`));
    await db?.$client.end();
    await database?.cleanup();
  });

  it("excerpts long multibyte history by character on a SQL_ASCII database", async () => {
    const textIssueId = randomUUID();
    await asciiDb!.insert(issues).values({ id: textIssueId, companyId, title: "Encoding", status: "in_progress", assigneeAgentId: agentId });
    const body = "a".repeat(2_899) + "\u2014".repeat(1_200) + "z".repeat(899);
    await asciiDb!.insert(issueComments).values({ companyId, issueId: textIssueId, body, authorUserId: "user", createdAt: new Date(1_000) });
    const result = await buildNativeSessionHandoff({ db: asciiDb!, companyId, issueId: textIssueId, agentId, before: new Date(20_000) });
    const packet = JSON.parse(result!.split("\n").at(-1)!);
    const entry = packet.entries.find((item: { kind: string }) => item.kind === "original_request");
    expect(entry.body).toBe(`${body.slice(0, 2_900)}\n[content omitted]\n${body.slice(-900)}`);
    expect(entry.truncated).toBe(true);
  }, 120_000);

  it("does not transfer a history row above the SQL_ASCII byte cap", async () => {
    const textIssueId = randomUUID();
    await asciiDb!.insert(issues).values({ id: textIssueId, companyId, title: "Oversized", status: "in_progress", assigneeAgentId: agentId });
    const body = "x".repeat(SQL_ASCII_BODY_MAX_BYTES + 1);
    await asciiDb!.insert(issueComments).values({ companyId, issueId: textIssueId, body, authorUserId: "user", createdAt: new Date(1_000) });
    const result = await buildNativeSessionHandoff({ db: asciiDb!, companyId, issueId: textIssueId, agentId, before: new Date(20_000) });
    const packet = JSON.parse(result!.split("\n").at(-1)!);
    const entry = packet.entries.find((item: { kind: string }) => item.kind === "original_request");
    expect(entry.body).toBe(SQL_ASCII_BODY_OMITTED);
    expect(entry.truncated).toBe(true);
  }, 120_000);

  it("skips the handoff instead of failing run setup on an invalid UTF-8 history row", async () => {
    const encodingError = Object.assign(new Error("Failed query"), {
      cause: Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0xe2 0x0a 0x5b'), { code: "22021" }),
    });
    const select = vi.spyOn(db, "select").mockImplementation(() => { throw encodingError; });
    try {
      await expect(buildNativeSessionHandoff({ db, companyId, issueId: randomUUID(), agentId, before: new Date(20_000) })).resolves.toBeNull();
      select.mockImplementation(() => { throw new Error("connection reset"); });
      await expect(buildNativeSessionHandoff({ db, companyId, issueId: randomUUID(), agentId, before: new Date(20_000) })).rejects.toThrow("connection reset");
    } finally { select.mockRestore(); }
  });
});
