// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueAttachment } from "@paperclipai/shared";
import type { PluginAttachmentViewerProps } from "@paperclipai/plugin-sdk/ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import type { ResolvedPluginSlot } from "@/plugins/slots";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  slots: [] as unknown[],
  isLoading: false,
  listPending: false,
  modulesLoading: false,
  fail: false,
  received: null as PluginAttachmentViewerProps["attachment"] | null,
  context: null as unknown,
  attachments: [] as unknown[],
}));

vi.mock("@/api/issues", () => ({ issuesApi: { listAttachments: async () => state.attachments } }));
vi.mock("@/plugins/slots", () => ({
  usePluginSlots: ({ select }: { select?: (slots: ResolvedPluginSlot[]) => ResolvedPluginSlot[] }) => ({
    slots: select ? select(state.slots as ResolvedPluginSlot[]) : state.slots,
    isLoading: state.isLoading,
    listPending: state.listPending,
    modulesLoading: state.modulesLoading,
  }),
  PluginSlotMount: ({ slot, context, componentProps, fallback }: { slot: ResolvedPluginSlot; context: unknown; componentProps: { attachment: PluginAttachmentViewerProps["attachment"] }; fallback: ReactNode }) => {
    if (state.fail) return fallback;
    state.received = componentProps.attachment;
    state.context = context;
    return <div data-testid="plugin-viewer">{slot.displayName}: {componentProps.attachment.filename}</div>;
  },
}));

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const attachment = {
  id: "att-1", companyId: "company-1", issueId: "issue-1", contentType: docx, byteSize: 2048, originalFilename: "plan.docx",
  contentPath: "/api/attachments/att-1/content",
} as IssueAttachment;
const viewerSlot = {
  type: "attachmentViewer", id: "word", displayName: "Word viewer", exportName: "WordViewer",
  attachmentMatch: { extensions: [".docx"], maxBytes: 4096 },
  pluginId: "plugin-1", pluginKey: "example.office", pluginDisplayName: "Office viewer", pluginVersion: "1.0.0",
} as ResolvedPluginSlot;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const fetchMock = vi.fn();

async function render(item: IssueAttachment = attachment, settled = true) {
  state.attachments = [item];
  await act(async () => root.render(<QueryClientProvider client={client}><TaskAttachmentPanel issueId="issue-1" attachmentId={item.id} /></QueryClientProvider>));
  await vi.waitFor(() => expect(client.getQueryState(queryKeys.issues.attachments("issue-1"))?.status).toBe("success"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  if (settled) await vi.waitFor(() => expect(container.textContent).not.toContain("Loading file"));
}

beforeEach(() => {
  Object.assign(state, { slots: [viewerSlot], isLoading: false, listPending: false, modulesLoading: false, fail: false, received: null, context: null });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("docx-bytes", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("shows a matching plugin viewer with the host download control", async () => {
  await render();
  expect(container.querySelector("[data-testid=plugin-viewer]")?.textContent).toBe("Word viewer: plan.docx");
  expect(container.querySelector("h2")?.textContent).toBe("plan.docx");
  expect(container.textContent).toContain("Office viewer");
  expect(container.querySelector<HTMLAnchorElement>("a[aria-label='Download plan.docx']")?.getAttribute("href")).toBe("/api/attachments/att-1/content?download=1");
  expect(state.context).toEqual({ companyId: "company-1", entityId: "issue-1", entityType: "issue" });
  expect(state.received).toMatchObject({ id: "att-1", issueId: "issue-1", filename: "plan.docx", contentType: docx, byteSize: 2048 });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("reads the attachment bytes through the host when the viewer asks", async () => {
  await render();
  const blob = await state.received!.readContent();
  expect(await blob.text()).toBe("docx-bytes");
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/attachments/att-1/content", { signal: undefined, credentials: "same-origin" });
  fetchMock.mockResolvedValueOnce(new Response("", { status: 403 }));
  await expect(state.received!.readContent()).rejects.toThrow("Could not read plan.docx (HTTP 403)");
});

it("keeps the core message when no viewer matches", async () => {
  state.slots = [{ ...viewerSlot, attachmentMatch: { extensions: [".pdf"] } }];
  await render();
  expect(container.querySelector("[data-testid=plugin-viewer]")).toBeNull();
  expect(container.textContent).toContain("not supported for text preview");
});

it("keeps the core message for a file over the viewer limit", async () => {
  await render({ ...attachment, byteSize: 5000 });
  expect(container.querySelector("[data-testid=plugin-viewer]")).toBeNull();
  expect(container.textContent).toContain("not supported for text preview");
});

it("shows a loading state, not the no-preview message, while the matching viewer module loads", async () => {
  state.isLoading = true;
  state.modulesLoading = true;
  await render(attachment, false);
  expect(container.querySelector("[data-testid=plugin-viewer]")).toBeNull();
  expect(container.querySelector("[role=status]")?.textContent).toBe("Loading file…");
  expect(container.textContent).not.toContain("not supported");
});

it("shows a loading state, not the no-preview message, while the viewer list loads", async () => {
  state.slots = [];
  state.isLoading = true;
  state.listPending = true;
  await render(attachment, false);
  expect(container.querySelector("[role=status]")?.textContent).toBe("Loading file…");
  expect(container.textContent).not.toContain("not supported");
});

it("shows the no-preview message with the download when the viewer list fails", async () => {
  state.slots = [];
  await render();
  expect(container.textContent).toContain("not supported for text preview");
  expect(container.querySelector("a[href='/api/attachments/att-1/content?download=1']")).not.toBeNull();
});

it("shows a readable message and keeps the download control when the viewer fails", async () => {
  state.fail = true;
  await render();
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Office viewer could not show this file. Download it instead.");
  expect(container.querySelector("a[aria-label='Download plan.docx']")).not.toBeNull();
});

const textAttachment = {
  ...attachment, id: "att-2", contentType: "text/plain", byteSize: 64, originalFilename: "notes.txt",
  contentPath: "/api/attachments/att-2/content",
} as IssueAttachment;
const textViewerSlot = { ...viewerSlot, attachmentMatch: { extensions: [".txt"] } } as ResolvedPluginSlot;
const contentCalls = () => fetchMock.mock.calls.filter(([url]) => url === "/api/attachments/att-2/content");

it("keeps the core text preview when a ready viewer also matches a text file", async () => {
  state.slots = [textViewerSlot];
  fetchMock.mockResolvedValue(new Response("hello", { status: 200 }));
  await render(textAttachment);
  expect(container.querySelector("[data-testid=plugin-viewer]")).toBeNull();
  expect(container.querySelector("[aria-label='notes.txt raw text']")?.textContent).toBe("hello");
  expect(contentCalls()).toHaveLength(1);
});

it("keeps the core text preview while a viewer that matches a text file loads", async () => {
  state.slots = [textViewerSlot];
  state.isLoading = true;
  state.listPending = true;
  state.modulesLoading = true;
  fetchMock.mockResolvedValue(new Response("hello", { status: 200 }));
  await render(textAttachment);
  expect(container.querySelector("[data-testid=plugin-viewer]")).toBeNull();
  expect(container.querySelector("[aria-label='notes.txt raw text']")?.textContent).toBe("hello");
  expect(contentCalls()).toHaveLength(1);
});

it("mounts the first matching viewer by order", async () => {
  state.slots = [
    { ...viewerSlot, attachmentMatch: { extensions: [".pdf"] }, id: "pdf", displayName: "PDF viewer", pluginId: "plugin-3" },
    { ...viewerSlot, id: "first", displayName: "First viewer" },
    { ...viewerSlot, id: "late", displayName: "Late viewer", pluginId: "plugin-2" },
  ];
  await render();
  expect(container.querySelector("[data-testid=plugin-viewer]")?.textContent).toBe("First viewer: plan.docx");
});
