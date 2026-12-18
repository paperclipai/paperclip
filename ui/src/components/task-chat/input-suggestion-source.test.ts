import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryKeys";
import type { IssueComment } from "@paperclipai/shared";
import { activityApi, type RunForIssue } from "@/api/activity";
import { buildRecentIssueRunWindow, fetchRecentIssueRunWindow, recentIssueRunWindowQueryKey } from "@/lib/issue-chat-history-queries";
import { explicitInputSuggestion, findInputSuggestion, hasConfirmedClearInputSuggestionInteractions, inputSuggestionGeneration } from "./input-suggestion-source";

const scope = { companyId: "company", issueId: "task", viewerId: "viewer", generation: null };
const suggestion = "Confirm the export.";
const marker = "paperclip-reply-v1: ";
const hiddenMarker = "<!-- paperclip-reply-v1 -->";
const body = `Done.\n\n${marker}${suggestion}`;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 0, minute));
const reply: IssueComment = {
  companyId: scope.companyId, issueId: scope.issueId, id: "reply", authorType: "agent",
  authorAgentId: "agent", authorUserId: null, createdByRunId: "run", body,
  createdAt: at(3), updatedAt: at(3), metadata: null, presentation: null,
};
const run: RunForIssue = {
  runId: "run", agentId: "agent", contextIssueId: scope.issueId, status: "succeeded", runtimeMode: "native",
  adapterType: "process", invocationSource: "assignment", startedAt: at(2).toISOString(), finishedAt: at(4).toISOString(),
  createdAt: at(1).toISOString(), usageJson: null, resultJson: null,
};
const older: IssueComment = {
  ...reply, id: "older", authorType: "user", authorAgentId: null, authorUserId: "other-person",
  createdByRunId: null, body: "Earlier request.", createdAt: at(0), updatedAt: at(0),
};
const covered = (...comments: IssueComment[]) => [...comments, older];

describe("explicit input suggestions", () => {
  it("extracts a single top-level plain paragraph", () => {
    expect(explicitInputSuggestion(body)).toBe(suggestion);
    expect(explicitInputSuggestion(marker + "x".repeat(300))).toHaveLength(300);
    expect(explicitInputSuggestion("Next reply: " + suggestion)).toBeNull();
  });

  it("accepts a hidden marker directly before a localized plain label", () => {
    expect(explicitInputSuggestion(`Listo.\n\n${hiddenMarker}\n\nNext reply: ${suggestion}`)).toBe(suggestion);
    expect(explicitInputSuggestion(`${hiddenMarker}\r\n\r\nNext reply: Confirm the result.`)).toBe("Confirm the result.");
    expect(explicitInputSuggestion(`${hiddenMarker}\n\nSiguiente respuesta: Confirmar el resultado.`)).toBe("Confirmar el resultado.");
  });

  it.each([
    `${hiddenMarker}\nNext reply: ${suggestion}`,
    `${hiddenMarker}\n\n\nNext reply: ${suggestion}`,
    `${hiddenMarker}\n\n> Next reply: Confirm the result.`,
    `> ${hiddenMarker}\n\nNext reply: Confirm the result.`,
    `    ${hiddenMarker}\n\nNext reply: Confirm the result.`,
    `${hiddenMarker}\n\nNext reply: **Confirm the result.**`,
    `${hiddenMarker}\n\nNext reply: /cancel`,
    `${hiddenMarker}\n\nNext reply: @viewer`,
    `${hiddenMarker}\n\nNext reply: https://example.test`,
    `${hiddenMarker}\n\nNext reply: Confirm the result.\n\n${marker}Another result.`,
    `${hiddenMarker}\n\nNext reply: Confirm the result.\n\n${hiddenMarker}\n\nNext reply: Another result.`,
    `${hiddenMarker}\n\nAnother paragraph.\n\nNext reply: Confirm the result.`,
  ])("rejects a non-adjacent, unsafe or ambiguous hidden-marker body %#", body => {
    expect(explicitInputSuggestion(body)).toBeNull();
  });

  it.each([
    `\`\`\`\n${marker}${suggestion}\n\`\`\``, `> ${marker}${suggestion}`,
    `- ${marker}${suggestion}`, `    ${marker}${suggestion}`, `\`${marker}${suggestion}\``,
    `# ${marker}${suggestion}`, `${body}\n\n${marker}Another reply.`, `${body}\n\n${marker}**Review**`,
    `${marker}${suggestion}\nThen verify.`, `Another label: ${suggestion}`, `${marker}/stop`, `${marker}@someone`, `${marker}https://example.test`,
  ])("rejects non-plain, ambiguous or out-of-format text %#", value => {
    expect(explicitInputSuggestion(value)).toBeNull();
  });
});

describe("input suggestion source", () => {
  it("matches persisted task, company, member and run identity", () => {
    expect(findInputSuggestion(scope, [reply], [run], false)).toEqual({
      sourceId: JSON.stringify(["run", "reply"]), text: suggestion,
    });
    expect(findInputSuggestion(scope, covered(reply), [run], true)).toEqual({
      sourceId: JSON.stringify(["run", "reply"]), text: suggestion,
    });
  });

  it("accepts a persisted agent reply attributed to the run's responsible person", () => {
    const attributedReply: IssueComment = {
      ...reply,
      onBehalfOfUserId: scope.viewerId,
      metadata: { version: 1, authorizationReason: "allow_scoped_agent_write", sections: [] },
    };
    expect(findInputSuggestion(scope, covered(attributedReply), [run], true)).toEqual({
      sourceId: JSON.stringify(["run", "reply"]), text: suggestion,
    });
    expect(findInputSuggestion(scope, covered({ ...attributedReply, createdByRunId: "another-run" }), [run], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(attributedReply, {
      ...older, id: "new-request", authorUserId: scope.viewerId, createdAt: at(4),
    }), [run], true)).toBeNull();
  });

  it.each([
    { authorUserId: "viewer" }, { authorAgentId: "other" }, { issueId: "other" },
    { companyId: "other" }, { createdByRunId: null, derivedCreatedByRunId: "run" },
    { authorType: "system" }, { origin: "fast_response" },
    { metadata: { version: 1, sourceChannel: "slack", sections: [] } },
    { metadata: { version: 1, authorizationReason: "allow_chat_run_presentation", sections: [] } },
    { sourceTrust: { preset: "low_trust_review", disposition: "promoted" } },
    { metadata: { version: 1, recoveryResponsibility: "system", sections: [] } },
    { fastResponseRequestId: "receipt" }, { deletedAt: at(3) },
  ] satisfies Partial<IssueComment>[])("rejects non-ordinary or unbound attribution %#", fields => {
    expect(findInputSuggestion(scope, covered({ ...reply, ...fields }), [run], true)).toBeNull();
  });

  it("never falls back to an old comment or a run with ambiguous order", () => {
    const later = { ...run, runId: "later", createdAt: at(5).toISOString(), startedAt: at(6).toISOString(), finishedAt: at(8).toISOString() };
    const laterReply = { ...reply, id: "later-reply", createdByRunId: later.runId, createdAt: at(7) };
    expect(findInputSuggestion(scope, covered(laterReply), [run, later], true)?.text).toBe(suggestion);
    expect(findInputSuggestion(scope, covered(reply), [{ ...run, status: "failed" }], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(reply), [{ ...run, contextIssueId: "other" }], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(reply), [run, later], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(reply), [run, { ...run, runId: "tie" }], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(reply, { ...reply, id: "tie" }), [run], true)).toBeNull();
    const newerReply = { ...reply, id: "newer", body: "No follow-up.", createdAt: new Date(at(3).getTime() + 30_000) };
    expect(findInputSuggestion(scope, covered(reply, newerReply), [run], true)).toBeNull();
  });

  it("uses the bound final reply saved after the run finishes", () => {
    const finalReply = { ...reply, createdAt: at(5) };
    const viewerReply = { ...older, id: "new-input", authorUserId: scope.viewerId, createdAt: at(4) };
    expect(findInputSuggestion(scope, covered(finalReply), [run], true)?.text).toBe(suggestion);
    expect(findInputSuggestion(scope, covered({ ...finalReply, createdByRunId: "another-run" }), [run], true)).toBeNull();
    expect(findInputSuggestion(scope, covered(finalReply, viewerReply), [run], true)).toBeNull();
  });

  it("rejects incomplete input coverage, replies before the run, and a reply outside the two-run window", () => {
    expect(findInputSuggestion(scope, [reply], [run], true)).toBeNull();
    expect(findInputSuggestion(scope, [{ ...reply, createdAt: at(1) }], [run], false)).toBeNull();
    expect(findInputSuggestion(scope, [reply], [run, run, run], false)).toBeNull();
  });

  it("rejects newer viewer input and replies that arrive after a new input during the run", () => {
    const own = { ...reply, id: "human", authorType: "user" as const, authorAgentId: null, authorUserId: scope.viewerId };
    const longRun = { ...run, finishedAt: at(7).toISOString() };
    expect(findInputSuggestion(scope, covered({ ...reply, createdAt: at(6) }), [longRun], true)?.text).toBe(suggestion);
    expect(findInputSuggestion(scope, covered(reply, { ...own, createdAt: at(5) }), [run], true)).toBeNull();
    expect(findInputSuggestion(scope, covered({ ...reply, createdAt: at(6) }, { ...own, createdAt: at(4) }), [longRun], true)).toBeNull();
    expect(findInputSuggestion(scope, [reply, { ...own, createdAt: at(0) }], [run])?.text).toBe(suggestion);
  });

  it("gates channel and app-origin issues without inspecting provider names", () => {
    for (const originKind of ["chat_channel", "plugin:fixture"] as const) {
      expect(inputSuggestionGeneration({ originKind, conversationAgentId: null })).toBeUndefined();
    }
    expect(inputSuggestionGeneration({ originKind: "manual", conversationAgentId: null })).toBeNull();
  });

  it("requires the current conversation generation when one exists", () => {
    expect(findInputSuggestion({ ...scope, generation: 2 }, covered(reply), [run], true)).toBeNull();
    expect(findInputSuggestion({ ...scope, generation: 2 }, covered({ ...reply, conversationSessionGeneration: 2 }), [run], true)?.text).toBe(suggestion);
    expect(findInputSuggestion({ ...scope, generation: 2 }, [{ ...reply, conversationSessionGeneration: 2 }], [run])?.text).toBe(suggestion);
  });
});

it("requires a confirmed current interaction read, including after a cached empty read fails", () => {
  const client = new QueryClient();
  const key = queryKeys.issues.interactions("task");
  const clear = () => hasConfirmedClearInputSuggestionInteractions(client, "task");
  try {
    expect(clear()).toBe(false);
    client.setQueryData(key, []);
    expect(clear()).toBe(true);
    const read = client.getQueryCache().find({ queryKey: key })!;
    read.setState({ fetchStatus: "fetching" });
    expect(clear()).toBe(false);
    read.setState({ fetchStatus: "paused" });
    expect(clear()).toBe(false);
    read.setState({ status: "error", fetchStatus: "idle" });
    expect(clear()).toBe(false);
    expect(client.getQueryData(key)).toEqual([]);
    client.setQueryData(key, [{ status: "pending" }]);
    expect(clear()).toBe(false);
    client.setQueryData(key, [{ status: "unknown" }]);
    expect(clear()).toBe(false);
    client.setQueryData(key, [{ status: "answered" }]);
    expect(clear()).toBe(true);
    read.invalidate();
    expect(clear()).toBe(false);
  } finally {
    client.clear();
  }
});

it.each(["cancelled", "failed", "running"] as const)("an intervening %s turn blocks a previous reply", status => {
  const newer = { ...run, runId: "intervening", createdAt: at(6).toISOString(), status };
  expect(findInputSuggestion(scope, [reply], [newer, run])).toBeNull();
});

it("uses the most recent raw window rather than accumulated activity", async () => {
  const client = new QueryClient();
  const next = { ...run, runId: "next", createdAt: at(6).toISOString() };
  const preceding = { ...run, runId: "preceding", status: "running" as const };
  expect(buildRecentIssueRunWindow([next], [run, preceding]).recentRuns).toEqual([next]);
  expect(buildRecentIssueRunWindow([next, run, preceding]).recentRuns).toBeUndefined();
  client.setQueryData(recentIssueRunWindowQueryKey(scope.issueId), buildRecentIssueRunWindow([preceding]));
  const recent = vi.spyOn(activityApi, "recentRunsForIssue").mockResolvedValue([next]);
  const full = vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([next, preceding]);
  try {
    const reconciled = await fetchRecentIssueRunWindow(client, scope.issueId);
    expect(reconciled.recentRuns).toEqual([next]);
    expect(reconciled.runs).toContainEqual(preceding);
    expect(recent).toHaveBeenCalledOnce();
    expect(full).toHaveBeenCalledOnce();
  } finally {
    recent.mockRestore();
    full.mockRestore();
    client.clear();
  }
});
