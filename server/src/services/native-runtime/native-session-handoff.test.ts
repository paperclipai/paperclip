import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MODEL_HIDDEN_RUN_ID_KEYS, withoutModelHiddenRunIds } from "@paperclipai/adapter-utils/model-facing-history";
import { createNativeSessionHandoffLoader, renderNativeSessionHandoff, type HandoffEntry } from "./native-session-handoff.js";

const settings = vi.hoisted(() => ({ enableFreshSessionHandoff: false }));
vi.mock("../instance-settings.js", () => ({ instanceSettingsService: () => ({ getExperimental: async () => settings }) }));

const modelFacingHistorySources = [
  "../../../../packages/shared/src/types/execution-continuation.ts",
  "../execution-continuation.ts",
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

  it("carries an exact saved reply once with its summary status and final reply source", () => {
    const message = { kind: "message", id: "message-id", origin: "comment", author: "agent", createdByRunId: swarmRunId, body: reply };
    const summary = { kind: "run_summary", id: swarmRunId, status: "succeeded", body: reply };
    const final = { kind: "agent_reply", id: "11171", runId: swarmRunId, body: reply };
    const render = (entries: HandoffEntry[], compactReplies = true) => {
      const packet = renderNativeSessionHandoff({ issueId: "chat", generation: 1, omittedEntriesAtLeast: 0, entries, compactReplies });
      expect(packet).not.toContain(swarmRunId);
      return JSON.parse(packet.split("\n").at(-1)!);
    };
    const entries = [message, summary, final];
    expect(render(entries)).toMatchObject({ truncated: false, omittedEntriesAtLeast: 0, entries: [
      { kind: "message", id: message.id, body: reply, also: [{ kind: "run_summary", status: "succeeded" }, { kind: "agent_reply" }] },
    ] });
    expect(render(entries, false).entries).toHaveLength(3);
    for (const other of [
      { ...message, createdByRunId: "another-run" }, { ...message, author: "user" },
      { ...message, author: "other_agent" }, { ...message, origin: "fast_response" },
      { ...message, truncated: true }, { ...message, body: reply + " edited" },
    ]) expect(render([other, summary, final]).entries).toHaveLength(3);
    expect(render([message, { ...summary, truncated: true }, { ...final, body: reply + " changed" }]).entries).toHaveLength(3);
    expect(render([message, summary, final, { ...message, id: "second-message" }]).entries).toHaveLength(2);
    expect(render([message, { ...final, sourceTrust: { disposition: "quarantined" } }]).entries).toHaveLength(2);
    const filler = Array.from({ length: 6 }, (_, i) => ({ kind: "document", id: String(i), body: "x".repeat(3_700) }));
    const omitted = render([...filler, { ...message, title: "x".repeat(1_000) }, summary, final]);
    expect(omitted).toMatchObject({ truncated: true, omittedEntriesAtLeast: 1 });
    expect(omitted.entries.slice(-2)).toMatchObject([{ kind: "run_summary", body: reply }, { kind: "agent_reply", body: reply }]);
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

describe("createNativeSessionHandoffLoader", () => {
  function load() {
    const query = { from: () => query, leftJoin: () => query, where: () => query, limit: async () => [] };
    const db = { select: vi.fn(() => query) };
    const loader = createNativeSessionHandoffLoader({
      db: db as never, companyId: "company-1", issueId: "issue-1", agentId: "agent-1", before: new Date(),
    });
    return { db, packet: loader() };
  }

  it("leaves the handoff out without reading task history by default", async () => {
    settings.enableFreshSessionHandoff = false;
    const { db, packet } = load();
    expect(await packet).toBeNull();
    expect(db.select).not.toHaveBeenCalled();
  });

  it("builds the handoff from task history when the instance setting is on", async () => {
    settings.enableFreshSessionHandoff = true;
    const { db, packet } = load();
    await packet;
    expect(db.select).toHaveBeenCalled();
  });
});
