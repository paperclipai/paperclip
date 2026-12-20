// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: { id: "company-1", issuePrefix: "ACM" } }) }));

import { _resetPluginModuleLoader, ensurePluginContributionLoaded, PluginSlotOutlet, usePluginSlots } from "./slots";

const contribution: PluginUiContribution = {
  pluginId: "navigation", pluginKey: "fixture.navigation", displayName: "Navigation", version: "1",
  uiEntryFile: "index.js", launchers: [],
  slots: [{ type: "organizationSwitcher", id: "navigation", displayName: "Organizations", exportName: "Switcher" }],
};
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
function Consumer() {
  const { isLoading } = usePluginSlots({ slotTypes: ["organizationSwitcher"] });
  return <span>{isLoading ? "Loading" : "Ready"}</span>;
}
async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>));
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("__paperclipPluginBridge__", {});
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); client.clear(); _resetPluginModuleLoader();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
it("does not wait for or load modules for unrelated slots", async () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  client.setQueryData(queryKeys.plugins.uiContributions, [{ ...contribution,
    slots: [{ type: "page", id: "other", displayName: "Other", exportName: "Page", routePath: "other" }],
  }]);
  await render();
  expect(container.textContent).toBe("Ready");
  expect(fetch).not.toHaveBeenCalled();
});
it("settles when a module import started by another consumer fails", async () => {
  let reject!: (error: Error) => void;
  const fetch = vi.fn(() => new Promise<Response>((_resolve, rejectPromise) => { reject = rejectPromise; }));
  vi.stubGlobal("fetch", fetch); vi.spyOn(console, "error").mockImplementation(() => {});
  client.setQueryData(queryKeys.plugins.uiContributions, [contribution]);
  const loading = ensurePluginContributionLoaded(contribution);
  await render();
  expect(container.textContent).toBe("Loading");
  await act(async () => { reject(new Error("unavailable")); await loading; });
  expect(container.textContent).toBe("Ready");
  expect(fetch).toHaveBeenCalledOnce();
});

it("does not load agent tabs that have not opted into task side panels", async () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  client.setQueryData(queryKeys.plugins.uiContributions, [{ ...contribution,
    slots: [{ type: "detailTab", entityTypes: ["agent"], id: "details", displayName: "Details", exportName: "Details" }],
  }]);
  function TaskConsumer() {
    const { slots } = usePluginSlots({ slotTypes: ["detailTab"], entityType: "agent", taskSidePanel: true });
    return <span>{slots.length}</span>;
  }
  await act(async () => root.render(<QueryClientProvider client={client}><TaskConsumer /></QueryClientProvider>));
  expect(container.textContent).toBe("0");
  expect(fetch).not.toHaveBeenCalled();
});

it("records each plugin module's blob URL with its plugin key for error attribution", async () => {
  const { readPluginModuleOrigin, __resetPluginModuleOrigins } = await import("@/lib/plugin-module-origins");
  __resetPluginModuleOrigins();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("export const Switcher = () => null;")));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://localhost/plugin-module");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    // jsdom cannot import the blob URL; the loader logs that failure and settles.
    await ensurePluginContributionLoaded(contribution);
    expect(readPluginModuleOrigin([
      { stacktrace: { frames: [{ filename: "blob:http://localhost/plugin-module" }] } },
    ])).toBe("fixture.navigation");
  } finally {
    __resetPluginModuleOrigins();
  }
});

it("shows a load error in the outlet, with a link to the plugin's settings, when the module fails to load", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("missing", { status: 404, statusText: "Not Found" })));
  vi.spyOn(console, "error").mockImplementation(() => {});
  client.setQueryData(queryKeys.plugins.uiContributions, [contribution]);
  await act(async () => root.render(
    <MemoryRouter>
      <QueryClientProvider client={client}><PluginSlotOutlet slotTypes={["organizationSwitcher"]} context={{}} /></QueryClientProvider>
    </MemoryRouter>,
  ));
  await vi.waitFor(() => expect(container.textContent).toContain("Navigation: failed to load"));
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("404");
  expect(alert?.className).toContain("text-destructive");
  const link = alert?.querySelector("a");
  expect(link?.textContent).toBe("Open plugin settings");
  expect(link?.getAttribute("href")).toBe("/ACM/company/settings/instance/plugins/navigation");
});

it("does not return cached slots or trigger module loading while enabled is false, and loads once enabled becomes true", async () => {
  const fetch = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetch);
  const projectSidebarContribution: PluginUiContribution = {
    ...contribution,
    slots: [
      {
        type: "projectSidebarItem",
        entityTypes: ["project"],
        id: "project-ext",
        displayName: "Project Ext",
        exportName: "ProjectExt",
      },
    ],
  };
  client.setQueryData(queryKeys.plugins.uiContributions, [projectSidebarContribution]);

  function DeferredConsumer({ enabled }: { enabled: boolean }) {
    const { slots } = usePluginSlots({
      slotTypes: ["projectSidebarItem"],
      entityType: "project",
      companyId: "company-1",
      enabled,
    });
    return <span>{slots.length}</span>;
  }

  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <DeferredConsumer enabled={false} />
      </QueryClientProvider>,
    ),
  );
  expect(container.textContent).toBe("0");
  expect(fetch).not.toHaveBeenCalled();

  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <DeferredConsumer enabled={true} />
      </QueryClientProvider>,
    ),
  );
  expect(container.textContent).toBe("1");
  expect(fetch).toHaveBeenCalledTimes(1);
});
