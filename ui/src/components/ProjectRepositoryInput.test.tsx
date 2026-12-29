// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { shouldToastMutationError } from "@/lib/query-client";
import {
  repositoryOptionsKey,
  useProjectRepositoryOptions,
  useRefreshProjectRepositoryOptions,
} from "./ProjectRepositoryInput";

vi.mock("@/api/projects", () => ({
  projectsApi: {
    repositoryOptions: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useRefreshProjectRepositoryOptions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("cancels competing normal repository queries so an older response finishing last cannot overwrite refreshed repos", async () => {
    const initialList = {
      repositories: [
        {
          id: "1",
          fullName: "cryppadotta/existing",
          url: "https://github.com/cryppadotta/existing",
          private: true,
          connections: ["Cryppadotta GitHub"],
        },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    };
    const refreshedList = {
      repositories: [
        ...initialList.repositories,
        {
          id: "2",
          fullName: "cryppadotta/paperclip-ceo",
          url: "https://github.com/cryppadotta/paperclip-ceo",
          private: true,
          connections: ["Cryppadotta GitHub"],
        },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    };

    const competingRead = createDeferred<typeof initialList>();
    const refreshCall = createDeferred<typeof refreshedList>();

    vi.mocked(projectsApi.repositoryOptions)
      .mockResolvedValueOnce(initialList)
      .mockImplementationOnce((_companyId, opts) => {
        expect(opts).toEqual({ refresh: true });
        return refreshCall.promise;
      })
      .mockImplementationOnce((_companyId, opts) => {
        expect(opts).toBeUndefined();
        return competingRead.promise;
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let triggerRefresh!: () => void;
    function Harness() {
      const query = useProjectRepositoryOptions("company-1");
      const { refresh } = useRefreshProjectRepositoryOptions("company-1");
      triggerRefresh = refresh;
      return (
        <div data-testid="repos">
          {(query.data?.repositories ?? []).map((repo) => repo.fullName).join(",")}
        </div>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Harness />
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        expect(container.textContent).toBe("cryppadotta/existing");
      });

      // Start explicit refresh.
      await act(async () => {
        triggerRefresh();
      });

      // Simulate a socket reconnect triggering a competing normal query while refresh is in flight.
      const refetchPromise = queryClient.refetchQueries({
        queryKey: repositoryOptionsKey("company-1"),
      });

      // Explicit refresh resolves first with the new repository.
      await act(async () => {
        refreshCall.resolve(refreshedList);
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect(container.textContent).toBe("cryppadotta/existing,cryppadotta/paperclip-ceo");
      });

      // Competing older normal query resolves AFTER refresh succeeded — it must NOT overwrite the refreshed list.
      await act(async () => {
        competingRead.resolve(initialList);
        await refetchPromise;
      });

      expect(container.textContent).toBe("cryppadotta/existing,cryppadotta/paperclip-ceo");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("opts into the shared mutation error toast when refresh fails", async () => {
    const toastedErrors: Array<{ message: string; shouldToast: boolean }> = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      mutationCache: new MutationCache({
        onError: (error, _variables, _context, mutation) => {
          toastedErrors.push({
            message: error instanceof Error ? error.message : String(error),
            shouldToast: shouldToastMutationError(error, mutation, false),
          });
        },
      }),
    });

    vi.mocked(projectsApi.repositoryOptions)
      .mockResolvedValueOnce({
        repositories: [],
        connectionCount: 1,
        failedConnectionCount: 0,
      })
      .mockRejectedValueOnce(new Error("GitHub API unavailable"));

    let triggerRefresh!: () => void;
    function Harness() {
      useProjectRepositoryOptions("company-1");
      const { refresh } = useRefreshProjectRepositoryOptions("company-1");
      triggerRefresh = refresh;
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Harness />
          </QueryClientProvider>,
        );
      });

      await act(async () => {
        triggerRefresh();
      });

      await vi.waitFor(() => {
        expect(toastedErrors).toEqual([
          { message: "GitHub API unavailable", shouldToast: true },
        ]);
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
