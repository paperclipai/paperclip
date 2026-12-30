// @vitest-environment jsdom

import type { AttentionItem } from "@paperclipai/shared";
import { DecisionInboxColumns } from "./coordinator/DecisionInboxColumns";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionOutcome } from "../api/decisions";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";

const state = vi.hoisted(() => ({ issueStatus: "todo", queriedIssueIds: [] as string[] }));

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
  useMutation: () => ({ isPending: false, error: null, mutate: vi.fn() }),
  useQuery: ({ queryKey }: { queryKey: readonly string[] }) => queryKey[1] === "detail"
    ? {
        data: {
          id: "decision-1",
          companyId: "company-1",
          originAgentId: "agent-1",
          originIssueId: "origin-1",
          status: "open",
          targetSnapshots: { "target-1": { updatedAt: "2026-07-31T00:00:00.000Z" } },
          options: [{ id: "yes", label: "Yes", description: "Send the Globex renewal reply", effects: [
            {
              type: "create_issue",
              targetIssueId: "target-1",
              staleness: "strict",
              draft: { title: "Follow-up", parentId: "parent-1", blockedByIssueIds: ["blocker-1"] },
            },
            {
              type: "resolve_blocker",
              targetIssueId: "target-1",
              staleness: "strict",
              removeBlockedByIssueIds: ["removed-blocker-1"],
            },
          ] }],
          executions: [],
        },
        isLoading: false,
        error: null,
      }
    : { data: [], isLoading: false, error: null },
  useQueries: ({
    queries,
    combine,
  }: {
    queries: Array<{ queryKey: readonly string[] }>;
    combine?: (results: Array<{ data: { id: string; identifier: string; title: string; status: string } }>) => unknown;
  }) => {
    state.queriedIssueIds = queries.map((query) => String(query.queryKey[2]));
    const results = queries.map((query) => ({
      data: { id: String(query.queryKey[2]), identifier: "PAP-1", title: "Target", status: state.issueStatus },
    }));
    return combine ? combine(results) : results;
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PAP" } }),
}));

vi.mock("./DecisionCard", () => ({
  DecisionCard: ({ resolveIssue, decision }: { resolveIssue: (id: string) => { status: string | null } | null; decision: DecisionOutcome }) => (
    <><div data-testid="resolved-status">{resolveIssue("target-1")?.status}</div><div data-testid="decision-status">{decision.status}</div></>
  ),
}));

import { DecisionResolver, signedCancelTreePreviewIds } from "./DecisionResolver";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("DecisionResolver", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    state.issueStatus = "todo";
    state.queriedIssueIds = [];
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("derives cancel-tree previews from the signed descendant scope", () => {
    expect(signedCancelTreePreviewIds("root", { descendantIds: ["signed-child", "signed-grandchild"] }))
      .toEqual(["root", "signed-child", "signed-grandchild"]);
    expect(signedCancelTreePreviewIds("root", undefined)).toBeNull();
  });

  afterEach(() => {
    container.remove();
  });

  it("refreshes resolved target status when an issue query changes", () => {
    const root = createRoot(container);
    flushSync(() => root.render(<DecisionResolver companyId="company-1" decisionId="decision-1" />));
    expect(container.querySelector('[data-testid="resolved-status"]')?.textContent).toBe("todo");

    state.issueStatus = "done";
    flushSync(() => root.render(<DecisionResolver companyId="company-1" decisionId="decision-1" />));
    expect(container.querySelector('[data-testid="resolved-status"]')?.textContent).toBe("done");

    flushSync(() => root.unmount());
  });

  it("renders a fresh terminal record instead of an older open decision in the shared cache", () => {
    const record = { id: "decision-1", companyId: "company-1", status: "decided", options: [], targetSnapshots: {}, executions: [] } as unknown as DecisionOutcome;
    const root = createRoot(container);
    flushSync(() => root.render(<DecisionResolver companyId="company-1" decisionId="decision-1" recordedDecision={record} />));
    expect(container.querySelector('[data-testid="decision-status"]')?.textContent).toBe("decided");
    expect(state.queriedIssueIds).toEqual([]);
    flushSync(() => root.unmount());
  });

  it("loads every primary and secondary effect target", () => {
    const root = createRoot(container);
    flushSync(() => root.render(<DecisionResolver companyId="company-1" decisionId="decision-1" />));

    expect(state.queriedIssueIds).toEqual(expect.arrayContaining([
      "target-1",
      "parent-1",
      "blocker-1",
      "removed-blocker-1",
    ]));

    flushSync(() => root.unmount());
  });

  it("retains a compact choice after selecting a different inbox row", () => {
    const root = createRoot(container);
    const items = ["one", "two"].map(id => ({
      id, sourceKind: "decision", activityAt: new Date().toISOString(),
      subject: { id, kind: "decision", title: id, metadata: {} },
    } as AttentionItem));
    const show = (id: string) => flushSync(() => root.render(
      <DecisionInboxColumns groups={[{ label: "", items }]} selectedId={id}
        select={vi.fn()} settlingIds={new Set()} more={null}
        renderCard={item => <DecisionResolver companyId="company-1" decisionId={item.id} leading={<span />} />} />,
    ));
    const choice = () => container.querySelector<HTMLButtonElement>('div:not([hidden]) > [data-decision-state] [role="radio"]')!;
    show("one");
    flushSync(() => choice().click());
    expect(choice().getAttribute("aria-checked")).toBe("true");
    show("two");
    expect(choice().getAttribute("aria-checked")).toBe("false");
    show("one");
    expect(choice().getAttribute("aria-checked")).toBe("true");
    flushSync(() => root.unmount());
  });

  it("keeps the compact view's option text out of session replay", () => {
    const root = createRoot(container);
    flushSync(() => root.render(<DecisionResolver companyId="company-1" decisionId="decision-1" leading={<span>Lead</span>} />));
    expect(container.querySelector('[data-testid="decision-status"]')).toBeNull();
    expect(replayLeaks("Yes", container).recorded).toBe(false);
    expect(replayLeaks("Yes", container).rendered).toBe(true);
    flushSync(() => root.unmount());
  });
});
