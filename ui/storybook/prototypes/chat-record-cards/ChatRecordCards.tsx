import { useState, type CSSProperties, type ReactNode } from "react";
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
  Database,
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
import { Button } from "@/components/ui/button";
import {
  RecordColumnIcon,
  RecordOptionBadge,
} from "@/components/records/RecordPrimitives";
import { cn } from "@/lib/utils";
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
  RecordMutationKind,
} from "./types";

function CardShell({
  children,
  className,
  testId,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <article
      data-testid={testId}
      className={cn(
        "w-full min-w-0 overflow-hidden rounded-lg border border-border bg-card text-card-foreground",
        className,
      )}
    >
      {children}
    </article>
  );
}

function DatabaseBreadcrumb({ database }: { database: ChatRecordDatabaseRef }) {
  return (
    <Link
      to={database.href}
      className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <Database className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate font-mono">{database.path}</span>
    </Link>
  );
}

function SemanticChip({
  label,
  cssVar,
  icon,
  dashed = false,
}: {
  label: string;
  cssVar: string;
  icon?: ReactNode;
  dashed?: boolean;
}) {
  return (
    <span
      className={cn(
        "status-chip inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium leading-none whitespace-nowrap",
        dashed && "border-dashed",
      )}
      style={{ "--sc": `var(${cssVar})` } as CSSProperties}
    >
      {icon}
      {label}
    </span>
  );
}

function MutationDot({ mutation }: { mutation?: RecordMutationKind }) {
  if (!mutation || mutation === "unchanged") return null;
  const map: Record<Exclude<RecordMutationKind, "unchanged">, { label: string; cssVar: string }> = {
    created: { label: "New", cssVar: "--status-task-done" },
    updated: { label: "Edited", cssVar: "--status-task-in_progress" },
    archived: { label: "Archived", cssVar: "--status-task-cancelled" },
  };
  const meta = map[mutation];
  return (
    <span
      className="status-chip inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 font-mono text-(length:--text-nano) font-medium leading-none"
      style={{ "--sc": `var(${meta.cssVar})` } as CSSProperties}
    >
      {meta.label}
    </span>
  );
}

function CompactRecordTable({
  columns,
  rows,
  showMutationBadge = false,
}: {
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  showMutationBadge?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-border bg-muted/35 text-muted-foreground">
            <th className="py-2 pl-4 pr-3 font-medium">Record</th>
            <th className="px-2.5 py-2 font-medium">Status</th>
            {columns.map((col) => (
              <th
                key={col.key}
                className={cn(
                  "px-2.5 py-2 font-medium last:pr-4",
                  col.align === "right" && "text-right",
                )}
              >
                <span className="inline-flex items-center gap-1">
                  <RecordColumnIcon kind={col.kind} className="size-3" />
                  <span>{col.label}</span>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/70">
          {rows.map((row) => (
            <tr key={row.id} className="transition-colors hover:bg-muted/30">
              <td className="max-w-72 py-2.5 pl-4 pr-3">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Link
                    to={row.href}
                    className="truncate font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
                  >
                    {row.title}
                  </Link>
                  {showMutationBadge ? <MutationDot mutation={row.mutation} /> : null}
                </div>
              </td>
              <td className="px-2.5 py-2.5">
                {row.status ? <RecordOptionBadge option={row.status} /> : <span className="text-muted-foreground">—</span>}
              </td>
              {columns.map((col) => {
                const cell = row.cells[col.key];
                return (
                  <td
                    key={col.key}
                    className={cn(
                      "px-2.5 py-2.5 whitespace-nowrap last:pr-4",
                      col.align === "right" && "text-right",
                      (col.mono || cell?.mono) && "font-mono text-muted-foreground",
                    )}
                  >
                    {cell?.option ? (
                      <RecordOptionBadge option={cell.option} />
                    ) : cell?.relation ? (
                      <Link
                        to={cell.relation.href}
                        className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
                      >
                        <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate">{cell.relation.title}</span>
                      </Link>
                    ) : (
                      <span>{cell?.text ?? "—"}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 1. Single Record Spotlight                                                 */
/* -------------------------------------------------------------------------- */

export function SingleRecordCard({ record }: { record: ChatRecordSummary }) {
  return (
    <CardShell testId="chat-record-single">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <DatabaseBreadcrumb database={record.database} />
            {record.generation != null ? (
              <span className="font-mono text-xs text-muted-foreground">v{record.generation}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={record.href}
              className="text-sm font-semibold text-foreground hover:underline underline-offset-4"
            >
              {record.title}
            </Link>
            {record.status ? <RecordOptionBadge option={record.status} /> : null}
          </div>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={record.href}>
            Open record
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="space-y-3 px-4 py-3">
        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
          {record.properties.map((prop) => (
            <div key={prop.key} className="flex min-w-0 items-baseline gap-2">
              <dt className="flex w-28 shrink-0 items-center gap-1.5 text-muted-foreground">
                <RecordColumnIcon kind={prop.kind} className="size-3.5" />
                <span className="truncate">{prop.label}</span>
              </dt>
              <dd className={cn("min-w-0 flex-1 text-foreground", prop.mono && "font-mono")}>
                {prop.option ? (
                  <RecordOptionBadge option={prop.option} />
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
                  <span className="truncate">{prop.value ?? "—"}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>

        {record.excerpt ? (
          <p className="rounded-md bg-muted/35 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            {record.excerpt}
          </p>
        ) : null}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
        <span className="font-mono">
          {[record.recordKey, record.updatedBy, record.updatedAt].filter(Boolean).join(" · ")}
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
    </CardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. Created Batch — Table of New Records                                    */
/* -------------------------------------------------------------------------- */

export function CreatedRecordsTableCard({
  database,
  columns,
  rows,
  totalCreated,
  initialVisible = 4,
}: {
  database: ChatRecordDatabaseRef;
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  totalCreated: number;
  initialVisible?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const visibleRows = expanded ? rows : rows.slice(0, initialVisible);
  const hiddenCount = Math.max(0, rows.length - visibleRows.length);

  return (
    <CardShell testId="chat-record-created-table">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <SemanticChip
              label={`+${totalCreated} created`}
              cssVar="--status-task-done"
              icon={<Plus className="size-3" aria-hidden="true" />}
            />
            <DatabaseBreadcrumb database={database} />
          </div>
          <h3 className="text-sm font-semibold text-foreground">
            Created {totalCreated} {database.name.toLowerCase()}
          </h3>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={database.href}>
            Open table
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <CompactRecordTable columns={columns} rows={visibleRows} />

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
        <span className="font-mono">
          Showing {visibleRows.length} of {totalCreated}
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
    </CardShell>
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
    <CardShell testId="chat-record-updated-diff">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <SemanticChip
              label={`Updated · v${record.generation ?? 2}`}
              cssVar="--status-task-in_progress"
              icon={<Pencil className="size-3" aria-hidden="true" />}
            />
            <DatabaseBreadcrumb database={record.database} />
          </div>
          <Link
            to={record.href}
            className="block truncate text-sm font-semibold text-foreground hover:underline underline-offset-4"
          >
            {record.title}
          </Link>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={record.href}>
            Inspect record
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="divide-y divide-border/70">
        {diffs.map((diff) => (
          <div
            key={diff.key}
            className="flex flex-col gap-1.5 px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:gap-3"
          >
            <div className="flex w-32 shrink-0 items-center gap-1.5 text-muted-foreground">
              <RecordColumnIcon kind={diff.kind} className="size-3.5" />
              <span className="truncate font-medium">{diff.label}</span>
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              {diff.deltaLabel ? (
                <span className="font-mono text-foreground">{diff.deltaLabel}</span>
              ) : (
                <>
                  <span className="inline-flex min-w-0 items-center text-muted-foreground line-through">
                    {diff.before?.option ? (
                      <RecordOptionBadge option={diff.before.option} className="opacity-70" />
                    ) : (
                      <span className={cn("truncate", diff.before?.mono && "font-mono")}>
                        {diff.before?.text ?? "Empty"}
                      </span>
                    )}
                  </span>
                  <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="inline-flex min-w-0 items-center text-foreground">
                    {diff.after?.option ? (
                      <RecordOptionBadge option={diff.after.option} />
                    ) : (
                      <span className={cn("font-medium", diff.after?.mono && "font-mono")}>
                        {diff.after?.text ?? "Empty"}
                      </span>
                    )}
                  </span>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {notesSummary ? (
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-4 py-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <FileText className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{notesSummary}</span>
          </span>
          <span className="font-mono">{record.updatedAt}</span>
        </footer>
      ) : null}
    </CardShell>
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
  const [activeId, setActiveId] = useState(defaultGroupId ?? groups[0]?.id ?? "");
  const activeGroup = groups.find((g) => g.id === activeId) ?? groups[0];

  const totalCreated = groups.reduce((acc, g) => acc + g.createdCount, 0);
  const totalUpdated = groups.reduce((acc, g) => acc + g.updatedCount, 0);
  const totalArchived = groups.reduce((acc, g) => acc + g.archivedCount, 0);

  return (
    <CardShell testId="chat-record-bulk-rollup">
      <div className="space-y-3 border-b border-border/70 px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Layers className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{groups.length} databases updated</span>
            </div>
            <h3 className="text-sm font-semibold text-foreground">{headline}</h3>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {totalCreated > 0 ? (
              <SemanticChip label={`+${totalCreated} created`} cssVar="--status-task-done" />
            ) : null}
            {totalUpdated > 0 ? (
              <SemanticChip label={`${totalUpdated} updated`} cssVar="--status-task-in_progress" />
            ) : null}
            {totalArchived > 0 ? (
              <SemanticChip label={`${totalArchived} archived`} cssVar="--status-task-cancelled" />
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Updated record databases">
          {groups.map((group) => {
            const selected = group.id === activeGroup?.id;
            return (
              <button
                key={group.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveId(group.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <span>{group.database.name}</span>
                <span className="font-mono text-xs opacity-75">{group.totalCount}</span>
              </button>
            );
          })}
        </div>
      </div>

      {activeGroup ? (
        <>
          <CompactRecordTable
            columns={activeGroup.columns}
            rows={activeGroup.rows.slice(0, 4)}
            showMutationBadge
          />
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
            <DatabaseBreadcrumb database={activeGroup.database} />
            <Link
              to={activeGroup.database.href}
              className="inline-flex items-center gap-1 font-medium text-foreground hover:underline underline-offset-4"
            >
              View all {activeGroup.totalCount}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </footer>
        </>
      ) : null}
    </CardShell>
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
  const [decision, setDecision] = useState<"pending" | "approved" | "changes_requested">("pending");

  return (
    <CardShell testId="chat-record-review">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {decision === "approved" ? (
              <SemanticChip
                label="Approved"
                cssVar="--status-task-done"
                icon={<Check className="size-3" aria-hidden="true" />}
              />
            ) : decision === "changes_requested" ? (
              <SemanticChip
                label="Changes requested"
                cssVar="--status-task-blocked"
                icon={<AlertTriangle className="size-3" aria-hidden="true" />}
              />
            ) : (
              <SemanticChip
                label="Ready for review"
                cssVar="--status-task-in_review"
                icon={<ListChecks className="size-3" aria-hidden="true" />}
              />
            )}
            <DatabaseBreadcrumb database={record.database} />
          </div>
          <Link
            to={record.href}
            className="block text-sm font-semibold text-foreground hover:underline underline-offset-4"
          >
            {record.title}
          </Link>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={record.href}>
            Open draft
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="space-y-3 px-4 py-3">
        {record.excerpt ? (
          <blockquote className="rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-foreground">
            {record.excerpt}
          </blockquote>
        ) : null}

        <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
          {record.properties.map((prop) => (
            <div key={prop.key} className="flex items-center gap-2">
              <dt className="flex w-24 shrink-0 items-center gap-1.5 text-muted-foreground">
                <RecordColumnIcon kind={prop.kind} className="size-3.5" />
                <span className="truncate">{prop.label}</span>
              </dt>
              <dd className={cn("min-w-0 flex-1 truncate text-foreground", prop.mono && "font-mono")}>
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
              <li key={item.id} className="flex items-center justify-between gap-2">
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
                  <span className={cn("truncate", done ? "text-muted-foreground" : "text-foreground font-medium")}>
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
      <footer className="flex items-center justify-between gap-3 border-t border-border/70 px-4 py-3">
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
    </CardShell>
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
    <CardShell testId="chat-record-query-results">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <DatabaseBreadcrumb database={database} />
            <span className="font-mono text-xs text-muted-foreground">
              {totalMatches} matching
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Filter className="size-3 text-muted-foreground" aria-hidden="true" />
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
        <Button variant="outline" size="sm" asChild>
          <Link to={database.href}>
            Open filtered view
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <CompactRecordTable columns={columns} rows={rows} />
    </CardShell>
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
    <CardShell testId="chat-record-asset-gallery">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <DatabaseBreadcrumb database={database} />
            <span className="font-mono text-xs text-muted-foreground">
              {assets.length} assets
            </span>
          </div>
          <h3 className="text-sm font-semibold text-foreground">{headline}</h3>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={database.href}>
            Open gallery
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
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
                  <Film className="inline size-3 mr-1" aria-hidden="true" />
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
    </CardShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 8. Cleanup / Archived Demo Records & Edge States                           */
/* -------------------------------------------------------------------------- */

export function CleanupArchiveCard({ items }: { items: ChatRecordCleanupItem[] }) {
  const [restoredIds, setRestoredIds] = useState<string[]>([]);

  const toggleRestore = (id: string) => {
    setRestoredIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  return (
    <CardShell testId="chat-record-cleanup">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="flex items-center gap-2">
          <SemanticChip
            label={`${items.length} demo records archived`}
            cssVar="--status-task-cancelled"
            icon={<Archive className="size-3" aria-hidden="true" />}
          />
          <span className="text-xs text-muted-foreground">
            Replaced by production records
          </span>
        </div>
      </div>

      <ul className="divide-y divide-border/70">
        {items.map((item) => {
          const restored = restoredIds.includes(item.id);
          return (
            <li key={item.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-2.5 text-xs">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "font-medium",
                      restored ? "text-foreground" : "text-muted-foreground line-through",
                    )}
                  >
                    {item.title}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {item.databasePath}
                  </span>
                </div>
                <p className="text-muted-foreground">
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
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs"
                onClick={() => toggleRestore(item.id)}
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                {restored ? "Re-archive" : "Restore"}
              </Button>
            </li>
          );
        })}
      </ul>
    </CardShell>
  );
}

export function RecordEdgeNoticeCard({ notice }: { notice: ChatRecordEdgeNotice }) {
  const isConflict = notice.kind === "conflict";
  return (
    <article
      data-testid={`chat-record-edge-${notice.kind}`}
      className={cn(
        "w-full min-w-0 rounded-lg border px-4 py-3 text-xs",
        isConflict
          ? "border-destructive/30 bg-destructive/10 text-foreground"
          : "border-border bg-muted/35 text-foreground",
      )}
    >
      <div className="flex items-start gap-2.5">
        {isConflict ? (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
        ) : (
          <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{notice.message}</span>
            <span className="font-mono text-xs text-muted-foreground">
              {notice.databasePath}
            </span>
            {isConflict && notice.expectedGeneration != null && notice.currentGeneration != null ? (
              <span className="font-mono text-xs text-muted-foreground">
                v{notice.expectedGeneration} → v{notice.currentGeneration}
              </span>
            ) : null}
          </div>
          {notice.recordTitle && notice.recordHref ? (
            <Link
              to={notice.recordHref}
              className="block truncate font-medium underline decoration-border underline-offset-4 hover:decoration-foreground"
            >
              {notice.recordTitle}
            </Link>
          ) : null}
          <p className="leading-relaxed text-muted-foreground">{notice.detail}</p>
        </div>
        {isConflict && notice.recordHref ? (
          <Button variant="outline" size="sm" className="shrink-0" asChild>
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
