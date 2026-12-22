// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";

const apiGetMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/client", () => ({
  api: {
    get: apiGetMock,
  },
}));

import {
  COMPANY_SKILLS_AUTOCOMPLETE_STALE_TIME_MS,
  companySkillsAutocompleteQueryOptions,
} from "./companySkillsAutocompleteQuery";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function AutocompleteConsumer({ companyId }: { companyId: string | null | undefined }) {
  const query = useQuery(companySkillsAutocompleteQueryOptions(companyId));
  return <div data-testid="skills-count">{query.data?.length ?? 0}</div>;
}

describe("companySkillsAutocompleteQueryOptions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiGetMock.mockReset().mockResolvedValue([
      { id: "skill-1", key: "deploy", name: "Deploy", slug: "deploy", description: "Deploy app" },
    ]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("reuses fresh autocomplete cache across remounts and window focus, and refreshes on companySkills invalidation", async () => {
    const options = companySkillsAutocompleteQueryOptions("company-1");
    expect(options.queryKey).toEqual([...queryKeys.companySkills.list("company-1"), "autocomplete"]);
    expect(options.staleTime).toBe(COMPANY_SKILLS_AUTOCOMPLETE_STALE_TIME_MS);
    expect(options.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AutocompleteConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("1");
    });
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    expect(apiGetMock).toHaveBeenCalledWith("/companies/company-1/skills?view=autocomplete");

    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AutocompleteConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("1");
    expect(apiGetMock).toHaveBeenCalledTimes(1);

    apiGetMock.mockResolvedValueOnce([
      { id: "skill-1", key: "deploy", name: "Deploy", slug: "deploy", description: "Deploy app" },
      { id: "skill-2", key: "triage", name: "Triage", slug: "triage", description: null },
    ]);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list("company-1") });
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("2");
    });
    expect(apiGetMock).toHaveBeenCalledTimes(2);
  });

  it("disables fetching and guards queryFn when companyId is absent even without caller overrides", async () => {
    const nullOptions = companySkillsAutocompleteQueryOptions(null);
    const undefinedOptions = companySkillsAutocompleteQueryOptions(undefined);
    expect(nullOptions.queryKey).toEqual(["company-skills", "__none__", "autocomplete"]);
    expect(nullOptions.enabled).toBe(false);
    expect(undefinedOptions.enabled).toBe(false);
    expect(() => nullOptions.queryFn()).toThrow("companyId required");

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AutocompleteConsumer companyId={null} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(apiGetMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("0");
  });
});
