// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";
import {
  COMPANY_USER_DIRECTORY_STALE_TIME_MS,
  companyUserDirectoryQueryOptions,
} from "./companyUserDirectoryQuery";

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn(),
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function DirectoryConsumer({
  companyId,
  enabled,
}: {
  companyId: string | null | undefined;
  enabled?: boolean;
}) {
  const query = useQuery(companyUserDirectoryQueryOptions(companyId, enabled === undefined ? undefined : { enabled }));
  return <div>{query.data?.users.map((entry) => entry.user?.name ?? entry.principalId).join(",") ?? "EMPTY"}</div>;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("companyUserDirectoryQueryOptions", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
  });

  it("reuses cached user directory across remounts within the stale window", async () => {
    vi.mocked(accessApi.listUserDirectory).mockResolvedValue({
      users: [{ principalId: "user-1", user: { id: "user-1", email: null, name: "Alice", image: null } }],
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DirectoryConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("Alice");

    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><div /></QueryClientProvider>);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DirectoryConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("Alice");
    expect(companyUserDirectoryQueryOptions("company-1").staleTime).toBe(COMPANY_USER_DIRECTORY_STALE_TIME_MS);
    expect(companyUserDirectoryQueryOptions("company-1").refetchOnWindowFocus).toBeUndefined();
  });

  it("does not fetch when companyId is absent or disabled and guards direct queryFn execution", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DirectoryConsumer companyId={null} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(accessApi.listUserDirectory).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DirectoryConsumer companyId="company-1" enabled={false} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(accessApi.listUserDirectory).not.toHaveBeenCalled();

    const opts = companyUserDirectoryQueryOptions(undefined);
    expect(() =>
      opts.queryFn?.({
        queryKey: opts.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      }),
    ).toThrow("companyId is required");
  });

  it("refetches after cache invalidation", async () => {
    vi.mocked(accessApi.listUserDirectory)
      .mockResolvedValueOnce({ users: [{ principalId: "user-1", user: { id: "user-1", email: null, name: "Alice", image: null } }] } as never)
      .mockResolvedValueOnce({ users: [{ principalId: "user-1", user: { id: "user-1", email: null, name: "Bob", image: null } }] } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DirectoryConsumer companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.textContent).toBe("Alice");

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory("company-1") });
    });
    await flush();

    expect(accessApi.listUserDirectory).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("Bob");
  });
});
