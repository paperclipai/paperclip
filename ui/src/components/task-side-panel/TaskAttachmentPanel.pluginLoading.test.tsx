// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueAttachment } from "@paperclipai/shared";
import type { PluginAttachmentViewerProps } from "@paperclipai/plugin-sdk/ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { _resetPluginModuleLoader } from "@/plugins/slots";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({ attachments: [] as unknown[] }));
vi.mock("@/api/issues", () => ({ issuesApi: { listAttachments: async () => state.attachments } }));

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const attachment = {
  id: "att-1", companyId: "company-1", issueId: "issue-1", contentType: docx, byteSize: 2048, originalFilename: "plan.docx",
  contentPath: "/api/attachments/att-1/content",
} as IssueAttachment;
function viewerContribution(pluginId: string, extension: string, exportName: string): PluginUiContribution {
  return {
    pluginId, pluginKey: `example.${pluginId}`, displayName: `${pluginId} viewer`, version: "1",
    uiEntryFile: "index.js", launchers: [],
    slots: [{ type: "attachmentViewer", id: pluginId, displayName: `${pluginId} viewer`, exportName, attachmentMatch: { extensions: [extension] } }],
  };
}
const office = viewerContribution("office", ".docx", "WordViewer");
const pdf = viewerContribution("pdf", ".pdf", "PdfViewer");
const officeModule = "export const WordViewer = (props) => globalThis.__renderOfficeViewer(props);";

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.stubGlobal("__paperclipPluginBridge__", {});
  vi.stubGlobal("__renderOfficeViewer", ({ attachment: file }: { attachment: PluginAttachmentViewerProps["attachment"] }) =>
    createElement("div", { "data-testid": "plugin-viewer" }, `Word viewer: ${file.filename}`));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  _resetPluginModuleLoader();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows the matching viewer while an unrelated viewer's module never finishes loading", async () => {
  const fetchMock = vi.fn((url: string) => url.includes("/_plugins/pdf/")
    ? new Promise<Response>(() => {})
    : Promise.resolve(new Response(officeModule)));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(URL, "createObjectURL").mockReturnValue(`data:text/javascript,${encodeURIComponent(officeModule)}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  state.attachments = [attachment];
  client.setQueryData(queryKeys.plugins.uiContributions, [pdf, office]);

  await act(async () => root.render(<QueryClientProvider client={client}><TaskAttachmentPanel issueId="issue-1" attachmentId="att-1" /></QueryClientProvider>));

  await vi.waitFor(() => expect(container.querySelector("[data-testid=plugin-viewer]")?.textContent).toBe("Word viewer: plan.docx"));
  expect(container.querySelector("a[aria-label='Download plan.docx']")).not.toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => url.includes("/_plugins/pdf/"))).toBe(false);
});

it("shows the host message and keeps the download when the matching viewer's module fails to load", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500, statusText: "Server Error" })));
  vi.spyOn(console, "error").mockImplementation(() => {});
  state.attachments = [attachment];
  client.setQueryData(queryKeys.plugins.uiContributions, [office]);

  await act(async () => root.render(<QueryClientProvider client={client}><TaskAttachmentPanel issueId="issue-1" attachmentId="att-1" /></QueryClientProvider>));

  await vi.waitFor(() => expect(container.querySelector("[role=alert]")?.textContent).toBe("office viewer could not show this file. Download it instead."));
  expect(container.querySelector("a[aria-label='Download plan.docx']")).not.toBeNull();
});
