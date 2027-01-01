import { describe, expect, it } from "vitest";
import { withNewestRuntime } from "./newest-runtime";

describe("withNewestRuntime", () => {
  it("uses the native runtime that any list reports, with work proportional to the runs", () => {
    const size = 500;
    let reads = 0;
    const counted = <T extends object>(run: T, runtimeMode: string) => Object.defineProperty(run, "runtimeMode", {
      enumerable: true,
      get: () => {
        reads += 1;
        if (reads > size * 8) throw new Error("too many runtime reads");
        return runtimeMode;
      },
    }) as T & { runtimeMode: string };
    const saved = Array.from({ length: size }, (_, index) => counted({ runId: `run-${index}` }, index % 2 ? "native" : "legacy"));
    const live = Array.from({ length: size }, (_, index) => counted({ id: `run-${index}` }, "legacy"));
    const [liveRuns, activeRun] = withNewestRuntime(saved, live, { id: "run-3", runtimeMode: "legacy" });
    expect(activeRun?.runtimeMode).toBe("native");
    expect(liveRuns?.[2]).toBe(live[2]);
    expect(reads).toBeLessThanOrEqual(size * 8);
    expect(liveRuns?.filter(run => run.runtimeMode === "native")).toHaveLength(size / 2);
  });

  it("keeps the same lists when no report is outdated", () => {
    const live = [{ id: "run-1", runtimeMode: "native" }], active = { id: "run-2", runtimeMode: "legacy" };
    const [liveRuns, activeRun] = withNewestRuntime([{ runId: "run-1", runtimeMode: "native" }], live, active);
    expect(liveRuns).toBe(live);
    expect(activeRun).toBe(active);
  });

  it("returns the same corrected run for the same report across recomputes", () => {
    const saved = [{ runId: "run-1", runtimeMode: "native" }];
    const live = { id: "run-1", runtimeMode: "legacy" }, active = { id: "run-1", runtimeMode: null };
    const [firstLive, firstActive] = withNewestRuntime(saved, [live], active);
    const [nextLive, nextActive] = withNewestRuntime([...saved], [live], active);
    expect(firstActive).toMatchObject({ id: "run-1", runtimeMode: "native" });
    expect(nextActive).toBe(firstActive);
    expect(nextLive?.[0]).toBe(firstLive?.[0]);
    expect(withNewestRuntime(saved, [{ ...live }], active)[0]?.[0]).not.toBe(firstLive?.[0]);
  });
});
