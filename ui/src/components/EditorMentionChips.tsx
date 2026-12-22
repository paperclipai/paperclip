import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTaskMentionSearch } from "@/hooks/useTaskMentionSearch";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { paperclipHumanAvatarUrl } from "@/lib/issue-chat-human-author";
import type { MentionOption } from "./MarkdownEditor";
import { deriveInitials } from "./Identity";
import { StatusIcon } from "./StatusIcon";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover";

export function MentionAvatar({ name, image }: { name: string; image?: string | null }) {
  const src = paperclipHumanAvatarUrl(image);
  return (
    <Avatar size="xs" className="data-[size=xs]:size-4" aria-hidden="true">
      {src && <AvatarImage src={src} alt="" />}
      <AvatarFallback>{deriveInitials(name)}</AvatarFallback>
    </Avatar>
  );
}

export interface EditorChip {
  display: HTMLElement;
  label: string;
  kind: "user" | "issue" | "agent" | "project";
  image?: string | null;
  identifier?: string;
  task?: MentionOption;
}

/** The human title of an issue mention — `name` minus its leading identifier. */
export function issueMentionTitle(option: MentionOption): string {
  const name = option.name.trim();
  const identifier = option.issueIdentifier?.trim();
  if (identifier && name.toLowerCase().startsWith(identifier.toLowerCase())) {
    return name.slice(identifier.length).trim();
  }
  return name;
}

type MentionDirectory = ReadonlyMap<string, MentionOption>;

function TaskPreview({ display, task, directory }: {
  display: HTMLElement;
  task: MentionOption;
  directory: MentionDirectory;
}) {
  const [open, setOpen] = useState(false);
  const link = display.parentElement;
  // Lexical owns the anchor, including the padding around the portal.
  // Listen there so the whole chip is a target without nesting links.
  useEffect(() => {
    if (!link) return;
    let timer: ReturnType<typeof setTimeout>;
    const show = () => setOpen(true);
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(show, 120);
    };
    const close = () => {
      clearTimeout(timer);
      setOpen(false);
    };
    link.addEventListener("mouseenter", schedule);
    link.addEventListener("mouseleave", close);
    link.addEventListener("focus", show);
    link.addEventListener("blur", close);
    // A draft lookup may have completed under a stationary pointer.
    if (link.matches(":hover") || document.activeElement === link) schedule();
    return () => {
      clearTimeout(timer);
      link.removeEventListener("mouseenter", schedule);
      link.removeEventListener("mouseleave", close);
      link.removeEventListener("focus", show);
      link.removeEventListener("blur", close);
    };
  }, [link]);

  if (!open || !link) return null;
  const assignee = task.issueAssigneeKey
    ? directory.get(task.issueAssigneeKey)?.name ?? "Unknown assignee"
    : "No assignee";
  return (
    <Popover open onOpenChange={setOpen}>
      <PopoverAnchor virtualRef={{ current: link }} />
      <PopoverContent
        side="top"
        align="start"
        collisionPadding={8}
        data-quicklook=""
        className={`task-hover-card w-72 p-3 ${ANALYTICS_MASK_CLASS}`}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          // Dismiss just the preview. Lexical otherwise blurs the editor.
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }}
        aria-label={task.issueIdentifier}
      >
        <div data-slot="task-preview-meta" className="flex items-center justify-between text-muted-foreground">
          <span data-slot="task-preview-id" className="font-mono">{task.issueIdentifier}</span>
          {task.issueStatus && <StatusIcon {...task.issueStatus} size="sm" showLabel />}
        </div>
        <div data-slot="task-preview-title" className="line-clamp-2 wrap-anywhere">{issueMentionTitle(task)}</div>
        <div data-slot="task-preview-description" className="truncate">{assignee}</div>
      </PopoverContent>
    </Popover>
  );
}

function TaskChip({ chip, companyId, directory }: {
  chip: EditorChip;
  companyId?: string | null;
  directory: MentionDirectory;
}) {
  // Restored drafts can refer to older tasks outside the recent pool. Look up
  // only visible chips, and never substitute data from a partial ID match.
  const { display, identifier, task } = chip;
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (task || !companyId) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(display);
    return () => observer.disconnect();
  }, [display, task, companyId]);
  const result = useTaskMentionSearch(companyId, !task && visible && identifier ? identifier : "");
  const match = task ?? result.options.find(option => option.issueIdentifier === identifier);
  return (
    <>
      {match?.issueStatus && <StatusIcon {...match.issueStatus} size="sm" />}
      {match && <TaskPreview display={display} task={match} directory={directory} />}
    </>
  );
}

export function EditorMentionChips({ chips, companyId, directory }: {
  chips: EditorChip[];
  companyId?: string | null;
  directory: MentionDirectory;
}) {
  return chips.map((chip, index) => createPortal(
    <span className="flex h-4 items-center gap-1">
      {chip.kind === "user" && <MentionAvatar name={chip.label} image={chip.image} />}
      {chip.kind === "issue" && <TaskChip chip={chip} companyId={companyId} directory={directory} />}
      {chip.label}
    </span>,
    chip.display,
    String(index),
  ));
}
