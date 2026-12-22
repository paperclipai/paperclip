import { uiStyle } from "@/lib/ui-refresh";
import type { ActivityEvent } from "@paperclipai/shared";
import { Link2, Plus, Minus } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { IssueReferencePill } from "./IssueReferencePill";

type ActivityIssueReference = {
  id: string;
  identifier?: string | null;
  title?: string | null;
};

function readIssueReferences(details: Record<string, unknown> | null | undefined, key: string): ActivityIssueReference[] {
  const value = details?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is ActivityIssueReference => !!item && typeof item === "object");
}

function Section({
  label,
  icon,
  items,
  strikethrough,
}: {
  label: string;
  icon: React.ReactNode;
  items: ActivityIssueReference[];
  strikethrough?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        aria-label={label}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground"
      >
        {icon}
        <span className="sr-only">{label}</span>
      </span>
      {items.map((issue) => (
        <IssueReferencePill
          key={`${label}:${issue.id}`}
          strikethrough={strikethrough}
          issue={{
            id: issue.id,
            identifier: issue.identifier ?? null,
            title: issue.title ?? issue.identifier ?? issue.id,
          }}
        />
      ))}
    </div>
  );
}

export function IssueReferenceActivitySummary({ event, compact = false }: { event: Pick<ActivityEvent, "details">; compact?: boolean }) {
  const added = readIssueReferences(event.details, "addedReferencedIssues");
  const removed = readIssueReferences(event.details, "removedReferencedIssues");
  if (added.length === 0 && removed.length === 0) return null;

  const summary = (
    <div className={compact ? "space-y-1" : "mt-2 space-y-1"}>
      <Section
        label="Added references"
        icon={<Plus className={uiStyle("h-3 w-3 text-green-600 dark:text-green-400", "h-3 w-3 text-success")} aria-hidden="true" />}
        items={added}
      />
      <Section
        label="Removed references"
        icon={<Minus className={uiStyle("h-3 w-3 text-red-600 dark:text-red-400", "h-3 w-3 text-destructive")} aria-hidden="true" />}
        items={removed}
        strikethrough
      />
    </div>
  );
  if (!compact) return summary;
  return (
    <Popover>
      <PopoverTrigger
        className="relative z-20 inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-1 text-xs text-muted-foreground hover:bg-selected"
        aria-label={`Task references, ${added.length} added, ${removed.length} removed`}
      >
        <Link2 className="size-4" aria-hidden />
        {added.length + removed.length}
      </PopoverTrigger>
      <PopoverContent aria-label="Task references">{summary}</PopoverContent>
    </Popover>
  );
}
