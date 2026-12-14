// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { Project, ProjectWorkspace } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { LegacyProjectRepository } from "./LegacyProjectRepository";

const projectsApiMock = vi.hoisted(() => ({
  updateWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
}));

vi.mock("@/api/projects", () => ({ projectsApi: projectsApiMock }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function seedWorkspace(overrides: Partial<ProjectWorkspace> = {}): ProjectWorkspace {
  return {
    id: "ws-1",
    projectId: "project-1",
    companyId: "company-1",
    name: "legacy",
    repoUrl: "https://example.com/old.git",
    cwd: null,
    remoteWorkspaceRef: null,
    ...overrides,
  } as ProjectWorkspace;
}

function seedProject(workspace: ProjectWorkspace, overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "my-project",
    workspaces: [workspace],
    ...overrides,
  } as Project;
}

function LegacyRepositories({ client }: { client: QueryClient }) {
  const { data: project } = useQuery<Project>({
    queryKey: queryKeys.projects.detail("my-project"),
    queryFn: () => Promise.reject(new Error("paused")),
    enabled: false,
  });
  if (!project) return null;
  return <>{project.workspaces.filter((workspace) => workspace.repoUrl && !workspace.metadata?.githubRepositoryId)
    .map((workspace) => <LegacyProjectRepository key={workspace.id} workspace={workspace} projectRef={project.urlKey} />)}</>;
}

const setInput = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const click = (element: Element | null | undefined) => {
  expect(element, "expected element to exist").toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};

describe("LegacyProjectRepository cached project updates", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  const mount = async (project: Project) => {
    client.setQueryData(queryKeys.projects.detail("project-1"), project);
    client.setQueryData(queryKeys.projects.detail("my-project"), project);
    await act(async () => root.render(
      <QueryClientProvider client={client}><LegacyRepositories client={client} /></QueryClientProvider>,
    ));
  };

  beforeEach(() => {
    projectsApiMock.updateWorkspace.mockReset();
    projectsApiMock.removeWorkspace.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("applies the saved URL to the cached project while project reads stay paused", async () => {
    const workspace = seedWorkspace();
    await mount(seedProject(workspace));
    const updated = { ...workspace, repoUrl: "https://example.com/new.git" };
    projectsApiMock.updateWorkspace.mockResolvedValue(updated);

    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Edit"));
    const input = container.querySelector('input[aria-label="Existing repo URL"]') as HTMLInputElement;
    flushSync(() => setInput(input, "https://example.com/new.git"));
    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Save URL"));

    await act(async () => { await projectsApiMock.updateWorkspace.mock.results[0]?.value; });
    await act(async () => { await Promise.resolve(); });

    expect(projectsApiMock.updateWorkspace).toHaveBeenCalledWith("project-1", "ws-1", { repoUrl: "https://example.com/new.git" });
    for (const ref of ["project-1", "my-project"]) {
      const cached = client.getQueryData<Project>(queryKeys.projects.detail(ref));
      expect(cached?.workspaces[0]?.repoUrl).toBe("https://example.com/new.git");
    }
    expect(container.textContent).toContain("https://example.com/new.git");
    expect(container.textContent).not.toContain("old.git");
  });

  it("removes a cleared URL-only workspace from the cached project", async () => {
    const workspace = seedWorkspace();
    await mount(seedProject(workspace));
    projectsApiMock.removeWorkspace.mockResolvedValue(workspace);

    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Edit"));
    const input = container.querySelector('input[aria-label="Existing repo URL"]') as HTMLInputElement;
    flushSync(() => setInput(input, ""));
    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Save URL"));

    await act(async () => { await Promise.resolve(); });

    expect(projectsApiMock.removeWorkspace).toHaveBeenCalledWith("project-1", "ws-1");
    for (const ref of ["project-1", "my-project"]) {
      const cached = client.getQueryData<Project>(queryKeys.projects.detail(ref));
      expect(cached?.workspaces).toHaveLength(0);
    }
    expect(container.textContent).not.toContain("old.git");
  });

  it("clears primaryWorkspace and codebase repo fields when the primary workspace is removed", async () => {
    const workspace = seedWorkspace();
    const codebase = {
      workspaceId: workspace.id,
      repoUrl: workspace.repoUrl,
      repoRef: "main",
      defaultRef: "main",
      repoName: "example/old",
      localFolder: null,
      managedFolder: "/paperclip/workspaces/project-1",
      effectiveLocalFolder: "/paperclip/workspaces/project-1",
      origin: "managed_checkout",
    };
    await mount(seedProject(workspace, { primaryWorkspace: workspace, codebase } as Partial<Project>));
    projectsApiMock.removeWorkspace.mockResolvedValue(workspace);

    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Edit"));
    const input = container.querySelector('input[aria-label="Existing repo URL"]') as HTMLInputElement;
    flushSync(() => setInput(input, ""));
    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Save URL"));

    await act(async () => { await Promise.resolve(); });

    for (const ref of ["project-1", "my-project"]) {
      const cached = client.getQueryData<Project>(queryKeys.projects.detail(ref));
      expect(cached?.primaryWorkspace).toBeNull();
      expect(cached?.codebase.workspaceId).toBeNull();
      expect(cached?.codebase.repoUrl).toBeNull();
      expect(cached?.codebase.repoName).toBeNull();
    }
  });
});
