import { Bot, CircleCheck, Clock, FileText, Folder, MessageCircle, MessagesSquare, Repeat } from "lucide-react";
import { useState } from "react";
import { readRecentlyViewed, useRecentlyViewedKey } from "@/hooks/useRecentlyViewed";
import type { ViewedEntity } from "@/lib/recently-viewed";
import { Link } from "@/lib/router";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "./ui/dropdown-menu";

const icons = { Issue: CircleCheck, Project: Folder, Agent: Bot, Chat: MessageCircle, Session: MessagesSquare, Routine: Repeat, File: FileText };

export function RecentlyViewed() {
  const storageKey = useRecentlyViewedKey();
  const [snapshot, setSnapshot] = useState<{ key: string | null; entries: ViewedEntity[] }>({ key: null, entries: [] });
  const entries = snapshot.key === storageKey ? snapshot.entries : [];
  return (
    <DropdownMenu onOpenChange={open => { if (open) setSnapshot({ key: storageKey, entries: readRecentlyViewed(storageKey) }); }}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Recently viewed" title="Recently viewed"><Clock aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-(--radix-dropdown-menu-content-available-width)">
        <DropdownMenuLabel>Recently viewed</DropdownMenuLabel>
        {entries.length === 0 && <p className="px-2 py-2 text-sm text-muted-foreground">No recently viewed items.</p>}
        {entries.map(entry => {
          const Icon = icons[entry.kind];
          if (!Icon) return null;
          return <DropdownMenuItem asChild key={`${entry.kind}:${entry.id}`}>
            <Link to={entry.to} disableIssueQuicklook>
              <span className="w-16 shrink-0 truncate text-xs text-muted-foreground" title={entry.label ?? entry.kind}>{entry.label ?? entry.kind}</span>
              <Icon className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 truncate" title={entry.title}>{entry.title}</span>
            </Link>
          </DropdownMenuItem>;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
