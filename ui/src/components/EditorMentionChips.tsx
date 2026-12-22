import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { taskMentionQuery } from "@/lib/mention-pool-query";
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
      {src && <AvatarImage src={src} thumbnailSize={32} alt="" />}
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

function useTaskPreview(display: HTMLElement) {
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
    // The editor can restore a chip under a stationary pointer.
    if (link.matches(":hover") || document.activeElement === link) schedule();
    return () => {
      clearTimeout(timer);
      link.removeEventListener("mouseenter", schedule);
      link.removeEventListener("mouseleave", close);
      link.removeEventListener("focus", show);
      link.removeEventListener("blur", close);
    };
  }, [link]);

  return { open, setOpen, link };
}

interface TaskChipProps {
  task: MentionOption;
  directory: MentionDirectory;
  preview: ReturnType<typeof useTaskPreview>;
  refreshFailed?: boolean;
}

function TaskPreview({ task, directory, preview, refreshFailed }: TaskChipProps) {
  const { open, setOpen, link } = preview;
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
        {refreshFailed && (
          <div role="status" className="text-xs text-muted-foreground">
            Couldn’t refresh. Task details may be out of date.
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function TaskChipContent(props: TaskChipProps) {
  return (
    <>
      {props.task.issueStatus && <StatusIcon {...props.task.issueStatus} size="sm" />}
      {props.preview.open && <TaskPreview {...props} />}
    </>
  );
}

function LiveTaskChip({ chip, identifier, companyId, directory, preview }: {
  chip: EditorChip;
  identifier: string;
  companyId: string;
  directory: MentionDirectory;
  preview: ReturnType<typeof useTaskPreview>;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (chip.task) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(chip.display);
    return () => observer.disconnect();
  }, [chip.display, chip.task]);
  // Recent chips can paint from the pool. Check the current assignee and
  // status on hover because a live update can just reorder that pool.
  const { data, isError, failureReason } = useQuery({
    ...taskMentionQuery(companyId, identifier),
    enabled: preview.open || (!chip.task && visible),
    placeholderData: chip.task,
  });
  // A failed first read drops placeholderData. Only undefined can fall back
  // to the pool. A null result means the task is no longer available.
  const task = data === undefined ? chip.task : data;
  if (!task) return null;
  return <TaskChipContent task={task} directory={directory} preview={preview} refreshFailed={isError || !!failureReason} />;
}

function TaskChip({ chip, companyId, directory }: {
  chip: EditorChip;
  companyId?: string | null;
  directory: MentionDirectory;
}) {
  const preview = useTaskPreview(chip.display);
  if (chip.identifier && companyId) {
    return <LiveTaskChip chip={chip} identifier={chip.identifier} companyId={companyId} directory={directory} preview={preview} />;
  }
  return chip.task ? <TaskChipContent task={chip.task} directory={directory} preview={preview} /> : null;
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
