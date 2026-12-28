import type { ComponentProps, ReactNode } from "react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { CoordinatorRelativeTime } from "./CoordinatorRelativeTime";

type LinkProps = ComponentProps<typeof Link>;

/**
 * One settled event in an agent chat: a task that was created or a request
 * that closed. It is history, so it is one quiet line with the weight of a
 * finished activity row. Anything that still needs the viewer stays a card.
 */
export function CoordinatorChatLine({
  to,
  icon,
  lead,
  leadClassName,
  title,
  titleClassName,
  identifier,
  at,
  ...linkProps
}: {
  to: LinkProps["to"];
  icon: ReactNode;
  /** What happened, in a word or two: "Created", "Approved", "3 approve, 2 hold". */
  lead: ReactNode;
  leadClassName?: string;
  /** What it happened to: the task title or the request title. */
  title: ReactNode;
  titleClassName?: string;
  /** The task identifier. Hidden on narrow screens, where the title needs the room. */
  identifier?: string | null;
  at?: Date | string | null;
} & Omit<LinkProps, "to" | "title" | "className" | "children">) {
  return (
    <Link
      to={to}
      className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-sm px-1 text-label text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
      {...linkProps}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">{icon}</span>
      <span className={cn("max-w-1/2 shrink-0 truncate", leadClassName)}>{lead}</span>
      <span className={cn("min-w-0 truncate text-foreground", titleClassName)}>{title}</span>
      {identifier ? <span className="hidden shrink-0 font-mono text-xs sm:inline">{identifier}</span> : null}
      {at ? (
        <CoordinatorRelativeTime
          value={at}
          className="ml-auto shrink-0 pl-3 text-(length:--text-micro) tabular-nums"
        />
      ) : null}
    </Link>
  );
}
