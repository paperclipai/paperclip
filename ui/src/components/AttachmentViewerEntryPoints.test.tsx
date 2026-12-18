// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueAttachment, IssueWorkProduct } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import type { ResolvedPluginSlot } from "@/plugins/slots";
import { IssueAttachmentsSection } from "./IssueAttachmentsSection";
import { RichWorkProductCard } from "./task-chat/RichWorkProductCard";
import { TaskChatBubble } from "./task-chat/TaskChatBubble";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({ slots: [] as unknown[], artifactsV1: false, enabled: [] as boolean[] }));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: ({ select, enabled }: { select?: (slots: ResolvedPluginSlot[]) => ResolvedPluginSlot[]; enabled?: boolean }) => {
    state.enabled.push(enabled ?? true);
    const slots = enabled === false ? [] : state.slots as ResolvedPluginSlot[];
    return { slots: select ? select(slots) : slots, isLoading: false };
  },
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => <a href={to} {...props}>{children}</a>,
  useLocation: () => ({ pathname: "/PAP/issues/PAP-1", search: "", hash: "", state: null }),
}));
vi.mock("@/hooks/useArtifactsV1Enabled", () => ({ useArtifactsV1Enabled: () => ({ enabled: state.artifactsV1 }) }));
vi.mock("@/hooks/useAgentChatRead", () => ({ useAgentChatRead: () => () => undefined }));
vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({ useCoordinatorPresentation: () => false }));
vi.mock("@/components/EmailMessageCard", () => ({ useEmailComment: () => null }));

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const attachmentId = "11111111-1111-4111-8111-111111111111";
const viewerSlot = {
  type: "attachmentViewer", id: "word", displayName: "Word viewer", exportName: "WordViewer",
  attachmentMatch: { contentTypes: [docx] },
  pluginId: "plugin-1", pluginKey: "example.office", pluginDisplayName: "Office viewer", pluginVersion: "1.0.0",
};

function attachmentOf(contentType: string, originalFilename: string): IssueAttachment {
  return {
    id: attachmentId, companyId: "company-1", issueId: "issue-1", issueCommentId: "msg-1", assetId: "asset-1",
    provider: "local", objectKey: "key", contentType, byteSize: 2048, sha256: "abc", originalFilename,
    createdByAgentId: null, createdByUserId: null,
    createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
    contentPath: `/api/attachments/${attachmentId}/content`,
  };
}

function workProductOf(contentType: string, filename: string): IssueWorkProduct {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id: "wp-1", companyId: "company-1", projectId: null, issueId: "issue-1", executionWorkspaceId: null, runtimeServiceId: null,
    type: "artifact", provider: "paperclip", externalId: "wp-1", title: "Plan", url: `/api/attachments/${attachmentId}/content`,
    status: "active", reviewState: "none", isPrimary: true, healthStatus: "unknown", summary: null,
    metadata: {
      attachmentId, contentType, byteSize: 2048, originalFilename: filename,
      contentPath: `/api/attachments/${attachmentId}/content`,
      openPath: `/api/attachments/${attachmentId}/content`,
      downloadPath: `/api/attachments/${attachmentId}/content?download=1`,
    },
    createdByRunId: null, createdAt: now, updatedAt: now,
  };
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const openTab = vi.fn();

async function render(node: ReactNode, withPanel = true) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        {withPanel ? <TextAttachmentContext.Provider value={openTab}>{node}</TextAttachmentContext.Provider> : node}
      </ThemeProvider>
    </QueryClientProvider>,
  ));
}

function click(element: Element | null) {
  expect(element).not.toBeNull();
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => { element!.dispatchEvent(event); });
  return event.defaultPrevented;
}

beforeEach(() => {
  Object.assign(state, { slots: [viewerSlot], artifactsV1: false, enabled: [] });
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

describe("issue attachments section", () => {
  it("opens a file with a matching viewer in the task panel", async () => {
    await render(<IssueAttachmentsSection attachments={[attachmentOf(docx, "plan.docx")]} onImageClick={() => undefined} />);
    expect(click(container.querySelector("a[title='plan.docx']"))).toBe(true);
    expect(click(container.querySelector("a[aria-label='Open plan.docx']"))).toBe(true);
    expect(openTab).toHaveBeenCalledTimes(2);
    expect(openTab).toHaveBeenCalledWith(attachmentId, "plan.docx");
  });

  it("keeps the new-tab link when no viewer matches", async () => {
    state.slots = [];
    await render(<IssueAttachmentsSection attachments={[attachmentOf(docx, "plan.docx")]} onImageClick={() => undefined} />);
    expect(click(container.querySelector("a[title='plan.docx']"))).toBe(false);
    expect(openTab).not.toHaveBeenCalled();
  });

  it("does not look up viewers outside a task panel", async () => {
    await render(<IssueAttachmentsSection attachments={[attachmentOf(docx, "plan.docx")]} onImageClick={() => undefined} />, false);
    expect(click(container.querySelector("a[title='plan.docx']"))).toBe(false);
    expect(state.enabled.every((enabled) => !enabled)).toBe(true);
  });
});

describe("rich work product card", () => {
  it("offers the task panel for a file with a matching viewer", async () => {
    await render(<RichWorkProductCard workProduct={workProductOf(docx, "plan.docx")} href={null} />);
    click(container.querySelector("button[aria-label='Open in tab: Plan']"));
    expect(openTab).toHaveBeenCalledExactlyOnceWith(attachmentId, "plan.docx");
  });

  it("does not offer the task panel when no viewer matches", async () => {
    state.slots = [];
    await render(<RichWorkProductCard workProduct={workProductOf(docx, "plan.docx")} href={null} />);
    expect(container.querySelector("button[aria-label='Open in tab: Plan']")).toBeNull();
  });
});

describe("task chat bubble", () => {
  const bubble = (contentType = docx, filename = "plan.docx") => (
    <TaskChatBubble
      item={{ kind: "message", id: "msg-1", author: "agent", authorName: "Builder", text: "Here is the plan.", timestamp: "12:00 PM" }}
      attachments={[attachmentOf(contentType, filename)]}
    />
  );

  it("opens a file chip with a matching viewer in the task panel", async () => {
    await render(bubble());
    expect(click(container.querySelector("a[aria-label='Open plan.docx']"))).toBe(true);
    expect(openTab).toHaveBeenCalledExactlyOnceWith(attachmentId, "plan.docx");
  });

  it("keeps the new-tab file chip when no viewer matches", async () => {
    state.slots = [];
    await render(bubble());
    expect(click(container.querySelector("a[aria-label='Open plan.docx']"))).toBe(false);
    expect(openTab).not.toHaveBeenCalled();
  });

  it("opens an artifact row with a matching viewer in the task panel", async () => {
    state.artifactsV1 = true;
    await render(bubble());
    const row = container.querySelector("[data-testid=task-chat-bubble-artifacts-v1] a");
    expect(click(row)).toBe(true);
    expect(openTab).toHaveBeenCalledExactlyOnceWith(attachmentId, "plan.docx");
  });

  it("keeps the new-tab artifact row when no viewer matches", async () => {
    state.artifactsV1 = true;
    state.slots = [];
    await render(bubble());
    expect(click(container.querySelector("[data-testid=task-chat-bubble-artifacts-v1] a"))).toBe(false);
    expect(openTab).not.toHaveBeenCalled();
  });
});
