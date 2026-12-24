import type { CSSProperties, ReactNode } from "react";
import { Database, FileText } from "lucide-react";
import { Link } from "@/lib/router";
import {
  takeTaskRecordPanelClick,
  useTaskRecordPanelOpener,
} from "@/context/TaskRecordPanelContext";
import { Card } from "@/components/ui/card";
import {
  RecordColumnIcon,
  RecordHorizontalScrollArea,
  RecordOptionBadge,
} from "@/components/records/RecordPrimitives";
import { cn } from "@/lib/utils";
import { ChatRecordRowThumbnail } from "./ChatRecordMediaPreview";
import type {
  ChatRecordDatabaseRef,
  ChatRecordTableColumn,
  ChatRecordTableRow,
  RecordMutationKind,
} from "./chat-record-card-types";

export function ChatRecordCardShell({
  children,
  className,
  testId,
  ariaLabel,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
  ariaLabel?: string;
}) {
  return (
    <Card
      role="article"
      data-testid={testId}
      aria-label={ariaLabel}
      className={cn(
        "w-full min-w-0 gap-0 overflow-hidden py-0 shadow-none",
        className,
      )}
    >
      {children}
    </Card>
  );
}

export function ChatRecordDatabaseBreadcrumb({
  database,
}: {
  database: ChatRecordDatabaseRef;
}) {
  return (
    <Link
      to={database.href}
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <Database className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate font-mono">{database.path}</span>
    </Link>
  );
}

export function ChatRecordSemanticChip({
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

export function ChatRecordMutationBadge({
  mutation,
}: {
  mutation?: RecordMutationKind;
}) {
  if (!mutation || mutation === "unchanged") return null;
  const map: Record<
    Exclude<RecordMutationKind, "unchanged">,
    { label: string; cssVar: string }
  > = {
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

/**
 * Responsive record collection renderer:
 * - On `sm:` and wider screens, renders a compact horizontal-scroll-safe table.
 * - On mobile (`< sm`), renders a stacked list of scannable rows with wrapped
 *   metadata so narrow chat threads never overflow or require awkward sideways scrolling.
 */
export function CompactRecordTable({
  columns,
  rows,
  showMutationBadge = false,
}: {
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  showMutationBadge?: boolean;
}) {
  const openRecordInPanel = useTaskRecordPanelOpener();
  return (
    <>
      {/* Mobile stacked row layout */}
      <ul
        className="divide-y divide-border/70 sm:hidden"
        data-testid="chat-record-mobile-list"
      >
        {rows.map((row) => {
          const populatedCells = columns
            .map((col) => ({ col, cell: row.cells[col.key] }))
            .filter(
              ({ cell }) =>
                cell &&
                (cell.option || cell.relation || (cell.text && cell.text !== "—")),
            );
          return (
            <li key={row.id} className="space-y-1.5 px-3 py-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {row.media ? (
                    <ChatRecordRowThumbnail
                      media={row.media}
                      recordTitle={row.title}
                    />
                  ) : null}
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Link
                      to={row.href}
                      onClick={(event) =>
                        takeTaskRecordPanelClick(event, openRecordInPanel, row.id, row.title)
                      }
                      className="break-words text-sm font-medium leading-snug text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
                    >
                      {row.title}
                    </Link>
                    {showMutationBadge ? (
                      <ChatRecordMutationBadge mutation={row.mutation} />
                    ) : null}
                  </div>
                </div>
                {row.status ? (
                  <RecordOptionBadge option={row.status} />
                ) : null}
              </div>

              {populatedCells.length > 0 ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {populatedCells.map(({ col, cell }) => (
                    <span
                      key={col.key}
                      className="inline-flex min-w-0 max-w-full items-center gap-1"
                    >
                      <RecordColumnIcon kind={col.kind} className="size-3" />
                      {cell?.option ? (
                        <RecordOptionBadge option={cell.option} />
                      ) : cell?.relation ? (
                        <Link
                          to={cell.relation.href}
                          onClick={(event) =>
                            takeTaskRecordPanelClick(
                              event,
                              openRecordInPanel,
                              cell.relation!.id,
                              cell.relation!.title,
                            )
                          }
                          className="inline-flex min-w-0 items-center gap-1 text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
                        >
                          <span className="truncate">{cell.relation.title}</span>
                        </Link>
                      ) : (
                        <span
                          className={cn(
                            "truncate",
                            (col.mono || cell?.mono) && "font-mono",
                          )}
                        >
                          {cell?.text}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>

      {/* Desktop compact table layout */}
      <RecordHorizontalScrollArea className="hidden sm:block">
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
                  <div className="flex min-w-0 items-center gap-2">
                    {row.media ? (
                      <ChatRecordRowThumbnail
                        media={row.media}
                        recordTitle={row.title}
                      />
                    ) : null}
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Link
                        to={row.href}
                        onClick={(event) =>
                          takeTaskRecordPanelClick(event, openRecordInPanel, row.id, row.title)
                        }
                        className="truncate font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
                      >
                        {row.title}
                      </Link>
                      {showMutationBadge ? (
                        <ChatRecordMutationBadge mutation={row.mutation} />
                      ) : null}
                    </div>
                  </div>
                </td>
                <td className="px-2.5 py-2.5">
                  {row.status ? (
                    <RecordOptionBadge option={row.status} />
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                {columns.map((col) => {
                  const cell = row.cells[col.key];
                  return (
                    <td
                      key={col.key}
                      className={cn(
                        "px-2.5 py-2.5 whitespace-nowrap last:pr-4",
                        col.align === "right" && "text-right",
                        (col.mono || cell?.mono) &&
                          "font-mono text-muted-foreground",
                      )}
                    >
                      {cell?.option ? (
                        <RecordOptionBadge option={cell.option} />
                      ) : cell?.relation ? (
                        <Link
                          to={cell.relation.href}
                          onClick={(event) =>
                            takeTaskRecordPanelClick(
                              event,
                              openRecordInPanel,
                              cell.relation!.id,
                              cell.relation!.title,
                            )
                          }
                          className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
                        >
                          <FileText
                            className="size-3 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {cell.relation.title}
                          </span>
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
      </RecordHorizontalScrollArea>
    </>
  );
}
