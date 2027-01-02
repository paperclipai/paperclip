import { describe, expect, it } from "vitest";
import { filterVisibleHookEntries, type HookFilterEntry } from "./hook-visibility";

function hook(overrides: Partial<HookFilterEntry> & { payload?: Record<string, unknown> } = {}): HookFilterEntry {
  const { payload, ...rest } = overrides;
  return {
    kind: "provider_activity",
    family: "hook",
    eventType: "hook.completed",
    status: "completed",
    summary: "",
    payload: {
      schema: "paperclip.hook.v1",
      hookId: "hook-1",
      event: "PreToolUse",
      status: "completed",
      outcome: "passed",
      message: null,
      summary: null,
      ...payload,
    },
    ...rest,
  };
}

describe("filterVisibleHookEntries", () => {
  it("hides an uneventful passed hook and its matching start", () => {
    const start = hook({
      eventType: "hook.started",
      status: "running",
      payload: { status: "running", outcome: "running" },
    });
    const completed = hook({
      eventType: "hook.completed",
      status: "completed",
      payload: { status: "completed", outcome: "passed", message: null, summary: null },
    });

    expect(filterVisibleHookEntries([start, completed], { live: false })).toEqual([]);
    expect(filterVisibleHookEntries([start, completed], { live: true })).toEqual([]);
  });

  it("hides a Codex passed hook whose message duplicates its summary", () => {
    const completed = hook({
      payload: {
        hookId: "codex-1",
        status: "completed",
        outcome: "passed",
        summary: "Hook completed successfully.",
        message: "Hook completed successfully.",
      },
    });
    const whitespaceVariant = hook({
      payload: {
        hookId: "codex-2",
        status: "completed",
        outcome: "passed",
        summary: "Hook completed successfully.",
        message: "  Hook completed successfully.  ",
      },
    });

    expect(filterVisibleHookEntries([completed, whitespaceVariant], { live: false })).toEqual([]);
  });

  it("keeps a passed hook whose message differs from its summary", () => {
    const start = hook({
      eventType: "hook.started",
      status: "running",
      payload: { status: "running", outcome: "running" },
    });
    const completed = hook({
      payload: {
        status: "completed",
        outcome: "passed",
        summary: "Hook completed.",
        message: "Updated tool input.",
      },
    });

    expect(filterVisibleHookEntries([start, completed], { live: false })).toEqual([completed]);
    expect(filterVisibleHookEntries([start, completed], { live: true })).toEqual([completed]);
  });

  it("hides a running hook while live and shows it when ended", () => {
    const start = hook({
      eventType: "hook.started",
      status: "running",
      payload: { status: "running", outcome: "running" },
    });

    expect(filterVisibleHookEntries([start], { live: true })).toEqual([]);
    expect(filterVisibleHookEntries([start], { live: false })).toEqual([start]);
  });

  it("keeps blocked, stopped, failed, cancelled, feedback, context, and interrupted hooks", () => {
    const entries: HookFilterEntry[] = [
      hook({ payload: { hookId: "h-blocked", outcome: "blocked", status: "blocked" } }),
      hook({ payload: { hookId: "h-stopped", outcome: "stopped", status: "stopped" } }),
      hook({ status: "failed", payload: { hookId: "h-failed", outcome: "failed", status: "failed" } }),
      hook({ payload: { hookId: "h-cancelled", outcome: "passed", status: "cancelled" } }),
      hook({ payload: { hookId: "h-feedback", outcome: "feedback", status: "completed" } }),
      hook({ payload: { hookId: "h-context", outcome: "context", status: "completed" } }),
      hook({ status: "interrupted", payload: { hookId: "h-interrupted", outcome: "running", status: "interrupted" } }),
      hook({ status: "interrupted", eventType: "hook.started", payload: { hookId: "h-interrupted-entry", outcome: "running", status: "running" } }),
    ];

    expect(filterVisibleHookEntries(entries, { live: false })).toEqual(entries);
    expect(filterVisibleHookEntries(entries, { live: true })).toEqual(entries);
  });

  it("handles reused hook ids across blocked, passed, and unfinished invocations", () => {
    const start1 = hook({
      eventType: "hook.started",
      status: "running",
      payload: { hookId: "reused", status: "running", outcome: "running" },
    });
    const blocked1 = hook({
      payload: { hookId: "reused", status: "blocked", outcome: "blocked", message: "Denied." },
    });
    const start2 = hook({
      eventType: "hook.started",
      status: "running",
      payload: { hookId: "reused", status: "running", outcome: "running" },
    });
    const passed2 = hook({
      payload: { hookId: "reused", status: "completed", outcome: "passed", message: null },
    });
    const start3 = hook({
      eventType: "hook.started",
      status: "running",
      payload: { hookId: "reused", status: "running", outcome: "running" },
    });
    const start4 = hook({
      eventType: "hook.started",
      status: "running",
      payload: { hookId: "reused", status: "running", outcome: "running" },
    });

    expect(filterVisibleHookEntries([start1, blocked1, start2, passed2, start3, start4], { live: false }))
      .toEqual([blocked1, start4]);
    expect(filterVisibleHookEntries([start1, blocked1, start2, passed2, start3, start4], { live: true }))
      .toEqual([blocked1]);
  });

  it("leaves non-hook entries untouched", () => {
    const textEntry: HookFilterEntry = { kind: "assistant", summary: "Hello" };
    const reviewEntry: HookFilterEntry = {
      kind: "provider_activity",
      family: "approval_review",
      eventType: "review.completed",
      status: "completed",
    };

    expect(filterVisibleHookEntries([textEntry, reviewEntry], { live: true })).toEqual([textEntry, reviewEntry]);
    expect(filterVisibleHookEntries([textEntry, reviewEntry], { live: false })).toEqual([textEntry, reviewEntry]);
  });
});
