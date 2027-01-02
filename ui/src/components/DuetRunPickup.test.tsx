// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { duetPickupPrompt } from "@/lib/duet-setup-prompt";
import { DuetRunPickup } from "./DuetRunPickup";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

const run = {
  id: "queued-one", agentId: "leo", status: "queued", startedAt: null,
  execution: {
    phase: "queued", label: "Waiting for Claude Duet pickup", manualPickup: "claude_duet", cause: "manual_pickup",
    lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
    nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
  },
} satisfies ComponentProps<typeof DuetRunPickup>["activeRun"];

describe("Duet pickup", () => {
  let container: HTMLDivElement;
  let root: Root;
  const writeText = vi.fn<(text: string) => Promise<void>>();
  const button = (label: string) => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === label)!;

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("navigator", { clipboard: { writeText: writeText.mockReset().mockResolvedValue(undefined) } });
    act(() => root.render(<DuetRunPickup activeRun={run} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("puts the selected pickup first on a tie without moving it ahead of ranked or running work", () => {
    const older = { ...run, id: "previous" };
    const queue = { agentId: run.agentId, agentName: "Leo", position: 1, queuedCount: 1, runningCount: 1, maxConcurrentRuns: 1 };
    const ranked = { ...run, id: "ranked", execution: { ...run.execution, agentQueue: queue } };
    const offered = { ...run, id: "offered", status: "running", execution: { ...run.execution, phase: "waiting_for_provider" as const } };
    act(() => root.render(<DuetRunPickup activeRun={run} liveRuns={[older, run, ranked, offered]} />));
    expect([...container.querySelectorAll('a[href*="/runs/"]')].map(link => link.getAttribute("href"))).toEqual([
      "/agents/leo/runs/offered", "/agents/leo/runs/ranked", "/agents/leo/runs/queued-one", "/agents/leo/runs/previous",
    ]);
  });

  it("goes from the selected run to pickup without asking for inbox discovery", async () => {
    await act(async () => button("Copy pickup prompt").click());
    const prompt = writeText.mock.calls[0]![0];
    expect(prompt).toContain(`agentId is ${run.agentId}`);
    expect(prompt).toContain(`assignment.runId matches ${run.id}`);
    expect(prompt).toContain(`paperclip_duet_pick_up with runId ${run.id}`);
    expect(prompt).toMatch(/report or finish for this run.*before any pickup.*paperclip_duet_pick_up/);
    expect(prompt).toMatch(/reconnecting.*repeat only that read/i);
    expect(prompt).toMatch(/paperclip_duet_read.*paperclip_duet_accept/);
    expect(prompt).toMatch(/pending, reserved or admitted.*paperclip_duet_operation_status.*same assignmentId and requestId/i);
    expect(prompt).toMatch(/distinct.*requestId.*finish/i);
    expect(prompt).toMatch(/only.*finish.*confirm/i);
    expect(prompt).not.toContain("paperclip_duet_inbox");
  });

  it("keeps the exact prompt selectable after clipboard failure and allows a retry", async () => {
    writeText.mockRejectedValueOnce(new Error("Denied"));
    await act(async () => button("Copy pickup prompt").click());
    const prompt = duetPickupPrompt(run.agentId, run.id);
    expect(writeText).toHaveBeenCalledWith(prompt);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Select and copy");
    const manual = document.querySelector("textarea[readonly]") as HTMLTextAreaElement;
    expect(manual.value).toBe(prompt);
    act(() => manual.focus());
    expect([manual.selectionStart, manual.selectionEnd]).toEqual([0, prompt.length]);
    await act(async () => button("Try copying again").click());
    expect(writeText.mock.calls).toEqual([[prompt], [prompt]]);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("Copied to clipboard");
  });

  it("shows a manual destination, return path and recovery for a stale offer without putting work in the URL", async () => {
    const link = container.querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
    expect(link.href).toBe("https://claude.ai/duet");
    expect(link.rel).toContain("noreferrer");
    await act(async () => button("Copy pickup prompt").click());
    expect(document.body.textContent).toContain("If the tab is blocked, open claude.ai/duet");
    expect(document.body.textContent).toMatch(/return (here|to Paperclip)/i);
    expect(document.body.textContent).toMatch(/refresh Paperclip/i);
    const prompt = writeText.mock.calls[0]![0];
    expect(prompt).toContain("expired");
    expect(prompt).toContain("Never switch");
    expect(prompt).toContain("short time");
    expect(prompt).not.toContain("pendingPickup");
    await act(async () => button("Close agent setup").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(link.textContent).toContain("claude.ai/duet");
  });

  it("replaces the open prompt with run guidance when an offer loses ownership", async () => {
    const offer = { ...run, status: "running", execution: { ...run.execution, phase: "waiting_for_provider" as const } };
    act(() => root.render(<DuetRunPickup activeRun={offer} />));
    await act(async () => button("Copy pickup prompt").click());
    expect(document.querySelector('[aria-label="Setup prompt"]')).not.toBeNull();
    const nextAction = "This assignment is no longer current. Wait for the run to end or use Stop.";
    const lost = { ...offer, execution: { ...offer.execution, manualPickup: undefined, cause: "duet_assignment_unavailable", nextAction } };
    act(() => root.render(<DuetRunPickup activeRun={lost} />));
    expect(container.textContent).toContain(nextAction);
    expect(button("Copy pickup prompt")).toBeUndefined();
    expect(document.querySelector('[aria-label="Setup prompt"]')).toBeNull();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/agents/leo/runs/queued-one");
  });

  it("closes the open preview at the offer deadline without waiting for a refresh", async () => {
    vi.useFakeTimers();
    try {
      const cutoff = Date.now() + 1_000;
      const offer = { ...run, status: "running", execution: { ...run.execution, phase: "waiting_for_provider" as const,
        manualPickupExpiresAt: new Date(cutoff).toISOString(), nextAction: "Ask Claude Duet to accept this offer." } };
      act(() => root.render(<DuetRunPickup activeRun={offer} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(999); });
      await act(async () => button("Copy pickup prompt").click());
      expect(writeText).toHaveBeenCalledTimes(1);
      const preview = () => document.querySelector('[aria-label="Setup prompt"]');
      expect(preview()?.textContent).toBe(duetPickupPrompt(run.agentId, run.id));
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(button("Copy pickup prompt")).toBeUndefined();
      expect(preview()).toBeNull();
      expect(container.textContent).not.toContain(offer.execution.nextAction);
      expect(container.textContent).toContain("Refresh Paperclip");
      act(() => root.render(<DuetRunPickup activeRun={run} />));
      expect(button("Copy pickup prompt")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the offer deadline before copying when the timer is delayed", async () => {
    vi.useFakeTimers();
    try {
      const cutoff = Date.now() + 1_000;
      const offer = { ...run, status: "running", execution: { ...run.execution, phase: "waiting_for_provider" as const,
        manualPickupExpiresAt: new Date(cutoff).toISOString() } };
      act(() => root.render(<DuetRunPickup activeRun={offer} />));
      vi.setSystemTime(cutoff);
      await act(async () => button("Copy pickup prompt").click());
      expect(writeText).not.toHaveBeenCalled();
      expect(button("Copy pickup prompt")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dismisses a stale preview when work changes and ignores a late clipboard result", async () => {
    let finish!: () => void;
    writeText.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => button("Copy pickup prompt").click());
    expect(document.body.textContent).toContain("Only work on run queued-one");
    const next = { ...run, id: "queued-two" };
    act(() => root.render(<DuetRunPickup activeRun={next} />));
    await act(async () => finish());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Copied!");
    await act(async () => button("Copy pickup prompt").click());
    expect(writeText.mock.calls.at(-1)?.[0]).toBe(duetPickupPrompt(next.agentId, next.id));
    act(() => root.render(<DuetRunPickup activeRun={{ ...next, status: "cancelled" }} />));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toBe("");
  });
});
