import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";
import { excludeSettledIssueRuns, resolveIssueActiveRun, shouldTrackIssueActiveRun } from "./issueActiveRun";

describe("issueActiveRun", () => {
  const makeIssue = (
    overrides: Partial<Pick<Issue, "status" | "executionRunId">>,
  ): Pick<Issue, "status" | "executionRunId"> => ({
    status: "todo",
    executionRunId: null,
    ...overrides,
  });

  it("refreshes the selected run from the polled list after startup confirmation", () => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-1" });
    const initialRun = {
      id: "run-1",
      status: "running",
      execution: { phase: "reconnecting", label: "Confirming execution" },
    } as ActiveRunForIssue;
    const refreshedRun = {
      ...initialRun,
      execution: { phase: "working", label: "Working" },
      currentToolName: "Read file",
    } as LiveRunForIssue;
    const otherRun = { ...refreshedRun, id: "run-2" };

    expect(resolveIssueActiveRun(issue, initialRun)).toBe(initialRun);
    expect(resolveIssueActiveRun(issue, initialRun, [otherRun, refreshedRun])).toBe(refreshedRun);
    expect(resolveIssueActiveRun(issue, initialRun, [otherRun])).toBe(initialRun);
    expect(resolveIssueActiveRun(issue, null, [refreshedRun])).toBe(refreshedRun);
    expect(resolveIssueActiveRun(makeIssue({ status: "done" }), initialRun, [refreshedRun])).toBeNull();
  });

  it.each(["duet_assignment_unavailable", "duet_task_access", "duet_offer_expired"])(
    "keeps %s over stale pickup and distinguishes a fresh read of the same offer", cause => {
    const issue = makeIssue({ status: "in_progress" });
    const at = "2026-12-01T03:29:00.000Z";
    const offer = { id: "run-1", status: "running", execution: {
      phase: "waiting_for_provider", lastConfirmedActivityAt: at, manualPickup: "claude_duet",
    } } as LiveRunForIssue;
    const lost = { ...offer, execution: {
      phase: "waiting_for_provider", lastConfirmedActivityAt: at, cause,
    } } as LiveRunForIssue;
    expect(resolveIssueActiveRun(issue, lost, [offer])).toBe(lost);
    expect(resolveIssueActiveRun(issue, offer, [lost])).toBe(lost);
    expect(excludeSettledIssueRuns(lost, [offer], []).liveRuns[0]?.execution).toBe(lost.execution);
    const restored = cause === "duet_offer_expired" ? lost : offer;
    expect(resolveIssueActiveRun(issue, lost, [offer], "live")).toBe(restored);
    expect(resolveIssueActiveRun(issue, offer, [lost], "active")).toBe(restored);
    expect(excludeSettledIssueRuns(lost, [offer], [], "live").liveRuns[0]?.execution).toBe(restored.execution);
    expect(excludeSettledIssueRuns(offer, [lost], [], "active").liveRuns[0]?.execution).toBe(restored.execution);
    const queued = { ...offer, status: "queued", execution: { ...offer.execution!, phase: "queued" as const, lastConfirmedActivityAt: null } };
    expect(resolveIssueActiveRun(issue, lost, [queued])).toBe(lost);
    const active = { ...lost, startedAt: new Date(at) };
    expect(excludeSettledIssueRuns(active, [queued], []).liveRuns[0]).toMatchObject({
      status: "running", startedAt: at, execution: lost.execution,
    });
    const later = { ...offer, execution: { ...offer.execution!, lastConfirmedActivityAt: "2026-12-01T03:30:00.000Z" } };
    expect(resolveIssueActiveRun(issue, lost, [later])).toBe(later);
    const stopping = { ...lost, execution: { ...lost.execution!, cause: "duet_stopping" } };
    expect(resolveIssueActiveRun(issue, lost, [stopping])).toBe(stopping);
  });

  it("keeps a pending Muse Stop over a stale offer for the same run until settlement", () => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-1" });
    const stopping = { id: "run-1", status: "running", execution: { cause: "muse_stopping", phase: "finishing" } } as ActiveRunForIssue;
    const stale = { ...stopping, execution: { cause: "muse_offer_presented", phase: "waiting_for_provider" } } as LiveRunForIssue;
    expect(resolveIssueActiveRun(issue, stopping, [stale])).toBe(stopping);
    expect(excludeSettledIssueRuns(stopping, [stale], []).liveRuns[0]?.execution).toBe(stopping.execution);
    expect(excludeSettledIssueRuns(stopping, [stale], [{ runId: stopping.id, status: "cancelled" }]).liveRuns).toEqual([]);
  });

  it.each([
    ["muse_offer_held", "muse_offer_presented"],
    ["muse_offer_held", "muse_claimed"],
    ["muse_offer_held", "muse_offer_expiring"],
    ["muse_claimed", "muse_offer_expiring"],
    ["muse_claimed", "muse_offer_presented"],
    ["muse_offer_expiring", "muse_offer_presented"],
    ["muse_offer_expiring", "muse_receiver_wait"],
    ["muse_offer_expiring", null],
    ["muse_offer_presented", "muse_receiver_wait"],
    ["muse_offer_presented", null],
  ])("keeps %s over %s for one Muse offer in either refresh order", (cause, previous) => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-1" });
    const wait = (value: string | null) => ({ id: "run-1", status: "running", execution: {
      phase: "waiting_for_provider", cause: value, lastConfirmedActivityAt: "2026-12-01T03:29:00.000Z",
    } }) as LiveRunForIssue;
    const current = wait(cause);
    const stale = wait(previous);
    expect(resolveIssueActiveRun(issue, current, [stale])).toBe(current);
    expect(resolveIssueActiveRun(issue, stale, [current])).toBe(current);
    expect(excludeSettledIssueRuns(current, [stale], []).liveRuns[0]?.execution).toBe(current.execution);
    expect(excludeSettledIssueRuns(stale, [current], []).liveRuns[0]).toBe(current);
  });

  it("lets a later offer, progress, Stop or settlement supersede a cached Muse claim", () => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-1" });
    const claimed = { id: "run-1", status: "running", execution: { phase: "waiting_for_provider", cause: "muse_claimed",
      lastConfirmedActivityAt: "2026-12-01T03:29:00.000Z" } } as LiveRunForIssue;
    const laterOffer = { ...claimed, execution: { phase: "waiting_for_provider", cause: "muse_offer_presented",
      lastConfirmedActivityAt: "2026-12-01T03:30:00.000Z" } } as LiveRunForIssue;
    expect(resolveIssueActiveRun(issue, claimed, [laterOffer])).toBe(laterOffer);
    for (const execution of [{ phase: "working" }, { phase: "finishing", cause: "muse_stopping" },
      { phase: "waiting_for_provider", cause: "muse_offer_held" }]) {
      const newer = { ...claimed, execution } as LiveRunForIssue;
      expect(resolveIssueActiveRun(issue, claimed, [newer])).toBe(newer);
      expect(excludeSettledIssueRuns(claimed, [newer], []).liveRuns[0]).toBe(newer);
    }
    expect(excludeSettledIssueRuns(claimed, [claimed], [{ runId: claimed.id, status: "cancelled" }]).liveRuns).toEqual([]);
  });

  it("uses the live detector reading through silence and recovery", () => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-1" });
    const execution = { phase: "waiting_for_provider", lastConfirmedActivityAt: "2026-12-01T03:29:00.000Z" };
    const silent = { id: "run-1", status: "running", execution: { ...execution, cause: "muse_receiver_wait" } } as LiveRunForIssue;
    const fresh = { ...silent, execution: { ...execution, cause: null } } as LiveRunForIssue;
    expect(resolveIssueActiveRun(issue, silent, [fresh])).toBe(fresh);
    expect(resolveIssueActiveRun(issue, fresh, [silent])).toBe(silent);
  });

  it("selects the task's replacement run instead of the cached predecessor", () => {
    const issue = makeIssue({ status: "in_progress", executionRunId: "run-new" });
    const oldRun = { id: "run-old", status: "running" } as LiveRunForIssue;
    const newRun = { id: "run-new", status: "running" } as LiveRunForIssue;

    expect(resolveIssueActiveRun(issue, oldRun, [oldRun, newRun])).toBe(newRun);
    expect(resolveIssueActiveRun(issue, oldRun, [oldRun])).toBeNull();
    expect(resolveIssueActiveRun(issue, oldRun)).toBeNull();
    expect(resolveIssueActiveRun(issue, null, [newRun])).toBe(newRun);
    expect(resolveIssueActiveRun(makeIssue({ status: "in_progress" }), oldRun, [oldRun, newRun])).toBe(oldRun);
  });

  it("tracks active runs while an issue is still in progress", () => {
    expect(shouldTrackIssueActiveRun(makeIssue({ status: "in_progress" }))).toBe(true);
  });

  it("tracks active runs while an execution run id is still attached", () => {
    expect(shouldTrackIssueActiveRun(makeIssue({ status: "done", executionRunId: "run-123" }))).toBe(true);
  });

  it("drops stale cached active runs once the issue is closed and unlocked", () => {
    const staleActiveRun: ActiveRunForIssue = {
      id: "run-123",
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
      startedAt: "2026-04-13T01:29:00.000Z",
      finishedAt: null,
      createdAt: "2026-04-13T01:29:00.000Z",
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      issueId: "issue-1",
    };

    expect(
      resolveIssueActiveRun(
        makeIssue({ status: "done" }),
        staleActiveRun,
      ),
    ).toBeNull();
  });
});
