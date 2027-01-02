import { describe, expect, it } from "vitest";
import {
  classifyClaudeStatusBanner,
  createClaudeCompactionLoopGuard,
  createClaudeCompactionTracker,
  isClaudeContextWindowExhaustedText,
} from "./claude-status-banners.js";

describe("classifyClaudeStatusBanner", () => {
  it("classifies the claude-agent-acp compaction banners", () => {
    expect(classifyClaudeStatusBanner("Compacting...", null)).toMatchObject({ category: "context_compaction", phase: "running" });
    expect(classifyClaudeStatusBanner("\n\nCompacting completed.", null)).toMatchObject({ category: "context_compaction", phase: "completed" });
    expect(classifyClaudeStatusBanner("\n\nCompacting failed: Conversation too long", null)).toMatchObject({
      category: "context_compaction", phase: "failed", severity: "warning", summary: "Conversation too long",
    });
    expect(classifyClaudeStatusBanner("\n\nCompacting failed.", null)?.summary).toBe("Context compaction failed.");
  });

  it("parses model fallback into the original and fallback models", () => {
    const banner = classifyClaudeStatusBanner(
      "**Model fallback:** claude-opus-5-5 declined this request (cyber); retried with claude-sonnet-5-5. The session will continue on claude-sonnet-5-5.\n\nExplanation.",
      null,
    );
    expect(banner).toMatchObject({
      category: "model_fallback",
      details: [
        { name: "Original model", value: "claude-opus-5-5" },
        { name: "Fallback model", value: "claude-sonnet-5-5" },
        { name: "Reason", value: "declined the request (cyber)" },
      ],
    });
  });

  it("classifies prominent SDK informational banners", () => {
    expect(classifyClaudeStatusBanner("**Warning:** Stop hook blocked continuation", null)).toMatchObject({
      category: "provider_informational", severity: "warning", summary: "Stop hook blocked continuation",
    });
    expect(classifyClaudeStatusBanner("**Notice:** Using cached credentials", null)?.severity).toBe("info");
  });

  it("leaves model output alone, including identical text from a streamed message", () => {
    expect(classifyClaudeStatusBanner("Compacting...", "msg_01")).toBeNull();
    expect(classifyClaudeStatusBanner("**Warning:** this API is deprecated", "msg_01")).toBeNull();
    expect(classifyClaudeStatusBanner("Compacting the bundle now.", null)).toBeNull();
    expect(classifyClaudeStatusBanner("Done.", null)).toBeNull();
  });
});

describe("createClaudeCompactionLoopGuard", () => {
  const running = classifyClaudeStatusBanner("Compacting...", null)!;
  const completed = classifyClaudeStatusBanner("\n\nCompacting completed.", null)!;
  const failed = classifyClaudeStatusBanner("\n\nCompacting failed: Conversation too long", null)!;

  it("allows a single compaction and repeated compactions separated by real progress", () => {
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(completed)).toBeNull();
    guard.observeProgress();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(completed)).toBeNull();
  });

  it("ignores repeated in-flight Compacting... keepalive banners during a single long compaction", () => {
    const tracker = createClaudeCompactionTracker();
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 1, trip: null });
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 1, trip: null });
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 1, trip: null });
    expect(tracker.observeBanner(completed)).toEqual({ noticeSequence: 1, trip: null });
    expect(tracker.tripped).toBeNull();

    // Without progress after completion, a second distinct compaction advances noticeSequence and trips.
    expect(tracker.observeBanner(running)).toMatchObject({
      noticeSequence: 2,
      trip: {
        reason: "compaction_loop",
        code: "context_window_exhausted",
      },
    });
  });

  it("resets per-turn compaction loop state on beginTurn while keeping noticeSequence monotonic", () => {
    const tracker = createClaudeCompactionTracker();
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 1, trip: null });
    expect(tracker.observeBanner(completed)).toEqual({ noticeSequence: 1, trip: null });
    tracker.beginTurn();
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 2, trip: null });
    expect(tracker.observeBanner(running)).toEqual({ noticeSequence: 2, trip: null });
    expect(tracker.tripped).toBeNull();
  });

  it("trips on consecutive unproductive compactions without tool or assistant progress", () => {
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(completed)).toBeNull();
    expect(guard.observeBanner(running)).toMatchObject({
      reason: "compaction_loop",
      code: "context_window_exhausted",
    });
  });

  it("trips immediately when Claude reports compaction failed", () => {
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(failed)).toMatchObject({
      reason: "compaction_failed",
      code: "context_window_exhausted",
      detail: "Conversation too long",
    });
  });

  it("resets the compaction count after a transient compaction abort so a retry does not false-trip", () => {
    const aborted = classifyClaudeStatusBanner("\n\nCompacting failed: aborted", null)!;
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(aborted)).toBeNull();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(completed)).toBeNull();
    expect(guard.tripped).toBeNull();
  });

  it.each([
    "\n\nCompacting failed: API Error: 529 Overloaded",
    "\n\nCompacting failed: 429 Too Many Requests",
    "\n\nCompacting failed: rate limit exceeded",
  ])("treats transient provider compaction failure as non-exhausting: %s", (raw) => {
    const transient = classifyClaudeStatusBanner(raw, null)!;
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(transient)).toBeNull();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.tripped).toBeNull();
  });
});

describe("Claude compaction failures", () => {
  const banner = (text: string) => classifyClaudeStatusBanner(text, null)!;
  const running = banner("Compacting...");
  const completed = banner("\n\nCompacting completed.");
  const unexplained = banner("\n\nCompacting failed: summarization produced empty response");

  it("lets the turn continue and retry after one unexplained failure", () => {
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(unexplained)).toBeNull();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(completed)).toBeNull();
    expect(guard.tripped).toBeNull();
  });

  it("trips on the second unexplained failure in a row", () => {
    const guard = createClaudeCompactionLoopGuard();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(unexplained)).toBeNull();
    expect(guard.observeBanner(running)).toBeNull();
    expect(guard.observeBanner(unexplained)).toMatchObject({
      reason: "compaction_failed",
      code: "context_window_exhausted",
      detail: "summarization produced empty response",
    });
  });

  it("keeps the failure count across a transient failure", () => {
    const guard = createClaudeCompactionLoopGuard();
    guard.observeBanner(running);
    guard.observeBanner(unexplained);
    guard.observeBanner(running);
    guard.observeBanner(banner("\n\nCompacting failed: API Error: 529 Overloaded"));
    guard.observeBanner(running);
    expect(guard.observeBanner(unexplained)).toMatchObject({ reason: "compaction_failed" });
  });

  it("restarts the failure count after progress", () => {
    const guard = createClaudeCompactionLoopGuard();
    guard.observeBanner(running);
    guard.observeBanner(unexplained);
    guard.observeBanner(running);
    guard.observeProgress();
    guard.observeBanner(running);
    expect(guard.observeBanner(unexplained)).toBeNull();
  });

  it("restarts the failure count on a completed compaction", () => {
    const tracker = createClaudeCompactionTracker({ maxUnproductiveCompactions: 3 });
    tracker.observeBanner(running);
    tracker.observeBanner(unexplained);
    tracker.observeBanner(running);
    tracker.observeBanner(unexplained);
    tracker.observeBanner(running);
    tracker.observeBanner(completed);
    tracker.observeBanner(running);
    expect(tracker.observeBanner(unexplained).trip).toBeNull();
  });

  it("restarts the failure count on a new turn", () => {
    const tracker = createClaudeCompactionTracker();
    tracker.observeBanner(running);
    tracker.observeBanner(unexplained);
    tracker.beginTurn();
    tracker.observeBanner(running);
    expect(tracker.observeBanner(unexplained).trip).toBeNull();
  });

  it.each([
    "Conversation too long. Press esc twice to go up a few messages and try again.",
    "Prompt is too long",
    "context window is full",
  ])("trips at once when the failure names a full window: %s", (reason) => {
    const guard = createClaudeCompactionLoopGuard();
    guard.observeBanner(running);
    expect(guard.observeBanner(banner(`\n\nCompacting failed: ${reason}`))).toMatchObject({ reason: "compaction_failed" });
  });
});

describe("isClaudeContextWindowExhaustedText", () => {
  it("matches provider context-window overflow diagnostics", () => {
    expect(isClaudeContextWindowExhaustedText("Prompt is too long")).toBe(true);
    expect(isClaudeContextWindowExhaustedText("API Error: 400 input is too long for requested model")).toBe(true);
    expect(isClaudeContextWindowExhaustedText("invalid_request_error: context_length_exceeded")).toBe(true);
    expect(isClaudeContextWindowExhaustedText("Compacting failed: Conversation too long")).toBe(true);
    expect(isClaudeContextWindowExhaustedText("maximum context length exceeded")).toBe(true);
  });

  it("ignores unrelated prose and other provider errors", () => {
    expect(isClaudeContextWindowExhaustedText("The file is too long to review in one pass.")).toBe(false);
    expect(isClaudeContextWindowExhaustedText("Rate limit exceeded. Try again later.")).toBe(false);
    expect(isClaudeContextWindowExhaustedText("")).toBe(false);
  });
});
