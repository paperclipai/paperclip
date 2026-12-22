// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueDocument } from "@paperclipai/shared";
import { TaskChatPlanPreviewCard } from "./TaskChatPlanPreviewCard";

const state = vi.hoisted(() => ({ artifactsV1: true, coordinator: false }));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, disableIssueQuicklook, ...props }: { to: string; children: React.ReactNode; disableIssueQuicklook?: boolean } & React.ComponentProps<"a">) => (
    <a href={to} data-quicklook={disableIssueQuicklook ? "off" : "on"} {...props}>{children}</a>
  ),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: state.artifactsV1, loaded: true }),
}));

vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => state.coordinator,
}));

const plan = {
  id: "doc-1",
  issueId: "issue-1",
  key: "plan",
  title: null,
  body: "# Hourly pull request follow-up\n\n- Check open pull requests",
  latestRevisionId: "rev-3",
  latestRevisionNumber: 3,
  updatedAt: new Date("2026-12-07T12:00:00Z"),
} as unknown as IssueDocument;

const render = () => renderToStaticMarkup(<TaskChatPlanPreviewCard source={{ kind: "saved", document: plan }} />);

describe("TaskChatPlanPreviewCard with Artifacts V1", () => {
  beforeEach(() => {
    state.artifactsV1 = true;
    state.coordinator = false;
  });

  it("shows a saved plan as an artifact row that opens the plan", () => {
    const html = render();
    expect(html).toContain('data-testid="task-chat-plan-preview"');
    expect(html).toContain("data-artifact-row");
    expect(html).toContain('aria-label="Open Hourly pull request follow-up revision 3"');
    expect(html).toContain('href="#document-plan"');
    expect(html).toContain("data-plan-expand");
    expect(html).not.toContain("data-sidebar-document-link");
    expect(html).not.toContain("plan.md");
  });

  it("links the coordinator's row to the plan in the sidebar without an issue quicklook", () => {
    state.coordinator = true;
    const html = render();
    expect(html).toContain("data-artifact-row");
    expect(html).toContain('href="/issues/issue-1#document-plan');
    expect(html).toContain('data-quicklook="off"');
    expect(html).toContain("data-sidebar-document-link");
    expect(html).toContain('aria-label="Open Hourly pull request follow-up revision 3 in task sidebar"');
    expect(html).not.toContain("data-plan-expand");
    expect(html).not.toContain("in the sidebar");
  });

  it("names an untitled plan after its document", () => {
    const html = renderToStaticMarkup(<TaskChatPlanPreviewCard source={{ kind: "saved", document: { ...plan, body: "- Check open pull requests" } }} />);
    expect(html).toContain('aria-label="Open Plan revision 3"');
  });

  it("keeps the plan card while Artifacts V1 is off", () => {
    state.artifactsV1 = false;
    const html = render();
    expect(html).not.toContain("data-artifact-row");
    expect(html).toContain("Hourly pull request follow-up");
  });
});
