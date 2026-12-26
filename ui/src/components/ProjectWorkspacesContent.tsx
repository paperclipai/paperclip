import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import type { ProjectWorkspaceSummary } from "../lib/project-workspaces-tab";
import { projectWorkspaceUrl } from "../lib/utils";

function workspaceHrefForSummary(summary: ProjectWorkspaceSummary, projectRef: string | null) {
  return summary.kind === "project_workspace" && projectRef
    ? projectWorkspaceUrl({ id: projectRef, urlKey: projectRef }, summary.workspaceId)
    : `/execution-workspaces/${summary.workspaceId}`;
}

export function ProjectWorkspacesContent({
  projectRef,
  summaries,
}: {
  companyId?: string;
  projectId?: string | null;
  projectRef: string | null;
  summaries: ProjectWorkspaceSummary[];
}) {
  if (summaries.length === 0) {
    return <p className="text-sm text-muted-foreground">No non-default workspace activity yet.</p>;
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-background">
      <table aria-label="Workspaces" className="w-full table-fixed text-left text-sm">
        <thead>
          <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
            <th scope="col" className="px-3 py-2.5 font-medium sm:px-4">
              Name
            </th>
            <th scope="col" className="w-24 px-3 py-2.5 text-right font-medium sm:w-28 sm:px-4">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {summaries.map((summary) => {
            const workspaceHref = workspaceHrefForSummary(summary, projectRef);
            return (
              <tr
                key={summary.key}
                className="transition-colors hover:bg-muted/40"
              >
                <td className="min-w-0 px-3 py-2.5 align-middle sm:px-4">
                  <Link
                    to={workspaceHref}
                    title={summary.workspaceName}
                    className="block break-words py-1 font-medium text-foreground line-clamp-2 hover:underline focus-visible:outline-none focus-visible:underline sm:truncate sm:line-clamp-none"
                  >
                    {summary.workspaceName}
                  </Link>
                </td>
                <td className="w-24 px-3 py-2.5 text-right align-middle sm:w-28 sm:px-4">
                  <Button variant="outline" size="sm" asChild>
                    <Link
                      to={workspaceHref}
                      aria-label={`View ${summary.workspaceName}`}
                    >
                      View
                    </Link>
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
