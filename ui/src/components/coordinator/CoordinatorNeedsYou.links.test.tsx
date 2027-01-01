// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem, AttentionReceipt, DecisionHistoryItem } from "@paperclipai/shared";
import { MemoryRouter } from "@/lib/router";
import { NeedsYouPanelRow } from "./NeedsYouCardKit";
import { NeedsYouReceiptCard, NeedsYouTaskLink } from "./NeedsYouCardParts";
import { BlockedTaskCardBody, RecoveryCardBody, ReviewTaskCardBody } from "./NeedsYouCardBodies";
import { CoordinatorDecisionReceipt } from "./CoordinatorDecisionReceipt";
import { CoordinatorReviewPanel, needsYouArtifact } from "./CoordinatorReviewPanel";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { AttentionReceiptList } from "../AttentionViews";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

function makeAttentionItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: "attn-1",
    companyId: "company-1",
    sourceKind: "review",
    severity: "medium",
    rank: 1,
    inlineResolvable: false,
    shelf: false,
    decideBy: null,
    whyNow: "Needs review",
    originAgentName: "Nibbler",
    project: null,
    workspace: null,
    createdAt: "2026-12-18T12:00:00.000Z",
    activityAt: "2026-12-18T12:00:00.000Z",
    changeFingerprint: "fp-1",
    subject: {
      kind: "issue",
      id: "issue-1",
      companyId: "company-1",
      identifier: "PAP-10688",
      title: "Take PAP-10557 on Claude and push the image-drop repair",
      status: "blocked",
      href: "/PAP/issues/PAP-10688",
      metadata: {},
    },
    relatedIssue: {
      kind: "issue",
      id: "issue-1",
      companyId: "company-1",
      identifier: "PAP-10688",
      title: "Take PAP-10557 on Claude and push the image-drop repair",
      status: "blocked",
      href: "/PAP/issues/PAP-10688",
      metadata: {},
    },
    detail: {
      kind: "generic",
      summaryExcerpt: "Summary",
      images: [],
    },
    ...overrides,
  } as unknown as AttentionItem;
}

describe("Decisions page real anchor links", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  async function renderInRouter(node: React.ReactNode, initialEntry = "/PAP/decisions") {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("names a chat card's chat and opens it at the card (PAP-15194)", async () => {
    await renderInRouter(
      <NeedsYouTaskLink
        task={{
          kind: "issue",
          id: "chat-1",
          companyId: "company-1",
          identifier: "PAP-14000",
          title: "Chat with Nibbler",
          status: "in_review",
          href: "/PAP/chats/agent-1#interaction-int-1",
          metadata: { conversationAgentId: "agent-1", conversationAgentName: "Nibbler" },
        }}
      />,
    );

    const link = container.querySelector<HTMLAnchorElement>("a[data-attention-task-link]");
    expect(link?.getAttribute("href")).toBe("/PAP/chats/agent-1#interaction-int-1");
    expect(link?.getAttribute("data-attention-chat-link")).toBe("agent-1");
    expect(link?.textContent).toBe("Chat with Nibbler");
    expect(link?.textContent).not.toContain("Open task");
    expect(link?.textContent).not.toContain("PAP-14000");
  });

  it("renders NeedsYouTaskLink as a real anchor with href so right-click and Cmd-click open in a new tab", async () => {
    const onOpen = vi.fn();
    await renderInRouter(
      <NeedsYouTaskLink
        task={{
          kind: "issue",
          id: "issue-1",
          companyId: "company-1",
          identifier: "PAP-10688",
          title: "Take PAP-10557 on Claude and push the image-drop repair",
          status: "blocked",
          href: "/PAP/issues/PAP-10688",
          metadata: {},
        }}
        onOpen={onOpen}
      />,
    );

    const link = container.querySelector<HTMLAnchorElement>("a[data-attention-task-link]");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/PAP/issues/PAP-10688");
    expect(container.querySelector("button[data-attention-task-link]")).toBeNull();

    // Cmd-click should not trigger onOpen or preventDefault so the browser opens a new tab
    const cmdClick = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true, button: 0 });
    act(() => {
      link!.dispatchEvent(cmdClick);
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(cmdClick.defaultPrevented).toBe(false);
  });

  it("renders NeedsYouReceiptCard task link and View request action as real anchor links", async () => {
    const receipt: AttentionReceipt = {
      id: "receipt-1",
      outcome: "approved",
      actorUserId: "user-2",
      createdAt: "2026-12-18T12:00:00.000Z",
      title: "Approve release",
      reason: null,
      href: "/PAP/approvals/appr-1",
      issue: {
        id: "issue-1",
        identifier: "PAP-10688",
        title: "Release task",
        href: "/PAP/issues/PAP-10688",
      },
    } as unknown as AttentionReceipt;

    await renderInRouter(
      <NeedsYouReceiptCard receipt={receipt} onDismiss={vi.fn()} onOpen={vi.fn()} />,
    );

    const taskLink = container.querySelector<HTMLAnchorElement>("a[data-attention-task-link]");
    expect(taskLink?.getAttribute("href")).toBe("/PAP/issues/PAP-10688");

    const viewRequest = [...container.querySelectorAll<HTMLAnchorElement>("a")].find(
      (anchor) => anchor.textContent?.trim() === "View request",
    );
    expect(viewRequest).toBeDefined();
    expect(viewRequest!.getAttribute("href")).toBe("/PAP/approvals/appr-1");
  });

  it("renders CoordinatorDecisionReceipt as a real anchor link", async () => {
    const item = {
      id: "decision:d-1",
      href: "/PAP/issues/PAP-10688#decision-d-1",
      label: "Ship it",
      resolvedAt: "2026-12-18T12:00:00.000Z",
    } as unknown as DecisionHistoryItem;

    await renderInRouter(<CoordinatorDecisionReceipt item={item} onOpen={vi.fn()} />);

    const anchor = container.querySelector<HTMLAnchorElement>('a[data-decision-history-item="decision:d-1"]');
    expect(anchor).not.toBeNull();
    expect(anchor!.getAttribute("href")).toBe("/PAP/issues/PAP-10688#decision-d-1");
  });

  it("renders ReviewTaskCardBody, BlockedTaskCardBody, and RecoveryCardBody links as real anchors", async () => {
    const onOpen = vi.fn();
    const reviewItem = makeAttentionItem({
      subject: {
        kind: "issue",
        id: "issue-1",
        companyId: "company-1",
        identifier: "PAP-1",
        title: "Review task",
        status: "in_review",
        href: "/PAP/issues/PAP-1",
        metadata: {},
      },
    });
    const blockedItem = makeAttentionItem({
      sourceKind: "blocked_task",
      detail: {
        kind: "blocker",
        blockingIssue: {
          id: "issue-blocker",
          identifier: "PAP-2",
          title: "Unblock prerequisite",
        },
        blockedTaskCount: 1,
      },
    } as unknown as Partial<AttentionItem>);
    const recoveryItem = makeAttentionItem({
      sourceKind: "recovery_action",
      subject: {
        kind: "issue",
        id: "issue-3",
        companyId: "company-1",
        identifier: "PAP-3",
        title: "Recover run",
        status: "paused",
        href: "/PAP/issues/PAP-3#recovery",
        metadata: { kind: "missing_disposition" },
      },
    });

    await renderInRouter(
      <div>
        <ReviewTaskCardBody item={reviewItem} companyId="company-1" onOpen={onOpen} />
        <BlockedTaskCardBody item={blockedItem} companyId="company-1" onOpen={onOpen} />
        <RecoveryCardBody item={recoveryItem} companyId="company-1" onOpen={onOpen} />
      </div>,
    );

    const anchors = [...container.querySelectorAll<HTMLAnchorElement>("a")];
    const hrefs = anchors.map((a) => ({ text: a.textContent?.trim(), href: a.getAttribute("href") }));
    expect(hrefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "Open task", href: "/PAP/issues/PAP-1" }),
        expect.objectContaining({ href: "/PAP/issues/PAP-2" }),
        expect.objectContaining({ text: "Open blocking task", href: "/PAP/issues/PAP-2" }),
        expect.objectContaining({ text: "Open recovery", href: "/PAP/issues/PAP-3#recovery" }),
      ]),
    );
  });

  it("renders NeedsYouPanelRow with href + onOpen as a real anchor that opens sidebar on plain click and allows Cmd-click", async () => {
    const onOpen = vi.fn();
    await renderInRouter(
      <NeedsYouPanelRow
        title="Plan"
        meta="Open in sidebar"
        label="Open Plan in the sidebar"
        href="/PAP/issues/PAP-10688#document-plan"
        onOpen={onOpen}
      />,
    );

    const link = container.querySelector<HTMLAnchorElement>('a[aria-label="Open Plan in the sidebar"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/PAP/issues/PAP-10688#document-plan");

    // Plain click opens sidebar and prevents navigation
    const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      link!.dispatchEvent(plainClick);
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(plainClick.defaultPrevented).toBe(true);

    // Cmd-click does not call onOpen or preventDefault
    const cmdClick = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true, button: 0 });
    act(() => {
      link!.dispatchEvent(cmdClick);
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(cmdClick.defaultPrevented).toBe(false);
  });

  it("renders CoordinatorReviewPanel Open in task action as a real anchor link", async () => {
    await renderInRouter(
      <CoordinatorReviewPanel
        companyId="company-1"
        item={makeAttentionItem()}
        artifact={{ kind: "images" }}
        agentMap={new Map()}
        currentUserId="user-1"
        onOpenTask={vi.fn()}
        onResolved={vi.fn()}
      />,
    );

    const openLink = [...container.querySelectorAll<HTMLAnchorElement>("a")].find((a) =>
      a.textContent?.includes("Open in PAP-10688"),
    );
    expect(openLink).toBeDefined();
    expect(openLink!.getAttribute("href")).toBe("/PAP/issues/PAP-10688");
  });

  it("renders AttentionReceiptList Open action as a real anchor link", async () => {
    const receipt: AttentionReceipt = {
      id: "receipt-1",
      outcome: "approved",
      actorUserId: "user-2",
      createdAt: "2026-12-18T12:00:00.000Z",
      title: "Approve release",
      reason: null,
      href: "/PAP/approvals/appr-1",
      issue: null,
    } as unknown as AttentionReceipt;

    await renderInRouter(
      <AttentionReceiptList receipts={[receipt]} onDismiss={vi.fn()} onOpen={vi.fn()} />,
    );

    const openLink = [...container.querySelectorAll<HTMLAnchorElement>("a")].find((a) =>
      a.textContent?.includes("Open"),
    );
    expect(openLink).toBeDefined();
    expect(openLink!.getAttribute("href")).toBe("/PAP/approvals/appr-1");
  });

  it("preserves requested document revision, interaction, and cross-task owner in needsYouArtifact", () => {
    const item = makeAttentionItem({
      sourceKind: "issue_thread_interaction",
      subject: {
        kind: "issue_thread_interaction",
        id: "int-1",
        companyId: "company-1",
        identifier: null,
        title: "Review design doc",
        status: "pending",
        href: "/PAP/issues/PAP-10688",
        metadata: { issueId: "issue-1", targetDocumentKey: "design" },
      },
      interaction: {
        id: "int-1",
        companyId: "company-1",
        issueId: "issue-1",
        kind: "request_confirmation",
        status: "pending",
        payload: {
          title: "Review design doc",
          prompt: "Please review",
          target: {
            type: "issue_document",
            key: "design",
            revisionId: "rev-99",
            issueId: "issue-owner-2",
          },
        },
      },
    } as unknown as Partial<AttentionItem>);

    const artifact = needsYouArtifact(item);
    expect(artifact).toEqual({
      kind: "document",
      key: "design",
      issueId: "issue-owner-2",
      requestIssueId: "issue-1",
      documentTarget: {
        documentKey: "design",
        revisionId: "rev-99",
        interactionId: "int-1",
        documentIssueId: "issue-owner-2",
        threadId: null,
        commentId: null,
        viewer: null,
      },
    });
    const hash = buildDocumentAnnotationHash((artifact as Extract<typeof artifact, { kind: "document" }>).documentTarget!);
    expect(hash).toBe("#document-design&revision=rev-99&interaction=int-1&documentIssue=issue-owner-2");
  });
});
