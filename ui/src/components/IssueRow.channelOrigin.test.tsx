// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProvider, Issue } from "@paperclipai/shared";
import { resetAppBrandManifestCacheForTests } from "@/lib/app-brand-assets";
import { InboxIssueMetaLeading } from "./IssueColumns";
import { IssueRow } from "./IssueRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP" },
    companies: [{ id: "company-1", issuePrefix: "PAP" }],
  }),
}));

const MOCK_MANIFEST = {
  schemaVersion: 1,
  providers: [
    { slug: "slack", provider: "Slack", localAsset: "/brands/apps/slack.svg" },
    { slug: "telegram", provider: "Telegram", localAsset: "/brands/apps/telegram.svg" },
    { slug: "github", provider: "GitHub", localAsset: "/brands/apps/github.svg", darkAsset: "/brands/apps/github-dark.svg" },
    { slug: "discord", provider: "Discord", localAsset: "/brands/apps/discord.svg", darkAsset: "/brands/apps/discord-dark.svg" },
    { slug: "microsoft-teams", provider: "Microsoft Teams", localAsset: "/brands/apps/microsoft-teams.svg" },
    { slug: "speko", provider: "Speko", localAsset: "/brands/apps/speko.svg" },
    { slug: "agentmail", provider: "AgentMail", localAsset: "/brands/apps/agentmail.svg" },
    { slug: "imessage-photon", provider: "iMessage Photon", localAsset: "/brands/apps/imessage-photon.png" },
  ],
};

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    companyId: "company-1",
    identifier: "PAP-15425",
    title: "Investigate Slack webhook timeout",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    projectId: null,
    parentId: null,
    createdAt: new Date("2026-12-28T00:00:00Z"),
    updatedAt: new Date("2026-12-28T00:00:00Z"),
    ...overrides,
  } as Issue;
}

describe("IssueRow chat channel origin icon", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    resetAppBrandManifestCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(MOCK_MANIFEST), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })),
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    resetAppBrandManifestCacheForTests();
  });

  it.each([
    ["slack", "From Slack", "/brands/apps/slack.svg"],
    ["telegram", "From Telegram", "/brands/apps/telegram.svg"],
    ["github", "From GitHub", "/brands/apps/github.svg"],
    ["discord", "From Discord", "/brands/apps/discord.svg"],
    ["microsoft-teams", "From Microsoft Teams", "/brands/apps/microsoft-teams.svg"],
    ["speko", "From Speko", "/brands/apps/speko.svg"],
    ["agentmail", "From AgentMail", "/brands/apps/agentmail.svg"],
    ["imessage-photon", "From iMessage Photon", "/brands/apps/imessage-photon.png"],
  ] as Array<[ChatProvider, string, string]>)(
    "renders the %s icon right after the title and before the live slot",
    async (provider, expectedLabel, expectedAsset) => {
      const issue = makeIssue({
        originKind: "chat_channel",
        externalChannelProvider: provider,
      });

      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <IssueRow
                issue={issue}
                presentation="task"
                stableLayout
                metadata={
                  <InboxIssueMetaLeading
                    issue={issue}
                    isLive
                    showStatus={false}
                    showIdentifier={false}
                  />
                }
              />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      const titleCluster = container.querySelector('[data-slot="task-row-title-cluster"]');
      const titleEl = container.querySelector('[data-slot="task-row-title"]');
      const iconEl = container.querySelector('[data-slot="task-row-channel-origin"]');
      const trailingEl = container.querySelector('[data-slot="task-row-trailing"]');

      expect(titleCluster).not.toBeNull();
      expect(titleEl).not.toBeNull();
      expect(iconEl).not.toBeNull();
      expect(trailingEl).not.toBeNull();

      expect(iconEl?.getAttribute("data-channel-provider")).toBe(provider);
      expect(iconEl?.getAttribute("aria-label")).toBe(expectedLabel);
      expect(iconEl?.getAttribute("title")).toBe(expectedLabel);
      expect(iconEl?.className).toContain("shrink-0");
      expect(titleCluster?.contains(iconEl)).toBe(true);
      expect(titleEl?.nextElementSibling).toBe(iconEl);
      expect(
        Boolean(iconEl && trailingEl && (iconEl.compareDocumentPosition(trailingEl) & Node.DOCUMENT_POSITION_FOLLOWING)),
      ).toBe(true);

      const imgs = Array.from(iconEl?.querySelectorAll("img") ?? []);
      expect(imgs.some((img) => img.getAttribute("src") === expectedAsset)).toBe(true);
    },
  );

  it("omits the channel icon for non-chat-channel tasks and falls back to externalChannelBinding", async () => {
    const manualIssue = makeIssue({ id: "manual-1", originKind: "manual" });
    const boundIssue = makeIssue({
      id: "bound-1",
      originKind: "chat_channel",
      externalChannelBinding: {
        provider: "telegram",
        endpointId: "ep-1",
        conversationId: "conv-1",
        externalLabel: "Engineering group",
        state: "active",
      } as unknown as Issue["externalChannelBinding"],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <IssueRow issue={manualIssue} presentation="task" />
            <IssueRow issue={boundIssue} presentation="legacy" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const icons = container.querySelectorAll('[data-slot="task-row-channel-origin"]');
    expect(icons).toHaveLength(1);
    expect(icons[0]?.getAttribute("data-channel-provider")).toBe("telegram");
  });
});
