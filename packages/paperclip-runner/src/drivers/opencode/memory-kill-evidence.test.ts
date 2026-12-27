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

  it("reports which memory filled the limit at the last sample before the death", async () => {
    const { paths } = await fixture();
    const status = (name: string, rssKb: number, hwmKb = rssKb) =>
      `Name:\t${name}\nVmHWM:\t${hwmKb} kB\nVmRSS:\t${rssKb} kB\n`;
    await writeFile(join(paths.procRoot, "42", "status"), status("opencode", 7_000_000, 7_500_000));
    // Process 10 is visible but runs in another cgroup, so its memory does not use this limit.
    for (const [pid, name, rssKb] of [["7", "node", 300_000], ["8", "bun runner/../x", 900_000], ["9", "git", 100], ["10", "postgres", 50_000_000]] as const) {
      await mkdir(join(paths.procRoot, pid), { recursive: true });
      await writeFile(join(paths.procRoot, pid, "status"), status(name, rssKb));
    }
    await writeFile(join(paths.cgroupRoot, "cgroup.procs"), "7\n");
    await writeFile(join(paths.cgroupRoot, "init.scope", "cgroup.procs"), "42\n8\n9\n");
    await writeFile(join(paths.cgroupRoot, "memory.stat"), "anon 7600000000\nfile 500000000\nshmem 20000000\nshmem_thp 0\n");
    let clock = 1_000;
    const probe = startOpenCodeMemoryKillProbe(42, paths, { sampleIntervalMs: 0, now: () => clock });
    expect(probe?.evidence()).toEqual({
      memoryKill: "not_observed", memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000,
    });
    probe?.sample();
    // A killed OpenCode can stay a zombie whose status has no resident set,
    // and then disappear. Neither replaces the sample taken while it ran.
    await writeFile(join(paths.cgroupRoot, "memory.stat"), "anon 100\nfile 100\nshmem 0\n");
    await writeFile(join(paths.procRoot, "42", "status"), "Name:\topencode\nState:\tZ (zombie)\n");
    probe?.sample();
    await rm(join(paths.procRoot, "42", "status"));
    probe?.sample();
    clock = 1_750;
    expect(probe?.evidence()).toEqual({
      memoryKill: "not_observed", memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000,
      opencodeRssBytes: 7_168_000_000, opencodePeakRssBytes: 7_680_000_000,
      cgroupAnonBytes: 7_600_000_000, cgroupShmemBytes: 20_000_000, cgroupFileBytes: 500_000_000,
      // A name outside the kernel task-name vocabulary is reported as `other`.
      largestProcessName: "other", largestProcessRssBytes: 921_600_000,
      memorySampleAgeMs: 750,
    });
    probe?.stop();
  });

  it("bounds one sample to the scan limits, even with many processes in the limited cgroup", async () => {
    const { paths } = await fixture();
    await writeFile(join(paths.procRoot, "42", "status"), "Name:\topencode\nVmHWM:\t10 kB\nVmRSS:\t10 kB\n");
    // 400 processes, more than the 256-process limit; the largest is beyond it.
    const pids = Array.from({ length: 400 }, (_, index) => String(1_000 + index));
    for (const [index, pid] of pids.entries()) {
      await mkdir(join(paths.procRoot, pid), { recursive: true });
      await writeFile(join(paths.procRoot, pid, "status"), `Name:\tworker\nVmHWM:\t${index + 1} kB\nVmRSS:\t${index + 1} kB\n`);
    }
    await writeFile(join(paths.cgroupRoot, "init.scope", "cgroup.procs"), `42\n${pids.join("\n")}\n`);
    const probe = startOpenCodeMemoryKillProbe(42, paths, { sampleIntervalMs: 0 });
    const started = performance.now();
    for (let round = 0; round < 10; round++) probe?.sample();
    const perSampleMs = (performance.now() - started) / 10;
    // The scan reads 42 and the next 255 pids: the largest it can see is pid 1254.
    expect(probe?.evidence()).toMatchObject({ largestProcessName: "worker", largestProcessRssBytes: 255 * 1024 });
    // One sample at the scan limit stays far below the 1s sampling interval.
    expect(perSampleMs).toBeLessThan(100);
  });

  it("does not sample memory without a cgroup memory limit", async () => {
    const { paths } = await fixture();
    await writeFile(join(paths.cgroupRoot, "memory.max"), "max\n");
    await writeFile(join(paths.procRoot, "42", "status"), "Name:\topencode\nVmHWM:\t10 kB\nVmRSS:\t10 kB\n");
    const probe = startOpenCodeMemoryKillProbe(42, paths, { sampleIntervalMs: 0 });
    probe?.sample();
    expect(probe?.evidence()).toEqual({ memoryKill: "not_observed" });
  });

  it("never reads outside the cgroup root", async () => {
    const { paths } = await fixture("0::/../../proc\n");
    expect(startOpenCodeMemoryKillProbe(42, paths)).toBeNull();
  });
});
