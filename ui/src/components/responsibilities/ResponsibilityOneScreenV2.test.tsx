// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, ResponsibilityRecentRuns } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areaFundraising, fundraisingDetail } from "../../../storybook/fixtures/responsibilities";
import { recentRunsFixture } from "../../../storybook/fixtures/responsibility-one-screen-v2";
import { ResponsibilityOneScreenV2 } from "./ResponsibilityOneScreenV2";

const mockRecentRuns = vi.fn<() => Promise<ResponsibilityRecentRuns>>();

vi.mock("@/context/CompanyContext", () => {
  const value = { selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" } };
  return {
    useCompany: () => value,
    useOptionalCompany: () => value,
  };
});

vi.mock("@/api/responsibility-runs", () => ({
  responsibilityRunsApi: {
    recent: () => mockRecentRuns(),
  },
}));

vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({
  useRecordRoutineRunInRecents: () => vi.fn(),
}));

vi.mock("./BarModule", () => ({
  BarModule: () => null,
}));

vi.mock("./MakeRoutineDialog", () => ({
  MakeRoutineDialog: () => null,
}));

vi.mock("@/components/NewProjectDialog", () => ({
  NewProjectForm: () => null,
}));

function makeAgent(id: string, name: string): Agent {
  return { id, name } as Agent;
}

describe("ResponsibilityOneScreenV2", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    mockRecentRuns.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    container.remove();
  });

  async function renderOneScreenV2(runs: ResponsibilityRecentRuns) {
    mockRecentRuns.mockResolvedValue(runs);
    const agents = [
      makeAgent("agent-codex", "CodexCoder"),
      makeAgent("agent-cto", "CTO"),
    ];
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/responsibilities/resp-fundraising?view=one_screen_v2"]}>
            <ResponsibilityOneScreenV2
              responsibility={fundraisingDetail}
              companyId="company-1"
              agents={agents}
              agentsById={agentsById}
              areas={[areaFundraising]}
              now={new Date("2026-11-13T12:00:00Z")}
              notices={null}
              actions={{
                saveTitle: vi.fn(),
                saveDescription: vi.fn(),
                setStatus: vi.fn(),
                requestDelete: vi.fn(),
                newTask: vi.fn(),
                unlink: vi.fn(),
                unlinkingId: null,
                onProposalReviewed: vi.fn(),
              }}
              onReviewProposal={vi.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("links Recent runs rows to their task instead of the agent run", async () => {
    const fallbackRun = {
      ...recentRunsFixture.runs[0]!,
      id: "run-no-identifier",
      status: "succeeded",
      issue: {
        id: "task-uuid-without-identifier",
        identifier: null,
        title: "Investigate missing identifier fallback",
      },
    };
    await renderOneScreenV2({
      ...recentRunsFixture,
      runs: [
        recentRunsFixture.runs[0]!,
        recentRunsFixture.runs[1]!,
        fallbackRun,
      ],
    });

    const runsSection = container.querySelector('[data-section="runs"]');
    expect(runsSection).not.toBeNull();

    await vi.waitFor(() => {
      expect(runsSection?.querySelectorAll("li[data-run-id] a")).toHaveLength(3);
    });

    const liveRowLink = runsSection?.querySelector('[data-run-id="run-live"] a');
    expect(liveRowLink?.getAttribute("href")).toBe("/PAP/issues/PAP-42");

    const routineRowLink = runsSection?.querySelector('[data-run-id="run-routine"] a');
    expect(routineRowLink?.getAttribute("href")).toBe("/PAP/issues/PAP-61");

    const fallbackRowLink = runsSection?.querySelector('[data-run-id="run-no-identifier"] a');
    expect(fallbackRowLink?.getAttribute("href")).toBe("/PAP/issues/task-uuid-without-identifier");

    const allRunLinks = Array.from(runsSection?.querySelectorAll("li[data-run-id] a") ?? []);
    expect(allRunLinks).toHaveLength(3);
    for (const link of allRunLinks) {
      expect(link.getAttribute("href")).not.toContain("/runs/");
    }
  });
});
