import { describe, expect, it } from "vitest";
import {
  CONTINUATION_HANDOFF_NOTE,
  CONTINUATION_RESULT_NOTE,
  compactPromptData,
  freshSessionHandoffBodies,
  referToShownBodies,
  renderFreshSessionHandoffOnce,
} from "./prompt-once.js";
import {
  joinPromptSections,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "./server-utils.js";

const ISSUE_ID = "issue-854";
const USER_REQUEST = "Please also cover the rollback path in the plan, and keep the owner's sign-off step.";
const AGENT_PLAN = "I drafted the rollout plan with three stages: canary on one host, then half, then all hosts.";
const AGENT_NOTE = "CI is green on the branch. The canary host is ready; the deploy itself still needs the sign-off.";
const SUMMARY = "# Continuation Summary\n\n- Issue: PAP-854 — Plan the rollout\n- Next: add the rollback path that the user asked for.";
const RUN_SUMMARY = "Drafted the plan and checked CI; waiting for the user's next comment before the deploy step.";

function handoffMarkdown() {
  const entry = (id: string, body: string, createdAt: string, author: "user" | "agent") => ({
    id, body, truncated: false, sourceTrust: null, createdAt, origin: "comment", kind: "message", author,
  });
  return [
    "## Fresh session handoff",
    "This is the available task history for a fresh provider conversation.",
    JSON.stringify({
      schema: "paperclip.native-session-handoff.v1", issueId: ISSUE_ID, generation: null, truncated: false, omittedEntriesAtLeast: 0,
      entries: [
        entry("comment-3", USER_REQUEST, "2026-12-11T10:30:00.000Z", "user"),
        { id: "doc-1", key: "continuation-summary", revisionId: "rev-1", body: SUMMARY, truncated: false, sourceTrust: null, kind: "document" },
        { status: "succeeded", body: RUN_SUMMARY, truncated: false, sourceTrust: null, kind: "run_summary" },
        entry("comment-2", AGENT_NOTE, "2026-12-11T10:20:00.000Z", "agent"),
        entry("comment-1", AGENT_PLAN, "2026-12-11T10:10:00.000Z", "agent"),
      ],
    }),
  ].join("\n");
}

function context() {
  const message = (id: string, body: string, createdAt: string, authorType: "user" | "agent") => ({
    id, authorType, authorId: authorType === "user" ? "user-1" : "agent-1", body,
    createdAt, updatedAt: createdAt, deleted: false, sourceTrust: null,
  });
  const answer = { answers: [{ questionId: "stages", optionIds: ["three-stages"] }] };
  return {
    paperclipFreshSessionHandoffMarkdown: handoffMarkdown(),
    paperclipWake: {
      reason: "issue_commented",
      issue: { id: ISSUE_ID, identifier: "PAP-854", title: "Plan the rollout", status: "in_progress" },
      commentIds: ["comment-3"],
      latestCommentId: "comment-3",
      commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
      comments: [{ id: "comment-3", body: USER_REQUEST, author: { type: "user", id: "user-1" }, createdAt: "2026-12-11T10:30:00.000Z" }],
      fallbackFetchNeeded: false,
      executionContinuation: {
        version: 1,
        issueId: ISSUE_ID,
        trigger: { reason: "issue_commented", interactionId: null },
        originCommentIds: ["comment-3"],
        objective: "Plan the rollout.",
        messages: [
          message("comment-1", AGENT_PLAN, "2026-12-11T10:10:00.000Z", "agent"),
          message("comment-2", AGENT_NOTE, "2026-12-11T10:20:00.000Z", "agent"),
          message("comment-3", USER_REQUEST, "2026-12-11T10:30:00.000Z", "user"),
        ],
        humanResponses: [{ id: "interaction-1", kind: "ask_user_questions", status: "answered", resolvedByUserId: "user-1", result: answer }],
        unresolvedInteractionIds: [],
        interactionOutcomes: [{ id: "interaction-1", kind: "ask_user_questions", status: "answered", result: { ...answer, version: 1, summaryMarkdown: null } }],
        completedActions: [],
        completedWork: SUMMARY,
        recoveryOutcomes: [],
      },
    },
  };
}

function freshPrompt(ctx: Record<string, unknown>) {
  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(ctx, { includeCommunicationGuidance: false });
  return joinPromptSections([selectInitialCommunicationGuidance(ctx), wakePrompt, taskContextNote]);
}

const count = (text: string, part: string) => text.split(part).length - 1;
const jsonEscaped = (text: string) => JSON.stringify(text).slice(1, -1);
const shown = (text: string, body: string) =>
  count(text, body) + (jsonEscaped(body) === body ? 0 : count(text, jsonEscaped(body)));

describe("wake prompt shows each body once", () => {
  it("shows each comment, summary and answer once and keeps every ID", () => {
    const prompt = freshPrompt(context());

    for (const body of [USER_REQUEST, AGENT_PLAN, AGENT_NOTE, RUN_SUMMARY]) {
      expect(shown(prompt, body), body).toBe(1);
    }
    expect(count(prompt, jsonEscaped(SUMMARY))).toBe(1);
    expect(count(prompt, '"three-stages"')).toBe(1);

    for (const id of ["comment-1", "comment-2", "comment-3", "doc-1", "interaction-1"]) {
      expect(prompt, id).toContain(`"${id}"`);
    }
    expect(prompt).toContain(`Latest request from the user, message comment-3:\n\`\`\`text\n${USER_REQUEST}\n\`\`\``);
    expect(prompt).toContain('{"id":"comment-3","createdAt":"2026-12-11T10:30:00.000Z","origin":"comment","kind":"message","author":"user","bodyInWakeRequest":true}');
    expect(prompt).toContain('"bodyInWakeRequest":true');
    expect(prompt).toContain('{"id":"comment-1","authorType":"agent","authorId":"agent-1","createdAt":"2026-12-11T10:10:00.000Z","bodyInHandoff":true}');
    expect(prompt).toContain('"bodyShownAbove":true');
    expect(prompt).toContain('"completedWorkInHandoff":"doc-1"');
    expect(prompt).toContain('"resultInHumanResponses":true');

    for (const empty of [":null", ":false", ":[]", ":{}", '"updatedAt"']) {
      expect(prompt, empty).not.toContain(empty);
    }
  });

  it("keeps false, null and empty values in a saved action result", () => {
    const ctx = context();
    const wake = ctx.paperclipWake as { executionContinuation: Record<string, unknown> };
    wake.executionContinuation.completedActions = [{ runId: "run-0", receiptId: "receipt-1", operationId: "op-1",
      result: { triggerId: "trigger-1", enabled: false, cron: null, labels: [] } }];
    expect(freshPrompt(ctx)).toContain('"result":{"triggerId":"trigger-1","enabled":false,"cron":null,"labels":[]}');
  });

  it("keeps every body in the wake JSON when the handoff is not in the prompt", () => {
    const ctx = context();
    const { wakePrompt } = selectPaperclipPromptSections(ctx, { resumedSession: true, includeCommunicationGuidance: false });
    expect(selectInitialCommunicationGuidance(ctx, { resumedSession: true })).toBe("");
    for (const body of [AGENT_PLAN, AGENT_NOTE, SUMMARY]) {
      expect(wakePrompt, body).toContain(jsonEscaped(body));
    }
    expect(wakePrompt).not.toContain("bodyInHandoff");
    expect(wakePrompt).not.toContain("completedWorkInHandoff");
  });

  it("explains a result reference whenever it uses one, with or without a handoff", () => {
    const ctx = context();
    const resumed = selectPaperclipPromptSections(ctx, { resumedSession: true, includeCommunicationGuidance: false }).wakePrompt;
    for (const prompt of [freshPrompt(ctx), resumed]) {
      expect(prompt).toContain('"resultInHumanResponses":true');
      expect(count(prompt, CONTINUATION_RESULT_NOTE)).toBe(1);
    }
    const continuation = { ...ctx.paperclipWake.executionContinuation, interactionOutcomes: [] };
    expect(freshPrompt({ ...ctx, paperclipWake: { ...ctx.paperclipWake, executionContinuation: continuation } }))
      .not.toContain(CONTINUATION_RESULT_NOTE);
  });

  it("refers to a run summary that the handoff shows without an ID", () => {
    const ctx = context();
    const continuation = { ...ctx.paperclipWake.executionContinuation, completedWork: RUN_SUMMARY };
    const prompt = freshPrompt({ ...ctx, paperclipWake: { ...ctx.paperclipWake, executionContinuation: continuation } });
    expect(shown(prompt, RUN_SUMMARY)).toBe(1);
    expect(prompt).toContain('"completedWorkInHandoff":"entries[2]"');
    expect(prompt).toContain(CONTINUATION_HANDOFF_NOTE);
  });

  it("renders a continuation that has no messages array", () => {
    const ctx = context();
    const { messages: _messages, ...continuation } = ctx.paperclipWake.executionContinuation;
    const wake = { ...ctx.paperclipWake, comments: [], commentIds: [], latestCommentId: null,
      executionContinuation: { ...continuation, resumeDelta: { baseRunId: "run-1", messages: [] } } };
    const prompt = freshPrompt({ ...ctx, paperclipWake: wake });
    expect(prompt).toContain('"completedWorkInHandoff":"doc-1"');
    expect(prompt).not.toContain('"messages"');
  });

  it("keeps a body in the wake JSON when the handoff shows it truncated", () => {
    const ctx = context();
    ctx.paperclipFreshSessionHandoffMarkdown = ctx.paperclipFreshSessionHandoffMarkdown
      .replace(jsonEscaped(AGENT_PLAN), "I drafted the rollout plan\\n[content omitted]")
      .replace('"id":"comment-1","body":"I drafted the rollout plan\\n[content omitted]","truncated":false',
        '"id":"comment-1","body":"I drafted the rollout plan\\n[content omitted]","truncated":true');
    const prompt = freshPrompt(ctx);
    expect(count(prompt, jsonEscaped(AGENT_PLAN))).toBe(1);
    expect(prompt).toContain('"truncated":true');
  });

  it("refers to handoff bodies only when the handoff is in the prompt", () => {
    const ctx = context();
    const guided = selectPaperclipPromptSections(ctx).wakePrompt;
    expect(guided).not.toContain("bodyInHandoff");
    expect(guided).not.toContain(CONTINUATION_HANDOFF_NOTE);
    expect(guided).toContain(jsonEscaped(AGENT_PLAN));

    const withTask = selectPaperclipPromptSections({ ...ctx, paperclipTaskMarkdown: "## Task" });
    expect(withTask.taskContextNote).toContain("Fresh session handoff");
    expect(withTask.wakePrompt).toContain('"bodyInHandoff":true');
    expect(withTask.wakePrompt).toContain(CONTINUATION_HANDOFF_NOTE);

    const noHandoff = selectPaperclipPromptSections({ ...ctx, paperclipFreshSessionHandoffMarkdown: "" }, { includeCommunicationGuidance: false });
    expect(noHandoff.wakePrompt).not.toContain(CONTINUATION_HANDOFF_NOTE);
    expect(noHandoff.wakePrompt).toContain(jsonEscaped(AGENT_PLAN));
  });

  it("works without a context", () => {
    expect(selectInitialCommunicationGuidance(null)).toBe("");
    expect(selectPaperclipPromptSections(null)).toEqual({ taskContextNote: "", wakePrompt: "" });
    expect(selectPaperclipPromptSections({}, { includeCommunicationGuidance: false }).wakePrompt).toBe("");
  });

  it("keeps a wake comment body in the handoff unless the history has it unchanged", () => {
    const stubbed = (change: (wake: ReturnType<typeof context>["paperclipWake"]) => void) => {
      const ctx = context();
      change(ctx.paperclipWake);
      return selectInitialCommunicationGuidance(ctx).includes('"bodyInWakeRequest":true');
    };
    expect(stubbed(() => {})).toBe(true);
    expect(stubbed((wake) => { wake.executionContinuation.issueId = "other-issue"; })).toBe(false);
    expect(stubbed((wake) => { wake.issue.id = "other-issue"; })).toBe(false);
    expect(stubbed((wake) => { wake.executionContinuation.messages[2]!.body = "Edited."; })).toBe(false);
    expect(stubbed((wake) => { wake.executionContinuation.messages[2]!.id = "comment-9"; })).toBe(false);
    expect(stubbed((wake) => { wake.executionContinuation.messages[2]!.deleted = true; })).toBe(false);
    expect(stubbed((wake) => { wake.comments[0]!.body = ` ${USER_REQUEST}\n`; })).toBe(true);
    expect(stubbed((wake) => { delete (wake as { executionContinuation?: unknown }).executionContinuation; })).toBe(false);
  });
});

describe("compactPromptData", () => {
  it("leaves out null, false, empty and unchanged fields", () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.kept = 1;
    bare.gone = null;
    const date = new Date(0);
    expect(compactPromptData({
      a: null, b: false, c: "", d: [], e: {}, f: { g: null, h: [] }, i: undefined,
      zero: 0, yes: true, text: "x", list: [null, false, {}, 1], bare, date,
      nested: { createdAt: "t1", updatedAt: "t2" }, createdAt: "t", updatedAt: "t",
    })).toEqual({
      zero: 0, yes: true, text: "x", list: [null, false, {}, 1], bare: { kept: 1 }, date,
      nested: { createdAt: "t1", updatedAt: "t2" }, createdAt: "t",
    });
    expect(compactPromptData({ updatedAt: null })).toEqual({});
    expect(compactPromptData("text")).toBe("text");
    expect(compactPromptData(null)).toBeNull();
  });

  it("keeps saved results and decisions unchanged", () => {
    const result = { enabled: false, note: null, tags: [], meta: {}, text: "" };
    expect(compactPromptData({
      completedActions: [{ operationId: "op", result, extra: null }],
      recoveryOutcomes: [{ recoveryActionId: "r", decision: { approved: false, reason: null } }],
      humanResponses: [{ id: "i", result: null }, { id: "j", result: undefined }],
    })).toEqual({
      completedActions: [{ operationId: "op", result }],
      recoveryOutcomes: [{ recoveryActionId: "r", decision: { approved: false, reason: null } }],
      humanResponses: [{ id: "i", result: null }, { id: "j" }],
    });
  });
});

const handoffLine = (entries: unknown) =>
  JSON.stringify({ schema: "paperclip.native-session-handoff.v1", generation: null, entries });
const sample = (entries: unknown) =>
  ["## Fresh session handoff", "{not json", "42", JSON.stringify({ schema: "other", entries: [] }), handoffLine(entries), "end"].join("\n");
const entries = [
  { id: "c1", body: " hello ", truncated: false, note: null },
  { id: "c2", body: "hello" },
  { id: "c3", body: "hello", truncated: true },
  { body: "hello" },
  { id: 7, body: "hello" },
  { id: "c5", body: 5 },
  { id: "c6", body: "  " },
  "text",
];
const requests = new Map([["c1", "hello"], ["c2", "bye"], ["c3", "hello"], ["c5", ""], ["c6", ""]]);

describe("renderFreshSessionHandoffOnce", () => {
  it("replaces a wake request body with a stub and adds a note", () => {
    expect(renderFreshSessionHandoffOnce(sample(entries), requests).split("\n")).toEqual([
      "## Fresh session handoff", "{not json", "42", JSON.stringify({ schema: "other", entries: [] }),
      "Entries with bodyInWakeRequest: true are quoted in full, under the same message ID, in the wake's current request section.",
      JSON.stringify({ schema: "paperclip.native-session-handoff.v1", entries: [
        { id: "c1", bodyInWakeRequest: true },
        { id: "c2", body: "hello" },
        { id: "c3", body: "hello", truncated: true },
        { body: "hello" },
        { id: 7, body: "hello" },
        { id: "c5", body: 5 },
        { id: "c6", body: "  " },
      ] }),
      "end",
    ]);
  });

  it("only compacts the handoff when no body is stubbed", () => {
    expect(renderFreshSessionHandoffOnce(sample([{ id: "c2", body: "hello", note: "" }]), requests))
      .toBe(sample([{ id: "c2", body: "hello" }]).replace(',"generation":null', ""));
    expect(renderFreshSessionHandoffOnce(["a", handoffLine("x")].join("\n"), requests))
      .toBe(["a", JSON.stringify({ schema: "paperclip.native-session-handoff.v1" })].join("\n"));
  });

  it("returns markdown without a handoff unchanged", () => {
    const markdown = ["## Fresh session handoff", "{not json", " { \"schema\": \"x\" }", "[1]"].join("\n");
    expect(renderFreshSessionHandoffOnce(markdown, requests)).toBe(markdown);
    expect(renderFreshSessionHandoffOnce("", requests)).toBe("");
  });
});

describe("freshSessionHandoffBodies", () => {
  it("lists the bodies the handoff shows in full", () => {
    expect(freshSessionHandoffBodies(sample(entries), requests)).toEqual(new Map([
      ["c2", { body: "hello", truncated: false }],
      ["c3", { body: "hello", truncated: true }],
      ["entries[3]", { body: "hello", truncated: false }],
      ["entries[4]", { body: "hello", truncated: false }],
    ]));
    expect(freshSessionHandoffBodies("no handoff", requests)).toEqual(new Map());
  });
});

describe("referToShownBodies", () => {
  const shownBodies = new Map([
    ["m1", { body: "one", truncated: false }],
    ["m2", { body: "two", truncated: true }],
    ["m3", { body: "three", truncated: false }],
    ["doc", { body: "summary", truncated: false }],
    ["cut", { body: "work", truncated: true }],
  ]);

  it("refers to message bodies the handoff shows in full", () => {
    const messages = [
      { id: "m1", body: " one\n", at: 1 }, { id: "m2", body: "two" }, { id: "m3", body: "other" },
      { id: "m4", body: "four" }, { body: "one" }, { id: "m1" }, { id: "m1", body: 1 },
    ];
    const { requestContext } = referToShownBodies({ messages, other: true }, {}, shownBodies);
    expect(requestContext).toEqual({ other: true, messages: [
      { id: "m1", at: 1, bodyInHandoff: true }, { id: "m2", body: "two" }, { id: "m3", body: "other" },
      { id: "m4", body: "four" }, { body: "one" }, { id: "m1" }, { id: "m1", body: 1 },
    ] });
    const bare = { humanResponses: [] };
    expect(referToShownBodies(bare, {}, shownBodies).requestContext).toBe(bare);
  });

  it("names the handoff entry that holds the completed work", () => {
    const evidence = (completedWork: unknown) =>
      referToShownBodies({}, { completedWork, completedActions: [] }, shownBodies).evidence;
    expect(evidence(" summary ")).toEqual({ interactionOutcomes: undefined, completedActions: [], completedWorkInHandoff: "doc" });
    expect(evidence("work")).toEqual({ interactionOutcomes: undefined, completedActions: [], completedWork: "work" });
    expect(evidence("")).toEqual({ interactionOutcomes: undefined, completedActions: [], completedWork: "" });
    expect(evidence(3)).toEqual({ interactionOutcomes: undefined, completedActions: [], completedWork: 3 });
    expect(Object.keys(evidence("x"))).toEqual(["interactionOutcomes", "completedActions", "completedWork"]);
  });

  it("refers to an outcome result that humanResponses already shows", () => {
    const humanResponses = [
      { id: "i1", result: { b: [1], a: { y: 2, x: 1 }, gone: null } },
      { id: "i2", result: { a: 1 } },
      { id: 3, result: { a: 1 } },
      { id: "i4" },
      "text",
    ];
    const interactionOutcomes = [
      { id: "i1", status: "answered", result: { version: 1, a: { x: 1, y: 2 }, b: [1] } },
      { id: "i2", result: { a: 2 } },
      { id: "i4", result: {} },
      { id: "i5", result: { a: 1 } },
      { id: "i1", result: "text" },
      { result: { a: 1 } },
      "text",
    ];
    const { evidence } = referToShownBodies({ humanResponses }, { interactionOutcomes }, new Map());
    expect(evidence.interactionOutcomes).toEqual([
      { id: "i1", status: "answered", resultInHumanResponses: true },
      ...interactionOutcomes.slice(1),
    ]);
    expect(referToShownBodies({ humanResponses: {} }, { interactionOutcomes }, new Map()).evidence.interactionOutcomes)
      .toEqual(interactionOutcomes);
    expect(referToShownBodies({}, { interactionOutcomes: "x" }, new Map()).evidence).toEqual({ interactionOutcomes: "x", completedWork: undefined });
  });
});
