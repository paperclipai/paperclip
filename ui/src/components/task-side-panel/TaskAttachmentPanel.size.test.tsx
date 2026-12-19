// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CompanyArtifact } from "@paperclipai/shared";
import { useArtifactPreview } from "@/components/artifacts/ArtifactPreview";
import { issuesApi } from "@/api/issues";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";

vi.mock("@/components/task-side-panel/TaskDocumentPanel", () => ({ TaskDocumentPanel: () => null }));
vi.mock("@/components/ImageGalleryModal", () => ({
  ImageGalleryModal: ({ items, renderContent }: { items: unknown[]; renderContent: (item: unknown, index: number) => unknown }) => renderContent(items[0], 0),
}));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: () => null }));
vi.mock("@/components/CsvPreview", () => ({ CsvPreview: () => null }));
vi.mock("@/components/PatchLines", () => ({ PatchLines: () => null }));
vi.mock("@/components/QueryView", () => ({
  useQueryView: (query: { status: string }) => ({ kind: query.status === "error" ? "error" : "ready" }),
  QueryErrorState: () => null,
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const html = `<h1>Comparison</h1>${" ".repeat(6 * 1024 * 1024)}`;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function preview(contentType: string, originalFilename: string, byteSize: number, body = html) {
  vi.spyOn(issuesApi, "listAttachments").mockResolvedValue([{
    id: "a1", contentType, originalFilename, byteSize, contentPath: "/api/attachments/a1/content",
  }] as Awaited<ReturnType<typeof issuesApi.listAttachments>>);
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  vi.stubGlobal("fetch", fetch);
  await act(async () => root.render(
    <QueryClientProvider client={client}><TaskAttachmentPanel issueId="i1" attachmentId="a1" /></QueryClientProvider>,
  ));
  await vi.waitFor(() => expect(container.querySelector("iframe, [role=alert]")).not.toBeNull());
  return fetch;
}

it.each([["text/html", "comparison.html"], ["application/octet-stream", "comparison.HTML"]])(
  "opens a multi-megabyte HTML attachment with %s without changing its sandbox",
  async (type, name) => {
    const fetch = await preview(type, name, new TextEncoder().encode(html).byteLength);
    const frame = container.querySelector("iframe");
    expect(frame).not.toBeNull();
    expect(frame?.srcdoc).toContain(html);
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([["text/markdown", "notes.md"], ["text/plain", "notes.txt"], ["text/x-diff", "change.patch"]])(
  "keeps the 512 KiB metadata limit for %s",
  async (type, name) => {
    const fetch = await preview(type, name, 512 * 1024 + 1);
    expect(container.textContent).toContain("too large");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("does not fetch HTML above 25 MiB", async () => {
  const fetch = await preview("text/html", "comparison.html", 25 * 1024 * 1024 + 1);
  expect(container.textContent).toContain("too large");
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects a streamed HTML response above 25 MiB even if metadata reports a smaller file", async () => {
  await preview("text/html", "comparison.html", 1024, " ".repeat(25 * 1024 * 1024 + 1));
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.textContent).toContain("Could not preview");
});

function GalleryPreview({ artifact }: { artifact: CompanyArtifact }) {
  const preview = useArtifactPreview();
  return <><button onClick={() => preview.open(artifact, [artifact])}>Open comparison</button>{preview.modal}</>;
}

it("opens the same large HTML attachment in the artifact gallery", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html)));
  const artifact: CompanyArtifact = {
    id: "a1", source: "attachment", mediaKind: "text", title: "comparison.html", previewText: null,
    contentType: "text/html", contentPath: "/api/attachments/a1/content", openPath: null, downloadPath: null,
    issue: { id: "i1", identifier: "TEST-1", title: "Task" }, project: null, createdByAgent: null,
    updatedAt: "2026-12-14T00:00:00.000Z", href: "/TEST/issues/TEST-1#attachment-a1",
  };
  await act(async () => root.render(
    <QueryClientProvider client={client}><GalleryPreview artifact={artifact} /></QueryClientProvider>,
  ));
  await act(async () => container.querySelector("button")?.click());
  await vi.waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
  expect(container.querySelector("iframe")?.srcdoc).toContain(html);
});
