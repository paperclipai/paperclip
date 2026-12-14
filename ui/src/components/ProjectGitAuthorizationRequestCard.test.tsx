// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project, RequestConfirmationInteraction } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { ProjectGitAuthorizationRequestCard } from "./ProjectGitAuthorizationRequestCard";
import { ProjectGitConnectionChoice } from "./ProjectGitConnectionChoice";
import { ProjectRepositories } from "./ProjectRepositories";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";
import { ThemeProvider } from "@/context/ThemeContext";
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
vi.mock("@/api/projects", () => ({ projectsApi: { gitAuthorizationOptions: vi.fn(), gitAuthorization: vi.fn(), setRepositories: vi.fn() } }));
vi.mock("./ProjectRepositoryInput", () => ({ repositoryOptionsKey: (id: string) => ["repositories", id],
  ProjectRepositoryInput: ({ onChange, defaultId, onDefaultChange }: { onChange: (repos: unknown[]) => void; defaultId?: string; onDefaultChange?: (id: string) => void }) => <>
    <button type="button" onClick={() => onChange([{ id: "1", fullName: "team/private", url: "https://github.com/team/private", private: true, connections: [] }])}>Choose private repo</button>
    <button type="button" data-default={defaultId ?? "none"} onClick={() => onDefaultChange?.("2")}>Make 2 default</button></> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const interaction = { id: "request", companyId: "company", status: "pending", kind: "request_confirmation",
  payload: { version: 1, prompt: "Choose access to continue", projectGitAuthorization: { version: 1, projectId: "project" } },
} as RequestConfirmationInteraction;
const clients: QueryClient[] = [];
async function render(content: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
  const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
  await act(async () => { root.render(<QueryClientProvider client={client}><ThemeProvider>{content}</ThemeProvider></QueryClientProvider>); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return { client, container,
    async rerender(content: React.ReactNode) { await act(async () => { root.render(<QueryClientProvider client={client}><ThemeProvider>{content}</ThemeProvider></QueryClientProvider>); }); },
    async cleanup() { await act(async () => root.unmount()); container.remove(); } };
}
afterEach(() => { clients.forEach(client => client.clear()); clients.length = 0; vi.clearAllMocks(); });
beforeEach(() => { vi.mocked(projectsApi.gitAuthorization).mockImplementation(async () => ({ grantId: null,
  authorizedByUserId: null, options: await projectsApi.gitAuthorizationOptions("company") })); });
async function waitForGrant(container: HTMLElement, grantId = "grant") {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect([...container.querySelectorAll("option")].some(option => option.value === grantId)).toBe(true);
  });
}

describe("contextual project GitHub consent", () => {
  it("requires a connection choice and sends only that grant to the authenticated accept action", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "grant", connectionName: "GitHub", login: "masked-octo", repositoryIds: ["1"] },
    ]);
    const accept = vi.fn(); const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} onAccept={accept} />);
    try {
      await waitForGrant(view.container);
      const button = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Authorize and continue")!;
      expect(button.disabled).toBe(true);
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(button.disabled).toBe(false);
      expect(replayLeaks("masked-octo", view.container)).toEqual({ rendered: true, recorded: false });
      await act(async () => button.click());
      expect(accept).toHaveBeenCalledExactlyOnceWith("grant");
    } finally { await view.cleanup(); }
  });
  it("offers connections that cover every selected private repository", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "one", connectionName: "First", login: "first", repositoryIds: ["1"] },
      { grantId: "both", connectionName: "Second", login: "second", repositoryIds: ["1", "2"] },
    ]);
    const view = await render(<ProjectGitConnectionChoice companyId="company" value="" onChange={vi.fn()} repositoryIds={["1", "2"]} />);
    try { await waitForGrant(view.container, "both"); expect([...view.container.querySelectorAll("option")].map(option => option.value)).toEqual(["", "both"]); }
    finally { await view.cleanup(); }
  });
  it("indexes large repository catalogs once across account selection changes", async () => {
    const connectionCount = 8, repositoriesPerConnection = 1_000;
    const maximumVisits = connectionCount * repositoriesPerConnection * 2;
    let visits = 0;
    const options = Array.from({ length: connectionCount }, (_, connection) => ({
      grantId: `grant-${connection}`, login: `account-${connection}`, connectionName: "GitHub",
      repositoryIds: new Proxy(Array.from({ length: repositoriesPerConnection }, (_, index) => String(index)), {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property) && ++visits > maximumVisits) {
            throw new Error("Repository coverage exceeded a linear catalog scan");
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    }));
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue(options);
    const repositoryIds = Array.from({ length: 500 }, (_, index) => String(index + 500));
    const change = vi.fn();
    const choice = (value: string) => <ProjectGitConnectionChoice companyId="company" value={value} onChange={change} repositoryIds={repositoryIds} />;
    const view = await render(choice(""));
    try {
      await waitForGrant(view.container, "grant-0");
      expect(view.container.querySelectorAll("option")).toHaveLength(connectionCount + 1);
      expect(visits).toBeGreaterThan(0);
      expect(visits).toBeLessThanOrEqual(maximumVisits);
      const beforeSelectionChange = visits;
      await view.rerender(choice("grant-1"));
      expect(view.container.querySelector("select")?.value).toBe("grant-1");
      expect(visits).toBe(beforeSelectionChange);
    } finally { await view.cleanup(); }
  });
  it("indexes saved coverage once for a large project repository catalog", async () => {
    let visits = 0;
    const authorizedRepositoryIds = new Proxy(Array.from({ length: 1_000 }, (_, index) => String(index)), {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property) && ++visits > 2_000) {
          throw new Error("Saved coverage exceeded a linear catalog scan");
        }
        return Reflect.get(target, property, receiver);
      },
    });
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({ grantId: "saved", authorizedByUserId: "editor", authorizedRepositoryIds, options: [] });
    const project = { id: "project", companyId: "company", urlKey: "project", workspaceProvider: { requiresGitAuthorization: true },
      workspaces: Array.from({ length: 500 }, (_, index) => ({ id: `source-${index}`, name: `Repository ${index}`,
        repoUrl: `https://github.com/team/repository-${index}`, metadata: { githubRepositoryId: String(index + 500), githubRepositoryPrivate: true } })),
    } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        expect(view.client.getQueryState(["project-git-authorization", "company", "project"])?.status).toBe("success");
        expect(visits).toBeGreaterThan(0);
      });
      expect(visits).toBeLessThanOrEqual(2_000);
      const beforeRename = visits;
      await view.rerender(<ProjectRepositories project={{ ...project, name: "Renamed" }} />);
      expect(visits).toBe(beforeRename);
    } finally { await view.cleanup(); }
  });
  it("keeps cached connections usable when a background refresh is temporarily unavailable", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] }]);
    const change = vi.fn();
    const view = await render(<ProjectGitConnectionChoice companyId="company" value="" onChange={change} />);
    try {
      await waitForGrant(view.container);
      vi.mocked(projectsApi.gitAuthorizationOptions).mockRejectedValue(Object.assign(new Error("Unavailable"), { status: 503 }));
      await act(async () => { await expect(view.client.refetchQueries({ queryKey: ["project-git-authorization-options", "company"] }, { throwOnError: true })).rejects.toThrow("Unavailable"); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(view.client.getQueryState(["project-git-authorization-options", "company"])?.status).toBe("error");
      const select = view.container.querySelector("select")!;
      expect(select.disabled).toBe(false);
      expect([...select.options].map(option => option.value)).toEqual(["", "grant"]);
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(change).toHaveBeenCalledWith("grant");
    } finally { await view.cleanup(); }
  });
  it("keeps repository consent and save available after a transient authorization refresh failure", async () => {
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({ grantId: null } as never);
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] }]);
    const project = { id: "project", companyId: "company", urlKey: "project", workspaces: [],
      workspaceProvider: { requiresGitAuthorization: true } } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      await act(async () => view.container.querySelector("button")!.click());
      await waitForGrant(view.container);
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      vi.mocked(projectsApi.gitAuthorization).mockRejectedValue(Object.assign(new Error("Unavailable"), { status: 503 }));
      await act(async () => { await expect(view.client.refetchQueries({ queryKey: ["project-git-authorization", "company", "project"] }, { throwOnError: true })).rejects.toThrow("Unavailable"); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(view.client.getQueryState(["project-git-authorization", "company", "project"])?.status).toBe("error");
      expect(view.container.querySelector("select")?.value).toBe("grant");
      expect([...view.container.querySelectorAll("button")].find(button => button.textContent === "Save changes")?.disabled).toBe(false);
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally { await view.cleanup(); }
  });
  it("asks for a replacement when a saved grant does not cover a draft private repository", async () => {
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({ grantId: "old", authorizedByUserId: "other-editor",
      authorizedRepositoryIds: ["2"], options: [] });
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] },
      { grantId: "unusable", login: "other", connectionName: "Other", repositoryIds: ["2"] },
    ]);
    const project = { id: "project", companyId: "company", urlKey: "project", workspaces: [],
      workspaceProvider: { requiresGitAuthorization: true } } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      await act(async () => view.container.querySelector("button")!.click());
      await waitForGrant(view.container);
      const save = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Save changes")!;
      expect(save.disabled).toBe(true);
      const select = view.container.querySelector("select")!;
      expect([...select.options].map(option => option.value)).toEqual(["", "grant"]);
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      vi.mocked(projectsApi.setRepositories).mockResolvedValue(project);
      await act(async () => save.click());
      expect(projectsApi.setRepositories).toHaveBeenCalledWith("project", ["1"], "grant", undefined);
    } finally { await view.cleanup(); }
  });
  it("asks for consent when only the default repository changes", async () => {
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({ grantId: "old", authorizedByUserId: "other-editor", authorizedRepositoryIds: [], options: [] });
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1", "2"] }]);
    const repo = (id: string, isPrimary: boolean) => ({ id: `w${id}`, name: `team/r${id}`, repoUrl: `https://github.com/team/r${id}`, isPrimary,
      metadata: { githubRepositoryId: id, githubRepositoryPrivate: true } });
    const project = { id: "project", companyId: "company", urlKey: "project", workspaces: [repo("1", true), repo("2", false)],
      workspaceProvider: { requiresGitAuthorization: true } } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      const button = (text: string) => [...view.container.querySelectorAll("button")].find(b => b.textContent === text)!;
      expect(button("Make 2 default").dataset.default).toBe("1");
      await act(async () => button("Make 2 default").click());
      await waitForGrant(view.container);
      expect(button("Save changes").disabled).toBe(true);
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      vi.mocked(projectsApi.setRepositories).mockResolvedValue(project);
      await act(async () => button("Save changes").click());
      expect(projectsApi.setRepositories).toHaveBeenCalledWith("project", ["1", "2"], "grant", "2");
    } finally { await view.cleanup(); }
  });
  it("badges no repository when the primary workspace is not a GitHub repository", async () => {
    const project = { id: "project", companyId: "company", urlKey: "project", workspaceProvider: { requiresGitAuthorization: false }, workspaces: [
      { id: "local", name: "local", repoUrl: null, isPrimary: true, metadata: null },
      { id: "w1", name: "team/r1", repoUrl: "https://github.com/team/r1", isPrimary: false, metadata: { githubRepositoryId: "1" } },
    ] } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      expect(view.container.querySelector<HTMLElement>("[data-default]")?.dataset.default).toBe("none");
    } finally { await view.cleanup(); }
  });
  it("does not request standing access for a provider that manages its own Git credentials", async () => {
    const project = { id: "project", companyId: "company", urlKey: "project", workspaces: [],
      executionWorkspacePolicy: { storageProviderPluginId: "storage" }, workspaceProvider: { requiresGitAuthorization: false } } as unknown as Project;
    const view = await render(<ProjectRepositories project={project} />);
    try {
      await act(async () => view.container.querySelector("button")!.click());
      expect(projectsApi.gitAuthorization).not.toHaveBeenCalled();
      expect(view.container.querySelector("select")).toBeNull();
      expect([...view.container.querySelectorAll("button")].find(button => button.textContent === "Save changes")?.disabled).toBe(false);
    } finally { await view.cleanup(); }
  });
  it("uses project-specific connection choices and renders agent prompt Markdown", async () => {
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({ grantId: null, authorizedByUserId: null,
      options: [{ grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] }] });
    const view = await render(<ProjectGitAuthorizationRequestCard interaction={{ ...interaction,
      payload: { ...interaction.payload, prompt: "**Choose access**\n\n- Prepare repositories\n- Resume work" } }} onAccept={vi.fn()} />);
    try {
      await waitForGrant(view.container);
      expect(projectsApi.gitAuthorization).toHaveBeenCalledWith("project");
      expect(projectsApi.gitAuthorizationOptions).not.toHaveBeenCalled();
      expect(view.container.querySelector("strong")?.textContent).toBe("Choose access");
      expect(view.container.querySelectorAll("li")).toHaveLength(2);
    } finally { await view.cleanup(); }
  });
  it("keeps a denied authorization actionable and does not claim the task resumed", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", connectionName: "GitHub", login: "octo" }]);
    const accept = vi.fn().mockRejectedValue(new Error("Select your own active connection"));
    const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} onAccept={accept} />);
    try {
      await waitForGrant(view.container);
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      const button = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Authorize and continue")!;
      await act(async () => button.click());
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Select your own");
      expect(button.disabled).toBe(false);
      expect(view.container.textContent).not.toContain("GitHub access authorized");
    } finally { await view.cleanup(); }
  });
  it("does not fetch personal connection choices for a reader who cannot approve", async () => {
    const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} />);
    try { expect(projectsApi.gitAuthorizationOptions).not.toHaveBeenCalled(); expect(view.container.querySelector("select")).toBeNull(); }
    finally { await view.cleanup(); }
  });
});
