import type { ReactNode } from "react";
import { ChevronRight, Folder } from "lucide-react";
import { Link } from "@/lib/router";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { ArtifactRow } from "./ArtifactRow";
import { sourceLabel, type ArtifactSubject } from "./kinds";
import { countLabel } from "./when";

const ROW_RULE = "border-b border-(--task-row-rule-color)";
const LIST_ROW = "rounded-none bg-transparent hover:bg-accent/50";

export function ArtifactList({ children, testId = "artifact-v1-list" }: { children: ReactNode; testId?: string }) {
  return (
    <ul data-testid={testId} className="flex w-full flex-col">
      {children}
    </ul>
  );
}

function TaskIdCell({ identifier }: { identifier?: string | null }) {
  return (
    <span className="hidden w-(--task-row-identifier-width) shrink-0 justify-start sm:flex">
      {identifier ? (
        <Link
          to={createIssueDetailPath(encodeURIComponent(identifier))}
          issueQuicklookSide="top"
          issueQuicklookAlign="center"
          data-testid="artifact-v1-list-task-id"
          className="relative z-10 rounded-sm font-(family-name:--task-row-font-mono) text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {sourceLabel(identifier)}
        </Link>
      ) : null}
    </span>
  );
}

function UpdatedCell({ updatedAt }: { updatedAt?: string | null }) {
  return (
    <span className="w-(--task-row-time-width) shrink-0 text-right text-xs text-muted-foreground tabular-nums">
      {updatedAt ? timeAgo(updatedAt) : null}
    </span>
  );
}

export function ArtifactListColumns({ identifier, updatedAt }: { identifier?: string | null; updatedAt?: string | null }) {
  return (
    <>
      <TaskIdCell identifier={identifier} />
      <UpdatedCell updatedAt={updatedAt} />
    </>
  );
}

export interface ArtifactListRowProps {
  subject: ArtifactSubject;
  to?: string;
  onClick?: () => void;
  nested?: boolean;
}

export function ArtifactListRow({ subject, to, onClick, nested = false }: ArtifactListRowProps) {
  const { updatedAt, taskIdentifier } = subject;
  return (
    <li className="relative">
      {nested ? <span aria-hidden data-testid="artifact-v1-list-guide" className="absolute inset-y-0 left-13 w-px bg-border" /> : null}
      <ArtifactRow
        subject={{ ...subject, updatedAt: null }}
        to={to}
        onClick={onClick}
        smallIcon
        className={cn(LIST_ROW, nested ? "pl-18" : cn("pl-8", ROW_RULE))}
        testId={nested ? "artifact-v1-list-child" : "artifact-v1-list-row"}
        trailing={<ArtifactListColumns identifier={nested ? null : taskIdentifier} updatedAt={updatedAt} />}
      />
    </li>
  );
}

export function ArtifactTaskListRow({
  identifier,
  title,
  count,
  updatedAt,
  expanded,
  onToggle,
  children,
}: {
  identifier: string;
  title: string;
  count: number;
  updatedAt: string;
  expanded: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  return (
    <li data-testid="artifact-v1-list-task" data-expanded={expanded}>
      <div className={cn("relative flex w-full items-center gap-2 py-2 pl-2 pr-3 transition-colors hover:bg-accent/50", !expanded && ROW_RULE)}>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${sourceLabel(identifier)} ${title}, ${countLabel(count)}`}
          onClick={onToggle}
          data-testid="artifact-v1-list-task-toggle"
          className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
        <span aria-hidden className="pointer-events-none flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <ChevronRight className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
        </span>
        <span aria-hidden className="pointer-events-none flex h-9 w-10 shrink-0 items-center justify-center text-muted-foreground">
          <Folder className="size-6" strokeWidth={2} />
        </span>
        <span className="pointer-events-none flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium leading-5 text-foreground">{title}</span>
          <span className="text-xs leading-4 text-muted-foreground">{countLabel(count)}</span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <ArtifactListColumns identifier={identifier} updatedAt={updatedAt} />
        </span>
      </div>
      {expanded ? <ul data-testid="artifact-v1-list-children" className={cn("flex flex-col", ROW_RULE)}>{children}</ul> : null}
    </li>
  );
}
