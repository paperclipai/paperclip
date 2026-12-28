import { AgentAvatar, type AvatarAgent } from "../AgentAvatar";
import { useCallback, useContext, useMemo, useState } from "react";
import { Pencil } from "lucide-react";
import { cn } from "@/lib/utils";
import { FoldCurtain } from "@/components/FoldCurtain";
import { InlineEditor } from "@/components/InlineEditor";
import { MarkdownBody, type MarkdownExternalReferenceMap } from "@/components/MarkdownBody";
import { StandaloneSchemaBlockList } from "@/components/SchemaBlockCard";
import type { IssueAttachment, SchemaBlock } from "@paperclipai/shared";
import { IssueGalleryContext } from "@/context/IssueGalleryContext";
import { useArtifactsV1Enabled } from "@/hooks/useArtifactsV1Enabled";
import { ImageGalleryModal } from "@/components/ImageGalleryModal";
import { stripArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { isVideoLikeOutput } from "@/lib/issue-output";
import { isImageAttachment, type AttachmentRef } from "./task-chat-attachments";
import { TaskChatMessageFiles, galleryItemForMedia } from "./TaskChatMessageFiles";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import type { MentionOption } from "@/components/MarkdownEditor";
import { formatTaskChatTimestamp } from "./task-chat-adapter";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";
import { useCoordinatorPresentation } from "../coordinator/CoordinatorPresentation";
import { CoordinatorRelativeTime } from "../coordinator/CoordinatorRelativeTime";

/**
 * Host binding for the description-as-first-bubble (PAP-375): the LIVE issue
 * description plus everything the edit surface needs. Carried on the shared
 * thread props (`issueBrief`); only the redesigned TaskChatThread consumes it.
 */
export interface TaskChatIssueBrief {
  /** LIVE issue.description (never a frozen copy) — empty string when unset. */
  description: string;
  /** Originating actor: human-created → blue user bubble, agent-created → agent-side bubble. */
  author: "human" | "agent";
  /** Creating agent's name, shown in the agent-side avatar header. */
  authorName?: string;
  /** Creating agent's assigned icon (AgentIconName) for the avatar header. */
  agentIcon?: string | null;
  agent?: AvatarAgent;
  /** issue.createdAt — rendered like the other bubbles' footer timestamps. */
  createdAt?: string | Date;
  onSave: (description: string) => void | Promise<unknown>;
  mentions?: MentionOption[];
  externalReferences?: MarkdownExternalReferenceMap;
  schemaBlocks?: readonly SchemaBlock[] | null;
  imageUploadHandler?: (file: File) => Promise<string>;
  onDropFile?: (file: File) => Promise<void>;
  /**
   * Files sent with the first message (see `descriptionAttachments`). Shown
   * under the bubble so the sender can see they arrived.
   */
  attachments?: readonly IssueAttachment[];
}

interface TaskChatDescriptionBubbleProps {
  brief: TaskChatIssueBrief;
}

/** ~12 text-sm lines (20px line-height) — the accepted fold default (PAP-375). */
const FOLD_COLLAPSED_HEIGHT_PX = 240;

function initialsForName(name: string) {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

function attachmentRefFor(attachment: IssueAttachment): AttachmentRef {
  return {
    id: attachment.id,
    name: attachment.originalFilename?.trim() || "attachment",
    url: attachment.contentPath,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    openPath: attachment.openPath,
    downloadPath: attachment.downloadPath,
  };
}

export function TaskChatDescriptionBubble({ brief }: TaskChatDescriptionBubbleProps) {
  const coordinator = useCoordinatorPresentation();
  const { enabled: artifactsV1 } = useArtifactsV1Enabled();
  const openIssueGallery = useContext(IssueGalleryContext);
  const [editing, setEditing] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const isHuman = brief.author === "human";
  const hasCopyableText = brief.description.trim().length > 0;
  const { imageRefs, fileRefs } = useMemo(() => {
    const refs = (brief.attachments ?? []).map(attachmentRefFor);
    return {
      imageRefs: refs.filter(isImageAttachment),
      fileRefs: refs.filter((ref) => !isImageAttachment(ref)),
    };
  }, [brief.attachments]);
  const hasFiles = imageRefs.length + fileRefs.length > 0;
  const hasDescription =
    hasCopyableText || Boolean(brief.schemaBlocks?.length);
  const openImage = useCallback((src: string) => {
    const cleanSrc = stripArtifactThumbnailSize(src);
    if (!openIssueGallery?.(cleanSrc)) setLightboxSrc(cleanSrc);
  }, [openIssueGallery]);
  const mediaRefs = [
    ...imageRefs,
    ...fileRefs.filter((ref) => isVideoLikeOutput(ref.contentType, ref.name)),
  ];
  const lightboxIndex = lightboxSrc === null ? -1 : mediaRefs.findIndex((ref) => ref.url === lightboxSrc);
  const files = (layout: "legacy" | "artifacts-v1") => (
    <TaskChatMessageFiles layout={layout} imageRefs={imageRefs} attachmentRefs={fileRefs} openImage={openImage} />
  );

  if (editing) {
    return (
      <div
        className="tc-enter-bubble w-full rounded-lg border border-border bg-card px-2 py-1"
        data-testid="task-chat-description-editor"
      >
        <InlineEditor
          value={brief.description}
          onSave={brief.onSave}
          as="p"
          className="text-sm leading-7 text-foreground"
          placeholder="Add a description..."
          multiline
          defaultEditing
          onEditingChange={(next) => {
            if (!next) setEditing(false);
          }}
          mentions={brief.mentions}
          externalReferences={brief.externalReferences}
          imageUploadHandler={brief.imageUploadHandler}
          onDropFile={brief.onDropFile}
        />
      </div>
    );
  }

  const addDescriptionButton = (
    <button
      type="button"
      className="flex w-full items-center gap-1.5 rounded-lg px-1 py-1.5 text-left text-sm text-muted-foreground/70 transition-colors hover:bg-accent/20 hover:text-muted-foreground"
      onClick={() => setEditing(true)}
      data-testid="task-chat-description-ghost"
    >
      <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden />
      Add a description...
    </button>
  );

  if (!hasDescription && !hasFiles) {
    // Accepted default: no fabricated empty bubble — a muted ghost affordance.
    return addDescriptionButton;
  }

  const timestamp = coordinator && brief.createdAt
    ? <CoordinatorRelativeTime value={brief.createdAt} />
    : formatTaskChatTimestamp(brief.createdAt);
  return (
    <div
      className={cn(
        "tc-enter-bubble group/brief flex w-full flex-col gap-1",
        isHuman ? "items-end" : "items-start",
      )}
      data-testid="task-chat-description-bubble"
      data-author={brief.author}
    >
      {!isHuman && brief.authorName ? (
        <span className="flex items-center gap-2 px-1">
          <AgentAvatar agent={brief.agent} name={brief.authorName} size={24} />
          <span className="text-sm font-semibold text-foreground">{brief.authorName}</span>
        </span>
      ) : null}
      {hasDescription ? <div
        className={cn(
          "flex w-full items-start gap-1.5",
          isHuman ? "flex-row-reverse" : "flex-row",
        )}
      >
        <div
          className={cn(
            "max-w-(--pct-85) break-words px-3.5 py-2 text-sm",
            isHuman
              ? "rounded-2xl rounded-br-sm bg-(--liveness-blue) text-white"
              : "rounded-2xl rounded-bl-sm bg-(--bubble-agent) text-foreground",
          )}
        >
          <FoldCurtain
            collapsedHeight={FOLD_COLLAPSED_HEIGHT_PX}
            // The curtain's fade is a mask (background-agnostic); only the
            // toggle's muted colors need a lift on the solid blue bubble.
            toggleClassName={isHuman ? "text-white/80 hover:text-white hover:bg-white/10" : undefined}
          >
            <MarkdownBody
              // On the solid --liveness-blue human bubble, keep prose body text
              // following the bubble's `text-white` in both themes.
              className={isHuman ? "paperclip-markdown-on-accent" : undefined}
              softBreaks
              linkIssueReferences
              externalReferences={brief.externalReferences}
              replayContent="work"
            >
              {brief.description}
            </MarkdownBody>
            <StandaloneSchemaBlockList
              markdown={brief.description}
              schemaBlocks={brief.schemaBlocks}
            />
          </FoldCurtain>
        </div>
        {!isHuman ? (
          <button
            type="button"
            className="mt-1 shrink-0 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-accent/50 hover:text-foreground focus-visible:opacity-100 group-hover/brief:opacity-100"
            onClick={() => setEditing(true)}
            aria-label="Edit description"
            data-testid="task-chat-description-edit"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden />
          </button>
        ) : null}
      </div> : null}
      {hasFiles && !artifactsV1 ? files("legacy") : null}
      {!hasDescription ? addDescriptionButton : null}
      {isHuman ? (
        hasCopyableText || timestamp ? (
          <div className="flex items-center gap-1">
            {hasCopyableText ? (
              <div className="transition-opacity motion-reduce:transition-none sm:opacity-0 sm:group-hover/brief:opacity-100 sm:group-focus-within/brief:opacity-100 pointer-coarse:opacity-100">
                <TaskChatBubbleActions copyText={brief.description} />
              </div>
            ) : null}
            {timestamp ? (
              <span className="px-1 text-(length:--text-micro) text-muted-foreground">
                {timestamp}
              </span>
            ) : null}
          </div>
        ) : null
      ) : timestamp ? (
        <span className="px-1 text-(length:--text-micro) text-muted-foreground">{timestamp}</span>
      ) : null}
      {hasFiles && artifactsV1 ? files("artifacts-v1") : null}
      {lightboxSrc !== null ? (
        <ImageGalleryModal
          items={lightboxIndex >= 0
            ? mediaRefs.map((ref) => galleryItemForMedia(ref.url, ref.name, ref))
            : [galleryItemForMedia(lightboxSrc)]}
          initialIndex={Math.max(0, lightboxIndex)}
          open
          onOpenChange={(open) => {
            if (!open) setLightboxSrc(null);
          }}
        />
      ) : null}
    </div>
  );
}
