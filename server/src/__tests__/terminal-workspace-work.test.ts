import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerTerminalWorkspaceWork,
  TERMINAL_WORKSPACE_BACKSTOP_MS,
} from "../services/terminal-workspace-work.js";

const COOLDOWN_MS = 30_000;
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

type RegisteredTask = {
  run: (signal: AbortSignal) => Promise<unknown>;
  hasPending: () => Promise<boolean>;
  onSettled?: (hints?: ReadonlySet<string>) => void;
  nextRunAt: () => number | null;
};

function createHarness(options: {
  sweep?: (
    limit?: number,
    signal?: AbortSignal,
    opts?: { compact?: boolean; allowRemoteDeliveryChecks?: boolean; targets?: { workspaceIds: string[]; issueIds: string[] } },
  ) => Promise<{ checked: number }>;
  hasContinuation?: () => boolean;
  nextSweepAt?: () => Promise<number | null>;
}) {
  let captured: RegisteredTask | null = null;
  const fakeCoordinator = {
    register: (_queue: string, task: RegisteredTask) => {
      captured = task;
      return { ready: Promise.resolve(null), wake: vi.fn(), stop: vi.fn(async () => {}) };
    },
  } as unknown as Parameters<typeof registerTerminalWorkspaceWork>[0];

  const sweepTerminalWorkspaces = vi.fn(
    options.sweep ?? (async () => ({ checked: 0 })),
  );
  const hasTerminalWorkspaceSweepContinuation = vi.fn(
    options.hasContinuation ?? (() => false),
  );
  const nextTerminalWorkspaceSweepAt = vi.fn(
    options.nextSweepAt ?? (async () => null),
  );

  const worker = registerTerminalWorkspaceWork(
    fakeCoordinator,
    {
      sweepTerminalWorkspaces,
      hasTerminalWorkspaceSweepContinuation,
      nextTerminalWorkspaceSweepAt,
    },
    () => true,
  );

  if (!captured) throw new Error("Task was not registered");
  const task: RegisteredTask = captured;
  const runCycle = async () => {
    await task.run(new AbortController().signal);
    await task.hasPending();
  };

  return {
    worker,
    task,
    runCycle,
    sweepTerminalWorkspaces,
    hasTerminalWorkspaceSweepContinuation,
    nextTerminalWorkspaceSweepAt,
  };
}

describe("registerTerminalWorkspaceWork", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("paces the next rotation page 30s after a slow page finishes", async () => {
    let continuing = true;
    const h = createHarness({
      sweep: async () => {
        vi.advanceTimersByTime(5_000);
        return { checked: 50 };
      },
      hasContinuation: () => continuing,
    });

    await h.runCycle();
    const firstFinishedAt = Date.now();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(1);
    expect(h.task.nextRunAt()).toBe(firstFinishedAt + COOLDOWN_MS);

    vi.advanceTimersByTime(COOLDOWN_MS - 1);
    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(1);
    expect(h.task.nextRunAt()).toBe(firstFinishedAt + COOLDOWN_MS);

    vi.advanceTimersByTime(1);
    continuing = false;
    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.task.nextRunAt()).toBeNull();
  });

  it("resets the backstop window when a multi-page rotation taking over an hour finishes", async () => {
    let continuing = true;
    let page = 0;
    const h = createHarness({
      sweep: async () => {
        page += 1;
        if (page === 1) {
          vi.advanceTimersByTime(100);
        } else {
          h.task.onSettled?.();
          vi.advanceTimersByTime(TERMINAL_WORKSPACE_BACKSTOP_MS + 10 * 60 * 1000);
          continuing = false;
        }
        return { checked: 50 };
      },
      hasContinuation: () => continuing,
      nextSweepAt: async () => null,
    });

    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(COOLDOWN_MS);
    await h.runCycle();
    const rotationFinishedAt = Date.now();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.task.nextRunAt()).toBe(rotationFinishedAt + TERMINAL_WORKSPACE_BACKSTOP_MS);

    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.task.nextRunAt()).toBe(rotationFinishedAt + TERMINAL_WORKSPACE_BACKSTOP_MS);
  });

  it("becomes quiet when no continuation or pending work remains", async () => {
    const h = createHarness({
      hasContinuation: () => false,
      nextSweepAt: async () => null,
    });

    await h.runCycle();
    expect(h.task.nextRunAt()).toBeNull();
    expect(h.worker.hasUnrecoveredWork()).toBe(false);
  });

  it("runs targeted hints promptly during rotation cooldown without triggering an early rotation page", async () => {
    const h = createHarness({
      sweep: async () => {
        vi.advanceTimersByTime(5_000);
        return { checked: 50 };
      },
      hasContinuation: () => true,
    });

    await h.runCycle();
    const pageFinishedAt = Date.now();
    expect(h.task.nextRunAt()).toBe(pageFinishedAt + COOLDOWN_MS);

    vi.advanceTimersByTime(10_000);
    const hintAt = Date.now();
    h.task.onSettled?.(new Set([`workspace:${WORKSPACE_ID}`]));
    await h.task.hasPending();
    expect(h.task.nextRunAt()).toBe(hintAt);

    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.sweepTerminalWorkspaces).toHaveBeenNthCalledWith(
      2,
      50,
      expect.any(AbortSignal),
      {
        compact: true,
        allowRemoteDeliveryChecks: true,
        targets: { workspaceIds: [WORKSPACE_ID], issueIds: [] },
      },
    );
    expect(h.task.nextRunAt()).toBe(pageFinishedAt + COOLDOWN_MS);
  });

  it("measures the backstop window from completion for a single-page rotation", async () => {
    const h = createHarness({
      sweep: async () => {
        h.task.onSettled?.();
        vi.advanceTimersByTime(5_000);
        return { checked: 10 };
      },
      hasContinuation: () => false,
      nextSweepAt: async () => null,
    });

    await h.runCycle();
    const finishedAt = Date.now();
    expect(h.task.nextRunAt()).toBe(finishedAt + TERMINAL_WORKSPACE_BACKSTOP_MS);
  });

  it("keeps the 30s rotation page cooldown active when a multi-page rotation passes the backstop deadline mid-rotation", async () => {
    let continuing = true;
    let page = 0;
    const h = createHarness({
      sweep: async () => {
        page += 1;
        if (page === 1) {
          vi.advanceTimersByTime(100);
        } else if (page === 2) {
          h.task.onSettled?.();
          vi.advanceTimersByTime(TERMINAL_WORKSPACE_BACKSTOP_MS + 10 * 60 * 1000);
        } else {
          vi.advanceTimersByTime(5_000);
          continuing = false;
        }
        return { checked: 50 };
      },
      hasContinuation: () => continuing,
      nextSweepAt: async () => null,
    });

    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(COOLDOWN_MS);
    await h.runCycle();
    const secondPageFinishedAt = Date.now();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.task.nextRunAt()).toBe(secondPageFinishedAt + COOLDOWN_MS);

    vi.advanceTimersByTime(COOLDOWN_MS - 1);
    await h.runCycle();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(2);
    expect(h.task.nextRunAt()).toBe(secondPageFinishedAt + COOLDOWN_MS);

    vi.advanceTimersByTime(1);
    await h.runCycle();
    const rotationFinishedAt = Date.now();
    expect(h.sweepTerminalWorkspaces).toHaveBeenCalledTimes(3);
    expect(h.task.nextRunAt()).toBe(rotationFinishedAt + TERMINAL_WORKSPACE_BACKSTOP_MS);
  });
});
