// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { filesystemApi } from "@/api/filesystem";
import { NewProjectForm } from "./NewProjectDialog";
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: vi.fn() } }));
vi.mock("@/api/filesystem", () => ({ filesystemApi: { listDirectories: vi.fn() } }));
vi.mock("@/api/projects", () => ({ projectsApi: { environmentOptions: vi.fn(), gitAuthorizationOptions: vi.fn(), create: vi.fn() } }));
vi.mock("./ProjectRepositoryInput", () => ({ repositoryOptionsKey: (id: string) => ["repositories", id],
  ProjectRepositoryInput: ({ onChange }: { onChange: (repos: unknown[]) => void }) => <>
    <button type="button" onClick={() => onChange([{ id: "1", fullName: "team/private", url: "https://github.com/team/private", private: true, connections: [] }])}>Choose private repo</button>
    <button type="button" onClick={() => onChange([{ id: "2", fullName: "team/public", url: "https://github.com/team/public", private: false, connections: [] }])}>Choose public repo</button>
  </> }));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());
beforeEach(() => { vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableManagedSandboxOnly: false } as never); });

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

async function mountForm(close = vi.fn(), environments: unknown = { groups: [], defaultEnvironmentId: null, error: null }) {
  vi.mocked(projectsApi.environmentOptions).mockResolvedValue(environments as never);
  vi.mocked(projectsApi.create).mockResolvedValue({ id: "project" } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={client}><NewProjectForm companyId="company" onClose={close} /></QueryClientProvider>));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return async () => { await act(async () => root.unmount()); container.remove(); client.clear(); };
}
const buttonByText = (text: string) => [...document.querySelectorAll("button")].find(button => button.textContent === text)!;
const typeInto = async (input: HTMLInputElement, value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });

it("creates a project from a local folder without a repository", async () => {
  const unmount = await mountForm();
  try {
    await typeInto(document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!, "Folder project");
    await act(async () => buttonByText("Local folder").click());
    expect(buttonByText("Create project").disabled).toBe(true);
    await typeInto(document.querySelector<HTMLInputElement>("#project-local-folder")!, "/work/site");
    expect(buttonByText("Create project").disabled).toBe(false);
    await act(async () => buttonByText("Create project").click());
    const body = vi.mocked(projectsApi.create).mock.calls[0]?.[1];
    expect(body).toEqual(expect.objectContaining({ name: "Folder project", workspace: { cwd: "/work/site" } }));
    expect(body).not.toHaveProperty("repositoryIds");
  } finally { await unmount(); }
});

it("sends a local folder name that ends in a space unchanged", async () => {
  const unmount = await mountForm();
  try {
    await typeInto(document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!, "Folder project");
    await act(async () => buttonByText("Local folder").click());
    await typeInto(document.querySelector<HTMLInputElement>("#project-local-folder")!, "/work/site ");
    await act(async () => buttonByText("Create project").click());
    expect(vi.mocked(projectsApi.create).mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({ workspace: { cwd: "/work/site " } }));
  } finally { await unmount(); }
});

it("fills the local folder from the folder browser", async () => {
  vi.mocked(filesystemApi.listDirectories).mockImplementation(async path => path === "/home/me/site"
    ? { path: "/home/me/site", parent: "/home/me", home: "/home/me", entries: [], truncated: false }
    : { path: "/home/me", parent: "/home", home: "/home/me", entries: [{ name: "site", path: "/home/me/site" }], truncated: false });
  const unmount = await mountForm();
  try {
    await act(async () => buttonByText("Local folder").click());
    await act(async () => buttonByText("Choose").click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => buttonByText("site").click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => buttonByText("Select this folder").click());
    expect(document.querySelector<HTMLInputElement>("#project-local-folder")!.value).toBe("/home/me/site");
  } finally { await unmount(); }
});

it("sends no storage environment for a local folder", async () => {
  const unmount = await mountForm(vi.fn(), { groups: [{ storageProviderPluginId: "storage", requiresGitAuthorization: false, environments: [{ id: "environment", name: "Managed" }] }], defaultEnvironmentId: "environment", error: null });
  try {
    await typeInto(document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!, "Folder project");
    await act(async () => buttonByText("Local folder").click());
    await typeInto(document.querySelector<HTMLInputElement>("#project-local-folder")!, "/work/site");
    await act(async () => buttonByText("Create project").click());
    const body = vi.mocked(projectsApi.create).mock.calls[0]?.[1];
    expect(body).toEqual(expect.objectContaining({ executionWorkspacePolicy: { enabled: false, storageProviderPluginId: null } }));
    expect(body).not.toHaveProperty("environmentId");
    expect(body).not.toHaveProperty("expectedStorageProviderPluginId");
  } finally { await unmount(); }
});

it("hides the local folder source on a managed instance", async () => {
  vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableManagedSandboxOnly: false, managedKeys: {} } as never);
  const unmount = await mountForm();
  try {
    expect(document.querySelector('[aria-label="Project source"]')).toBeNull();
  } finally { await unmount(); }
});

it("hides the local folder source when the instance runs agents only in the managed sandbox", async () => {
  vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableManagedSandboxOnly: true } as never);
  const unmount = await mountForm();
  try {
    expect(document.querySelector('[aria-label="Project source"]')).toBeNull();
  } finally { await unmount(); }
});
