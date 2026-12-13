// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { KanbanBoard } from "./KanbanBoard";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, disableIssueQuicklook: _q, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; disableIssueQuicklook?: boolean }) =>
    <a href={to} {...props}>{children}</a>,
}));

const issue = (projectId: string | null) => ({
  id: `issue-${projectId}`, identifier: "PAP-1", companyId: "company-1", projectId, parentId: null,
  title: "Issue 1", status: "todo", priority: "medium", labels: [], labelIds: [],
  createdAt: new Date("2026-05-05T00:00:00.000Z"), updatedAt: new Date("2026-05-05T00:00:00.000Z"),
}) as unknown as Issue;
const projectById = new Map([["project-1", { name: "Commerce platform", color: "royalblue" }]]);
const render = (props: Partial<React.ComponentProps<typeof KanbanBoard>>) =>
  renderToStaticMarkup(<KanbanBoard issues={[issue("project-1")]} projectById={projectById} onUpdateIssue={vi.fn()} {...props} />);

it("shows the project badge on a card only when Project visibility is on", () => {
  const shown = render({ showProjects: true });
  expect(shown).toContain('title="Commerce platform"');
  expect(shown).toContain("background-color:royalblue");
  expect(render({ showProjects: false })).not.toContain("Commerce platform");
  expect(render({})).not.toContain("Commerce platform");
});

it("omits the badge for unset or unknown projects", () => {
  expect(render({ showProjects: true, issues: [issue(null), issue("unknown")] })).not.toContain("h-1.5 w-1.5 shrink-0 rounded-full");
});
