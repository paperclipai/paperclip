import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// RAM-3346: every task-list-adjacent read must bound and order itself, so no
// UI view can fall back to the server's unbounded 500-row company list. Each
// call's option bag must carry an explicit page size and a deterministic sort.
function source(relativePath: string) {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

/** Every `issuesApi.list*` option bag in a file, as source slices. */
function issueListBags(relativePath: string): string[] {
  const text = source(relativePath);
  const bags: string[] = [];
  for (const match of text.matchAll(/issuesApi\.(?:list|listCompact)\(/g)) {
    const start = match.index!;
    // The bag runs until the next issuesApi call or a generous 700-char cap.
    const nextCall = text.indexOf("issuesApi.", start + 1);
    const end = nextCall === -1 ? Math.min(start + 700, text.length) : nextCall;
    bags.push(text.slice(start, end));
  }
  return bags;
}

const BOUNDED_VIEW_FILES = [
  "../pages/Dashboard.tsx",
  "../pages/MyIssues.tsx",
  "../components/ActivityFeed.tsx",
  "../components/CommandPalette.tsx",
  "../pages/BoardChat.tsx",
  "../components/issue-properties/IssueProperties.tsx",
  "../pages/AgentDetail.tsx",
  "../pages/AgentDetail.production.tsx",
  "../pages/Routines.tsx",
  "../pages/Routines.production.tsx",
  "../pages/apps/chat/EmailEndpointSetup.tsx",
  "../components/voice/SpekoIncomingCalls.tsx",
  "../pages/CompanyAccess.tsx",
  "../plugins/bridge-init.ts",
] as const;

describe("bounded task-list reads (RAM-3346)", () => {
  it.each([...BOUNDED_VIEW_FILES])("%s bounds and orders every issue-list read", (file) => {
    const bags = issueListBags(file);
    expect(bags.length, `${file} should read task lists`).toBeGreaterThan(0);
    for (const bag of bags) {
      expect(bag, `${file}: an issue-list read lacks a page bound\n${bag}`).toMatch(
        /limit:\s*[A-Za-z0-9_.]+/,
      );
      // Search-typeahead reads rank by relevance; spreads carry their filter
      // object's sort. Everything else needs a literal deterministic sort so
      // the bound selects a stable page.
      if (!/q:\s/.test(bag) && !/\.\.\.[A-Z_]+/.test(bag)) {
        expect(bag, `${file}: an issue-list read lacks a sort\n${bag}`).toContain('sortField: "');
      }
    }
  });

  it("keeps the plugin host list at the server maximum rather than the 500 default", () => {
    const text = source("../plugins/bridge-init.ts");
    const match = /const PLUGIN_ISSUES_LIST_LIMIT = (\d+);/.exec(text);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(500);
    expect(Number(match![1])).toBeLessThanOrEqual(1000);
  });

  it("keeps the My Tasks server filter equal to the active, unassigned statuses", async () => {
    const { MY_ISSUES_QUERY_FILTERS } = await import("../pages/MyIssues");
    expect(MY_ISSUES_QUERY_FILTERS.assigneeAgentId).toBe("null");
    expect(MY_ISSUES_QUERY_FILTERS.status).toBe("backlog,todo,in_progress,in_review,blocked");
    expect(MY_ISSUES_QUERY_FILTERS.sortField).toBe("updated");
    expect(MY_ISSUES_QUERY_FILTERS.sortDir).toBe("desc");
  });
});

// RAM-3348 finding 1: the "Last 14 days" charts need a complete count for
// the window, not a capped, `updated`-sorted recent-issues page re-bucketed
// by `createdAt`. These fail if a chart call site is ever wired back to the
// bounded `issues`/`assignedIssues` list instead of the `activity` aggregate.
const CHART_ACTIVITY_SOURCE_FILES = [
  "../pages/Dashboard.tsx",
  "../pages/AgentDetail.production.tsx",
] as const;

describe("chart inputs use the complete activity aggregate, not a bounded list page (RAM-3348)", () => {
  it.each([...CHART_ACTIVITY_SOURCE_FILES])("%s feeds PriorityChart/IssueStatusChart from `activity`", (file) => {
    const text = source(file);
    const chartCalls = [...text.matchAll(/<(PriorityChart|IssueStatusChart)\s/g)];
    expect(chartCalls.length, `${file} should render both charts`).toBeGreaterThan(0);
    for (const match of chartCalls) {
      const start = match.index!;
      const end = text.indexOf("/>", start);
      const call = text.slice(start, end === -1 ? text.length : end);
      expect(call, `${file}: ${match[1]} must be fed \`activity=\`, not a bounded \`issues=\` page\n${call}`)
        .toMatch(/\bactivity=\{/);
      expect(call, `${file}: ${match[1]} must not be fed the bounded recent-issues list\n${call}`)
        .not.toMatch(/\bissues=\{/);
    }
  });
});

// RAM-3348 finding 2: the relation picker's cycle-guard read must never share
// a query key with IssueDetail's complete-subtree read — a picker fetch
// landing on the same key would silently replace the complete list (with
// `includeBlockedBy`) with its own compact, capped page.
describe("relation picker descendants query key is distinct from the complete subtree key (RAM-3348)", () => {
  it("IssueProperties' cycle guard uses relationPickerDescendants, not listByDescendantRoot", () => {
    const text = source("../components/issue-properties/IssueProperties.tsx");
    expect(text).toContain("queryKeys.issues.relationPickerDescendants(");
    expect(text).not.toContain("queryKeys.issues.listByDescendantRoot(");
  });

  it("the two query-key builders never collide for the same company and root issue", async () => {
    const { queryKeys } = await import("./queryKeys");
    const companyId = "11111111-1111-1111-1111-111111111111";
    const rootIssueId = "22222222-2222-2222-2222-222222222222";
    const complete = queryKeys.issues.listByDescendantRoot(companyId, rootIssueId);
    const picker = queryKeys.issues.relationPickerDescendants(companyId, rootIssueId);
    expect(JSON.stringify(picker)).not.toBe(JSON.stringify(complete));
  });
});
