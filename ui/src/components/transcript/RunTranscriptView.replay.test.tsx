// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolRunDecision } from "@paperclipai/shared";
import type { TranscriptEntry } from "../../adapters";
import { ThemeProvider } from "../../context/ThemeContext";
import { REPLAY_WORK_CONTENT_ATTRIBUTE } from "@/lib/analytics/privacy";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";
import { RunTranscriptView } from "./RunTranscriptView";

const invocationId = "11111111-1111-4111-8111-111111111111";
const actionRequestId = "22222222-2222-4222-8222-222222222222";

// Only the fields the transcript reads for a pending decision.
const pendingDecision = {
  invocation: { id: invocationId },
  actionRequest: { id: actionRequestId, status: "pending", interactionId: null },
  auditEvents: [],
  latestAuditEvent: null,
  decision: "require_approval",
  outcome: "pending",
  reasonCode: "requires_approval_policy",
  denialReason: null,
  pendingAction: {
    actionRequestId,
    issueId: "issue-1",
    interactionId: null,
    approvalId: null,
    status: "pending",
    previewMarkdown: "Send the Globex contract to legal",
  },
} as unknown as ToolRunDecision;

const entries: TranscriptEntry[] = [
  { kind: "user", ts: "2026-03-12T00:00:00.000Z", text: "Prompt with workspace context" },
  { kind: "thinking", ts: "2026-03-12T00:00:01.000Z", text: "Checking the release notes first" },
  { kind: "assistant", ts: "2026-03-12T00:00:02.000Z", text: "Updated the onboarding checklist" },
  { kind: "tool_result", ts: "2026-03-12T00:00:04.000Z", toolUseId: "tool-2", content: "Tool output from the CRM", isError: false },
  { kind: "stdout", ts: "2026-03-12T00:00:05.000Z", text: "Command output line" },
  { kind: "assistant", ts: "2026-03-12T00:00:06.000Z", text: "Streaming partial reply", delta: true },
];

let root: Root | null = null;

/** Renders the transcript and a pending tool decision, with every tool row expanded. */
function render() {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root?.render(
    <ThemeProvider>
      <RunTranscriptView entries={entries} streaming />
      <RunTranscriptView
        entries={[{ kind: "tool_call", ts: "2026-03-12T00:00:03.000Z", name: "send_email", invocationId, input: { to: "legal" } }]}
        toolDecisions={[pendingDecision]}
      />
    </ThemeProvider>,
  ));
  for (const button of container.querySelectorAll<HTMLButtonElement>('button[aria-label="Expand tool details"]')) {
    flushSync(() => button.click());
  }
}

describe("RunTranscriptView session replay", () => {
  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
  });

  it("updates the same masked tool card from progress to a literal null result", () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const started = {
      kind: "provider_activity", family: "tool_execution", ts: "2026-03-12T00:00:00.000Z",
      title: "Tool execution", summary: "Bash", eventType: "tool.execution.started", status: "running",
      payload: { executionId: "a", progress: "Starting", output: "null", outputBytes: 4 },
    } as const;
    const progress = {
      ...started, eventType: "tool.execution.progressed", summary: "tool call",
      payload: { ...started.payload, progress: "Reading config" },
    };
    const completed = {
      ...started, eventType: "tool.execution.completed", status: "completed", summary: "tool call",
      payload: { ...started.payload, progress: null },
    } as const;
    const update = (rows: TranscriptEntry[], limit?: number) =>
      flushSync(() => root?.render(<RunTranscriptView entries={rows} streaming limit={limit} />));
    update([started]);
    const button = container.querySelector("button");
    update([started, progress]);
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(replayLeaks("Reading config")).toEqual({ rendered: true, recorded: false });
    expect(container.textContent).not.toContain("null");
    update([started, progress, completed]);
    expect(container.querySelector("button")).toBe(button);
    expect(container.textContent).toContain("Bash");
    expect(container.textContent).not.toContain("Reading config");
    expect(container.querySelector("pre")?.textContent).toBe("null");
    update([started, { ...completed, payload: { ...completed.payload, output: "", outputBytes: 0 } }]);
    expect(container.querySelector("pre")).toBeNull();

    const failure = { ...completed, status: "failed" as const, payload: { ...completed.payload, output: "Permission denied" } };
    update([started, failure, progress]);
    expect(container.querySelector("pre")?.textContent).toBe("Permission denied");
    expect(container.textContent).toContain("✕");

    // The first card leaves the live window, then returns on its next event.
    const other = { ...started, summary: "Read", payload: { ...started.payload, executionId: "b" } };
    update([started, other], 1);
    expect(container.textContent).toContain("Read");
    update([started, other, progress], 1);
    expect(container.textContent).toContain("Reading config");
    update([started, other, progress, failure], 1);
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.textContent).toContain("Permission denied");

    flushSync(() => root?.render(<RunTranscriptView entries={[started, progress, completed]} mode="raw" />));
    for (const event of [started, progress, completed]) expect(container.textContent).toContain(event.eventType);
  });

  it("masks the whole transcript by default", () => {
    render();
    expect(replayLeaks("Updated the onboarding checklist")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Checking the release notes first")).toEqual({ rendered: true, recorded: false });
  });

  it("shows whole agent replies and reasoning when the company holds no Google or Slack data", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    render();
    expect(replayLeaks("Updated the onboarding checklist")).toEqual({ rendered: true, recorded: true });
    expect(replayLeaks("Checking the release notes first")).toEqual({ rendered: true, recorded: true });
  });

  it("keeps the prompt, the streaming reply and a pending action preview masked", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    render();
    for (const text of [
      "Prompt with workspace context",
      "Streaming partial reply",
      "Send the Globex contract to legal",
    ]) {
      expect(replayLeaks(text), text).toEqual({ rendered: true, recorded: false });
    }
  });
});
