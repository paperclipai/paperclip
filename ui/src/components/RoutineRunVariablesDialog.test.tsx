// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent, Project } from "@paperclipai/shared";
import { RoutineRunVariablesDialog } from "./RoutineRunVariablesDialog";

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn(() => Promise.resolve({ enableIsolatedWorkspaces: false })),
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = {
  id: "agent-nibbler",
  name: "Nibbler",
  role: "engineer",
  title: null,
  status: "idle",
} as Agent;

const projects = ["Paperclip Cloud", "Northwind", "Contoso", "Fabrikam"].map((name, index) => ({
  id: `project-${index}`,
  name,
  description: null,
  color: null,
  executionWorkspacePolicy: null,
  workspaces: [],
})) as unknown as Project[];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
});

function fieldTrigger(labelText: string) {
  const label = [...document.querySelectorAll("label")].find((element) => element.textContent?.trim() === labelText);
  const trigger = label?.parentElement?.querySelector("button");
  if (!trigger) throw new Error(`Missing ${labelText} trigger`);
  return trigger;
}

function clippingAncestor(node: Element) {
  let current = node.parentElement;
  while (current) {
    const className = current.getAttribute("class") ?? "";
    if (/(?:^|\s)overflow-(?:hidden|clip|auto|scroll|y-auto|y-scroll|x-auto)(?:\s|$)/.test(className)) return current;
    current = current.parentElement;
  }
  return null;
}

async function renderDialog(onOpenChange: (open: boolean) => void = () => {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <RoutineRunVariablesDialog
          open
          onOpenChange={onOpenChange}
          companyId="company"
          routineName="Keep model catalogs and sandbox harnesses current"
          projects={projects}
          agents={[agent]}
          defaultProjectId={projects[0]?.id}
          defaultAssigneeAgentId={agent.id}
          variables={[]}
          isPending={false}
          onSubmit={() => {}}
        />
      </QueryClientProvider>,
    );
  });
}

it("lets the project menu extend outside the run dialog so every option stays visible", async () => {
  const onOpenChange = vi.fn();
  await renderDialog(onOpenChange);
  expect(document.body.textContent).toContain("Run routine");

  await act(async () => {
    fieldTrigger("Project").click();
  });

  const menu = document.body.querySelector("[data-slot='popover-content']");
  expect(menu).not.toBeNull();
  expect(clippingAncestor(menu!)).toBeNull();
  const options = [...menu!.querySelectorAll("[data-mobile-entity-picker-list] button")].map((button) => button.textContent?.trim());
  expect(options).toEqual(expect.arrayContaining(["No project", "Paperclip Cloud", "Northwind", "Contoso", "Fabrikam"]));

  const northwind = [...menu!.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Northwind");
  await act(async () => {
    northwind?.click();
  });

  expect(document.body.textContent).toContain("Run routine");
  expect(fieldTrigger("Project").textContent).toContain("Northwind");
  expect(onOpenChange).not.toHaveBeenCalledWith(false);

  await act(async () => {
    fieldTrigger("Agent *").click();
  });
  const agentMenu = document.body.querySelector("[data-slot='popover-content']");
  expect(agentMenu).not.toBeNull();
  expect(clippingAncestor(agentMenu!)).toBeNull();
  expect(agentMenu!.textContent).toContain("Nibbler");
});
