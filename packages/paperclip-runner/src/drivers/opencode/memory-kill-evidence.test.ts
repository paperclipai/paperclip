import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startOpenCodeMemoryKillProbe } from "./memory-kill-evidence.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function memoryEvents(oomKills: number): string {
  return `low 0\nhigh 0\nmax 3\noom 1\noom_kill ${oomKills}\noom_group_kill 0\n`;
}

/** A fake /proc and cgroup v2 tree: a limited sandbox root with OpenCode in init.scope. */
async function fixture(membership = "0::/init.scope\n") {
  const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-memory-"));
  roots.push(root);
  const procRoot = join(root, "proc");
  const cgroupRoot = join(root, "cgroup");
  const scope = join(cgroupRoot, "init.scope");
  await mkdir(join(procRoot, "42"), { recursive: true });
  await mkdir(scope, { recursive: true });
  await writeFile(join(procRoot, "42", "cgroup"), membership);
  await writeFile(join(cgroupRoot, "memory.max"), "8589934592\n");
  await writeFile(join(cgroupRoot, "memory.peak"), "8400000000\n");
  await writeFile(join(scope, "memory.max"), "max\n");
  await writeFile(join(scope, "memory.events"), memoryEvents(2));
  return { paths: { procRoot, cgroupRoot }, scope };
}

describe("startOpenCodeMemoryKillProbe", () => {
  it("reports a kernel OOM kill recorded after OpenCode started, with the applying limit", async () => {
    const { paths, scope } = await fixture();
    const probe = startOpenCodeMemoryKillProbe(42, paths);
    expect(probe?.evidence()).toEqual({
      memoryKill: "not_observed", memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000,
    });
    await writeFile(join(scope, "memory.events"), memoryEvents(3));
    expect(probe?.evidence()).toEqual({
      memoryKill: "observed", memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000,
    });
  });

  it("omits the limit when no cgroup up to the root sets one", async () => {
    const { paths } = await fixture();
    await writeFile(join(paths.cgroupRoot, "memory.max"), "max\n");
    expect(startOpenCodeMemoryKillProbe(42, paths)?.evidence()).toEqual({ memoryKill: "not_observed" });
  });

  it("reports nothing without readable cgroup v2 evidence", async () => {
    const { paths, scope } = await fixture();
    expect(startOpenCodeMemoryKillProbe(7, paths)).toBeNull();
    expect(startOpenCodeMemoryKillProbe(0, paths)).toBeNull();
    const probe = startOpenCodeMemoryKillProbe(42, paths);
    await rm(join(scope, "memory.events"));
    expect(probe?.evidence()).toBeNull();
    const v1 = await fixture("4:memory:/init.scope\n");
    expect(startOpenCodeMemoryKillProbe(42, v1.paths)).toBeNull();
  });

  it("never reads outside the cgroup root", async () => {
    const { paths } = await fixture("0::/../../proc\n");
    expect(startOpenCodeMemoryKillProbe(42, paths)).toBeNull();
  });
});
