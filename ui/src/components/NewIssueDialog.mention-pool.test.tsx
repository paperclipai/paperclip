// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewIssueDialog } from "./NewIssueDialog";

const state = vi.hoisted(() => ({
  newIssueOpen: true,
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  queueStatus: "idle" as "idle" | "sending" | "waiting" | "stalled",
  queuePending: null as { idempotencyKey: string; payload: { draft?: boolean; data: Record<string, unknown> } } | null,
}));

vi.mock("../lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    useNavigate: router.useNavigate,
  };
});

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    newIssueOpen: state.newIssueOpen,
    newIssueDefaults: {},
    closeNewIssue: vi.fn(),
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", name: "Ops", status: "active" }],
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Ops", status: "active" },
  }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    list: state.listIssues,
    listCompact: state.listCompactIssues,
    get: vi.fn(),
    create: vi.fn(),
    upsertDocument: vi.fn(),
    uploadAttachment: vi.fn(),
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("../api/projects", () => ({
  projectsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("../api/access", () => ({
  accessApi: { listUserDirectory: vi.fn().mockResolvedValue({ users: [] }) },
}));

vi.mock("../api/auth", () => ({
  authApi: { getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }) },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: vi.fn().mockResolvedValue({ enableIsolatedWorkspaces: false }) },
}));

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: { listSummaries: vi.fn().mockResolvedValue([]) },
}));

vi.mock("./primary-agent/PrimaryAgentPresentation", () => ({
  usePrimaryAgentPresentation: () => null,
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false, loaded: true }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: unknown[] }) => ({ orderedProjects: projects }),
}));

vi.mock("../hooks/useDraftOwner", () => ({
  useDraftOwner: () => "user-1",
  useDraftOwnerReader: () => () => "user-1",
}));

vi.mock("../hooks/useBackgroundSubmitQueue", () => ({
  useBackgroundSubmitQueue: () => ({
    status: state.queueStatus,
    pending: state.queuePending,
    persisted: true,
    resending: false,
    resendNow: vi.fn(),
    discard: vi.fn(),
    rejected: [],
    enqueue: vi.fn(),
    dismissRejected: vi.fn(),
    retryRejected: vi.fn(),
  }),
}));

vi.mock("../hooks/useStagedIssueFiles", () => ({
  useStagedIssueFiles: () => ({
    files: [],
    addFiles: vi.fn(),
    removeFile: vi.fn(),
    clearFiles: vi.fn(),
    replaceFiles: vi.fn(),
  }),
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

vi.mock("./task-chat/TaskChatComposer", () => ({
  TaskChatComposer: ({ workMode, creation }: { workMode: string; creation?: { contextBar?: React.ReactNode } }) => (
    <div data-testid="composer" data-work-mode={workMode}>
      {creation?.contextBar}
      <div contentEditable />
    </div>
  ),
}));

vi.mock("./task-chat/presentation-mode", () => ({
  TaskChatPresentationProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("../pages/secrets/MissingUserSecretsBanner", () => ({
  MissingUserSecretsBanner: () => null,
}));

describe("NewIssueDialog", () => {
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
    state.newIssueOpen = true;
    state.queueStatus = "idle";
    state.queuePending = null;
    state.listIssues.mockReset();
    state.listCompactIssues.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  function renderDialog() {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <NewIssueDialog />
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  it("marks editor focus only on Tab entry and clears it on pointer down or blur", async () => {
    state.listCompactIssues.mockResolvedValue([]);
    await act(async () => root.render(renderDialog()));
    const project = container.querySelector("button")!;
    const editor = container.querySelector<HTMLElement>("[contenteditable]")!;
    const hasRing = () => Boolean(editor.closest("[data-editor-tab-focus]"));
    const tabIntoEditor = () => {
      project.focus();
      project.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent("keyup", { key: "Tab", bubbles: true }));
    };

    editor.focus();
    expect(hasRing()).toBe(false);
    tabIntoEditor();
    expect(hasRing()).toBe(true);
    editor.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(hasRing()).toBe(false);
    tabIntoEditor();
    expect(hasRing()).toBe(true);
    project.focus();
    expect(hasRing()).toBe(false);
    editor.focus();
    expect(hasRing()).toBe(false);
  });

  it("uses shared un-aborted listCompact index projection and suppresses refetch when closed and reopened", async () => {
    state.listCompactIssues.mockResolvedValue([
      { id: "issue-1", identifier: "OPS-1", title: "Compact mention pool" },
    ]);

    await act(async () => {
      root.render(renderDialog());
    });

    await vi.waitFor(() => {
      expect(state.listCompactIssues).toHaveBeenCalledTimes(1);
    });

    expect(state.listIssues).not.toHaveBeenCalled();
    expect(state.listCompactIssues).toHaveBeenCalledWith(
      "company-1",
      { projection: "index", limit: 100, sortField: "updated", sortDir: "desc" },
    );

    state.newIssueOpen = false;
    await act(async () => {
      root.render(renderDialog());
    });

    state.newIssueOpen = true;
    await act(async () => {
      root.render(renderDialog());
    });

    expect(state.listCompactIssues).toHaveBeenCalledTimes(1);
  });

  it("exposes a workMode selector in the New task composer context bar", async () => {
    state.listCompactIssues.mockResolvedValue([]);
    await act(async () => {
      root.render(renderDialog());
    });

    const modeTrigger = container.querySelector<HTMLButtonElement>('[data-testid="new-issue-work-mode"]');
    expect(modeTrigger).not.toBeNull();
    expect(modeTrigger?.textContent).toContain("Auto mode");

    await act(async () => {
      modeTrigger!.click();
    });

    const standardOption = document.body.querySelector<HTMLElement>('[data-testid="new-issue-work-mode-option-standard"]');
    expect(standardOption?.className.split(" ")).toContain("bg-selected");
    expect(standardOption?.className.split(" ")).toContain("text-foreground");
    expect(standardOption?.className.split(" ")).not.toContain("bg-accent");

    const askOption = document.body.querySelector<HTMLElement>('[data-testid="new-issue-work-mode-option-ask"]');
    expect(askOption).not.toBeNull();
    await act(async () => {
      askOption!.click();
    });

    expect(container.querySelector<HTMLButtonElement>('[data-testid="new-issue-work-mode"]')?.textContent).toContain("Ask mode");
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-work-mode")).toBe("ask");
  });

  it("disables the workMode selector and shortcut while a recovered create is waiting or stalled", async () => {
    state.listCompactIssues.mockResolvedValue([]);
    state.queueStatus = "stalled";
    state.queuePending = {
      idempotencyKey: "pending-1",
      payload: {
        draft: false,
        data: { companyId: "company-1", title: "Queued task", workMode: "standard" },
      },
    };

    await act(async () => {
      root.render(renderDialog());
    });

    const modeTrigger = container.querySelector<HTMLButtonElement>('[data-testid="new-issue-work-mode"]');
    expect(modeTrigger).not.toBeNull();
    expect(modeTrigger?.disabled).toBe(true);

    await act(async () => {
      container.firstElementChild?.dispatchEvent(
        new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="composer"]')?.getAttribute("data-work-mode")).toBe("standard");
  });
});
