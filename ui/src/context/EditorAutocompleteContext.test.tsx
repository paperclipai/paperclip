// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  listSkills: vi.fn(),
  listRoutines: vi.fn(),
  listAutocompleteRoutines: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { get: mocks.apiGet } }));
vi.mock("../api/companySkills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/companySkills")>();
  return {
    ...actual,
    companySkillsApi: {
      ...actual.companySkillsApi,
      list: mocks.listSkills,
    },
  };
});
vi.mock("../api/routines", () => ({
  routinesApi: {
    list: mocks.listRoutines,
    listAutocomplete: mocks.listAutocompleteRoutines,
  },
}));
vi.mock("./CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));

import { queryKeys } from "../lib/queryKeys";
import { EditorAutocompleteProvider, useEditorAutocomplete } from "./EditorAutocompleteContext";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("EditorAutocompleteProvider", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.apiGet.mockReset().mockResolvedValue([
      { id: "skill-1", key: "deploy", name: "Deploy", slug: "deploy", description: "Deploy to production" },
    ]);
    mocks.listSkills.mockReset().mockResolvedValue([]);
    mocks.listRoutines.mockReset().mockResolvedValue([]);
    mocks.listAutocompleteRoutines.mockReset().mockResolvedValue([
      { id: "routine-1", title: "Nightly", status: "active" },
      { id: "routine-2", title: "Old", status: "archived" },
    ]);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("does not read skills or routines until an editor asks for slash commands", async () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <EditorAutocompleteProvider>
            <p>Mine inbox without an editor</p>
          </EditorAutocompleteProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mocks.apiGet).not.toHaveBeenCalled();
    expect(mocks.listSkills).not.toHaveBeenCalled();
    expect(mocks.listRoutines).not.toHaveBeenCalled();
    expect(mocks.listAutocompleteRoutines).not.toHaveBeenCalled();
  });

  it("reads lightweight autocomplete skills and routines under dedicated sub-keys with 5m staleTime and no window-focus refetch", async () => {
    const fullSkillsEntry = [
      { id: "skill-1", key: "deploy", name: "Deploy", slug: "deploy", description: "Full shape", attachedAgentCount: 4 },
    ];
    queryClient.setQueryData(queryKeys.companySkills.list("company-1"), fullSkillsEntry);

    const fullListEntry = [{ id: "routine-1", title: "Nightly", status: "active", description: "Full shape", triggers: [] }];
    queryClient.setQueryData(queryKeys.routines.list("company-1"), fullListEntry);

    const seen: string[][] = [];
    let latestSkillCommand: Record<string, unknown> | undefined;
    function Editor() {
      const { slashCommands } = useEditorAutocomplete();
      seen.push(slashCommands.map((command) => command.id));
      latestSkillCommand = slashCommands.find((command) => command.kind === "skill") as Record<string, unknown> | undefined;
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <EditorAutocompleteProvider>
            <Editor />
            <Editor />
          </EditorAutocompleteProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["skill:skill-1", "routine:routine-1"]));
    expect(mocks.apiGet).toHaveBeenCalledTimes(1);
    expect(mocks.apiGet).toHaveBeenCalledWith("/companies/company-1/skills?view=autocomplete");
    expect(mocks.listSkills).not.toHaveBeenCalled();
    expect(mocks.listAutocompleteRoutines).toHaveBeenCalledTimes(1);
    expect(mocks.listAutocompleteRoutines).toHaveBeenCalledWith("company-1");
    expect(mocks.listRoutines).not.toHaveBeenCalled();
    expect(latestSkillCommand).toEqual({
      id: "skill:skill-1",
      kind: "skill",
      skillId: "skill-1",
      key: "deploy",
      name: "Deploy",
      slug: "deploy",
      description: "Deploy to production",
      href: "skill://skill-1?s=deploy",
      aliases: ["deploy", "Deploy", "deploy"],
    });

    // Full CompanySkillListItem[] and RoutineListItem[] cache entries are untouched
    expect(queryClient.getQueryData(queryKeys.companySkills.list("company-1"))).toEqual(fullSkillsEntry);
    expect(queryClient.getQueryData(queryKeys.routines.list("company-1"))).toEqual(fullListEntry);

    // Dedicated autocomplete keys and cache options (5m staleTime, refetchOnWindowFocus: false)
    const routinesQuery = queryClient.getQueryCache().find({
      queryKey: ["editor-autocomplete", "routines", "company-1"],
      exact: true,
    });
    expect(routinesQuery).toBeDefined();
    expect(routinesQuery?.observers[0]?.options.staleTime).toBe(5 * 60_000);
    expect(routinesQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    const skillsQuery = queryClient.getQueryCache().find({
      queryKey: [...queryKeys.companySkills.list("company-1"), "autocomplete"],
      exact: true,
    });
    expect(skillsQuery).toBeDefined();
    expect(skillsQuery?.observers[0]?.options.staleTime).toBe(5 * 60_000);
    expect(skillsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    // Prefix invalidation on queryKeys.companySkills.list(companyId) refreshes skills autocomplete
    mocks.apiGet.mockResolvedValueOnce([
      { id: "skill-1", key: "deploy", name: "Deploy", slug: "deploy", description: "Deploy to production" },
      { id: "skill-2", key: "triage", name: "Triage", slug: "triage", description: null },
    ]);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list("company-1") });
    });
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["skill:skill-1", "skill:skill-2", "routine:routine-1"]));
    expect(mocks.apiGet).toHaveBeenCalledTimes(2);

    // Routine-run live invalidations (["routines"] or queryKeys.routines.list) must NOT refetch routines autocomplete
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["routines"] });
      await queryClient.invalidateQueries({ queryKey: queryKeys.routines.list("company-1") });
    });
    await flush();
    expect(mocks.listAutocompleteRoutines).toHaveBeenCalledTimes(1);

    // Mounting a new editor after the 5-minute staleTime window refreshes routines autocomplete
    const cachedRoutinesQuery = queryClient.getQueryCache().find({
      queryKey: ["editor-autocomplete", "routines", "company-1"],
      exact: true,
    });
    expect(cachedRoutinesQuery).toBeDefined();
    cachedRoutinesQuery!.setState({
      ...cachedRoutinesQuery!.state,
      dataUpdatedAt: Date.now() - 5 * 60_000 - 1,
    });
    mocks.listAutocompleteRoutines.mockResolvedValueOnce([
      { id: "routine-1", title: "Nightly", status: "active" },
      { id: "routine-3", title: "Weekly", status: "active" },
    ]);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <EditorAutocompleteProvider>
            <Editor />
            <Editor key="remounted" />
          </EditorAutocompleteProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() =>
      expect(seen.at(-1)).toEqual(["skill:skill-1", "skill:skill-2", "routine:routine-1", "routine:routine-3"]),
    );
    expect(mocks.listAutocompleteRoutines).toHaveBeenCalledTimes(2);
  });
});
