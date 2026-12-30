// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewIssueDialog } from "./NewIssueDialog";

const mocks = vi.hoisted(() => ({
  projects: vi.fn(),
  newIssueDefaults: {} as Record<string, unknown>,
}));

vi.mock("../lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    useNavigate: router.useNavigate,
  };
});

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    newIssueOpen: true,
    newIssueDefaults: mocks.newIssueDefaults,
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
    list: vi.fn().mockResolvedValue([]),
    listCompact: vi.fn().mockResolvedValue([]),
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
  projectsApi: { list: mocks.projects },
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
    status: "idle",
    pending: null,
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
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock("./task-chat/TaskChatComposer", () => ({
  TaskChatComposer: ({ creation }: { creation?: { contextBar?: ReactNode } }) => (
    <div data-testid="composer">
      <div data-testid="composer-context-bar">{creation?.contextBar}</div>
    </div>
  ),
}));

vi.mock("./task-chat/presentation-mode", () => ({
  TaskChatPresentationProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("../pages/secrets/MissingUserSecretsBanner", () => ({
  MissingUserSecretsBanner: () => null,
}));

describe("NewIssueDialog project selector custom icons", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mocks.newIssueDefaults = { projectId: "proj-flame" };
    mocks.projects.mockResolvedValue([
      {
        id: "proj-flame",
        name: "Paperclip",
        color: "#22c55e",
        icon: "flame",
        visibility: "company",
        archivedAt: null,
        workspaces: [],
      },
      {
        id: "proj-default",
        name: "Paperclip Cloud",
        color: "#ec4899",
        icon: null,
        visibility: "company",
        archivedAt: null,
        workspaces: [],
      },
    ]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("renders a project's custom icon in both the composer trigger and dropdown options", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <NewIssueDialog />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const getTrigger = () =>
      container.querySelector<HTMLButtonElement>('[data-slot="new-issue-compact-control"]');

    await vi.waitFor(() => {
      expect(getTrigger()?.textContent).toContain("Paperclip");
    });

    // Selected project trigger should use the custom flame icon, not the default folder icon.
    const trigger = getTrigger()!;
    expect(trigger.querySelector("svg.lucide-flame")).not.toBeNull();
    expect(trigger.querySelector("svg.lucide-folder")).toBeNull();

    // Open the project dropdown and verify each option's icon.
    await act(async () => {
      trigger.click();
    });

    await vi.waitFor(() => {
      expect(document.body.querySelector('input[placeholder="Search projects..."]')).not.toBeNull();
    });

    const optionButtons = [...document.body.querySelectorAll<HTMLButtonElement>('[data-mobile-entity-picker-list] button')];
    const noProjectBtn = optionButtons.find((btn) => btn.textContent?.trim() === "No project");
    const paperclipBtn = optionButtons.find((btn) => btn.textContent?.trim() === "Paperclip");
    const cloudBtn = optionButtons.find((btn) => btn.textContent?.trim() === "Paperclip Cloud");

    expect(noProjectBtn).toBeDefined();
    expect(paperclipBtn).toBeDefined();
    expect(cloudBtn).toBeDefined();
    expect(noProjectBtn!.querySelector("svg.lucide-folder")).not.toBeNull();
    expect(paperclipBtn!.querySelector("svg.lucide-flame")).not.toBeNull();
    expect(paperclipBtn!.querySelector("svg.lucide-folder")).toBeNull();
    expect(cloudBtn!.querySelector("svg.lucide-folder")).not.toBeNull();
  });
});
