import { useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  FileText,
  Filter,
  Film,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Lock,
  Pencil,
  Play,
  Plus,
  RotateCcw,
} from "lucide-react";
import { Link } from "@/lib/router";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { TabBar, type TabBarItem } from "@/components/TabBar";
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
  ChatRecordBulkGroup,
  ChatRecordCleanupItem,
  ChatRecordDatabaseRef,
  ChatRecordEdgeNotice,
  ChatRecordFieldDiff,
  ChatRecordRequirementCheck,
  ChatRecordSummary,
  ChatRecordTableColumn,
  ChatRecordTableRow,
} from "./chat-record-card-types";

/* -------------------------------------------------------------------------- */
/* 1. Single Record Spotlight                                                 */
/* -------------------------------------------------------------------------- */

export function SingleRecordCard({
  record,
  actionLabel = "Open record",
}: {
  record: ChatRecordSummary;
  actionLabel?: string;
}) {
  return (
    <ChatRecordCardShell
      testId="chat-record-single"
      ariaLabel={`Record: ${record.title}`}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordDatabaseBreadcrumb database={record.database} />
            {record.generation != null ? (
              <span className="font-mono text-xs text-muted-foreground">
                v{record.generation}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={record.href}
              className="break-words text-sm font-semibold text-foreground hover:underline underline-offset-4"
            >
              {record.title}
            </Link>
            {record.status ? <RecordOptionBadge option={record.status} /> : null}
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={record.href}>
            {actionLabel}
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {record.properties.length > 0 || record.excerpt ? (
        <div className="space-y-3 px-3 py-2.5 sm:px-4 sm:py-3">
          {record.properties.length > 0 ? (
            <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
              {record.properties.map((prop) => (
                <div key={prop.key} className="flex min-w-0 items-baseline gap-2">
                  <dt className="flex w-24 shrink-0 items-center gap-1.5 text-muted-foreground sm:w-28">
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
                    ) : prop.options && prop.options.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {prop.options.map((opt) => (
                          <RecordOptionBadge key={opt.key} option={opt} />
                        ))}
                      </div>
                    ) : prop.relations ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {prop.relations.slice(0, 2).map((rel) => (
                          <Link
                            key={rel.id}
                            to={rel.href}
                            className="inline-flex max-w-full items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                          >
                            <span className="truncate">{rel.title}</span>
                          </Link>
                        ))}
                        {prop.relations.length > 2 ? (
                          <span className="font-mono text-xs text-muted-foreground">
                            +{prop.relations.length - 2}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="break-words">{prop.value ?? "—"}</span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}

          {record.excerpt ? (
            <p className="rounded-md bg-muted/35 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
              {record.excerpt}
            </p>
          ) : null}
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <span className="min-w-0 break-all font-mono">
          {[record.recordKey, record.updatedBy, record.updatedAt]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {record.linkedTasks && record.linkedTasks.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {record.linkedTasks.map((t) => (
              <Link
                key={t.identifier}
                to={t.href}
                className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-accent"
              >
                {t.identifier}
              </Link>
            ))}
          </div>
        ) : null}
      </footer>
    </ChatRecordCardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. Created / Updated Batch — Table of Records                              */
/* -------------------------------------------------------------------------- */

export function CreatedRecordsTableCard({
  database,
  columns,
  rows,
  totalCreated,
  initialVisible = 4,
  headline,
  chipLabel,
  chipCssVar = "--status-task-done",
  showMutationBadge = false,
}: {
  database: ChatRecordDatabaseRef;
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  totalCreated: number;
  initialVisible?: number;
  headline?: string;
  chipLabel?: string;
  chipCssVar?: string;
  showMutationBadge?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const visibleRows = expanded ? rows : rows.slice(0, initialVisible);
  const hiddenCount = Math.max(0, rows.length - visibleRows.length);
  const resolvedHeadline =
    headline ?? `Created ${totalCreated} ${database.name.toLowerCase()}`;
  const resolvedChip = chipLabel ?? `+${totalCreated} created`;

  return (
    <ChatRecordCardShell
      testId="chat-record-created-table"
      ariaLabel={resolvedHeadline}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordSemanticChip
              label={resolvedChip}
              cssVar={chipCssVar}
              icon={<Plus className="size-3" aria-hidden="true" />}
            />
            <ChatRecordDatabaseBreadcrumb database={database} />
          </div>
          <h3 className="break-words text-sm font-semibold text-foreground">
            {resolvedHeadline}
          </h3>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={database.href}>
            Open table
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <CompactRecordTable
        columns={columns}
        rows={visibleRows}
        showMutationBadge={showMutationBadge}
      />

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <span className="font-mono">
          Showing {visibleRows.length} of {totalCreated}
          {totalCreated > rows.length ? ` · Limited preview (latest ${rows.length})` : ""}
        </span>
        {rows.length > initialVisible ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <>
                Show fewer
                <ChevronUp className="size-3.5" aria-hidden="true" />
              </>
            ) : (
              <>
                Show {hiddenCount} more
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </>
            )}
          </Button>
        ) : null}
      </footer>
    </ChatRecordCardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. Updated Record — Property & Content Diff Card                           */
/* -------------------------------------------------------------------------- */

export function UpdatedRecordDiffCard({
  record,
  diffs,
  notesSummary,
}: {
  record: ChatRecordSummary;
  diffs: ChatRecordFieldDiff[];
  notesSummary?: string;
}) {
  return (
    <ChatRecordCardShell
      testId="chat-record-updated-diff"
      ariaLabel={`Updated record: ${record.title}`}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordSemanticChip
              label={`Updated · v${record.generation ?? 2}`}
              cssVar="--status-task-in_progress"
              icon={<Pencil className="size-3" aria-hidden="true" />}
            />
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
            Inspect record
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {diffs.length > 0 ? (
        <div className="divide-y divide-border/70">
          {diffs.map((diff) => (
            <div
              key={diff.key}
              className="flex flex-col gap-1 px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:gap-3 sm:px-4"
            >
              <div className="flex w-full shrink-0 items-center gap-1.5 text-muted-foreground sm:w-32">
                <RecordColumnIcon kind={diff.kind} className="size-3.5" />
                <span className="truncate font-medium">{diff.label}</span>
              </div>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                {diff.deltaLabel ? (
                  <span className="break-words font-mono text-foreground">
                    {diff.deltaLabel}
                  </span>
                ) : diff.before ? (
                  <>
                    <span className="inline-flex min-w-0 items-center text-muted-foreground line-through">
                      {diff.before.option ? (
                        <RecordOptionBadge
                          option={diff.before.option}
                          className="opacity-70"
                        />
                      ) : (
                        <span
                          className={cn(
                            "break-words",
                            diff.before.mono && "font-mono",
                          )}
                        >
                          {diff.before.text ?? "Empty"}
                        </span>
                      )}
                    </span>
                    <ArrowRight
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="inline-flex min-w-0 items-center text-foreground">
                      {diff.after?.option ? (
                        <RecordOptionBadge option={diff.after.option} />
                      ) : (
                        <span
                          className={cn(
                            "break-words font-medium",
                            diff.after?.mono && "font-mono",
                          )}
                        >
                          {diff.after?.text ?? "Empty"}
                        </span>
                      )}
                    </span>
                  </>
                ) : (
                  <span className="inline-flex min-w-0 items-center text-foreground">
                    {diff.after?.option ? (
                      <RecordOptionBadge option={diff.after.option} />
                    ) : (
                      <span
                        className={cn(
                          "break-words font-medium",
                          diff.after?.mono && "font-mono",
                        )}
                      >
                        {diff.after?.text ?? "Updated"}
                      </span>
                    )}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {notesSummary ? (
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <FileText className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="break-words">{notesSummary}</span>
          </span>
          {record.updatedAt ? (
            <span className="shrink-0 font-mono">{record.updatedAt}</span>
          ) : null}
        </footer>
      ) : null}
    </ChatRecordCardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. Bulk Mutation Summary — Multi-Database Rollup                           */
/* -------------------------------------------------------------------------- */

export function BulkMutationSummaryCard({
  headline,
  groups,
  defaultGroupId,
}: {
  headline: string;
  groups: ChatRecordBulkGroup[];
  defaultGroupId?: string;
}) {
  const initialId = defaultGroupId ?? groups[0]?.id ?? "";
  const [activeId, setActiveId] = useState(initialId);
  const resolvedActiveId = groups.some((g) => g.id === activeId)
    ? activeId
    : (groups[0]?.id ?? "");

  const totalCreated = groups.reduce((acc, g) => acc + g.createdCount, 0);
  const totalUpdated = groups.reduce((acc, g) => acc + g.updatedCount, 0);
  const totalArchived = groups.reduce((acc, g) => acc + g.archivedCount, 0);

  const tabItems: TabBarItem[] = groups.map((group) => ({
    value: group.id,
    label: (
      <span className="inline-flex items-center gap-1.5">
        <span>{group.database.name}</span>
        <span className="font-mono text-xs opacity-75">{group.totalCount}</span>
      </span>
    ),
  }));

  return (
    <ChatRecordCardShell testId="chat-record-bulk-rollup" ariaLabel={headline}>
      <Tabs
        value={resolvedActiveId}
        onValueChange={setActiveId}
        className="gap-0"
      >
        <div className="space-y-3 border-b border-border/70 px-3 pt-2.5 pb-0 sm:px-4 sm:pt-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <Layers className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{groups.length} databases updated</span>
              </div>
              <h3 className="break-words text-sm font-semibold text-foreground">
                {headline}
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {totalCreated > 0 ? (
                <ChatRecordSemanticChip
                  label={`+${totalCreated} created`}
                  cssVar="--status-task-done"
                />
              ) : null}
              {totalUpdated > 0 ? (
                <ChatRecordSemanticChip
                  label={`${totalUpdated} updated`}
                  cssVar="--status-task-in_progress"
                />
              ) : null}
              {totalArchived > 0 ? (
                <ChatRecordSemanticChip
                  label={`${totalArchived} archived`}
                  cssVar="--status-task-cancelled"
                />
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto">
            <TabBar
              items={tabItems}
              size="compact"
              label="Updated record databases"
            />
          </div>
        </div>

        {groups.map((group) => (
          <TabsContent key={group.id} value={group.id} className="mt-0">
            {group.rows.length > 0 ? (
              <CompactRecordTable
                columns={group.columns}
                rows={group.rows.slice(0, 4)}
                showMutationBadge
              />
            ) : (
              <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
                Limited preview: {group.totalCount}{" "}
                {group.totalCount === 1 ? "record" : "records"} updated in this
                database (outside the latest 40-record preview).
              </p>
            )}
            <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground sm:px-4">
              <div className="flex flex-wrap items-center gap-2">
                <ChatRecordDatabaseBreadcrumb database={group.database} />
                {group.totalCount > group.rows.length ? (
                  <span className="font-mono">
                    · Limited preview (
                    {group.rows.length > 0
                      ? `latest ${group.rows.length} of ${group.totalCount}`
                      : `0 of ${group.totalCount} loaded`}
                    )
                  </span>
                ) : null}
              </div>
              <Link
                to={group.database.href}
                className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground hover:underline underline-offset-4"
              >
                View all {group.totalCount}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </footer>
          </TabsContent>
        ))}
      </Tabs>
    </ChatRecordCardShell>
  );
}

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

/* -------------------------------------------------------------------------- */
/* 8. Cleanup / Archived Records & Edge States                                */
/* -------------------------------------------------------------------------- */

export function CleanupArchiveCard({
  items,
  totalCount,
  label,
  subtitle = "Archived records",
  onToggleRestore,
  pendingIds,
  errorsById,
}: {
  items: ChatRecordCleanupItem[];
  totalCount?: number;
  label?: string;
  subtitle?: string;
  onToggleRestore?: (id: string, restore: boolean) => Promise<void> | void;
  pendingIds?: ReadonlySet<string>;
  errorsById?: Readonly<Record<string, string>>;
}) {
  const [restoredOverrides, setRestoredOverrides] = useState<Record<string, boolean>>({});
  const [trackedArchivedById, setTrackedArchivedById] = useState<
    Record<string, boolean | undefined>
  >({});
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});

  const hasArchivedPropChanged = items.some(
    (item) => item.id in trackedArchivedById && trackedArchivedById[item.id] !== item.archived,
  );
  if (hasArchivedPropChanged) {
    const nextTracked: Record<string, boolean | undefined> = {};
    const nextOverrides: Record<string, boolean> = { ...restoredOverrides };
    for (const item of items) {
      nextTracked[item.id] = item.archived;
      if (item.id in trackedArchivedById && trackedArchivedById[item.id] !== item.archived) {
        delete nextOverrides[item.id];
      }
    }
    setTrackedArchivedById(nextTracked);
    setRestoredOverrides(nextOverrides);
  }

  const isItemRestored = (item: ChatRecordCleanupItem) =>
    item.id in restoredOverrides ? restoredOverrides[item.id]! : item.archived === false;

  const handleToggle = async (item: ChatRecordCleanupItem) => {
    const { id } = item;
    const currentlyRestored = isItemRestored(item);
    const nextRestore = !currentlyRestored;
    setLocalErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (onToggleRestore) {
      try {
        await onToggleRestore(id, nextRestore);
      } catch (err) {
        setLocalErrors((prev) => ({
          ...prev,
          [id]: describeError(err, {
            action: nextRestore ? "restore record" : "re-archive record",
          }).body,
        }));
        return;
      }
    }
    setTrackedArchivedById((prev) => ({ ...prev, [id]: item.archived }));
    setRestoredOverrides((prev) => ({ ...prev, [id]: nextRestore }));
  };

  const resolvedTotal = totalCount ?? items.length;
  const chipLabel =
    label ??
    `${resolvedTotal} ${resolvedTotal === 1 ? "record" : "records"} archived`;
  const isLimitedPreview = resolvedTotal > items.length;

  return (
    <ChatRecordCardShell testId="chat-record-cleanup" ariaLabel={chipLabel}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5 sm:px-4 sm:py-3">
        <div className="flex flex-wrap items-center gap-2">
          <ChatRecordSemanticChip
            label={chipLabel}
            cssVar="--status-task-cancelled"
            icon={<Archive className="size-3" aria-hidden="true" />}
          />
          <span className="text-xs text-muted-foreground">{subtitle}</span>
        </div>
      </div>

      <ul className="divide-y divide-border/70">
        {items.map((item) => {
          const restored = isItemRestored(item);
          const pending = pendingIds?.has(item.id) ?? false;
          const errorMessage = errorsById?.[item.id] ?? localErrors[item.id];
          return (
            <li
              key={item.id}
              className="flex flex-col gap-2 px-3 py-2.5 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3 sm:px-4"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "break-words font-medium",
                      restored
                        ? "text-foreground"
                        : "text-muted-foreground line-through",
                    )}
                  >
                    {item.title}
                  </span>
                  <span className="break-all font-mono text-xs text-muted-foreground">
                    {item.databasePath}
                  </span>
                </div>
                <p className="break-words text-muted-foreground">
                  {restored ? "Restored to active database." : item.reason}
                  {!restored && item.replacedBy ? (
                    <>
                      {" · "}
                      <Link
                        to={item.replacedBy.href}
                        className="font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
                      >
                        Replaced by {item.replacedBy.title}
                      </Link>
                    </>
                  ) : null}
                </p>
                {errorMessage ? (
                  <p role="alert" className="text-xs text-destructive">
                    {errorMessage}
                  </p>
                ) : null}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                className="h-8 self-start px-2 text-xs sm:h-7 sm:shrink-0"
                onClick={() => void handleToggle(item)}
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                {restored ? "Re-archive" : "Restore"}
              </Button>
            </li>
          );
        })}
      </ul>
      {isLimitedPreview ? (
        <footer className="border-t border-border/70 px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <span className="font-mono">
            Limited preview (latest {items.length} of {resolvedTotal} archived)
          </span>
        </footer>
      ) : null}
    </ChatRecordCardShell>
  );
}

export function RecordEdgeNoticeCard({
  notice,
}: {
  notice: ChatRecordEdgeNotice;
}) {
  const isConflict = notice.kind === "conflict";
  return (
    <article
      data-testid={`chat-record-edge-${notice.kind}`}
      className={cn(
        "w-full min-w-0 rounded-lg border px-3 py-2.5 text-xs sm:px-4 sm:py-3",
        isConflict
          ? "border-destructive/30 bg-destructive/10 text-foreground"
          : "border-border bg-muted/35 text-foreground",
      )}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {isConflict ? (
            <AlertTriangle
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden="true"
            />
          ) : (
            <Lock
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{notice.message}</span>
              <span className="break-all font-mono text-xs text-muted-foreground">
                {notice.databasePath}
              </span>
              {isConflict &&
              notice.expectedGeneration != null &&
              notice.currentGeneration != null ? (
                <span className="font-mono text-xs text-muted-foreground">
                  v{notice.expectedGeneration} → v{notice.currentGeneration}
                </span>
              ) : null}
            </div>
            {notice.recordTitle && notice.recordHref ? (
              <Link
                to={notice.recordHref}
                className="block break-words font-medium underline decoration-border underline-offset-4 hover:decoration-foreground"
              >
                {notice.recordTitle}
              </Link>
            ) : null}
            <p className="leading-relaxed text-muted-foreground">
              {notice.detail}
            </p>
          </div>
        </div>
        {isConflict && notice.recordHref ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start sm:shrink-0"
            asChild
          >
            <Link to={notice.recordHref}>
              View latest
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        ) : null}
      </div>
    </article>
  );
}
