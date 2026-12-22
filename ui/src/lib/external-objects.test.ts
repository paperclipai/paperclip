import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { ExternalObjectSummary } from "@paperclipai/shared";
import { externalObjectsApi } from "../api/externalObjects";
import {
  EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE,
  EXTERNAL_OBJECT_SUMMARY_CACHE_MAX_ENTRIES,
  fetchIssueExternalObjectSummariesInBatches,
  fetchIssueExternalObjectSummariesWithCache,
  invalidateIssueExternalObjectSummaryCache,
} from "../hooks/useIssueExternalObjects";
import { queryKeys } from "./queryKeys";
import {
  dominantExternalObjectTone,
  externalObjectCategoryLabel,
  externalObjectDisplayStatusLabel,
  externalObjectDisplayLabel,
  externalObjectDominantCount,
  externalObjectFallbackTone,
  externalObjectIconForCategory,
  externalObjectIconForKey,
  externalObjectIconForLiveness,
  externalObjectLivenessLabel,
  externalObjectProviderLabel,
  externalObjectToneSeverity,
  externalObjectTypeLabel,
  sortExternalObjectsBySeverity,
} from "./external-objects";
import { normalizeExternalObjectHref } from "./external-object-href";

vi.mock("../api/externalObjects", () => ({
  externalObjectsApi: {
    getIssueSummaries: vi.fn(),
  },
}));

const emptySummary: ExternalObjectSummary = {
  total: 0,
  byStatusCategory: {},
  byLiveness: {},
  highestSeverity: "neutral",
  staleCount: 0,
  authRequiredCount: 0,
  unreachableCount: 0,
  objects: [],
};

describe("normalizeExternalObjectHref", () => {
  it("lowercases the host (case preserving the path) and drops query/fragment", () => {
    expect(
      normalizeExternalObjectHref("HTTPS://Github.com/Acme/Web/pull/241?token=abc#frag"),
    ).toBe("https://github.com/Acme/Web/pull/241");
  });

  it("rejects non-http(s) and userinfo-bearing URLs", () => {
    expect(normalizeExternalObjectHref("javascript:alert(1)")).toBeNull();
    expect(normalizeExternalObjectHref("ftp://example.com/file")).toBeNull();
    expect(normalizeExternalObjectHref("https://user:pass@example.com/")).toBeNull();
    expect(normalizeExternalObjectHref(null)).toBeNull();
    expect(normalizeExternalObjectHref(undefined)).toBeNull();
    expect(normalizeExternalObjectHref("not a url")).toBeNull();
  });

  it("defaults pathless URLs to /", () => {
    expect(normalizeExternalObjectHref("https://example.com")).toBe("https://example.com/");
  });
});

describe("fetchIssueExternalObjectSummariesInBatches", () => {
  afterEach(() => {
    vi.mocked(externalObjectsApi.getIssueSummaries).mockReset();
  });

  it("chunks bulk summary requests below the server validation cap and merges results", async () => {
    const issueIds = Array.from(
      { length: EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE * 2 + 3 },
      (_entry, index) => `issue-${index}`,
    );
    vi.mocked(externalObjectsApi.getIssueSummaries).mockImplementation(async (_companyId, ids) => ({
      summaries: Object.fromEntries(ids.map((id) => [id, { ...emptySummary, total: id.endsWith("-0") ? 1 : 0 }])),
    }));

    const result = await fetchIssueExternalObjectSummariesInBatches("company-1", issueIds);

    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(3);
    expect(vi.mocked(externalObjectsApi.getIssueSummaries).mock.calls.map((call) => call[1].length)).toEqual([
      EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE,
      EXTERNAL_OBJECT_SUMMARY_BATCH_SIZE,
      3,
    ]);
    expect(Object.keys(result.summaries)).toHaveLength(issueIds.length);
    expect(result.summaries["issue-0"]?.total).toBe(1);
  });
});

describe("fetchIssueExternalObjectSummariesWithCache", () => {
  afterEach(() => {
    vi.mocked(externalObjectsApi.getIssueSummaries).mockReset();
  });

  it("reuses cached per-issue summaries for growing and subset batches, coalesces in-flight calls, and clears on invalidation", async () => {
    const client = new QueryClient();
    vi.mocked(externalObjectsApi.getIssueSummaries).mockImplementation(async (_companyId, ids) => ({
      summaries: Object.fromEntries(
        ids
          .filter((id) => id !== "issue-empty")
          .map((id) => [id, { ...emptySummary, total: id === "issue-1" ? 2 : 1 }]),
      ),
    }));

    const first = await fetchIssueExternalObjectSummariesWithCache(client, "company-1", [
      "issue-1",
      "issue-empty",
    ]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(1);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledWith("company-1", [
      "issue-1",
      "issue-empty",
    ]);
    expect(first.summaries["issue-1"]?.total).toBe(2);
    expect(first.summaries["issue-empty"]).toBeUndefined();

    // Growing batch only fetches the newly added uncached issueId
    const second = await fetchIssueExternalObjectSummariesWithCache(client, "company-1", [
      "issue-1",
      "issue-2",
      "issue-empty",
    ]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(2);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenLastCalledWith("company-1", ["issue-2"]);
    expect(second.summaries["issue-1"]?.total).toBe(2);
    expect(second.summaries["issue-2"]?.total).toBe(1);
    expect(second.summaries["issue-empty"]).toBeUndefined();

    // Overlapping subset makes 0 network calls
    const third = await fetchIssueExternalObjectSummariesWithCache(client, "company-1", [
      "issue-1",
      "issue-2",
    ]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(2);
    expect(third.summaries["issue-1"]?.total).toBe(2);
    expect(third.summaries["issue-2"]?.total).toBe(1);

    // Concurrent overlapping in-flight requests coalesce shared IDs
    let resolveInFlight!: (value: { summaries: Record<string, ExternalObjectSummary> }) => void;
    vi.mocked(externalObjectsApi.getIssueSummaries).mockImplementationOnce(
      () => new Promise((resolve) => { resolveInFlight = resolve; }),
    );
    const p1 = fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-3", "issue-4"]);
    const p2 = fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-3", "issue-4", "issue-5"]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(4);
    expect(vi.mocked(externalObjectsApi.getIssueSummaries).mock.calls[2]?.[1]).toEqual(["issue-3", "issue-4"]);
    expect(vi.mocked(externalObjectsApi.getIssueSummaries).mock.calls[3]?.[1]).toEqual(["issue-5"]);
    resolveInFlight({
      summaries: {
        "issue-3": { ...emptySummary, total: 3 },
        "issue-4": { ...emptySummary, total: 4 },
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.summaries["issue-3"]?.total).toBe(3);
    expect(r2.summaries["issue-4"]?.total).toBe(4);
    expect(r2.summaries["issue-5"]?.total).toBe(1);

    // Invalidation clears the company cache
    client.setQueryData(
      queryKeys.externalObjects.issueSummaries("company-1", ["issue-1"]),
      { summaries: { "issue-1": { ...emptySummary, total: 2 } } },
    );
    await client.invalidateQueries({ queryKey: ["external-objects", "issue-summaries", "company-1"] });
    await fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-1"]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(5);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenLastCalledWith("company-1", ["issue-1"]);
    client.clear();
  });

  it("ignores pre-invalidation in-flight results on explicit refetch and bounds cached entries", async () => {
    const client = new QueryClient();
    let resolveStale!: (value: { summaries: Record<string, ExternalObjectSummary> }) => void;
    vi.mocked(externalObjectsApi.getIssueSummaries)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({
        summaries: { "issue-1": { ...emptySummary, total: 9 } },
      });

    const stalePromise = fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-1"]);
    // Explicit refetch invalidates both entries and in-flight state
    invalidateIssueExternalObjectSummaryCache(client, "company-1", ["issue-1"]);
    const freshPromise = fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-1"]);

    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(2);

    const freshResult = await freshPromise;
    expect(freshResult.summaries["issue-1"]?.total).toBe(9);

    // Late resolution of the pre-invalidation request must not overwrite the fresh cache entry
    resolveStale({ summaries: { "issue-1": { ...emptySummary, total: 1 } } });
    await stalePromise;

    const afterStale = await fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["issue-1"]);
    expect(externalObjectsApi.getIssueSummaries).toHaveBeenCalledTimes(2);
    expect(afterStale.summaries["issue-1"]?.total).toBe(9);

    // Cache bounds memory to EXTERNAL_OBJECT_SUMMARY_CACHE_MAX_ENTRIES
    vi.mocked(externalObjectsApi.getIssueSummaries).mockImplementation(async (_companyId, ids) => ({
      summaries: Object.fromEntries(ids.map((id) => [id, { ...emptySummary, total: 1 }])),
    }));
    const overflowIds = Array.from(
      { length: EXTERNAL_OBJECT_SUMMARY_CACHE_MAX_ENTRIES + 5 },
      (_, index) => `overflow-${index}`,
    );
    await fetchIssueExternalObjectSummariesWithCache(client, "company-1", overflowIds);
    const callsBeforeEvictedRead = vi.mocked(externalObjectsApi.getIssueSummaries).mock.calls.length;
    await fetchIssueExternalObjectSummariesWithCache(client, "company-1", ["overflow-0"]);
    expect(vi.mocked(externalObjectsApi.getIssueSummaries).mock.calls.length).toBe(callsBeforeEvictedRead + 1);
    client.clear();
  });
});

describe("external-objects helpers", () => {
  it("labels categories with copy from the UX spec", () => {
    expect(externalObjectCategoryLabel("auth_required")).toBe("Authorization required");
    expect(externalObjectCategoryLabel("succeeded")).toBe("Succeeded");
    expect(externalObjectCategoryLabel("unknown")).toBe("Not yet resolved");
  });

  it("labels liveness states with non-tech copy", () => {
    expect(externalObjectLivenessLabel("stale")).toBe("Stale");
    expect(externalObjectLivenessLabel("auth_required")).toBe("Requires auth");
    expect(externalObjectLivenessLabel("fresh")).toBe("Fresh");
  });

  it("falls back to a humanised label for unknown providers and types", () => {
    expect(externalObjectProviderLabel("github")).toBe("GitHub");
    expect(externalObjectProviderLabel("hubspot_marketing")).toBe("Hubspot Marketing");
    expect(externalObjectProviderLabel(null)).toBe("External");
    expect(externalObjectTypeLabel("workflow_run")).toBe("workflow run");
    expect(externalObjectTypeLabel("url_link")).toBe("URL");
    expect(externalObjectTypeLabel(null)).toBe("object");
  });

  it("labels generic URL link objects as URL", () => {
    expect(externalObjectDisplayLabel("url", "link")).toBe("URL");
    expect(externalObjectDisplayLabel("url", "link", "Canonical URL")).toBe("Canonical URL");
    expect(externalObjectDisplayLabel("github", "pull_request")).toBe("GitHub pull request");
  });

  it("labels unresolved known objects as not refreshed while preserving generic URL copy", () => {
    expect(
      externalObjectDisplayStatusLabel({
        providerKey: "github",
        objectType: "pull_request",
        statusCategory: "unknown",
        liveness: "unknown",
      }),
    ).toBe("Not yet refreshed");
    expect(
      externalObjectDisplayStatusLabel({
        providerKey: "url",
        objectType: "link",
        statusCategory: "unknown",
        liveness: "unknown",
      }),
    ).toBe("Not yet resolved");
    expect(
      externalObjectDisplayStatusLabel({
        providerKey: "github",
        objectType: "pull_request",
        statusCategory: "unknown",
        liveness: "fresh",
      }),
    ).toBe("Status unavailable");
    expect(
      externalObjectDisplayStatusLabel({
        providerKey: "github",
        objectType: "pull_request",
        statusCategory: "open",
        liveness: "fresh",
        statusLabel: "Open",
      }),
    ).toBe("Open");
  });

  it("orders tones from danger down to muted", () => {
    expect(externalObjectToneSeverity("danger")).toBeGreaterThan(externalObjectToneSeverity("warning"));
    expect(externalObjectToneSeverity("warning")).toBeGreaterThan(externalObjectToneSeverity("info"));
    expect(externalObjectToneSeverity("info")).toBeGreaterThan(externalObjectToneSeverity("success"));
    expect(externalObjectToneSeverity("success")).toBeGreaterThan(externalObjectToneSeverity("muted"));
    expect(externalObjectToneSeverity(null)).toBe(0);
    expect(externalObjectToneSeverity("nonsense")).toBe(0);
  });

  it("maps every spec category to a fallback tone", () => {
    expect(externalObjectFallbackTone("failed")).toBe("danger");
    expect(externalObjectFallbackTone("waiting")).toBe("warning");
    expect(externalObjectFallbackTone("running")).toBe("info");
    expect(externalObjectFallbackTone("succeeded")).toBe("success");
    expect(externalObjectFallbackTone("auth_required")).toBe("warning");
    expect(externalObjectFallbackTone("unreachable")).toBe("danger");
  });

  it("returns the spec lucide icon names for every category", () => {
    expect(externalObjectIconForCategory("succeeded").displayName ?? "").toMatch(/CheckCircle2|Check/);
    expect(externalObjectIconForCategory("failed").displayName ?? "").toMatch(/XCircle|X/);
    expect(externalObjectIconForCategory("auth_required").displayName ?? "").toMatch(/KeyRound|Key/);
    expect(externalObjectIconForCategory("unreachable").displayName ?? "").toMatch(/CloudOff|Cloud/);
    expect(externalObjectIconForCategory("running").displayName ?? "").toMatch(/Loader2|Loader/);
  });

  it("maps provider-controlled icon keys through host-owned icons", () => {
    expect(externalObjectIconForKey("github")?.displayName ?? "").toMatch(/Github/i);
    expect(externalObjectIconForKey("git-pull-request")?.displayName ?? "").toMatch(/GitPullRequest/i);
    expect(externalObjectIconForKey("git-merge-queue")?.displayName ?? "").toMatch(/GitPullRequestArrow/i);
    expect(externalObjectIconForKey("unknown-provider-icon")).toBeNull();
  });

  it("returns a liveness warning icon only for problem liveness states", () => {
    expect(externalObjectIconForLiveness("rate_limited")?.displayName ?? "").toMatch(/AlertCircle|CircleAlert|Alert/);
    expect(externalObjectIconForLiveness("unreachable")?.displayName ?? "").toMatch(/CloudOff|Cloud/);
    expect(externalObjectIconForLiveness("auth_required")?.displayName ?? "").toMatch(/KeyRound|Key/);
    expect(externalObjectIconForLiveness("fresh")).toBeNull();
    expect(externalObjectIconForLiveness("unknown")).toBeNull();
    expect(externalObjectIconForLiveness("stale")).toBeNull();
  });

  it("sorts items by severity first, preserving insertion order within a tone", () => {
    const items = [
      { id: "a", statusTone: "info", providerKey: "github", objectType: "pull_request", displayTitle: null, statusCategory: "running", liveness: "fresh", isTerminal: false },
      { id: "b", statusTone: "danger", providerKey: "ci", objectType: "deployment", displayTitle: null, statusCategory: "failed", liveness: "fresh", isTerminal: false },
      { id: "c", statusTone: "warning", providerKey: "hubspot", objectType: "lead", displayTitle: null, statusCategory: "waiting", liveness: "fresh", isTerminal: false },
      { id: "d", statusTone: "danger", providerKey: "github", objectType: "issue", displayTitle: null, statusCategory: "blocked", liveness: "fresh", isTerminal: false },
    ] as const;
    const sorted = sortExternalObjectsBySeverity(items as never);
    expect(sorted.map((item) => item.id)).toEqual(["b", "d", "c", "a"]);
  });

  it("hides the rollup when every item is in a muted tone", () => {
    const summary = {
      total: 2,
      byStatusCategory: { closed: 2 },
      byLiveness: { fresh: 2 },
      highestSeverity: "muted" as const,
      staleCount: 0,
      authRequiredCount: 0,
      unreachableCount: 0,
      objects: [
        { id: "a", providerKey: "x", objectType: "y", displayTitle: null, statusCategory: "closed" as const, statusTone: "muted" as const, liveness: "fresh" as const, isTerminal: true },
        { id: "b", providerKey: "x", objectType: "y", displayTitle: null, statusCategory: "closed" as const, statusTone: "muted" as const, liveness: "fresh" as const, isTerminal: true },
      ],
    };
    expect(dominantExternalObjectTone(summary)).toBeNull();
    expect(externalObjectDominantCount(summary)).toBe(0);
  });

  it("counts only the dominant-severity items in the rollup", () => {
    const summary = {
      total: 5,
      byStatusCategory: { failed: 3, succeeded: 2 },
      byLiveness: { fresh: 5 },
      highestSeverity: "danger" as const,
      staleCount: 0,
      authRequiredCount: 0,
      unreachableCount: 0,
      objects: [
        { id: "a", providerKey: "ci", objectType: "deployment", displayTitle: null, statusCategory: "failed" as const, statusTone: "danger" as const, liveness: "fresh" as const, isTerminal: false },
        { id: "b", providerKey: "ci", objectType: "deployment", displayTitle: null, statusCategory: "failed" as const, statusTone: "danger" as const, liveness: "fresh" as const, isTerminal: false },
        { id: "c", providerKey: "ci", objectType: "deployment", displayTitle: null, statusCategory: "failed" as const, statusTone: "danger" as const, liveness: "fresh" as const, isTerminal: false },
        { id: "d", providerKey: "github", objectType: "pull_request", displayTitle: null, statusCategory: "succeeded" as const, statusTone: "success" as const, liveness: "fresh" as const, isTerminal: true },
        { id: "e", providerKey: "github", objectType: "pull_request", displayTitle: null, statusCategory: "succeeded" as const, statusTone: "success" as const, liveness: "fresh" as const, isTerminal: true },
      ],
    };
    expect(dominantExternalObjectTone(summary)).toBe("danger");
    expect(externalObjectDominantCount(summary)).toBe(3);
  });
});
