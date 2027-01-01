// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLiveEventFreeQueryDefaults } from "@/lib/live-reconcile";
import { queryKeys } from "@/lib/queryKeys";
import { PluginPage } from "./PluginPage";

const listUiContributions = vi.hoisted(() => vi.fn());
const route = vi.hoisted(() => ({ companyPrefix: "RUN", pluginRoutePath: "website-preview" }));
vi.mock("@/api/plugins", () => ({ pluginsApi: { listUiContributions } }));
vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
  Navigate: () => <div>redirected</div>,
  useParams: () => ({ ...route }),
}));
vi.mock("@/context/CompanyContext", () => {
  const value = { companies: [{ id: "company", issuePrefix: "RUN" }], selectedCompanyId: "company" };
  return { useCompany: () => value };
});
vi.mock("@/context/BreadcrumbContext", () => {
  const value = { setBreadcrumbs: () => {} };
  return { useBreadcrumbs: () => value };
});
vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: ({ slot }: { slot: { displayName: string } }) => <h1>{slot.displayName}</h1>,
  resolveRouteSidebarSlot: () => null,
}));
vi.mock("./NotFound", () => ({ NotFoundPage: () => <div>Page not found</div> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const installed = [{
  pluginId: "plugin", pluginKey: "example.preview", displayName: "Website Preview", version: "1.0.0", uiEntryFile: "index.js",
  slots: [{ type: "page", id: "page", displayName: "Synthetic website preview", exportName: "Page", routePath: "website-preview" }],
  launchers: [],
}];

describe("PluginPage with a saved list of plugin pages", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let respond: (value: unknown) => void;

  beforeEach(() => {
    listUiContributions.mockReset().mockImplementation(() => new Promise(resolve => { respond = resolve; }));
    route.pluginRoutePath = "website-preview";
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyLiveEventFreeQueryDefaults(client);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  });

  const open = async (saved: unknown) => {
    client.setQueryData(queryKeys.plugins.uiContributions, saved);
    await act(async () => root.render(<QueryClientProvider client={client}><PluginPage /></QueryClientProvider>));
  };
  const answer = (value: unknown) => act(async () => { respond(value); await new Promise(resolve => setTimeout(resolve, 10)); });

  it("opens the page of a plugin that was installed after the list was saved", async () => {
    await open([]);
    expect(container.textContent).not.toContain("Page not found");
    expect(listUiContributions).toHaveBeenCalledTimes(1);
    await answer(installed);
    expect(container.textContent).toContain("Synthetic website preview");
  });

  it("checks the list again when the person goes from one plugin page to another", async () => {
    await open(installed);
    await answer(installed);
    route.pluginRoutePath = "second";
    await act(async () => root.render(<QueryClientProvider client={client}><PluginPage /></QueryClientProvider>));
    expect(container.textContent).not.toContain("Page not found");
    await answer([...installed, { ...installed[0], pluginId: "second", slots: [{ ...installed[0]!.slots[0], displayName: "Second plugin", routePath: "second" }] }]);
    expect(container.textContent).toContain("Second plugin");
  });

  it("shows a saved page at once and reports a missing page after the check", async () => {
    await open(installed);
    expect(container.textContent).toContain("Synthetic website preview");
    await answer([]);
    expect(container.textContent).toContain("Page not found");
  });
});
