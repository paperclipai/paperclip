// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { useAttachmentViewerSlot, useOpensInTaskPanel } from "./attachment-viewer";
import { _resetPluginModuleLoader } from "./slots";

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const office: PluginUiContribution = {
  pluginId: "office", pluginKey: "example.office", displayName: "Office viewer", version: "1",
  uiEntryFile: "index.js", launchers: [],
  slots: [{ type: "attachmentViewer", id: "word", displayName: "Word viewer", exportName: "WordViewer", attachmentMatch: { contentTypes: [docx] } }],
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;

function Consumer({ enabled }: { enabled: boolean }) {
  const opensInPanel = useOpensInTaskPanel(enabled);
  return <span>{opensInPanel({ contentType: docx, originalFilename: "plan.docx", byteSize: 2048 }) ? "panel" : "link"}</span>;
}

async function render(enabled: boolean) {
  await act(async () => root.render(<QueryClientProvider client={client}><Consumer enabled={enabled} /></QueryClientProvider>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("__paperclipPluginBridge__", {});
  fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.plugins.uiContributions, [office]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  _resetPluginModuleLoader();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not load viewer modules outside the task view, even with cached viewers", async () => {
  await render(false);
  expect(container.textContent).toBe("link");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("loads the viewer module inside the task view", async () => {
  await render(true);
  expect(container.textContent).toBe("panel");
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("does not load viewer modules for an artifact without a task panel", async () => {
  function ArtifactConsumer() {
    const { slot } = useAttachmentViewerSlot(null);
    return <span>{slot ? "viewer" : "none"}</span>;
  }
  await act(async () => root.render(<QueryClientProvider client={client}><ArtifactConsumer /></QueryClientProvider>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(container.textContent).toBe("none");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("falls back to host previews without a query client", async () => {
  function DetachedConsumer() {
    const opensInPanel = useOpensInTaskPanel(true);
    const { slot, pending } = useAttachmentViewerSlot({ contentType: docx, originalFilename: "plan.docx", byteSize: 2048 });
    const word = opensInPanel({ contentType: docx, originalFilename: "plan.docx", byteSize: 2048 }) ? "panel" : "link";
    const text = opensInPanel({ contentType: "text/plain", originalFilename: "notes.txt", byteSize: 12 }) ? "panel" : "link";
    return <span>{`${word} ${text} ${slot ? "viewer" : "none"} ${pending ? "pending" : "settled"}`}</span>;
  }
  await act(async () => root.render(<DetachedConsumer />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(container.textContent).toBe("link panel none settled");
  expect(fetchMock).not.toHaveBeenCalled();
});
