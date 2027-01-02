import { useState } from "react";
import { WrapText } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDiffLineWrap } from "@/lib/diff-line-wrap";
import { hunkLabel } from "./diff-lines";
import type { TaskChatDiffLine } from "./task-chat-model";

export function DiffLineWrapToggle({
  wrapped,
  onToggle,
  className,
}: {
  wrapped: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={wrapped}
      title={wrapped ? "Disable line wrap" : "Enable line wrap"}
      data-testid="diff-line-wrap-toggle"
      className={cn(
        "inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        wrapped
          ? "bg-selected font-semibold text-foreground"
          : "bg-muted/40 text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      <WrapText className="size-3 shrink-0" aria-hidden="true" />
      <span>Wrap</span>
    </button>
  );
}

/** `+12 −3` in the diff hues. Unknown counts are omitted, not shown as zero. */
export function TaskChatDiffCounts({
  added,
  removed,
  className,
}: {
  added: number | null | undefined;
  removed: number | null | undefined;
  className?: string;
}) {
  if (added == null && removed == null) return null;
  // A pure addition or deletion reads cleaner without the empty side.
  const showAdded = added != null && (added > 0 || !removed);
  const showRemoved = removed != null && (removed > 0 || !added);
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1 font-mono tabular-nums", className)}
      data-testid="task-chat-diff-counts"
    >
      {showAdded ? <span className="text-(--diff-add-fg)">+{added}</span> : null}
      {showRemoved ? <span className="text-(--diff-remove-fg)">−{removed}</span> : null}
    </span>
  );
}

const MARKER: Record<TaskChatDiffLine["kind"], string> = {
  add: "+",
  remove: "−",
  context: " ",
  hunk: "",
  file: "",
};

/**
 * Compact unified diff for one file. Long diffs show the first `previewLines`
 * lines with a control to reveal the rest; the block scrolls inside a fixed
 * maximum height so a large edit never pushes the conversation away.
 */
export function TaskChatDiffView({
  lines,
  truncated = false,
  previewLines = 24,
  showWrapToggle = true,
  className,
}: {
  lines: readonly TaskChatDiffLine[];
  truncated?: boolean;
  previewLines?: number;
  showWrapToggle?: boolean;
  className?: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const { wrapLines, toggleWrapLines } = useDiffLineWrap();
  const visible = showAll ? lines : lines.slice(0, previewLines);
  const hidden = lines.length - visible.length;
  return (
    <div
      className={cn("min-w-0 overflow-hidden rounded-sm border border-border bg-muted/30", className)}
      data-testid="task-chat-diff-view"
      data-wrap-lines={wrapLines ? "true" : "false"}
    >
      {showWrapToggle ? (
        <div className="flex items-center justify-end border-b border-border/60 bg-muted/40 px-2 py-1">
          <DiffLineWrapToggle wrapped={wrapLines} onToggle={toggleWrapLines} />
        </div>
      ) : null}
      <div
        className={cn(
          "max-h-(--sz-edit-diff-max-h)",
          wrapLines ? "overflow-x-hidden overflow-y-auto" : "overflow-auto",
        )}
      >
        <table
          className={cn(
            "w-full border-collapse font-mono text-(length:--text-micro) leading-relaxed",
            wrapLines && "table-fixed",
          )}
        >
          {wrapLines ? (
            <colgroup>
              <col className="w-6" />
              <col />
            </colgroup>
          ) : null}
          <tbody>
            {visible.map((line, index) =>
              line.kind === "file" ? (
                <tr key={index} className="border-t border-border">
                  <td
                    colSpan={2}
                    className={cn(
                      "px-2 py-1 font-medium text-foreground",
                      wrapLines ? "break-words wrap-anywhere" : "truncate",
                    )}
                  >
                    {line.text}
                  </td>
                </tr>
              ) : line.kind === "hunk" ? (
                <tr key={index} className="bg-muted/60 text-muted-foreground">
                  <td
                    colSpan={2}
                    className={cn(
                      "px-2 py-0.5",
                      wrapLines ? "whitespace-pre-wrap break-words wrap-anywhere" : "whitespace-pre",
                    )}
                  >
                    {hunkLabel(line.text)}
                  </td>
                </tr>
              ) : (
                <tr
                  key={index}
                  className={cn(
                    line.kind === "add" && "bg-(--diff-add-bg)",
                    line.kind === "remove" && "bg-(--diff-remove-bg)",
                  )}
                >
                  <td
                    aria-hidden
                    className={cn(
                      "w-4 select-none pl-2 align-top",
                      line.kind === "add" && "text-(--diff-add-fg)",
                      line.kind === "remove" && "text-(--diff-remove-fg)",
                      line.kind === "context" && "text-muted-foreground",
                    )}
                  >
                    {MARKER[line.kind]}
                  </td>
                  <td
                    className={cn(
                      "pr-3 align-top",
                      wrapLines ? "whitespace-pre-wrap break-words wrap-anywhere" : "whitespace-pre",
                      line.kind === "context" ? "text-muted-foreground" : "text-foreground",
                    )}
                  >
                    <span className="sr-only">{line.kind === "add" ? "Added: " : line.kind === "remove" ? "Removed: " : ""}</span>
                    {line.text || " "}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {hidden > 0 || truncated ? (
        <div className="flex items-center gap-2 border-t border-border px-2 py-1 text-(length:--text-micro) text-muted-foreground">
          {hidden > 0 ? (
            <button
              type="button"
              className="text-foreground underline-offset-2 hover:underline"
              onClick={() => setShowAll(true)}
            >
              Show {hidden} more {hidden === 1 ? "line" : "lines"}
            </button>
          ) : null}
          {truncated && hidden === 0 ? <span>Diff shortened for display.</span> : null}
        </div>
      ) : null}
    </div>
  );
}
