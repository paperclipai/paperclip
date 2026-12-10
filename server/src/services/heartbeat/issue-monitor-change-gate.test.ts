import { describe, expect, it } from "vitest";
import type { IssueExecutionMonitorTarget, MonitorTargetFingerprint } from "@paperclipai/shared";
import {
  combineMonitorCiStates,
  createForgeMonitorFingerprintProvider,
  decideMonitorGate,
  monitorTargetKey,
} from "./issue-monitor-change-gate.js";

const target: IssueExecutionMonitorTarget = { forge: "github", repo: "acme/app", pr: 7 };
const key = monitorTargetKey(target);
const now = new Date("2026-04-11T12:30:00.000Z");
const fp: MonitorTargetFingerprint = { head: "h1", state: "open", ci: "success", reviews: 2, base: "b1" };

function decide(current: Partial<MonitorTargetFingerprint>, overrides: Partial<Parameters<typeof decideMonitorGate>[0]> = {}) {
  return decideMonitorGate({
    targets: [target],
    current: { [key]: { ...fp, ...current } },
    previous: { [key]: fp },
    nextAttemptCount: 1,
    maxAttempts: null,
    timeoutAt: null,
    now,
    ...overrides,
  });
}

describe("decideMonitorGate", () => {
  it("skips when every target is unchanged", () => {
    expect(decide({})).toEqual({ action: "skip", reason: "unchanged" });
  });

  it("wakes on the first check (no stored snapshot)", () => {
    expect(decide({}, { previous: null })).toEqual({ action: "wake", reason: "first_check" });
  });

  it("wakes on the first check of a target missing from the snapshot", () => {
    expect(decide({}, { previous: { other: fp } })).toEqual({ action: "wake", reason: "first_check" });
  });

  it("wakes on the last attempt", () => {
    expect(decide({}, { nextAttemptCount: 3, maxAttempts: 3 })).toEqual({ action: "wake", reason: "last_attempt" });
  });

  it("wakes once the timeout is reached", () => {
    expect(decide({}, { timeoutAt: now.toISOString() })).toEqual({ action: "wake", reason: "timeout" });
  });

  it("wakes when the head changed", () => {
    expect(decide({ head: "h2" })).toEqual({ action: "wake", reason: "head_changed" });
  });

  it("wakes when the state changed", () => {
    expect(decide({ state: "merged" })).toEqual({ action: "wake", reason: "state_changed" });
  });

  it("wakes when CI changed", () => {
    expect(decide({ ci: "pending" })).toEqual({ action: "wake", reason: "ci_changed" });
  });

  it("wakes when reviews changed", () => {
    expect(decide({ reviews: 3 })).toEqual({ action: "wake", reason: "reviews_changed" });
  });

  it("wakes while an open target's CI is failing, even if unchanged", () => {
    const failing = { ...fp, ci: "failure" as const };
    expect(decideMonitorGate({
      targets: [target], current: { [key]: failing }, previous: { [key]: failing },
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, now,
    })).toEqual({ action: "wake", reason: "ci_failing" });
  });

  it("wakes when the base moved while CI is not pending", () => {
    expect(decide({ base: "b2" })).toEqual({ action: "wake", reason: "base_changed" });
  });

  it("skips when the base moved while CI is pending", () => {
    const pending = { ...fp, ci: "pending" as const };
    expect(decideMonitorGate({
      targets: [target], current: { [key]: { ...pending, base: "b2" } }, previous: { [key]: pending },
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, now,
    })).toEqual({ action: "skip", reason: "unchanged" });
  });
});

describe("combineMonitorCiStates", () => {
  it("combines check states with the ported rule", () => {
    expect(combineMonitorCiStates([])).toBe("none");
    expect(combineMonitorCiStates(["success", "timed_out", "pending"])).toBe("failure");
    expect(combineMonitorCiStates(["success", null])).toBe("pending");
    expect(combineMonitorCiStates(["success", "in_progress"])).toBe("pending");
    expect(combineMonitorCiStates(["success", "neutral"])).toBe("success");
  });
});

describe("createForgeMonitorFingerprintProvider", () => {
  function fakeFetch(routes: Record<string, unknown>, seen: Array<{ url: string; headers: Record<string, string> }> = []) {
    return async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      if (!(url in routes)) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => routes[url] };
    };
  }

  it("fingerprints a Forgejo pull request", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const api = "https://forge.example/api/v1/repos/acme/app";
    const provider = createForgeMonitorFingerprintProvider({
      PAPERCLIP_MONITOR_FORGEJO_TOKEN: "fj", PAPERCLIP_MONITOR_FORGEJO_BASE_URL: "https://forge.example",
    }, fakeFetch({
      [`${api}/pulls/5`]: { head: { sha: "h" }, base: { ref: "main" }, state: "closed", merged: true, comments: 2 },
      [`${api}/commits/h/status`]: { statuses: [{ status: "success" }, { status: "pending" }] },
      [`${api}/pulls/5/reviews`]: [{}, {}, {}],
      [`${api}/branches/main`]: { commit: { id: "b" } },
    }, seen));
    await expect(provider.fingerprint({ forge: "forgejo", repo: "acme/app", pr: 5, baseUrl: "https://forge.example" }))
      .resolves.toEqual({ head: "h", state: "merged", ci: "pending", reviews: 5, base: "b" });
    expect(seen[0]!.headers.Authorization).toBe("token fj");
  });

  it("fingerprints a GitHub pull request", async () => {
    const api = "https://api.github.com/repos/acme/app";
    const provider = createForgeMonitorFingerprintProvider({ PAPERCLIP_MONITOR_GITHUB_TOKEN: "gh" }, fakeFetch({
      [`${api}/pulls/7`]: { head: { sha: "h" }, base: { ref: "main" }, state: "open", merged: false, comments: 1, review_comments: 2 },
      [`${api}/commits/h/check-runs?per_page=100`]: { check_runs: [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "skipped" },
        { status: "completed", conclusion: "failure" },
      ] },
      [`${api}/pulls/7/reviews?per_page=100`]: [{}],
      [`${api}/branches/main`]: { commit: { sha: "b" } },
    }));
    await expect(provider.fingerprint(target))
      .resolves.toEqual({ head: "h", state: "open", ci: "failure", reviews: 4, base: "b" });
  });

  it("fingerprints a GitLab merge request", async () => {
    const api = "https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp";
    const provider = createForgeMonitorFingerprintProvider({}, fakeFetch({
      [`${api}/merge_requests/9`]: { sha: "h", state: "opened", target_branch: "release/1", user_notes_count: 4,
        head_pipeline: { status: "running" } },
      [`${api}/repository/branches/release%2F1`]: { commit: { id: "b" } },
    }));
    await expect(provider.fingerprint({ forge: "gitlab", repo: "group/sub/app", pr: 9 }))
      .resolves.toEqual({ head: "h", state: "open", ci: "pending", reviews: 4, base: "b" });
  });

  it("only sends a forge token to that forge's configured base URL", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const provider = createForgeMonitorFingerprintProvider({ PAPERCLIP_MONITOR_FORGEJO_TOKEN: "fj" }, fakeFetch({}, seen));
    await expect(provider.fingerprint({ forge: "forgejo", repo: "acme/app", pr: 5, baseUrl: "https://elsewhere.example" }))
      .rejects.toThrow(/404/);
    expect(seen[0]!.headers.Authorization).toBeUndefined();
  });
});
