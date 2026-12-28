import { beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import {
  CONTINUATION_PROMPT_COMPLETED_WORK_CHARS,
  CONTINUATION_PROMPT_MESSAGE_BODY_TOTAL_CHARS,
  projectExecutionContinuationForPrompt,
} from "./continuation-prompt-projection.js";
import {
  renderPaperclipWakePrompt,
  stringifyPaperclipWakePayload,
} from "./server-utils.js";

const baseEnvelope = (
  messages: ExecutionContinuationEnvelope["messages"],
  extra: Partial<ExecutionContinuationEnvelope> = {},
): ExecutionContinuationEnvelope => ({
  version: 1,
  companyId: "company-1",
  issueId: "issue-1",
  trigger: {
    reason: "issue_commented",
    interactionId: null,
    sourceRunId: null,
  },
  originCommentIds: [messages[0]!.id],
  objective: messages.at(-1)!.body,
  objectiveSource: {
    kind: "comment",
    id: messages.at(-1)!.id,
    revision: messages.at(-1)!.updatedAt,
  },
  messages,
  interactionOutcomes: [],
  unresolvedInteractionIds: [],
  completedWork: null,
  coverage: {
    kind: "full_task_history",
    throughCommentId: messages.at(-1)!.id,
    summaryThroughCommentId: null,
  },
  ...extra,
});

let messageSequence = 0;

function message(
  id: string,
  body: string,
  authorType: "user" | "agent" = "user",
): ExecutionContinuationEnvelope["messages"][number] {
  messageSequence += 1;
  const stamp = `2026-06-01T12:${String(messageSequence).padStart(2, "0")}:00.000Z`;
  return {
    id,
    authorType,
    authorId: authorType === "user" ? "user-1" : "agent-1",
    createdByRunId: null,
    body,
    createdAt: stamp,
    updatedAt: stamp,
    deleted: false,
    sourceTrust: null,
  };
}

describe("projectExecutionContinuationForPrompt", () => {
  beforeEach(() => {
    messageSequence = 0;
  });

  it("treats missing message arrays as empty", () => {
    const projected = projectExecutionContinuationForPrompt({
      ...baseEnvelope([message("only", "brief")]),
      messages: undefined as unknown as ExecutionContinuationEnvelope["messages"],
    });
    expect(projected.messages).toEqual([]);
  });

  it("keeps short threads byte-identical in message bodies and completed work", () => {
    const messages = [
      message("1", "origin task brief"),
      message("2", "middle note", "agent"),
      message("3", "latest user request"),
    ];
    const envelope = baseEnvelope(messages, { completedWork: "summary" });
    const projected = projectExecutionContinuationForPrompt(envelope);
    expect(projected.messages).toEqual(envelope.messages);
    expect(projected.completedWork).toBe("summary");
  });

  it("omits older bodies newest-first after 12k while keeping origin and latest user request", () => {
    const originBody = "ORIGIN-" + "a".repeat(2_000);
    const latestBody = "LATEST-" + "z".repeat(2_000);
    const messages = [
      message("origin", originBody),
      message("old-a", "x".repeat(7_000)),
      message("old-b", "y".repeat(7_000)),
      message("latest", latestBody),
    ];
    const envelope = baseEnvelope(messages);
    const projected = projectExecutionContinuationForPrompt(envelope);
    const byId = Object.fromEntries(projected.messages.map((row) => [row.id, row]));

    expect(byId.origin?.body).toBe(originBody);
    expect(byId.latest?.body).toBe(latestBody);
    expect(byId["old-a"]).toMatchObject({ body: "", bodyOmitted: true });
    expect(byId["old-b"]?.body.length).toBe(7_000);
    const includedChars = projected.messages
      .filter((row) => !(row as { bodyOmitted?: boolean }).bodyOmitted)
      .reduce((sum, row) => sum + row.body.length, 0);
    expect(includedChars).toBeLessThanOrEqual(
      CONTINUATION_PROMPT_MESSAGE_BODY_TOTAL_CHARS + originBody.length + latestBody.length,
    );
  });

  it("caps completedWork in the prompt copy without mutating the stored envelope", () => {
    const messages = [message("1", "task"), message("2", "follow up")];
    const longWork = "w".repeat(CONTINUATION_PROMPT_COMPLETED_WORK_CHARS + 500);
    const envelope = baseEnvelope(messages, { completedWork: longWork });
    const projected = projectExecutionContinuationForPrompt(envelope);
    expect(projected.completedWork?.length).toBe(CONTINUATION_PROMPT_COMPLETED_WORK_CHARS);
    expect(projected.completedWork).toMatch(/\n\[completedWork truncated\]$/);
    expect(envelope.completedWork?.length).toBe(longWork.length);
  });

  it("protects the latest user request via findLast when objectiveSource is not a comment", () => {
    const originBody = "ORIGIN-" + "a".repeat(2_000);
    const latestBody = "LATEST-" + "z".repeat(2_000);
    const messages = [
      message("origin", originBody),
      message("old-a", "x".repeat(7_000)),
      message("old-b", "y".repeat(7_000)),
      message("latest", latestBody),
    ];
    const envelope = baseEnvelope(messages, {
      objective: "issue description objective",
      objectiveSource: {
        kind: "description",
        id: "issue-1",
        revision: null,
      },
    });
    const projected = projectExecutionContinuationForPrompt(envelope);
    const byId = Object.fromEntries(projected.messages.map((row) => [row.id, row]));

    expect(byId.latest?.body).toBe(latestBody);
    expect(byId.origin?.body).toBe(originBody);
    expect(byId["old-a"]).toMatchObject({ body: "", bodyOmitted: true });
    expect(byId["old-b"]?.body.length).toBe(7_000);
  });

  it("does not mutate messages used for resume-delta body comparison", () => {
    const delivered = message("1", "delivered body");
    const delta = message("2", "follow-up body");
    const stored = baseEnvelope([delivered, delta]);
    const priorDelivered = [delivered];
    const fullMessages = [delivered, delta];

    const resumeDeltaMessages = fullMessages.filter(
      (row) =>
        stored.originCommentIds.includes(row.id) ||
        !priorDelivered.some(
          (prior) =>
            prior.id === row.id &&
            prior.updatedAt === row.updatedAt &&
            prior.body === row.body,
        ),
    );

    expect(resumeDeltaMessages).toEqual([delivered, delta]);
    expect(stored.messages.find((row) => row.id === delta.id)?.body).toBe(
      delta.body,
    );

    projectExecutionContinuationForPrompt(stored);
    expect(stored.messages.find((row) => row.id === delta.id)?.body).toBe(
      delta.body,
    );
  });
});

const BODY_OMITTED_FETCH_HINT =
  "A message with bodyOmitted has an empty body because it did not fit this prompt; fetch that comment with a Paperclip tool when its text is needed.";

function historyMessagesFromWakePrompt(
  prompt: string,
): ExecutionContinuationEnvelope["messages"] {
  const hintAt = prompt.indexOf(BODY_OMITTED_FETCH_HINT);
  expect(hintAt).toBeGreaterThanOrEqual(0);
  const afterHint = prompt.slice(hintAt + BODY_OMITTED_FETCH_HINT.length);
  const jsonStart = afterHint.indexOf("```text\n") + "```text\n".length;
  const jsonEnd = afterHint.indexOf("\n```", jsonStart);
  const history = JSON.parse(afterHint.slice(jsonStart, jsonEnd)) as {
    messages: ExecutionContinuationEnvelope["messages"];
  };
  return history.messages;
}

describe("continuation prompt wiring", () => {
  beforeEach(() => {
    messageSequence = 0;
  });

  it("applies projection in wake rendering and wake JSON serialization", () => {
    const originBody = "origin-" + "a".repeat(2_000);
    const latestBody = "latest-" + "z".repeat(2_000);
    const omittedBody = "m".repeat(7_000);
    const messages = [
      message("origin", originBody),
      message("middle-old", omittedBody, "agent"),
      message("middle-new", "n".repeat(7_000), "agent"),
      message("latest", latestBody),
    ];
    const executionContinuation = baseEnvelope(messages);
    const wake = {
      reason: "issue_commented",
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Budget test",
        status: "in_progress",
      },
      commentIds: ["latest"],
      latestCommentId: "latest",
      commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
      comments: [
        {
          id: "latest",
          body: latestBody,
          author: { type: "user", id: "user-1" },
          createdAt: messages[2]!.createdAt,
        },
      ],
      executionContinuation,
      fallbackFetchNeeded: false,
    };

    const prompt = renderPaperclipWakePrompt(wake);
    expect(prompt).toContain(originBody);
    expect(prompt).toContain(latestBody);
    expect(prompt).toContain(BODY_OMITTED_FETCH_HINT);
    expect(prompt).toContain('"bodyOmitted":true');
    expect(prompt).not.toContain(omittedBody);

    const serialized = JSON.parse(stringifyPaperclipWakePayload(wake)!) as {
      executionContinuation: ExecutionContinuationEnvelope;
    };
    expect(
      serialized.executionContinuation.messages.find(
        (row) => row.id === "middle-old",
      ),
    ).toMatchObject({ body: "", bodyOmitted: true });
    expect(
      serialized.executionContinuation.messages.find((row) => row.id === "origin")?.body,
    ).toBe(originBody);
    expect(
      JSON.stringify(wake.executionContinuation),
    ).toContain(omittedBody);
  });

  it("keeps bodyShownAbove wake comments out of bodyOmitted when they are not origin or the latest request", () => {
    const originBody = "origin-" + "a".repeat(2_000);
    const agentShownBody = "agent-shown-" + "b".repeat(2_000);
    const latestBody = "latest-" + "z".repeat(2_000);
    const omittedBody = "m".repeat(7_000);
    const messages = [
      message("origin", originBody),
      message("agent-shown", agentShownBody, "agent"),
      message("middle-old", omittedBody, "agent"),
      message("middle-new", "n".repeat(7_000), "agent"),
      message("latest", latestBody),
    ];
    const executionContinuation = baseEnvelope(messages);
    const wake = {
      reason: "issue_commented",
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Budget test",
        status: "in_progress",
      },
      commentIds: ["agent-shown", "latest"],
      latestCommentId: "latest",
      commentWindow: { requestedCount: 2, includedCount: 2, missingCount: 0 },
      comments: [
        {
          id: "agent-shown",
          body: agentShownBody,
          author: { type: "agent", id: "agent-1" },
          createdAt: messages[1]!.createdAt,
        },
        {
          id: "latest",
          body: latestBody,
          author: { type: "user", id: "user-1" },
          createdAt: messages[4]!.createdAt,
        },
      ],
      executionContinuation,
      fallbackFetchNeeded: false,
    };

    const prompt = renderPaperclipWakePrompt(wake);
    expect(prompt).toContain(agentShownBody);
    const historyMessages = historyMessagesFromWakePrompt(prompt);
    const agentShown = historyMessages.find((row) => row.id === "agent-shown");
    const omitted = historyMessages.find((row) => row.id === "middle-old");
    expect(agentShown).toMatchObject({ bodyShownAbove: true });
    expect(agentShown).not.toMatchObject({ bodyOmitted: true });
    expect(omitted).toMatchObject({ body: "", bodyOmitted: true });
  });
});