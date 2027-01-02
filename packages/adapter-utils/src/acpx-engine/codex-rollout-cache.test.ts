import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createManagedCodexRolloutCache } from "./codex-rollout-cache.js";

it.skipIf(process.platform === "win32")("keeps a rollout in memory for its owner only and expires it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-rollout-test-"));
  const original = path.join(root, "first");
  const next = path.join(root, "second");
  const foreign = path.join(root, "other");
  const expired = path.join(root, "expired");
  const filename = "rollout-fixture-test-session.jsonl";
  const owner = "company-a:agent-a:task-a";
  const otherOwner = "company-b:agent-b:task-b";
  const id = "test-session";
  vi.useFakeTimers();
  try {
    const cache = createManagedCodexRolloutCache();
    await mkdir(path.join(original, "sessions"), { recursive: true });
    await writeFile(path.join(original, "sessions", filename), "synthetic history", { mode: 0o600 });
    await cache.capture(original, owner, id);
    await rm(original, { recursive: true });
    await expect(cache.takeAndRestore(foreign, otherOwner, id)).resolves.toBe(false);
    await expect(cache.takeAndRestore(foreign, owner, "different-session")).resolves.toBe(false);
    await mkdir(next);
    await expect(cache.takeAndRestore(next, owner, id)).resolves.toBe(true);
    const restored = path.join(next, "sessions", filename);
    expect(await readFile(restored, "utf8")).toBe("synthetic history");
    expect((await lstat(restored)).isSymbolicLink()).toBe(false);
    expect((await lstat(restored)).mode & 0o777).toBe(0o600);
    await expect(cache.takeAndRestore(expired, owner, id)).resolves.toBe(false);
    await expect(cache.capture(next, owner, id)).resolves.toBe(true);
    await rm(next, { recursive: true });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await expect(cache.takeAndRestore(expired, owner, id)).resolves.toBe(false);
  } finally {
    vi.useRealTimers();
    await rm(root, { force: true, recursive: true });
  }
});

it.skipIf(process.platform === "win32")("does not capture a linked file or restore through a linked directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-rollout-test-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  const external = path.join(root, "external");
  const filename = "rollout-fixture-test-session.jsonl";
  const linked = path.join(source, "sessions", filename);
  const id = "test-session";
  const cache = createManagedCodexRolloutCache();
  try {
    await mkdir(path.dirname(linked), { recursive: true });
    await mkdir(target);
    await writeFile(external, "keep outside the cache");
    await symlink(external, linked);
    await expect(cache.capture(source, "owner", id)).resolves.toBe(false);
    await expect(cache.takeAndRestore(target, "owner", id)).resolves.toBe(false);
    await rm(linked);
    await writeFile(linked, "synthetic history");
    await cache.capture(source, "owner", id);
    await symlink(root, path.join(target, "sessions"), "dir");
    await expect(cache.takeAndRestore(target, "owner", id)).resolves.toBe(false);
    const fresh = path.join(root, "fresh");
    await mkdir(fresh);
    await expect(cache.takeAndRestore(fresh, "owner", id)).resolves.toBe(false);
    await expect(lstat(path.join(root, filename))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
