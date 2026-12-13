// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentGroup, ToolConnection } from "@paperclipai/shared";
import { AgentGroupsSection } from "./AgentGroupsSection";

const listGroupsMock = vi.hoisted(() => vi.fn());
const assignConnectionMock = vi.hoisted(() => vi.fn());
const boardAccess = vi.hoisted(() => ({ membershipRole: "admin" }));

vi.mock("@/api/agentGroups", () => ({
  agentGroupsApi: {
    list: (companyId: string) => listGroupsMock(companyId),
    assignConnection: (groupId: string, connectionId: string) => assignConnectionMock(groupId, connectionId),
    unassignConnection: vi.fn(),
    remove: vi.fn(),
  },
}));
vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: async () => ({
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: boardAccess.membershipRole }],
    }),
  },
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const personalGitHub = {
  id: "connection-1",
  companyId: "company-1",
  name: "GitHub",
  credentialPolicy: "per_user",
  connectionPurpose: "tool",
  config: { sourceTemplateKey: "github" },
} as unknown as ToolConnection;

function group(id: string, name: string, connectionIds: string[]): AgentGroup {
  return {
    id,
    companyId: "company-1",
    name,
    description: null,
    agentIds: ["agent-1"],
    connections: connectionIds.map((connectionId) => ({
      connectionId,
      connectionName: "GitHub",
      appKey: "github",
      identity: "personal",
      accountLogin: null,
      missingAgentIds: [],
      assignedAt: new Date("2026-12-01T00:00:00Z"),
    })),
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

async function flushReact() {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function buttonNamed(label: string) {
  return Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
}

describe("AgentGroupsSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    boardAccess.membershipRole = "admin";
    container = document.createElement("div");
    document.body.appendChild(container);
    listGroupsMock.mockResolvedValue([
      group("group-1", "On-demand reviewers", ["connection-1"]),
      group("group-2", "Support agents", []),
    ]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderSection(renderCount = 1, canConfigureConnection = false) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    for (let render = 0; render < renderCount; render += 1) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <AgentGroupsSection connection={personalGitHub} canConfigureConnection={canConfigureConnection} />
          </QueryClientProvider>,
        );
      });
      await flushReact();
    }
  }

  it("lists only the groups that use this connection and explains the identity", async () => {
    await renderSection();

    expect(container.textContent).toContain("On-demand reviewers");
    expect(container.textContent).not.toContain("Support agents");
    expect(container.textContent).toContain("Pull requests open in that person's name.");
  });

  it("assigns the connection to the group that the admin picks", async () => {
    assignConnectionMock.mockResolvedValue(group("group-2", "Support agents", ["connection-1"]));
    await renderSection();

    await act(async () => buttonNamed("Assign to group")?.click());
    await flushReact();
    expect(document.body.textContent).toContain("Support agents");

    const dialogAssignButton = Array.from(document.body.querySelectorAll("[role='dialog'] button")).find(
      (button) => button.textContent?.trim() === "Assign to group",
    ) as HTMLButtonElement | undefined;
    await act(async () => dialogAssignButton?.click());
    await flushReact();

    expect(assignConnectionMock).toHaveBeenCalledWith("group-2", "connection-1");
  });

  it("lets a member assign a connection that they can configure, but not manage groups", async () => {
    boardAccess.membershipRole = "member";
    await renderSection(1, true);

    expect(buttonNamed("Assign to group")).toBeDefined();
    expect(buttonNamed("Remove")).toBeDefined();
    expect(container.textContent).toContain("View groups");
    expect(container.textContent).not.toContain("Manage groups");
  });

  it("hides group assignment from a member who cannot configure the connection", async () => {
    boardAccess.membershipRole = "member";
    await renderSection(1, false);

    expect(buttonNamed("Assign to group")).toBeUndefined();
    expect(buttonNamed("Remove")).toBeUndefined();
  });

  it("matches groups to the connection once across repeated renders at company size", async () => {
    const groupCount = 300;
    const connectionsPerGroup = 20;
    const connectionIdReads = { count: 0, limit: groupCount * connectionsPerGroup };
    const groups = Array.from({ length: groupCount }, (_, groupIndex) => {
      const connectionIds = Array.from({ length: connectionsPerGroup }, (_, connectionIndex) =>
        groupIndex % 2 === 0 && connectionIndex === connectionsPerGroup - 1 ? "connection-1" : `connection-${groupIndex}-${connectionIndex}`,
      );
      const groupRow = group(`group-${groupIndex}`, `Group ${groupIndex}`, connectionIds);
      groupRow.connections = groupRow.connections.map((item) => Object.defineProperty({ ...item }, "connectionId", {
        enumerable: true,
        get() {
          connectionIdReads.count += 1;
          if (connectionIdReads.count > connectionIdReads.limit) throw new Error("Agent groups section exceeded its connection match work limit");
          return item.connectionId;
        },
      }));
      return groupRow;
    });
    listGroupsMock.mockResolvedValue(groups);

    await renderSection(5);

    expect(container.textContent).toContain("Group 298");
    expect(container.textContent).not.toContain("Group 299");
    expect(connectionIdReads.count).toBeGreaterThan(0);
  });
});
