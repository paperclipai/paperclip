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
