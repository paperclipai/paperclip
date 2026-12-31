// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { queryKeys } from "./lib/queryKeys";

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.hoisted(() => {
  const sheetProto = window.CSSStyleSheet.prototype as unknown as {
    insertRule: (rule: string, index?: number) => number;
    __deepLinkRoutingPatched?: boolean;
  };
  if (!sheetProto.__deepLinkRoutingPatched) {
    const original = sheetProto.insertRule;
    sheetProto.insertRule = function patched(this: CSSStyleSheet, rule: string, index?: number) {
      try {
        return original.call(this, rule, index);
      } catch {
        try {
          return original.call(this, ".deep-link-routing-noop{}", index);
        } catch {
          return this.cssRules?.length ?? 0;
        }
      }
    };
    sheetProto.__deepLinkRoutingPatched = true;
  }
});

vi.mock("./components/Layout", async () => {
  const { Outlet } = await import("react-router-dom");
  return { Layout: () => <Outlet /> };
});

vi.mock("./components/OnboardingWizardVariant", () => ({
  OnboardingWizardVariant: () => null,
}));

vi.mock("./components/PluginAppShellOverlays", () => ({
  PluginAppShellOverlays: () => null,
}));

vi.mock("./components/CloudAccessGate", async () => {
  const { Outlet } = await import("react-router-dom");
  return { CloudAccessGate: () => <Outlet /> };
});

vi.mock("./pages/Dashboard", () => ({ Dashboard: () => <div>DASHBOARD_PAGE</div> }));
vi.mock("./pages/apps/Browse", () => ({ Browse: () => <div>CONNECTORS_PAGE</div> }));
vi.mock("./pages/apps/AppsConnect", () => ({ AppsConnect: () => <div>CONNECT_APP_PAGE</div> }));
vi.mock("./pages/AgentChats", () => ({ AgentChats: () => <div>CHATS_PAGE</div> }));
vi.mock("./pages/Inbox", () => ({ Inbox: () => <div>INBOX_PAGE</div> }));
vi.mock("./pages/Issues", () => ({ Issues: () => <div>TASKS_PAGE</div> }));
vi.mock("./pages/RecordDatabases", () => ({
  RecordDatabases: () => <div>DATABASES_PAGE</div>,
  RecordDetail: () => <div>RECORD_DETAIL_PAGE</div>,
  RecordPathRoute: () => <div>DATABASE_PATH_PAGE</div>,
}));

const PAP_COMPANY = {
  id: "company-1",
  name: "Paperclip",
  issuePrefix: "PAP",
  status: "active",
};
vi.mock("./context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [PAP_COMPANY],
    selectedCompanyId: PAP_COMPANY.id,
    selectedCompany: PAP_COMPANY,
    loading: false,
  }),
  CompanyProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

async function renderAppAt(container: HTMLElement, path: string) {
  const root = createRoot(container);
  flushSync(() => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <App />
      </MemoryRouter>,
    );
  });
  return root;
}

function currentLocation(container: HTMLElement): string {
  return container.querySelector('[data-testid="location"]')?.textContent ?? "";
}

describe("App deep-link routing for links written outside the app", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it.each([
    ["/dashboard", "/PAP/dashboard", "DASHBOARD_PAGE"],
    ["/apps", "/PAP/apps", "CONNECTORS_PAGE"],
    ["/chats", "/PAP/chats", "CHATS_PAGE"],
  ])("forwards unprefixed %s to %s", async (from, to, sentinel) => {
    const root = await renderAppAt(container, from);
    await vi.waitFor(() => expect(container.textContent).toContain(sentinel));
    expect(currentLocation(container)).toBe(to);
    expect(container.textContent).not.toContain("No organization matches prefix");
    flushSync(() => root.unmount());
  });

  it("keeps the query string, so a docs link can open one connector", async () => {
    const root = await renderAppAt(container, "/apps/connect?source=notion");
    await vi.waitFor(() => expect(container.textContent).toContain("CONNECT_APP_PAGE"));
    expect(currentLocation(container)).toBe("/PAP/apps/connect?source=notion");
    flushSync(() => root.unmount());
  });

  it("sends a connect link with no connector to the Connectors list", async () => {
    const root = await renderAppAt(container, "/apps/connect");
    await vi.waitFor(() => expect(container.textContent).toContain("CONNECTORS_PAGE"));
    expect(currentLocation(container)).toBe("/PAP/apps");
    flushSync(() => root.unmount());
  });

  it("forwards unprefixed /inbox into the reader's company", async () => {
    const root = await renderAppAt(container, "/inbox");
    await vi.waitFor(() => expect(currentLocation(container)).toMatch(/^\/PAP\/(inbox\/|issues\?)/));
    flushSync(() => root.unmount());
  });

  it("leaves a path that is not a registered surface unresolved", async () => {
    const root = await renderAppAt(container, "/apps/not-a-real-page");
    await vi.waitFor(() => expect(container.textContent).not.toBe(""));
    expect(currentLocation(container)).toBe("/apps/not-a-real-page");
    flushSync(() => root.unmount());
  });

  it("waits for delayed experimental settings before redirecting /inbox bookmarks when opted out", async () => {
    let resolveExperimental!: (value: { enableCombinedInboxTasks: boolean }) => void;
    mockInstanceSettingsApi.getExperimental.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveExperimental = resolve;
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
    client.setQueryData(queryKeys.workspacePreferences.mine("viewer"), {
      userId: "viewer",
      coordinatorWorkspaceEnabled: false,
    });

    const root = createRoot(container);
    try {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/PAP/inbox/unread"]}>
              <LocationProbe />
              <App />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      // While experimental settings are still in flight, do not rewrite the URL to /PAP/issues?view=unread.
      expect(currentLocation(container)).toBe("/PAP/inbox/unread");
      expect(container.textContent).not.toContain("TASKS_PAGE");

      resolveExperimental({ enableCombinedInboxTasks: false });
      await vi.waitFor(() => expect(container.textContent).toContain("INBOX_PAGE"));
      expect(currentLocation(container)).toBe("/PAP/inbox/unread");
    } finally {
      flushSync(() => root.unmount());
      client.clear();
    }
  });

  it("redirects /inbox bookmarks into Tasks once delayed experimental settings resolve enabled", async () => {
    let resolveExperimental!: (value: { enableCombinedInboxTasks: boolean }) => void;
    mockInstanceSettingsApi.getExperimental.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveExperimental = resolve;
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
    client.setQueryData(queryKeys.workspacePreferences.mine("viewer"), {
      userId: "viewer",
      coordinatorWorkspaceEnabled: false,
    });

    const root = createRoot(container);
    try {
      flushSync(() => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/PAP/inbox/unread"]}>
              <LocationProbe />
              <App />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      expect(currentLocation(container)).toBe("/PAP/inbox/unread");

      resolveExperimental({ enableCombinedInboxTasks: true });
      await vi.waitFor(() => expect(container.textContent).toContain("TASKS_PAGE"));
      expect(currentLocation(container)).toBe("/PAP/issues?view=unread");
    } finally {
      flushSync(() => root.unmount());
      client.clear();
    }
  });

  it.each([
    ["/PAP/databases", "/PAP/databases", "DATABASES_PAGE"],
    ["/PAP/databases/aeo/competitors", "/PAP/databases/aeo/competitors", "DATABASE_PATH_PAGE"],
    ["/PAP/databases/item/rec-123", "/PAP/databases/item/rec-123", "RECORD_DETAIL_PAGE"],
    ["/databases", "/PAP/databases", "DATABASES_PAGE"],
    ["/PAP/records", "/PAP/databases", "DATABASES_PAGE"],
    [
      "/PAP/records/aeo/competitors?view=board&record=rec-1#top",
      "/PAP/databases/aeo/competitors?view=board&record=rec-1#top",
      "DATABASE_PATH_PAGE",
    ],
    [
      "/PAP/records/issues",
      "/PAP/databases/issues",
      "DATABASE_PATH_PAGE",
    ],
    [
      "/PAP/records/issues?view=board#top",
      "/PAP/databases/issues?view=board#top",
      "DATABASE_PATH_PAGE",
    ],
    [
      "/PAP/records/item/rec-123?tab=body#notes",
      "/PAP/databases/item/rec-123?tab=body#notes",
      "RECORD_DETAIL_PAGE",
    ],
    ["/records", "/PAP/databases", "DATABASES_PAGE"],
    [
      "/records/aeo/competitors?view=board",
      "/PAP/databases/aeo/competitors?view=board",
      "DATABASE_PATH_PAGE",
    ],
  ])("routes %s to %s (%s)", async (initialPath, expectedLocation, expectedMarker) => {
    const root = await renderAppAt(container, initialPath);
    try {
      await vi.waitFor(() => {
        expect(container.textContent).toContain(expectedMarker);
        expect(currentLocation(container)).toBe(expectedLocation);
      });
    } finally {
      flushSync(() => root.unmount());
    }
  });
});
