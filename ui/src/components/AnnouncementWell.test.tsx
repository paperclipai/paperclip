// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { AnnouncementWell, useOnboardingInProgress } from "./AnnouncementWell";
import { GitHubStarPrompt, STAR_PROMPT_SEEN_KEY } from "./GitHubStarPrompt";

const issuesApiMock = vi.hoisted(() => ({
  list: vi.fn(),
  listCompact: vi.fn(),
}));
const accountState = vi.hoisted(() => ({ userId: "user-1" as string | null, settled: true }));
const companyState = vi.hoisted(() => ({ selectedCompanyId: "company-1" as string | null, loading: false }));
const dialogState = vi.hoisted(() => ({ onboardingOpen: false }));
const useAnnouncementMock = vi.hoisted(() => vi.fn(() => ({ announcement: null, dismiss: vi.fn() })));

vi.mock("@/api/issues", () => ({ issuesApi: issuesApiMock }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => accountState }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => companyState }));
vi.mock("@/context/DialogContext", () => ({ useDialogState: () => dialogState }));
vi.mock("@/context/ToastContext", () => ({
  useOptionalToastActions: () => null,
  useOptionalToastState: () => [],
}));
vi.mock("@/hooks/useAnnouncement", () => ({ useAnnouncement: useAnnouncementMock }));
vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/issues" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("onboarding first-task gating in AnnouncementWell and GitHubStarPrompt", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    issuesApiMock.list.mockReset();
    issuesApiMock.listCompact.mockReset();
    useAnnouncementMock.mockClear();
    accountState.userId = "user-1";
    accountState.settled = true;
    companyState.selectedCompanyId = "company-1";
    companyState.loading = false;
    dialogState.onboardingOpen = false;
    window.localStorage.clear();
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

  it("uses compact index projection for useOnboardingInProgress and flips false once onboarding completes", async () => {
    issuesApiMock.listCompact.mockResolvedValueOnce([
      { id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "in_progress" },
    ]);
    let inProgress = false;
    function Probe() {
      inProgress = useOnboardingInProgress("company-1");
      return null;
    }
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>);
    });
    expect(issuesApiMock.list).not.toHaveBeenCalled();
    expect(issuesApiMock.listCompact).toHaveBeenCalledWith(
      "company-1",
      { originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, projection: "index", limit: 1 },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(inProgress).toBe(true);

    issuesApiMock.listCompact.mockResolvedValueOnce([
      { id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "done" },
    ]);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.issues.onboardingFirstTask("company-1") });
    });
    await vi.waitFor(() => expect(inProgress).toBe(false));
  });

  it("does not query onboarding first task in AnnouncementWell before account settles or while onboarding dialog is open", async () => {
    issuesApiMock.listCompact.mockResolvedValue([]);
    accountState.settled = false;
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><AnnouncementWell /></QueryClientProvider>);
    });
    expect(issuesApiMock.listCompact).not.toHaveBeenCalled();

    accountState.settled = true;
    dialogState.onboardingOpen = true;
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><AnnouncementWell /></QueryClientProvider>);
    });
    expect(issuesApiMock.listCompact).not.toHaveBeenCalled();

    dialogState.onboardingOpen = false;
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><AnnouncementWell /></QueryClientProvider>);
    });
    expect(issuesApiMock.listCompact).toHaveBeenCalledTimes(1);
  });

  it("skips onboarding first-task and done queries in GitHubStarPrompt on Cloud or once already seen", async () => {
    issuesApiMock.listCompact.mockResolvedValue([]);
    queryClient.setQueryData(queryKeys.health, { cloud: { stackSlug: "demo", cloudBaseUrl: "https://cloud.example" } });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><GitHubStarPrompt /></QueryClientProvider>);
    });
    expect(issuesApiMock.listCompact).not.toHaveBeenCalled();

    // Self-hosted, already seen on a fresh visit -> still no queries.
    await act(async () => root.unmount());
    root = createRoot(container);
    window.localStorage.setItem(STAR_PROMPT_SEEN_KEY, "2026-10-01T00:00:00.000Z");
    queryClient.setQueryData(queryKeys.health, { cloud: null });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><GitHubStarPrompt /></QueryClientProvider>);
    });
    expect(issuesApiMock.listCompact).not.toHaveBeenCalled();
  });

  it("keeps settled onboardingFirstTask fresh indefinitely across remounts while active onboarding still refetches when stale", async () => {
    vi.useFakeTimers();
    try {
      issuesApiMock.listCompact.mockResolvedValueOnce([
        { id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "done" },
      ]);
      function Probe() {
        useOnboardingInProgress("company-1");
        return null;
      }

      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>);
      });
      expect(issuesApiMock.listCompact).toHaveBeenCalledTimes(1);

      // Unmount, advance 10 minutes (past the previous 5-minute staleTime), remount -> 0 refetches.
      await act(async () => root.unmount());
      vi.advanceTimersByTime(10 * 60_000);
      root = createRoot(container);
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>);
      });
      expect(issuesApiMock.listCompact).toHaveBeenCalledTimes(1);

      // Active unfinished onboarding task still uses finite staleTime and refetches after 2 minutes.
      queryClient.clear();
      issuesApiMock.listCompact.mockClear();
      issuesApiMock.listCompact.mockResolvedValue([
        { id: "t-2", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "in_progress" },
      ]);
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>);
      });
      expect(issuesApiMock.listCompact).toHaveBeenCalledTimes(1);

      await act(async () => root.unmount());
      vi.advanceTimersByTime(2 * 60_000);
      root = createRoot(container);
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>);
      });
      expect(issuesApiMock.listCompact).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
