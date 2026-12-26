// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWorkspacesContent } from "./ProjectWorkspacesContent";
import type { ProjectWorkspaceSummary } from "../lib/project-workspaces-tab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

function makeSummary(overrides: Partial<ProjectWorkspaceSummary> = {}): ProjectWorkspaceSummary {
  return {
    key: "execution:ws-1",
    kind: "execution_workspace",
    workspaceId: "ws-1",
    workspaceName: "PAP-15146 redesign workspaces table",
    cwd: "/tmp/workspaces/ws-1",
    branchName: "feat/workspaces-table",
    lastUpdatedAt: new Date("2026-12-26T12:00:00Z"),
    projectWorkspaceId: "pw-1",
    executionWorkspaceId: "ws-1",
    executionWorkspaceStatus: "active",
    serviceCount: 2,
    runningServiceCount: 1,
    primaryServiceUrl: "http://localhost:3100",
    primaryServiceUrlRunning: true,
    hasRuntimeConfig: true,
    linkedIssueCount: 1,
    issues: [
      {
        id: "issue-1",
        identifier: "PAP-15146",
        title: "Redesign workspaces tab",
        updatedAt: new Date("2026-12-26T12:00:00Z"),
        status: "in_progress",
        priority: "medium",
      },
    ],
    ...overrides,
  };
}

describe("ProjectWorkspacesContent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders an empty message when there are no workspaces", async () => {
    await act(async () => {
      root.render(
        <ProjectWorkspacesContent
          companyId="company-1"
          projectId="project-1"
          projectRef="paperclip"
          summaries={[]}
        />,
      );
    });

    expect(container.querySelector("table")).toBeNull();
    expect(container.textContent).toContain("No non-default workspace activity yet.");
  });

  it("renders a minimal table with workspace names and View links without extra card metadata", async () => {
    const summaries: ProjectWorkspaceSummary[] = [
      makeSummary({
        key: "project:pw-1",
        kind: "project_workspace",
        workspaceId: "pw-1",
        workspaceName: "paperclip-main",
        executionWorkspaceId: null,
        executionWorkspaceStatus: null,
      }),
      makeSummary({
        key: "execution:ew-1",
        kind: "execution_workspace",
        workspaceId: "ew-1",
        workspaceName: "feature/mobile-workspaces-table-very-long-name",
        executionWorkspaceId: "ew-1",
        executionWorkspaceStatus: "cleanup_failed",
      }),
    ];

    await act(async () => {
      root.render(
        <ProjectWorkspacesContent
          companyId="company-1"
          projectId="project-1"
          projectRef="paperclip"
          summaries={summaries}
        />,
      );
    });

    const table = container.querySelector("table");
    expect(table).not.toBeNull();

    const rows = Array.from(container.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(2);

    const firstRowLinks = Array.from(rows[0]!.querySelectorAll("a"));
    expect(firstRowLinks).toHaveLength(2);
    expect(firstRowLinks[0]?.textContent).toBe("paperclip-main");
    expect(firstRowLinks[0]?.getAttribute("href")).toBe("/projects/paperclip/workspaces/pw-1");
    expect(firstRowLinks[1]?.textContent).toBe("View");
    expect(firstRowLinks[1]?.getAttribute("href")).toBe("/projects/paperclip/workspaces/pw-1");
    expect(firstRowLinks[1]?.getAttribute("aria-label")).toBe("View paperclip-main");

    const secondRowLinks = Array.from(rows[1]!.querySelectorAll("a"));
    expect(secondRowLinks).toHaveLength(2);
    expect(secondRowLinks[0]?.textContent).toBe("feature/mobile-workspaces-table-very-long-name");
    expect(secondRowLinks[0]?.getAttribute("href")).toBe("/execution-workspaces/ew-1");
    expect(secondRowLinks[1]?.textContent).toBe("View");
    expect(secondRowLinks[1]?.getAttribute("href")).toBe("/execution-workspaces/ew-1");

    // Ensure removed card chrome (branch, path, services, linked tasks, runtime/close buttons, cleanup section) is gone.
    expect(container.textContent).not.toContain("feat/workspaces-table");
    expect(container.textContent).not.toContain("/tmp/workspaces/ws-1");
    expect(container.textContent).not.toContain("Start services");
    expect(container.textContent).not.toContain("Stop services");
    expect(container.textContent).not.toContain("Close workspace");
    expect(container.textContent).not.toContain("Linked tasks");
    expect(container.textContent).not.toContain("Cleanup attention needed");
  });
});
