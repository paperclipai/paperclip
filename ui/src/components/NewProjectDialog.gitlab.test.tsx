// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../api/projects";
import { NewProjectForm } from "./NewProjectDialog";

vi.mock("../api/projects", () => ({ projectsApi: { create: vi.fn(), environmentOptions: vi.fn(), gitlabRepositoryOptions: vi.fn() } }));
vi.mock("./ProjectRepositoryInput", () => ({
  ProjectRepositoryInput: ({ onChange }: { onChange: (repos: { id: string; fullName: string; url: string; connections: string[] }[]) => void }) =>
    <button type="button" onClick={() => onChange([{ id: "42", fullName: "example/toolkit", url: "https://github.com/example/toolkit", connections: [] }])}>Select GitHub fixture</button>,
  repositoryOptionsKey: (companyId: string) => ["repositories", companyId],
}));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
vi.mock("./ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  vi.mocked(projectsApi.gitlabRepositoryOptions).mockReset();
  vi.mocked(projectsApi.create).mockReset().mockResolvedValue({ id: "project-created" } as Awaited<ReturnType<typeof projectsApi.create>>);
  vi.mocked(projectsApi.environmentOptions).mockReset().mockResolvedValue({ groups: [], defaultEnvironmentId: null, error: null });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

async function renderForm() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  act(() => root.render(<QueryClientProvider client={client}>
    <NewProjectForm companyId="company-1" onClose={vi.fn()} />
  </QueryClientProvider>));
  await settle();
}

it("submits multiple GitLab selections alongside GitHub, even when provider IDs overlap", async () => {
  vi.mocked(projectsApi.gitlabRepositoryOptions).mockResolvedValue({
    enabled: true,
    hasNextPage: false,
    repositories: [
      { id: "42", fullName: "example/catalog", defaultBranch: "main", private: true },
      { id: "43", fullName: "example/billing", defaultBranch: "stable", private: true },
    ],
  });
  await renderForm();
  const click = (label: string) => {
    const button = [...container.querySelectorAll("button")].find(node => node.textContent?.trim() === label)!;
    act(() => button.click());
  };
  click("Select GitHub fixture");
  click("Add GitLab repo");
  await settle();
  for (const id of ["42", "43"]) {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="GitLab repository"]')!;
    act(() => {
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Mixed project");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  click("Create project");
  await settle();
  expect(projectsApi.create).toHaveBeenCalledWith("company-1", expect.objectContaining({
    name: "Mixed project", repositoryIds: ["42"], gitlabRepositoryIds: ["42", "43"], visibility: "private",
  }));
});
