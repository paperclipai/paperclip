import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

export function RoutinesViewSwitch({
  activeView,
  myRoutinesCount,
  directoryCount,
  onSelectView,
  className,
}: {
  activeView: "mine" | "directory";
  myRoutinesCount?: number;
  directoryCount?: number;
  /** Optional click callback for isolated/Storybook previews without router navigation. */
  onSelectView?: (view: "mine" | "directory") => void;
  className?: string;
}) {
  const baseTabClass =
    "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const activeTabClass = "bg-selected text-foreground";
  const inactiveTabClass = "text-muted-foreground hover:text-foreground";

  if (onSelectView) {
    return (
      <div
        role="tablist"
        aria-label="Routines view"
        className={cn(
          "inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-1",
          className,
        )}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "mine"}
          onClick={() => onSelectView("mine")}
          className={cn(
            baseTabClass,
            activeView === "mine" ? activeTabClass : inactiveTabClass,
          )}
        >
          <span>My routines</span>
          {typeof myRoutinesCount === "number" ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {myRoutinesCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "directory"}
          onClick={() => onSelectView("directory")}
          className={cn(
            baseTabClass,
            activeView === "directory" ? activeTabClass : inactiveTabClass,
          )}
        >
          <span>Directory</span>
          {typeof directoryCount === "number" ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {directoryCount}
            </span>
          ) : null}
        </button>
      </div>
    );
  }

  return (
    <nav
      aria-label="Routines view"
      className={cn(
        "inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-1",
        className,
      )}
    >
      <Link
        to="/routines"
        aria-current={activeView === "mine" ? "page" : undefined}
        className={cn(
          baseTabClass,
          activeView === "mine" ? activeTabClass : inactiveTabClass,
        )}
      >
        <span>My routines</span>
        {typeof myRoutinesCount === "number" ? (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {myRoutinesCount}
          </span>
        ) : null}
      </Link>
      <Link
        to="/routines/directory"
        aria-current={activeView === "directory" ? "page" : undefined}
        className={cn(
          baseTabClass,
          activeView === "directory" ? activeTabClass : inactiveTabClass,
        )}
      >
        <span>Directory</span>
        {typeof directoryCount === "number" ? (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {directoryCount}
          </span>
        ) : null}
      </Link>
    </nav>
  );
}
