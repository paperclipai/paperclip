import { describe, expect, it } from "vitest";
import type { IssueExecutionMonitorTarget } from "@paperclipai/shared";
import { combineForgeCiStates, createForgePullRequestReader, type ForgeFetch } from "./forge-pull-request-reader.js";

type Seen = Array<{ url: string; headers: Record<string, string>; redirect: string }>;

function fakeFetch(routes: Record<string, unknown>, seen: Seen = []): ForgeFetch {
  return async (url, init) => {
    seen.push({ url, headers: init.headers, redirect: init.redirect });
    if (!(url in routes)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[url] };
  };
}

const ALLOW_ACME = {
  PAPERCLIP_MONITOR_GITHUB_REPOS: "acme/*",
  PAPERCLIP_MONITOR_GITLAB_REPOS: "group/sub/*",
  PAPERCLIP_MONITOR_FORGEJO_REPOS: "acme/*",
};

const githubTarget: IssueExecutionMonitorTarget = { forge: "github", repo: "acme/app", pr: 7 };
const github = "https://api.github.com/repos/acme/app";

function githubRoutes(overrides: Record<string, unknown> = {}) {
  return {
    [`${github}/pulls/7`]: { head: { sha: "h" }, base: { ref: "main" }, state: "open", merged: false, comments: 1, review_comments: 2 },
    [`${github}/commits/h/check-runs?per_page=100&page=1`]: { total_count: 0, check_runs: [] },
    [`${github}/commits/h/status?per_page=100&page=1`]: { total_count: 0, statuses: [] },
    [`${github}/pulls/7/reviews?per_page=100&page=1`]: [{}],
    [`${github}/branches/main`]: { commit: { sha: "b" } },
    ...overrides,
  };
}

describe("combineForgeCiStates", () => {
  it("combines check states", () => {
    expect(combineForgeCiStates([])).toBe("none");
    expect(combineForgeCiStates(["success", "timed_out", "pending"])).toBe("failure");
    expect(combineForgeCiStates(["success", null])).toBe("pending");
    expect(combineForgeCiStates(["success", "in_progress"])).toBe("pending");
    expect(combineForgeCiStates(["success", "neutral"])).toBe("success");
  });
});

describe("createForgePullRequestReader", () => {
  it("fingerprints a Forgejo pull request on the configured origin", async () => {
    const seen: Seen = [];
    const api = "https://forge.example/api/v1/repos/acme/app";
    const reader = createForgePullRequestReader({ ...ALLOW_ACME,
      PAPERCLIP_MONITOR_FORGEJO_TOKEN: "fj", PAPERCLIP_MONITOR_FORGEJO_BASE_URL: "https://forge.example/",
    }, fakeFetch({
      [`${api}/pulls/5`]: { head: { sha: "h" }, base: { ref: "main" }, state: "closed", merged: true, comments: 2 },
      [`${api}/commits/h/status?page=1&limit=50`]: { total_count: 2, statuses: [{ status: "success" }, { status: "pending" }] },
      [`${api}/pulls/5/reviews?page=1&limit=50`]: [{}, {}, {}],
      [`${api}/branches/main`]: { commit: { id: "b" } },
    }, seen));
    await expect(reader.fingerprint({ forge: "forgejo", repo: "acme/app", pr: 5 }))
      .resolves.toEqual({ head: "h", state: "merged", ci: "pending", reviews: 5, base: "b" });
    expect(seen.every((request) => request.headers.Authorization === "token fj")).toBe(true);
  });

  it("fingerprints a GitHub pull request from check runs and commit statuses", async () => {
    const reader = createForgePullRequestReader({ ...ALLOW_ACME, PAPERCLIP_MONITOR_GITHUB_TOKEN: "gh" }, fakeFetch(githubRoutes({
      [`${github}/commits/h/check-runs?per_page=100&page=1`]: { total_count: 2, check_runs: [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "skipped" },
      ] },
      [`${github}/commits/h/status?per_page=100&page=1`]: { total_count: 1, statuses: [{ state: "failure" }] },
    })));
    await expect(reader.fingerprint(githubTarget))
      .resolves.toEqual({ head: "h", state: "open", ci: "failure", reviews: 4, base: "b" });
  });

  it("sees a pending commit status when every check run passed", async () => {
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch(githubRoutes({
      [`${github}/commits/h/check-runs?per_page=100&page=1`]: { total_count: 1, check_runs: [
        { status: "completed", conclusion: "success" },
      ] },
      [`${github}/commits/h/status?per_page=100&page=1`]: { total_count: 1, statuses: [{ state: "pending" }] },
    })));
    await expect(reader.fingerprint(githubTarget)).resolves.toMatchObject({ ci: "pending" });
  });

  it("reads every page of check runs", async () => {
    const passed = Array.from({ length: 100 }, () => ({ status: "completed", conclusion: "success" }));
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch(githubRoutes({
      [`${github}/commits/h/check-runs?per_page=100&page=1`]: { total_count: 101, check_runs: passed },
      [`${github}/commits/h/check-runs?per_page=100&page=2`]: { total_count: 101, check_runs: [
        { status: "completed", conclusion: "failure" },
      ] },
    })));
    await expect(reader.fingerprint(githubTarget)).resolves.toMatchObject({ ci: "failure" });
  });

  it("fails the read when a list has more pages than the limit", async () => {
    const full = Array.from({ length: 100 }, () => ({}));
    const routes: Record<string, unknown> = githubRoutes();
    for (let page = 1; page <= 11; page += 1) routes[`${github}/pulls/7/reviews?per_page=100&page=${page}`] = full;
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch(routes));
    await expect(reader.fingerprint(githubTarget)).rejects.toThrow(/more than 10 pages/);
  });

  it("fingerprints a GitLab merge request", async () => {
    const api = "https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp";
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch({
      [`${api}/merge_requests/9`]: { sha: "h", state: "opened", target_branch: "release/1", user_notes_count: 4,
        head_pipeline: { status: "running" } },
      [`${api}/repository/branches/release%2F1`]: { commit: { id: "b" } },
    }));
    await expect(reader.fingerprint({ forge: "gitlab", repo: "group/sub/app", pr: 9 }))
      .resolves.toEqual({ head: "h", state: "open", ci: "pending", reviews: 4, base: "b" });
  });

  it("refuses to follow redirects", async () => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch(githubRoutes(), seen));
    await reader.fingerprint(githubTarget);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((request) => request.redirect === "error")).toBe(true);
  });

  it("needs an operator-configured origin for Forgejo", async () => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME, PAPERCLIP_MONITOR_FORGEJO_TOKEN: "fj" }, fakeFetch({}, seen));
    await expect(reader.fingerprint({ forge: "forgejo", repo: "acme/app", pr: 5 }))
      .rejects.toThrow(/PAPERCLIP_MONITOR_FORGEJO_BASE_URL/);
    expect(seen).toHaveLength(0);
  });

  it("ignores a host that a target tries to name", async () => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch(githubRoutes(), seen));
    await reader.fingerprint({ ...githubTarget, baseUrl: "http://169.254.169.254" } as IssueExecutionMonitorTarget);
    expect(seen.every((request) => request.url.startsWith("https://api.github.com/"))).toBe(true);
  });

  it.each([
    ["a path traversal", "acme/../../admin"],
    ["a query", "acme/app?x=1"],
    ["a host", "evil.example:80/app@x"],
    ["one segment", "app"],
  ])("rejects a repo with %s before any request", async (_label, repo) => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch({}, seen));
    await expect(reader.fingerprint({ ...githubTarget, repo })).rejects.toThrow(/invalid github target/);
    expect(seen).toHaveLength(0);
  });

  it("rejects a PR number that is not a positive integer", async () => {
    const reader = createForgePullRequestReader({ ...ALLOW_ACME }, fakeFetch({}));
    await expect(reader.fingerprint({ ...githubTarget, pr: 1.5 })).rejects.toThrow(/invalid/);
    await expect(reader.fingerprint({ ...githubTarget, pr: 0 })).rejects.toThrow(/invalid/);
  });

  it.each([
    ["a non-http scheme", "file:///etc"],
    ["credentials", "https://user:pw@forge.example"],
    ["a query", "https://forge.example?x=1"],
    ["a fragment", "https://forge.example#x"],
  ])("rejects a configured origin with %s", async (_label, baseUrl) => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME, PAPERCLIP_MONITOR_FORGEJO_BASE_URL: baseUrl }, fakeFetch({}, seen));
    await expect(reader.fingerprint({ forge: "forgejo", repo: "acme/app", pr: 5 }))
      .rejects.toThrow(/PAPERCLIP_MONITOR_FORGEJO_BASE_URL/);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["no list", {}, "acme/app"],
    ["another owner", { PAPERCLIP_MONITOR_GITHUB_REPOS: "acme/*" }, "victim/private"],
    ["an owner that only shares a prefix", { PAPERCLIP_MONITOR_GITHUB_REPOS: "acme/*" }, "acme-evil/app"],
    ["another repo of a listed owner", { PAPERCLIP_MONITOR_GITHUB_REPOS: "acme/app" }, "acme/secret"],
    ["a repo listed for another forge", { PAPERCLIP_MONITOR_FORGEJO_REPOS: "acme/app" }, "acme/app"],
  ])("sends no request for a repo the operator did not list (%s)", async (_label, env, repo) => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ PAPERCLIP_MONITOR_GITHUB_TOKEN: "gh", ...env }, fakeFetch(githubRoutes(), seen));
    await expect(reader.fingerprint({ ...githubTarget, repo })).rejects.toThrow(/not listed in PAPERCLIP_MONITOR_GITHUB_REPOS/);
    expect(seen).toHaveLength(0);
  });

  it("reads a repo listed by exact name, in any case, among other entries", async () => {
    const reader = createForgePullRequestReader(
      { PAPERCLIP_MONITOR_GITHUB_REPOS: "other/x, Acme/App\nmore/y" },
      fakeFetch(githubRoutes()),
    );
    await expect(reader.fingerprint(githubTarget)).resolves.toMatchObject({ head: "h" });
  });

  it("only sends a forge token to that forge", async () => {
    const seen: Seen = [];
    const reader = createForgePullRequestReader({ ...ALLOW_ACME, PAPERCLIP_MONITOR_FORGEJO_TOKEN: "fj" }, fakeFetch(githubRoutes(), seen));
    await reader.fingerprint(githubTarget);
    expect(seen.every((request) => request.headers.Authorization === undefined)).toBe(true);
  });
});
