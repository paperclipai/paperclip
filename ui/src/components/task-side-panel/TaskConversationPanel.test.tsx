// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, api } from "@/api/client";
import type { TaskChatThread } from "@/components/TaskChatThread";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { TaskConversationPanel } from "./TaskConversationPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ThreadProps = ComponentProps<typeof TaskChatThread>;
const thread = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }));

vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: unknown }) => <a>{children as never}</a>,
  useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }),
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ id: "company", issuePrefix: "SRC" }] }) }));
vi.mock("@/components/TaskChatThread", async () => {
  const { useContext } = await import("react");
  const { TextAttachmentContext } = await import("@/context/TextAttachmentContext");
  return {
    TaskChatThread: (props: ThreadProps) => {
      thread.props = props as unknown as Record<string, unknown>;
      const openText = useContext(TextAttachmentContext);
      const brief = props.issueBrief;
      const files = [
        ...(props.attachments ?? []).map(file => file.originalFilename),
        ...(props.workProducts ?? []).map(product => product.title),
      ];
      return (
        <div data-testid="thread">
          {brief && <div data-testid="brief">{brief.description}</div>}
          {files.map(name => <div key={name} data-testid="file">{name}</div>)}
          {openText && <button type="button" data-testid="open-text" onClick={() => openText("attachment", "evidence.txt")}>Open</button>}
          {!brief && !props.comments?.length && <p>No messages yet.</p>}
        </div>
      );
    },
  };
});

const source = {
  id: "source",
  companyId: "company",
  identifier: "SRC-7",
  title: "Related task",
  status: "todo",
  description: "Read the brief before replying.",
  schemaBlocks: [],
  createdByAgentId: null,
  createdByUserId: "user",
  createdAt: "2026-12-01T00:00:00.000Z",
  assigneeAgentId: null,
} as unknown as Issue;

const attachment = {
  id: "attachment",
  companyId: "company",
  issueId: "source",
  issueCommentId: "comment",
  assetId: "asset",
  provider: "local",
  objectKey: "key",
  contentType: "text/plain",
  byteSize: 3,
  sha256: "abc",
  originalFilename: "evidence.txt",
  createdByAgentId: "agent",
  createdByUserId: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  contentPath: "/api/attachments/attachment/content",
};

const workProduct = {
  id: "product",
  companyId: "company",
  issueId: "source",
  type: "artifact",
  provider: "paperclip",
  title: "Published report",
  status: "active",
  reviewState: "none",
  isPrimary: true,
  metadata: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const responses: Array<[RegExp, unknown]> = [
  [/\/issues\/source\/attachments$/, [attachment]],
  [/\/issues\/source\/work-products/, [workProduct]],
  [/\/issues\/source\/recent-comments$/, { comments: [], hasMore: false, oldestCommentId: null }],
  [/\/issues\/source\/tree-control-state/, { activePauseHold: null }],
  [/\/issues\/source$/, source],
];

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  thread.props = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    const match = responses.find(([pattern]) => pattern.test(path.split("?")[0]!));
    return (match ? match[1] : []) as never;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
});

async function renderPanel(panel = <TaskConversationPanel issue={source} currentUserId="user" />) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {panel}
      </QueryClientProvider>,
    );
  });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
}

it("shows the related task's own attachments and work products", async () => {
  await renderPanel();

  const files = [...container.querySelectorAll('[data-testid="file"]')].map(node => node.textContent);
  expect(files).toEqual(["evidence.txt", "Published report"]);
  expect(thread.props?.issueId).toBe("source");
});

it("shows the related task's description as its brief", async () => {
  await renderPanel();

  expect(container.querySelector('[data-testid="brief"]')?.textContent).toBe("Read the brief before replying.");
  expect(container.textContent).not.toContain("No messages yet.");
});

function readsOf(pattern: RegExp) {
  return vi.mocked(api.get).mock.calls.filter(([path]) => pattern.test(String(path).split("?")[0]!)).length;
}

it("polls the related task's work products when its company has no live connection", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await renderPanel();
    const before = readsOf(/\/issues\/source\/work-products/);
    expect(before).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(readsOf(/\/issues\/source\/work-products/)).toBeGreaterThan(before);
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes the related task's status when its company has no live connection", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await renderPanel();
    expect(thread.props?.issueStatus).toBe("todo");
    const reopened = responses.find(([pattern]) => pattern.source === /\/issues\/source$/.source)!;
    reopened[1] = { ...source, status: "in_progress" };
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(thread.props?.issueStatus).toBe("in_progress");
  } finally {
    responses.find(([pattern]) => pattern.source === /\/issues\/source$/.source)![1] = source;
    vi.useRealTimers();
  }
});

it("opens the related task's text files with its own handler, not the host task's", async () => {
  const hostTask = vi.fn();
  const relatedTask = vi.fn();
  await renderPanel(
    <TextAttachmentContext.Provider value={hostTask}>
      <TaskConversationPanel issue={source} currentUserId="user" onOpenTextAttachment={relatedTask} />
    </TextAttachmentContext.Provider>,
  );
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="open-text"]')!.click(); });
  expect(relatedTask).toHaveBeenCalledWith("attachment", "evidence.txt");
  expect(hostTask).not.toHaveBeenCalled();
});

it("does not hand the related task's text files to the host task without its own handler", async () => {
  const hostTask = vi.fn();
  await renderPanel(
    <TextAttachmentContext.Provider value={hostTask}>
      <TaskConversationPanel issue={source} currentUserId="user" />
    </TextAttachmentContext.Provider>,
  );
  expect(container.querySelector('[data-testid="open-text"]')).toBeNull();
});

it("finishes and cancels the related task's decision reviews through its own interactions", async () => {
  const post = vi.spyOn(api, "post").mockImplementation(async (path: string) =>
    ({ id: "decision", issueId: "source", kind: "request_decision_view", status: path.endsWith("/cancel") ? "cancelled" : "answered" }) as never);
  await renderPanel();
  const card = { id: "decision", issueId: "source", kind: "request_decision_view", status: "pending" } as never;
  const before = readsOf(/\/issues\/source\/interactions$/);

  await act(async () => { await (thread.props as unknown as ThreadProps).onSubmitInteractionDecision!(card, { value: "ship", summary: "Ship it" }); });
  expect(post).toHaveBeenCalledWith("/issues/source/interactions/decision/decision", { value: "ship", summary: "Ship it" });
  expect(readsOf(/\/issues\/source\/interactions$/)).toBeGreaterThan(before);

  await act(async () => { await (thread.props as unknown as ThreadProps).onCancelInteraction!(card); });
  expect(post).toHaveBeenCalledWith("/issues/source/interactions/decision/cancel", {});
});

it.each([
  ["run history", /\/issues\/source\/runs$/],
  ["live runs", /\/issues\/source\/live-runs$/],
  ["active run", /\/issues\/source\/active-run$/],
])("shows a retryable error when the related task's %s cannot load", async (_name, failing) => {
  const working = { ...source, status: "in_progress" } as Issue;
  const detail = responses.find(([pattern]) => pattern.source === /\/issues\/source$/.source)!;
  detail[1] = working;
  try {
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      const route = path.split("?")[0]!;
      if (failing.test(route)) throw new ApiError("Server unavailable", 500, { error: "Server unavailable" });
      const match = responses.find(([pattern]) => pattern.test(route));
      return (match ? match[1] : []) as never;
    });
    await renderPanel(<TaskConversationPanel issue={working} currentUserId="user" />);

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Retry");
    const before = readsOf(failing);
    await act(async () => { alert!.querySelector("button")!.click(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(readsOf(failing)).toBeGreaterThan(before);
  } finally {
    detail[1] = source;
  }
});
