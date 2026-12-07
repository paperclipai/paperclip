import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeHarnessBackupDeadlineExceeded, withinNativeHarnessBackupDeadline } from "./native-harness-backup-deadline.js";

describe("native harness backup deadline", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  function pendingCopy() {
    const root = mkdtempSync(join(tmpdir(), "harness-backup-deadline-"));
    roots.push(root);
    writeFileSync(join(root, "state.json"), "{}");
    return root;
  }

  it("fails a step that runs past the deadline and removes its copy when the step settles", async () => {
    const pendingRoot = pendingCopy();
    const deadline = new AbortController();
    let settle!: () => void;
    const step = vi.fn(() => new Promise<string>(resolve => { settle = () => resolve("late"); }));
    const checkpoint = withinNativeHarnessBackupDeadline(deadline.signal, step, pendingRoot);
    deadline.abort();
    await expect(checkpoint).rejects.toThrow(NativeHarnessBackupDeadlineExceeded);
    await expect(checkpoint).rejects.toThrow("native_harness_backup_deadline_exceeded");
    expect(existsSync(pendingRoot)).toBe(true);
    writeFileSync(join(pendingRoot, "late.json"), "{}");
    settle();
    await vi.waitFor(() => expect(existsSync(pendingRoot)).toBe(false));
  });

  it("fails at once without starting a step after the deadline", async () => {
    const deadline = new AbortController();
    deadline.abort();
    const step = vi.fn(async () => "copied");
    await expect(withinNativeHarnessBackupDeadline(deadline.signal, step)).rejects.toThrow(NativeHarnessBackupDeadlineExceeded);
    expect(step).not.toHaveBeenCalled();
  });

  it("returns a step that finishes in time and leaves its copy alone", async () => {
    const pendingRoot = pendingCopy();
    const deadline = new AbortController();
    await expect(withinNativeHarnessBackupDeadline(deadline.signal, async () => "saved", pendingRoot)).resolves.toBe("saved");
    deadline.abort();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(existsSync(pendingRoot)).toBe(true);
  });

  it("passes the step's own failure through", async () => {
    const failure = new Error("runner_harness_state_mismatch: checkpoint_directory_missing");
    await expect(withinNativeHarnessBackupDeadline(new AbortController().signal, async () => { throw failure; }))
      .rejects.toBe(failure);
  });
});
