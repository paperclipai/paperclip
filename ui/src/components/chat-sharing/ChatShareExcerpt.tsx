import { Fragment } from "react";
import { FileText, Paperclip } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { resolveExcerptImageSrc } from "./share-image-src";
import { describeSelection, fileTypeLabel } from "./share-items";

export interface ExcerptFile {
  name: string;
  contentType?: string | null;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

function Row({ item, files }: { item: TaskChatItem; files: readonly ExcerptFile[] }) {
  if (item.kind === "message") {
    const name = item.isCurrentUser ? "You" : (item.authorName ?? "Someone");
    return (
      <li className="flex gap-2">
        {item.author === "agent" ? (
          <AgentAvatar agent={item.agent} name={name} size={20} className="mt-0.5" />
        ) : (
          <Avatar size="xs" className="mt-0.5">
            {item.authorAvatarUrl ? <AvatarImage src={item.authorAvatarUrl} alt="" /> : null}
            <AvatarFallback>{initials(name)}</AvatarFallback>
          </Avatar>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="flex items-baseline gap-2">
            <span className="text-label font-label">{name}</span>
            {item.timestamp ? <span className="text-(length:--text-micro) text-muted-foreground">{item.timestamp}</span> : null}
          </p>
          <MarkdownBody className="text-sm leading-5" resolveImageSrc={resolveExcerptImageSrc}>{item.text}</MarkdownBody>
          {files.map((file) => (
            <span key={file.name} className="mt-1 inline-flex w-fit max-w-full items-center gap-1.5 rounded-md bg-background px-2 py-1 text-xs text-muted-foreground">
              <Paperclip className="size-3 shrink-0" />
              <span className="truncate text-foreground">{file.name}</span>
              <span className="shrink-0">{fileTypeLabel(file.name, file.contentType)}</span>
            </span>
          ))}
        </div>
      </li>
    );
  }
  // A grouped image row shares every image in it, so each one is listed.
  const parts = "imageItems" in item && item.imageItems?.length ? item.imageItems : [item];
  return (
    <>
      {parts.map((part) => (
        <li key={part.id} className="flex items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
            <FileText className="size-4" />
          </span>
          <span className="min-w-0 truncate text-sm text-foreground">{"title" in part && typeof part.title === "string" ? part.title : "Item"}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{"subtitle" in part && typeof part.subtitle === "string" ? part.subtitle : ""}</span>
        </li>
      ))}
    </>
  );
}

/**
 * What the recipient will get, in thread order. A divider marks where
 * shareable rows between two picks were left out, so the sender can see that
 * the excerpt skips part of the conversation.
 */
export function ChatShareExcerpt({
  rows,
  picked,
  filesByComment,
}: {
  rows: readonly TaskChatItem[];
  picked: readonly TaskChatItem[];
  filesByComment?: ReadonlyMap<string, readonly ExcerptFile[]>;
}) {
  const position = new Map(rows.map((row, index) => [row.id, index]));
  return (
    <article data-testid="chat-share-excerpt" className="flex max-h-72 w-full flex-col gap-3 overflow-y-auto rounded-lg border border-border bg-(--decision-inset) p-3 text-left text-foreground">
      <ol className="flex list-none flex-col gap-3 p-0">
        {picked.map((item, index) => {
          const previous = picked[index - 1];
          const gap = previous ? (position.get(item.id) ?? 0) - (position.get(previous.id) ?? 0) - 1 : 0;
          return (
            <Fragment key={item.id}>
              {gap > 0 ? (
                <li className="flex items-center gap-2 text-(length:--text-micro) text-muted-foreground">
                  <span className="h-px flex-1 bg-border" />
                  {gap} {gap === 1 ? "item" : "items"} left out
                  <span className="h-px flex-1 bg-border" />
                </li>
              ) : null}
              <Row item={item} files={filesByComment?.get(item.id) ?? []} />
            </Fragment>
          );
        })}
      </ol>
      <footer className="text-xs text-muted-foreground">{describeSelection(picked)}</footer>
    </article>
  );
}
