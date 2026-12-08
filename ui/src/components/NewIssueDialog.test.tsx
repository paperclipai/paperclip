// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import { instanceSettingsApi } from "../api/instanceSettings";
import { pendingSendKeyFor } from "../lib/pending-send";
import { queryKeys } from "../lib/queryKeys";
import { NewIssueDialog } from "./NewIssueDialog";

const { closeDialog, enqueue, launch, sessionRead } = vi.hoisted(() => ({
  closeDialog: vi.fn(),
  enqueue: vi.fn(),
  launch: { defaults: {} as { assigneeAgentId?: string } },
  sessionRead: vi.fn(),
}));

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({ newIssueOpen: true, newIssueDefaults: launch.defaults, closeNewIssue: closeDialog }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ companies: [], selectedCompanyId: "company" }),
}));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("../lib/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../hooks/useWorkspaceIsolationControls", () => ({ useWorkspaceIsolationControls: () => ({ visible: false }) }));
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: false }) }));
vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false }) }));
vi.mock("./primary-agent/PrimaryAgentPresentation", () => ({ usePrimaryAgentPresentation: () => null }));
vi.mock("../pages/secrets/MissingUserSecretsBanner", () => ({ MissingUserSecretsBanner: () => null }));
vi.mock("./task-chat/ComposerWorktreePicker", () => ({ ComposerWorktreePicker: () => null }));
vi.mock("./task-chat/composer-run-settings", () => ({ mergeComposerRunSettings: vi.fn() }));
vi.mock("../hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: unknown[] }) => ({ orderedProjects: projects }),
}));
vi.mock("./InlineEntitySelector", () => ({ InlineEntitySelector: () => null }));
vi.mock("./PendingSendNotice", () => ({ PendingSendNotice: () => null }));
vi.mock("../hooks/useAccountBoundMutation", () => ({ useAccountBoundMutation: () => ({ reset: vi.fn() }) }));
vi.mock("../hooks/useStagedIssueFiles", () => ({
  useStagedIssueFiles: () => ({ files: [], setFiles: vi.fn(), restoring: false, error: null }),
}));
vi.mock("../hooks/useBackgroundSubmitQueue", () => ({
  useBackgroundSubmitQueue: () => ({ pending: null, rejected: [], enqueue, resendNow: vi.fn() }),
}));
vi.mock("@paperclipai/shared", async () => ({
  ...await import("@paperclipai/shared/upstream-failure-codes"),
}));
vi.mock("../api/agents", () => ({ agentsApi: {} }));
vi.mock("../api/access", () => ({ accessApi: {} }));
vi.mock("../api/auth", () => ({ authApi: { getSession: sessionRead } }));
vi.mock("../api/execution-workspaces", () => ({ executionWorkspacesApi: {} }));
vi.mock("../api/issues", () => ({ issuesApi: {} }));
vi.mock("../api/projects", () => ({ projectsApi: {} }));
vi.mock("../lib/issue-execution-policy", () => ({ buildExecutionPolicy: () => null }));
vi.mock("../lib/trust-policy-ui", () => ({ getTrustPreset: () => null }));
vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getGeneral: vi.fn(), getExperimental: vi.fn(async () => ({})) },
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, type }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type={type} onClick={onClick}>{children}</button>
  ),
}));
vi.mock("@/components/ui/badge", () => ({ Badge: () => null }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./task-chat/TaskChatComposer", () => ({
  TaskChatComposer: ({ currentAssigneeValue, onPendingAssigneeChange, creation }: {
    currentAssigneeValue: string;
    onPendingAssigneeChange: (value: string) => void;
    creation: {
      onChange: (value: string) => void;
      onSubmit: (body: string, mode: string, settings: null) => Promise<void>;
    };
  }) => (
    <div>
      <output>{currentAssigneeValue}</output>
      <button onClick={() => creation.onChange("Draft body")}>Type draft</button>
      <button onClick={() => onPendingAssigneeChange("")}>Choose unassigned</button>
      <button onClick={() => void creation.onSubmit("Task body", "standard", null)}>Create task</button>
    </div>
  ),
}));

describe("new task default assignee", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  const settingsRead = vi.mocked(instanceSettingsApi.getGeneral);

  beforeEach(() => {
    launch.defaults = {};
    localStorage.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "operator" } });
    client.setQueryData(queryKeys.agents.list("company"), [
      { id: "agent-1", name: "Agent", role: "ceo", status: "idle" },
    ]);
    client.setQueryData(queryKeys.access.companyUserDirectory("company"), { users: [] });
    client.setQueryData(queryKeys.projects.list("company", { includeArchived: true }), []);
    client.setQueryData(queryKeys.issues.mentionPool("company"), []);
    settingsRead.mockReset();
    sessionRead.mockReset();
    sessionRead.mockResolvedValue({ user: { id: "operator" } });
    enqueue.mockReset();
    closeDialog.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function render() {
    await act(async () => root.render(<QueryClientProvider client={client}><NewIssueDialog /></QueryClientProvider>));
    await vi.waitFor(() => expect(client.getQueryState(queryKeys.instance.generalSettings)?.fetchStatus).toBe("idle"));
  }

  async function click(label: string) {
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }

  it("retries an uncached settings failure and applies the default when the read succeeds", async () => {
    settingsRead.mockRejectedValueOnce(new ApiError("Unavailable", 503, null));
    settingsRead.mockResolvedValueOnce({ automaticDefaultAssignee: true } as Awaited<ReturnType<typeof settingsRead>>);
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Couldn’t load the default assignee"));
    await click("Retry");
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("agent:agent-1"));
    expect(settingsRead).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Couldn’t load the default assignee");
  });

  it("preserves a manual unassigned choice and can submit while settings are unavailable", async () => {
    settingsRead.mockRejectedValue(new ApiError("Unavailable", 503, null));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Couldn’t load the default assignee"));
    await click("Choose unassigned");
    expect(container.textContent).not.toContain("Couldn’t load the default assignee");
    await act(async () => {
      client.setQueryData(queryKeys.instance.generalSettings, { automaticDefaultAssignee: true });
    });
    expect(container.querySelector("output")?.textContent).toBe("");
    await click("Create task");
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]?.[0].data).not.toHaveProperty("assigneeAgentId");
    expect(enqueue.mock.calls[0]?.[0].data).not.toHaveProperty("assigneeUserId");
  });

  it("leaves a new task unassigned when automatic default assignment is disabled", async () => {
    settingsRead.mockResolvedValue({ automaticDefaultAssignee: false } as Awaited<ReturnType<typeof settingsRead>>);
    await render();
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe(""));

    await click("Create task");

    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]?.[0].data).not.toHaveProperty("assigneeAgentId");
    expect(enqueue.mock.calls[0]?.[0].data).not.toHaveProperty("assigneeUserId");
  });

  it("rekeys a pending default when an unbound draft receives its session owner", async () => {
    client.removeQueries({ queryKey: queryKeys.auth.session });
    let resolveSession!: (session: { user: { id: string } }) => void;
    sessionRead.mockReturnValue(new Promise((resolve) => { resolveSession = resolve; }));
    settingsRead.mockResolvedValue({ automaticDefaultAssignee: true } as Awaited<ReturnType<typeof settingsRead>>);
    await render();

    await click("Type draft");
    expect(container.querySelector("output")?.textContent).toBe("");
    await act(async () => resolveSession({ user: { id: "operator" } }));

    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("agent:agent-1"));
    expect(settingsRead).toHaveBeenCalledOnce();
  });

  it("keeps an authorization failure quiet", async () => {
    settingsRead.mockRejectedValue(new ApiError("Forbidden", 403, null));
    await render();
    expect(container.textContent).not.toContain("Couldn’t load the default assignee");
    expect(settingsRead).toHaveBeenCalledOnce();
  });

  it("keeps a launch with an explicit assignee quiet", async () => {
    launch.defaults = { assigneeAgentId: "explicit" };
    settingsRead.mockRejectedValue(new ApiError("Unavailable", 503, null));
    await render();
    expect(container.textContent).not.toContain("Couldn’t load the default assignee");
    expect(container.querySelector("output")?.textContent).toBe("agent:explicit");
  });

  it("keeps an existing unassigned draft quiet", async () => {
    localStorage.setItem(pendingSendKeyFor("paperclip:issue-draft", "operator"), JSON.stringify({
      title: "Existing draft", description: "", assigneeValue: "", projectId: "", priority: "",
    }));
    settingsRead.mockRejectedValue(new ApiError("Unavailable", 503, null));
    await render();
    expect(container.textContent).not.toContain("Couldn’t load the default assignee");
    expect(container.querySelector("output")?.textContent).toBe("");
  });
});
