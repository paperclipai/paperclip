// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolApplication, ToolConnection } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { accessApi } from "@/api/access";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { Connections } from "./Connections";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "APP", name: "Acme" },
  }),
}));

vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => ({ reserve: vi.fn(), open: vi.fn(), cancel: vi.fn(), fallback: null }),
}));

vi.mock("./useReviewCount", () => ({ useReviewCount: () => 0 }));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn(),
    listApplications: vi.fn(),
    listConnections: vi.fn(),
    listProfiles: vi.fn(),
    getCloudConnectorEnrollment: vi.fn(),
    archiveConnection: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: vi.fn() },
}));

const toastMock = vi.fn();
vi.mock("@/context/ToastContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/context/ToastContext")>();
  return { ...actual, useToast: () => ({ pushToast: toastMock }) };
});

function slackApplication(): ToolApplication {
  return {
    id: "app-slack-1",
    companyId: "company-1",
    applicationKey: "app-gallery:slack",
    name: "Slack",
    type: "mcp_remote",
    status: "draft",
    metadata: { sourceTemplateKey: "slack" },
  } as unknown as ToolApplication;
}

function slackDraft(): ToolConnection {
  return {
    id: "conn-slack-draft",
    companyId: "company-1",
    applicationId: "app-slack-1",
    name: "Acme Slack",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "draft",
    enabled: false,
    firstSignInPending: true,
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "slack" },
    transportConfig: { sourceTemplateKey: "slack" },
  } as unknown as ToolConnection;
}

let host: HTMLDivElement;
let root: Root;
let archived = false;

async function renderConnections() {
  window.history.replaceState({}, "", "/APP/apps/connections");
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <BreadcrumbProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/:companyPrefix/apps/connections" element={<Connections />} />
              </Routes>
            </BrowserRouter>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  toastMock.mockReset();
  archived = false;
  vi.mocked(toolsApi.listGallery).mockResolvedValue({ apps: [] } as never);
  vi.mocked(toolsApi.listApplications).mockImplementation(async () => ({
    applications: [{ ...slackApplication(), status: archived ? "archived" : "draft" }],
  }) as never);
  vi.mocked(toolsApi.listConnections).mockImplementation(async () => ({
    connections: [{ ...slackDraft(), status: archived ? "archived" : "draft" }],
  }) as never);
  vi.mocked(toolsApi.listProfiles).mockResolvedValue({ profiles: [] } as never);
  vi.mocked(toolsApi.getCloudConnectorEnrollment).mockResolvedValue({ configured: true } as never);
  vi.mocked(accessApi.listUserDirectory).mockResolvedValue({ users: [] } as never);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  vi.resetAllMocks();
});

describe("Connections draft visibility", () => {
  it("shows a first-sign-in OAuth draft and deletes it through archiveConnection", async () => {
    const connection = slackDraft();
    const archiveSpy = vi.mocked(toolsApi.archiveConnection).mockImplementation(async () => {
      archived = true;
      return {
        ...connection,
        status: "archived",
        removal: {},
      } as never;
    });

    await renderConnections();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Setup incomplete");
    });
    const deleteButton = host.querySelector<HTMLButtonElement>('button[aria-label^="Delete "]');
    expect(deleteButton).not.toBeNull();

    await act(async () => {
      deleteButton!.click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Delete Slack connection?");
    });
    const confirmButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
      /Delete connection/i.test(button.textContent ?? ""),
    );
    expect(confirmButton).toBeTruthy();

    await act(async () => {
      confirmButton!.click();
    });
    await vi.waitFor(() => {
      expect(archiveSpy).toHaveBeenCalledWith(connection.id);
    });
    await vi.waitFor(() => {
      expect(host.textContent).not.toContain("Setup incomplete");
      expect(host.textContent).not.toContain("Acme Slack");
      expect(host.textContent).toContain("No connections yet.");
    });
  });
});
