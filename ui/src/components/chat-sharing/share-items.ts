import type { ChatShareItemType } from "@paperclipai/shared";
import type { TaskChatItem, TaskChatMaterializedResourceItem, TaskChatMessageItem } from "../task-chat/task-chat-model";

export interface ChatShareRef {
  type: ChatShareItemType;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isResource(item: TaskChatItem): item is TaskChatMaterializedResourceItem {
  return item.kind === "protocol" && item.surface === "resource";
}

function resourceRef(item: TaskChatMaterializedResourceItem): ChatShareRef | null {
  if (item.document) return { type: "document", id: item.document.id };
  if (item.workProduct) return { type: "work_product", id: item.workProduct.id };
  if (item.attachment) return { type: "attachment", id: item.attachment.id };
  return null;
}

/**
 * What picking this thread row shares. A saved message shares its comment; a
 * document, work product or file row shares that record; a grouped image row
 * shares each image. Everything else (tool activity, live output, a message
 * still being sent) is not shareable and returns an empty list.
 */
export function shareRefsForItem(item: TaskChatItem): ChatShareRef[] {
  if (item.kind === "message") {
    if (item.optimistic || item.streaming || !UUID_RE.test(item.id)) return [];
    return [{ type: "comment", id: item.id }];
  }
  if (!isResource(item)) return [];
  const parts = item.imageItems?.length ? item.imageItems : [item];
  return parts.flatMap((part) => resourceRef(part) ?? []).filter((ref) => UUID_RE.test(ref.id));
}

export function isShareable(item: TaskChatItem): boolean {
  return shareRefsForItem(item).length > 0;
}

/** "CSV", "PDF", "Markdown": the type a person would say for a file name. */
export function fileTypeLabel(name: string, contentType?: string | null): string {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (extension === "md") return "Markdown";
  if (extension) return extension.toUpperCase();
  return contentType?.trim() || "File";
}

function resourceNote(item: TaskChatMaterializedResourceItem): string[] {
  const parts = item.imageItems?.length ? item.imageItems : [item];
  return parts.map((part) => {
    if (part.attachment) {
      const name = part.attachment.originalFilename ?? part.title;
      return `(Attachment: ${name}, ${fileTypeLabel(name, part.attachment.contentType)})`;
    }
    if (part.document) return `(Artifact: ${part.document.key}.md, Markdown)`;
    return `(Artifact: ${part.title}, ${part.subtitle || "Work product"})`;
  });
}

export interface CopyTextOptions {
  /** Files attached to a message, by comment id. They are named in the copy, never included. */
  attachmentsByComment?: ReadonlyMap<string, ReadonlyArray<{ name: string; contentType?: string | null }>>;
  authorName: (item: TaskChatMessageItem) => string;
}

/**
 * The picked rows as text for the clipboard. Files and artifacts cannot travel
 * with copied text, so each is named in parentheses with its type, which tells
 * whoever reads the paste that something was attached and is not included.
 */
export function selectionAsMarkdown(picked: readonly TaskChatItem[], options: CopyTextOptions): string {
  return picked
    .flatMap((item) => {
      if (item.kind === "message") {
        const files = options.attachmentsByComment?.get(item.id) ?? [];
        const notes = files.map((file) => `(Attachment: ${file.name}, ${fileTypeLabel(file.name, file.contentType)})`);
        return [[`**${options.authorName(item)}**`, item.text, ...notes].join("\n\n")];
      }
      return isResource(item) ? resourceNote(item) : [];
    })
    .join("\n\n---\n\n");
}

export function describeSelection(picked: readonly TaskChatItem[]): string {
  const messages = picked.filter((item) => item.kind === "message").length;
  const artifacts = picked.length - messages;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const parts = [messages ? plural(messages, "message") : null, artifacts ? plural(artifacts, "artifact") : null].filter(
    (part): part is string => part !== null,
  );
  return parts.join(" and ") || "Nothing selected";
}
