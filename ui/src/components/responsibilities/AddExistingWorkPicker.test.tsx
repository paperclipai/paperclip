// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddExistingWorkPicker } from "./AddExistingWorkPicker";

const state = vi.hoisted(() => ({
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  linkResponsibility: vi.fn(),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: state.listIssues,
    listCompact: state.listCompactIssues,
  },
}));

vi.mock("@/api/responsibilities", () => ({
  responsibilitiesApi: {
    link: state.linkResponsibility,
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/api/routines", () => ({
  routinesApi: {
    list: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    list: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ open, children }: { open: boolean; children: React.ReactNode }) => (
    <div data-open={String(open)}>{open ? children : null}</div>
  ),
  PopoverAnchor: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/command", () => ({
  Command: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandInput: ({ value, onValueChange }: { value: string; onValueChange: (v: string) => void }) => (
    <input value={value} onChange={(e) => onValueChange(e.target.value)} />
  ),
  CommandList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandEmpty: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandItem: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>{children}</button>
  ),
}));

describe("AddExistingWorkPicker task search cache", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    state.listIssues.mockReset();
    state.listCompactIssues.mockReset();
    state.linkResponsibility.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("uses listCompact with AbortSignal and suppresses refetch when closed and reopened", async () => {
    state.listCompactIssues.mockResolvedValue([
      { id: "issue-1", identifier: "OPS-1", title: "Trim picker payload" },
    ]);

    const renderPicker = (open: boolean) => (
      <QueryClientProvider client={queryClient}>
        <AddExistingWorkPicker
          companyId="company-1"
          responsibilityId="resp-1"
          kind="task"
          linkedIds={new Set()}
          open={open}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPicker(true));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Trim picker payload");
      expect(container.textContent).toContain("OPS-1");
    });

    expect(state.listIssues).not.toHaveBeenCalled();
    expect(state.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(state.listCompactIssues).toHaveBeenCalledWith(
      "company-1",
      { q: undefined, limit: 20, projection: "index" },
      { signal: expect.any(AbortSignal) },
    );

    await act(async () => {
      root.render(renderPicker(false));
    });

    await act(async () => {
      root.render(renderPicker(true));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Trim picker payload");
    });

    expect(state.listCompactIssues).toHaveBeenCalledTimes(1);
  });
});
