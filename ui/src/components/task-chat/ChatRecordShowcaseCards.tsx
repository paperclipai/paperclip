import { useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Circle,
  Filter,
  Film,
  Image as ImageIcon,
  ListChecks,
  Play,
} from "lucide-react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import {
  RecordColumnIcon,
  RecordOptionBadge,
} from "@/components/records/RecordPrimitives";
import { cn } from "@/lib/utils";
import {
  ChatRecordCardShell,
  ChatRecordDatabaseBreadcrumb,
  ChatRecordSemanticChip,
  CompactRecordTable,
} from "./ChatRecordTable";
import type {
  ChatRecordAssetItem,
  ChatRecordDatabaseRef,
  ChatRecordRequirementCheck,
  ChatRecordSummary,
  ChatRecordTableColumn,
  ChatRecordTableRow,
} from "./chat-record-card-types";

/* -------------------------------------------------------------------------- */
/* 5. Record Review / Approval Request Card                                   */
/* -------------------------------------------------------------------------- */

export function RecordReviewCard({
  record,
  checklist,
}: {
  record: ChatRecordSummary;
  checklist: ChatRecordRequirementCheck[];
}) {
  const [decision, setDecision] = useState<
    "pending" | "approved" | "changes_requested"
  >("pending");

  return (
    <ChatRecordCardShell
      testId="chat-record-review"
      ariaLabel={`Review record: ${record.title}`}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {decision === "approved" ? (
              <ChatRecordSemanticChip
                label="Approved"
                cssVar="--status-task-done"
                icon={<Check className="size-3" aria-hidden="true" />}
              />
            ) : decision === "changes_requested" ? (
              <ChatRecordSemanticChip
                label="Changes requested"
                cssVar="--status-task-blocked"
                icon={<AlertTriangle className="size-3" aria-hidden="true" />}
              />
            ) : (
              <ChatRecordSemanticChip
                label="Ready for review"
                cssVar="--status-task-in_review"
                icon={<ListChecks className="size-3" aria-hidden="true" />}
              />
            )}
            <ChatRecordDatabaseBreadcrumb database={record.database} />
          </div>
          <Link
            to={record.href}
            className="block break-words text-sm font-semibold text-foreground hover:underline underline-offset-4"
          >
            {record.title}
          </Link>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={record.href}>
            Open draft
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="space-y-3 px-3 py-2.5 sm:px-4 sm:py-3">
        {record.excerpt ? (
          <blockquote className="rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-foreground">
            {record.excerpt}
          </blockquote>
        ) : null}

        <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
          {record.properties.map((prop) => (
            <div key={prop.key} className="flex min-w-0 items-center gap-2">
              <dt className="flex w-24 shrink-0 items-center gap-1.5 text-muted-foreground">
                <RecordColumnIcon kind={prop.kind} className="size-3.5" />
                <span className="truncate">{prop.label}</span>
              </dt>
              <dd
                className={cn(
                  "min-w-0 flex-1 break-words text-foreground",
                  prop.mono && "font-mono",
                )}
              >
                {prop.option ? (
                  <RecordOptionBadge option={prop.option} />
                ) : prop.relations?.[0] ? (
                  <Link
                    to={prop.relations[0].href}
                    className="underline decoration-border underline-offset-4 hover:decoration-foreground"
                  >
                    {prop.relations[0].title}
                  </Link>
                ) : (
                  prop.value
                )}
              </dd>
            </div>
          ))}
        </dl>

        <ul className="space-y-1.5 border-t border-border/70 pt-3 text-xs">
          {checklist.map((item) => {
            const done = item.satisfied || decision === "approved";
            return (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5"
              >
                <span className="flex min-w-0 items-center gap-2">
                  {done ? (
                    <CheckCircle2
                      className="size-3.5 shrink-0 text-(--status-task-icon-done)"
                      aria-hidden="true"
                    />
                  ) : (
                    <Circle
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  )}
                  <span
                    className={cn(
                      "break-words",
                      done
                        ? "text-muted-foreground"
                        : "font-medium text-foreground",
                    )}
                  >
                    {item.label}
                  </span>
                </span>
                {!done && item.note ? (
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {item.note}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>

      {/* DESIGN.md footer rule: subdued secondary on left, primary action on right */}
      <footer className="flex items-center justify-between gap-3 border-t border-border/70 px-3 py-2.5 sm:px-4 sm:py-3">
        {decision === "pending" ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setDecision("changes_requested")}
            >
              Request changes
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={() => setDecision("approved")}
            >
              Approve record
            </Button>
          </>
        ) : (
          <>
            <span className="text-xs text-muted-foreground">
              {decision === "approved"
                ? "Approved · status moved to Ready"
                : "Changes requested · agent notified"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setDecision("pending")}
            >
              Undo
            </Button>
          </>
        )}
      </footer>
    </ChatRecordCardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 6. Query / Filtered View Card                                              */
/* -------------------------------------------------------------------------- */

export function QueryResultsCard({
  database,
  filters,
  columns,
  rows,
  totalMatches,
}: {
  database: ChatRecordDatabaseRef;
  filters: string[];
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  totalMatches: number;
}) {
  return (
    <ChatRecordCardShell
      testId="chat-record-query-results"
      ariaLabel={`Filtered records in ${database.name}`}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordDatabaseBreadcrumb database={database} />
            <span className="font-mono text-xs text-muted-foreground">
              {totalMatches} matching
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Filter
              className="size-3 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            {filters.map((f) => (
              <span
                key={f}
                className="rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-xs text-foreground"
              >
                {f}
              </span>
            ))}
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={database.href}>
            Open filtered view
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <CompactRecordTable columns={columns} rows={rows} />
    </ChatRecordCardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 7. Media / Asset Gallery Record Card                                       */
/* -------------------------------------------------------------------------- */

export function AssetGalleryRecordCard({
  database,
  headline,
  assets,
}: {
  database: ChatRecordDatabaseRef;
  headline: string;
  assets: ChatRecordAssetItem[];
}) {
  return (
    <ChatRecordCardShell testId="chat-record-asset-gallery" ariaLabel={headline}>
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordDatabaseBreadcrumb database={database} />
            <span className="font-mono text-xs text-muted-foreground">
              {assets.length} assets
            </span>
          </div>
          <h3 className="break-words text-sm font-semibold text-foreground">
            {headline}
          </h3>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={database.href}>
            Open gallery
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 sm:p-4">
        {assets.map((asset) => (
          <Link
            key={asset.id}
            to={asset.href}
            className="group flex flex-col overflow-hidden rounded-md border border-border bg-background transition-colors hover:bg-muted/30"
          >
            <div className="relative aspect-video w-full overflow-hidden bg-muted">
              <img
                src={asset.thumbnailUrl}
                alt={asset.title}
                className="h-full w-full object-cover transition-opacity duration-200 group-hover:opacity-90"
              />
              <div className="absolute bottom-2 left-2 flex items-center gap-1 rounded bg-background/85 px-1.5 py-0.5 font-mono text-xs text-foreground backdrop-blur-xs">
                {asset.mediaKind === "video" ? (
                  <>
                    <Play className="size-3 fill-current" aria-hidden="true" />
                    <span>{asset.durationLabel ?? "Video"}</span>
                  </>
                ) : (
                  <>
                    <ImageIcon className="size-3" aria-hidden="true" />
                    <span>{asset.aspectLabel}</span>
                  </>
                )}
              </div>
              {asset.mediaKind === "video" ? (
                <span className="absolute top-2 right-2 rounded bg-background/85 px-1.5 py-0.5 font-mono text-xs text-muted-foreground backdrop-blur-xs">
                  <Film className="mr-1 inline size-3" aria-hidden="true" />
                  {asset.aspectLabel}
                </span>
              ) : null}
            </div>
            <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
              <span className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                {asset.title}
              </span>
              <div className="flex items-center justify-between gap-2">
                <RecordOptionBadge option={asset.status} />
                {asset.waveLabel ? (
                  <span className="font-mono text-xs text-muted-foreground">
                    {asset.waveLabel}
                  </span>
                ) : null}
              </div>
            </div>
          </Link>
        ))}
      </div>
    </ChatRecordCardShell>
  );
}
