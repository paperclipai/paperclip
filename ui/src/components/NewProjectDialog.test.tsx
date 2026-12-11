// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { NewProjectForm } from "./NewProjectDialog";
vi.mock("@/api/projects", () => ({ projectsApi: { environmentOptions: vi.fn(), gitAuthorizationOptions: vi.fn(), create: vi.fn() } }));
vi.mock("./ProjectRepositoryInput", () => ({ repositoryOptionsKey: (id: string) => ["repositories", id],
  ProjectRepositoryInput: ({ onChange }: { onChange: (repos: unknown[]) => void }) => <>
    <button type="button" onClick={() => onChange([{ id: "1", fullName: "team/private", url: "https://github.com/team/private", private: true, connections: [] }])}>Choose private repo</button>
    <button type="button" onClick={() => onChange([{ id: "2", fullName: "team/public", url: "https://github.com/team/public", private: false, connections: [] }])}>Choose public repo</button>
  </> }));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

it.each([true, false])("asks for private repository access only when the provider requires it: %s", async requiresGitAuthorization => {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue({ groups: [{ storageProviderPluginId: "storage", requiresGitAuthorization, environments: [{ id: "environment", name: "Managed" }] }],
    defaultEnvironmentId: "environment", error: null } as never);
  vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", login: "octo", connectionName: "GitHub", repositoryIds: ["1"] }]);
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "project" } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container); const close = vi.fn();
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><NewProjectForm companyId="company" onClose={close} /></QueryClientProvider>));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const name = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Source project"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    const button = (text: string) => [...document.querySelectorAll("button")].find(button => button.textContent === text)!;
    await act(async () => button("Choose private repo").click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    if (requiresGitAuthorization) {
      expect(button("Create project").disabled).toBe(true);
      expect(document.body.textContent).toContain("until you revoke access");
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        expect(document.querySelector('option[value="grant"]')).not.toBeNull();
      });
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="GitHub account for project"]')!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    } else {
      expect(projectsApi.gitAuthorizationOptions).not.toHaveBeenCalled();
      expect(document.querySelector('select[aria-label="GitHub account for project"]')).toBeNull();
    }
    expect(button("Create project").disabled).toBe(false);
    await act(async () => button("Create project").click());
    expect(projectsApi.create).toHaveBeenCalledWith("company", expect.objectContaining({ name: "Source project", repositoryIds: ["1"],
      ...(requiresGitAuthorization ? { gitAuthorizationGrantId: "grant" } : {}) }));
    if (!requiresGitAuthorization) expect(vi.mocked(projectsApi.create).mock.calls[0]?.[1]).not.toHaveProperty("gitAuthorizationGrantId");
    expect(close).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); container.remove(); client.clear(); }
});
