// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import type { ResolvedPluginSlot } from "@/plugins/slots";
import { IssueArtifactFile } from "./IssueArtifactCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({ slots: [] as unknown[] }));
vi.mock("@/plugins/slots", () => ({
  usePluginSlots: ({ select }: { select?: (slots: ResolvedPluginSlot[]) => ResolvedPluginSlot[] }) => ({
    slots: select ? select(state.slots as ResolvedPluginSlot[]) : state.slots,
    isLoading: false,
  }),
}));

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const viewerSlot = {
  type: "attachmentViewer", id: "word", displayName: "Word viewer", exportName: "WordViewer",
  attachmentMatch: { extensions: [".docx"] },
  pluginId: "plugin-1", pluginKey: "example.office", pluginDisplayName: "Office viewer", pluginVersion: "1.0.0",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const openTab = vi.fn();

async function render(withContext = true) {
  const file = (
    <IssueArtifactFile id="wp-1" attachmentId="att-1" title="Plan" summary="" author="Agent" updatedAt="2026-12-01T00:00:00.000Z"
      filename="plan.docx" contentType={docx} contentPath="/api/attachments/att-1/content" downloadPath="/api/attachments/att-1/content?download=1" byteSize={2048} />
  );
  await act(async () => root.render(<QueryClientProvider client={client}>
    {withContext ? <TextAttachmentContext.Provider value={openTab}>{file}</TextAttachmentContext.Provider> : file}
  </QueryClientProvider>));
}

beforeEach(() => {
  state.slots = [viewerSlot];
  openTab.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});

it("offers to open a file in the task panel when a plugin viewer matches it", async () => {
  await render();
  const button = container.querySelector<HTMLButtonElement>("button[aria-label='Open in tab: Plan']");
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  expect(openTab).toHaveBeenCalledExactlyOnceWith("att-1", "plan.docx");
});

it("keeps the download-only card when no viewer matches", async () => {
  state.slots = [{ ...viewerSlot, attachmentMatch: { extensions: [".pdf"] } }];
  await render();
  expect(container.querySelector("button[aria-label='Open in tab: Plan']")).toBeNull();
});

it("keeps the download-only card outside a task panel", async () => {
  await render(false);
  expect(container.querySelector("button[aria-label='Open in tab: Plan']")).toBeNull();
});
