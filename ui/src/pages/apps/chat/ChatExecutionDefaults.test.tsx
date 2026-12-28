// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatExecutionDefaults as Defaults } from "@paperclipai/shared";
import { ChatExecutionDefaults } from "./ChatExecutionDefaults";

const mocks = vi.hoisted(() => ({
  projects: vi.fn(),
  workspaces: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: { list: mocks.projects },
}));
vi.mock("@/api/execution-workspaces", () => ({
  executionWorkspacesApi: { listSummaries: mocks.workspaces },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

const sampleProjects = [
  {
    id: "proj-paperclip",
    name: "Paperclip",
    description: "Control plane core",
    color: "var(--project-seed)",
    icon: "flame",
    visibility: "company",
    archivedAt: null,
    workspaces: [],
  },
  {
    id: "proj-secret",
    name: "Security Ops",
    description: "Internal audit tooling",
    color: null,
    icon: null,
    visibility: "private",
    archivedAt: null,
    workspaces: [],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.projects.mockResolvedValue(sampleProjects);
  mocks.workspaces.mockResolvedValue([]);
  mocks.save.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});

async function renderEditor(props: {
  value?: Defaults | null;
  resource?: boolean;
  allowWorkspace?: boolean;
}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ChatExecutionDefaults
          companyId="company-1"
          value={props.value ?? null}
          resource={props.resource}
          allowWorkspace={props.allowWorkspace}
          onSave={mocks.save}
        />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => {
    const trigger = projectTrigger();
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(false);
  });
}

function projectTrigger(): HTMLButtonElement | null {
  const label = [...container.querySelectorAll("label")].find(
    (el) => el.textContent?.trim() === "Project",
  );
  const targetId = label?.getAttribute("for");
  return targetId ? (container.querySelector(`button[id="${CSS.escape(targetId)}"]`) as HTMLButtonElement | null) : null;
}

async function openProjectPicker() {
  const trigger = projectTrigger()!;
  await act(async () => {
    trigger.click();
  });
  await vi.waitFor(() => {
    expect(document.body.querySelector('input[placeholder="Search projects..."]')).not.toBeNull();
  });
}

async function typeSearch(value: string) {
  const input = document.body.querySelector('input[placeholder="Search projects..."]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function clickOption(labelText: string) {
  const option = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')].find(
    (btn) => btn.textContent?.trim() === labelText,
  ) as HTMLButtonElement | undefined;
  expect(option).toBeDefined();
  await act(async () => {
    option!.click();
  });
}

async function submitForm() {
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("ChatExecutionDefaults", () => {
  it("uses the searchable rich project selector, updates recent ordering, and hides workspace config when allowWorkspace is false", async () => {
    await renderEditor({
      value: {
        projectId: "proj-paperclip",
        workspace: { kind: "existing", workspaceId: "ws-legacy" },
      },
      allowWorkspace: false,
    });

    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.textContent).not.toContain("Workspace");
    expect(container.textContent).toContain("New tasks use the project’s default workspace.");
    expect(mocks.workspaces).not.toHaveBeenCalled();

    expect(projectTrigger()!.textContent).toContain("Paperclip");
    expect(projectTrigger()!.querySelector("svg.lucide-flame")).not.toBeNull();
    expect(projectTrigger()!.querySelector("svg.lucide-folder")).toBeNull();

    await openProjectPicker();
    const paperclipOption = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')].find(
      (btn) => btn.textContent?.trim() === "Paperclip",
    );
    expect(paperclipOption).toBeDefined();
    expect(paperclipOption!.querySelector("svg.lucide-flame")).not.toBeNull();
    expect(paperclipOption!.querySelector("svg.lucide-folder")).toBeNull();
    await typeSearch("audit");
    const visibleOptions = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')].map(
      (btn) => btn.textContent?.trim(),
    );
    expect(visibleOptions).toEqual(["Use task defaults", "Security Ops"]);
    await clickOption("Security Ops");

    expect(projectTrigger()!.textContent).toContain("Security Ops");
    expect(projectTrigger()!.querySelector('[aria-label="Private project"]')).not.toBeNull();

    await openProjectPicker();
    const reorderedLabels = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')].map(
      (btn) => btn.textContent?.trim(),
    );
    expect(reorderedLabels.slice(0, 2)).toEqual(["Use task defaults", "Security Ops"]);
    await clickOption("Security Ops");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith({ projectId: "proj-secret" });
    expect(container.textContent).toContain("Saved for new tasks.");
    expect(localStorage.getItem("paperclip:recent-projects")).toContain("proj-secret");
    expect(localStorage.getItem("paperclip:recent-projects:company-1")).toBeNull();
  });

  it("supports connection-default inheritance and explicit No project for resource overrides", async () => {
    await renderEditor({
      value: null,
      resource: true,
      allowWorkspace: false,
    });

    expect(projectTrigger()!.textContent).toContain("Use connection defaults");
    expect(container.textContent).toContain("New tasks inherit the connection’s project and its default workspace.");

    await openProjectPicker();
    await clickOption("No project");
    expect(projectTrigger()!.textContent).toContain("No project");
    expect(container.textContent).toContain("New tasks use the default task workspace. Select a project to use its default workspace.");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith({ projectId: null });
  });

  it("preserves distinct Use task defaults (undefined) and No project (null) states for non-resource endpoints", async () => {
    mocks.workspaces.mockResolvedValue([
      { id: "ws-1", name: "Shared files", status: "active", closedAt: null },
    ]);
    await renderEditor({
      value: null,
      allowWorkspace: true,
    });

    await vi.waitFor(() => {
      const workspaceSelect = container.querySelector("select") as HTMLSelectElement | null;
      expect(workspaceSelect).not.toBeNull();
      expect(workspaceSelect!.disabled).toBe(false);
    });

    expect(mocks.workspaces).toHaveBeenCalledWith("company-1", { selectableForTask: true });
    expect(projectTrigger()!.textContent).toContain("Use task defaults");
    expect(container.querySelectorAll("select")).toHaveLength(1);

    await openProjectPicker();
    await clickOption("No project");
    expect(projectTrigger()!.textContent).toContain("No project");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith({ projectId: null });

    mocks.save.mockClear();
    await renderEditor({
      value: { projectId: null },
      allowWorkspace: true,
    });
    expect(projectTrigger()!.textContent).toContain("No project");

    await openProjectPicker();
    await clickOption("Use task defaults");
    expect(projectTrigger()!.textContent).toContain("Use task defaults");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith(null);
  });

  it("clears a saved project back to Use task defaults and surfaces unavailable saved projects", async () => {
    await renderEditor({
      value: { projectId: "proj-deleted" },
      allowWorkspace: false,
    });

    expect(projectTrigger()!.textContent).toContain("Saved project (unavailable)");

    await openProjectPicker();
    await clickOption("Use task defaults");
    expect(projectTrigger()!.textContent).toContain("Use task defaults");
    expect(container.textContent).toContain("New tasks use the default task workspace. Select a project to use its default workspace.");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith(null);
  });

  it("handles hundreds of projects in resource mode with search and recent ordering within a linear read budget", async () => {
    const TOTAL = 400;
    const MAX_READS = TOTAL * 24;
    let reads = 0;

    localStorage.setItem("paperclip:recent-projects", JSON.stringify(["proj-0350", "proj-0120"]));

    const manyProjects = Array.from({ length: TOTAL }, (_, index) => {
      const padded = String(index).padStart(4, "0");
      const raw = {
        id: `proj-${padded}`,
        name: `Project ${padded}`,
        description: index === 399 ? "Needle target service" : `Workspace project ${padded}`,
        color: index % 2 === 0 ? "var(--project-seed)" : null,
        visibility: index % 5 === 0 ? "private" : "company",
        archivedAt: null,
        workspaces: [],
      };
      return new Proxy(raw, {
        get(target, prop, receiver) {
          if (typeof prop === "string") {
            reads += 1;
            if (reads > MAX_READS) {
              throw new Error(`ChatExecutionDefaults exceeded project read budget (${reads} > ${MAX_READS})`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });
    mocks.projects.mockResolvedValue(manyProjects);

    await renderEditor({
      value: null,
      resource: true,
      allowWorkspace: false,
    });

    await openProjectPicker();
    const initialButtons = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')];
    expect(initialButtons).toHaveLength(TOTAL + 2);
    expect(initialButtons.slice(0, 3).map((btn) => btn.textContent?.trim())).toEqual([
      "Use connection defaults",
      "Project 0350",
      "Project 0120",
    ]);

    await typeSearch("needle target");
    const filteredLabels = [...document.body.querySelectorAll('[data-mobile-entity-picker-list] button')].map(
      (btn) => btn.textContent?.trim(),
    );
    expect(filteredLabels).toEqual(["Use connection defaults", "Project 0399"]);

    await clickOption("Project 0399");
    expect(projectTrigger()!.textContent).toContain("Project 0399");

    await submitForm();
    expect(mocks.save).toHaveBeenCalledWith({ projectId: "proj-0399" });
    expect(reads).toBeLessThanOrEqual(MAX_READS);
  });
});
