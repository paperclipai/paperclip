import { ProjectChatLaneAgentContext } from "@/components/project-chat/project-chat-room";
import { uiStyle } from "@/lib/ui-refresh";
import { ChatShareMessageButton } from "../chat-sharing/ChatShareMessageButton";
import { QuestionResponseSummary } from "./QuestionAnswerValue";
import { questionSetForInteraction, questionResponseForInteraction } from "@/lib/question-card";
import { CoordinatorRelativeTime } from "@/components/coordinator/CoordinatorRelativeTime";
import { useAgentChatRead } from "@/hooks/useAgentChatRead";
import { Link } from "@/lib/router";
import { useCoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { useArtifactsV1Enabled } from "@/hooks/useArtifactsV1Enabled";
import { ArtifactRow, ArtifactRowGroup, inlineRowStyle, subjectFromAttachmentRef } from "@/components/artifacts/v1";
import { isTextAttachment, sortAttachmentsChronologically } from "@/lib/issue-attachments";
import { ArtifactPreview } from "@/components/artifacts/ArtifactCard";
import { stripArtifactThumbnailSize, withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { isVideoLikeOutput } from "@/lib/issue-output";
import { AgentAvatar, type AvatarAgent } from "../AgentAvatar";
import { Identity } from "../Identity";
import { paperclipHumanAvatarUrl } from "@/lib/issue-chat-human-author";
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useEmailComment } from "@/components/EmailMessageCard";
import type { Agent, IssueAttachment } from "@paperclipai/shared";
import { IssueGalleryContext } from "@/context/IssueGalleryContext";
import { agentRouteRef, cn } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { MarkdownBody } from "@/components/MarkdownBody";
import { chatReplayContent } from "@/lib/analytics/privacy";
import {
  ImageGalleryModal,
  type GalleryMediaItem,
} from "@/components/ImageGalleryModal";
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import {
  attachmentIdFromUrl,
  extractAttachmentRefs,
  fileKindForAttachment,
  formatFileSize,
  hydrateAttachmentRefs,
  isImageAttachment,
  partitionMessageImageEmbeds,
  type AttachmentRef,
} from "./task-chat-attachments";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";
import { UndoMessageButton } from "./UndoMessage";
import { MessageReactions, MessageReplyLine } from "./MessageThreadControls";
import { FromTaskLine, FromTaskLines, ReportedTaskRows, StartedTaskRows } from "./TaskLinkRows";
import { TaskChatSystemNotice } from "./TaskChatSystemNotice";
import { RunFileCardsContext } from "./RunFileCardsContext";
import { ActorProfileIdentity, CommentKvLabelsBar } from "../CommentStructuredMeta";
import { StandaloneSchemaBlockList } from "../SchemaBlockCard";
import { SentFromContextBadge } from "../minichat/SentFromContextBadge";
import type { TaskChatLinkedTask, TaskChatMessageItem, TaskChatReplyTarget } from "./task-chat-model";
import { safeNavigableUrl } from "@/lib/safe-url";

interface TaskChatBubbleProps {
  item: TaskChatMessageItem;
  /** The text on screen is not whole yet (it is still typing), so replays mask it. */
  replayPartial?: boolean;
  /** Requeues a blocked task after a no-live-execution-path recovery notice. */
  onTryAgainNoLiveExecutionPath?: () => Promise<void> | void;
  tryAgainNoLiveExecutionPathPending?: boolean;
  /** Disable the entrance animation when replacing an already-visible live response. */
  animateEntry?: boolean;
  /** Action shown beside the queued state for an interruptible message. */
  queuedAction?: ReactNode;
  queuedLabel?: string;
  /**
   * The settled run turn rendered on this bubble's footer line (round 9):
   * replaces the plain timestamp with "2:34 PM · ✓ Worked · 38s · 3 tools"
   * (the timestamp leads the summary), expandable to the nested tool history.
   * Supplied by TaskChatThreadView when `item.attachedTurn` is set.
   */
  attachedTurn?: ReactNode;
  afterBody?: ReactNode;
  /** The durable runner turn already owns the shared agent identity row. */
  hideAgentIdentity?: boolean;
  /**
   * copy · 👍 · 👎 controls for an agent bubble's footer line (PAP-413).
   * Rendered here only for a runless reply (leading the bare timestamp); when
   * an attached turn is present it owns these via its `leading` slot instead,
   * so this bubble skips them. Human/system bubbles pass nothing.
   */
  actions?: ReactNode;
  attachments?: IssueAttachment[];
}

function initialsForName(name: string) {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

export const SteeringReceiptLabels = createContext<ReadonlyMap<string, string> | null>(null);
export const TaskTranscriptAgents = createContext<ReadonlyMap<string, Agent> | null>(null);
export interface TailOpeningHeaderValue {
  commentId: string;
  header: ReactNode;
}
export const TailOpeningHeaderContext = createContext<TailOpeningHeaderValue | null>(null);

function FastResponseIdentityHeader({
  item,
  sourceTask,
  coordinator,
}: {
  item: TaskChatMessageItem;
  sourceTask?: TaskChatLinkedTask;
  coordinator: boolean;
}) {
  const tailOpeningHeader = useContext(TailOpeningHeaderContext);
  if (tailOpeningHeader && tailOpeningHeader.commentId === item.id) {
    return <div className="flex w-full min-w-0 flex-col">{tailOpeningHeader.header}</div>;
  }
  if (item.authorName) {
    return (
      <div className="flex w-full min-w-0 flex-col">
        <AgentReplyReference
          reportedTasks={item.reportedTasks}
          replyTo={item.replyTo}
          sourceTask={sourceTask}
          reserveSpace={coordinator}
        />
        <TaskChatAgentIdentity
          agentName={item.authorName}
          agentIcon={item.agentIcon}
          agent={item.agent}
        />
      </div>
    );
  }
  return (
    <AgentReplyReference
      reportedTasks={item.reportedTasks}
      replyTo={item.replyTo}
      sourceTask={sourceTask}
    />
  );
}

export function AgentReplyReference({
  reportedTasks,
  replyTo,
  fromTasks,
  sourceTask,
  reserveSpace = false,
}: {
  reportedTasks?: readonly TaskChatLinkedTask[];
  replyTo?: TaskChatReplyTarget;
  fromTasks?: readonly TaskChatLinkedTask[];
  sourceTask?: TaskChatLinkedTask;
  reserveSpace?: boolean;
}) {
  const content = reportedTasks?.length ? (
    <ReportedTaskRows tasks={reportedTasks} />
  ) : replyTo ? (
    <MessageReplyLine target={replyTo} side="left" />
  ) : fromTasks?.length ? (
    <FromTaskLines tasks={fromTasks} />
  ) : sourceTask ? (
    <FromTaskLine task={sourceTask} />
  ) : reserveSpace ? (
    <div
      className="h-7 shrink-0"
      aria-hidden="true"
      data-testid="task-chat-reply-slot-spacer"
    />
  ) : null;
  if (!content) return null;
  return (
    <div className="w-full min-w-0 pb-1.5" data-testid="task-chat-reply-slot">
      {content}
    </div>
  );
}

export function TaskChatAgentIdentity({
  agentName,
  agentIcon,
  agent,
}: {
  agentName: string;
  agentIcon?: string | null;
  agent?: AvatarAgent;
}) {
  const taskAgents = useContext(TaskTranscriptAgents);
  const identity = (
    <>
      <span
        data-testid="task-chat-agent-avatar"
        className="flex size-5 shrink-0 items-center justify-center"
      >
        <AgentAvatar agent={agent} name={agentName} size={24} />
      </span>
      <span className={uiStyle("text-sm font-semibold text-foreground", "text-label font-label text-foreground")}>{agentName}</span>
    </>
  );
  const className = "flex items-center gap-2";
  if (!agent?.id) {
    return <span className={className} data-testid="task-chat-agent-identity">{identity}</span>;
  }
  const member = taskAgents?.get(agent.id);
  const agentRef = member && member.status !== "terminated" ? agentRouteRef(member) : agent.id;
  return (
    <Link
      to={taskAgents ? `/chats/${encodeURIComponent(agentRef)}` : agentDetailHref(agent.id)}
      className={cn(className, "no-underline hover:no-underline")}
      data-testid="task-chat-agent-identity"
    >
      {identity}
    </Link>
  );
}

/**
 * Viewer-relative message row — the primary legibility signal. Own messages sit
 * right in a solid accent bubble; agents and other humans sit on the left
 * directly on the page surface with their own avatar and name;
 * system notices are centered and recede.
 */
function galleryItemForMedia(
  src: string,
  name?: string,
  attachment?: ReturnType<typeof hydrateAttachmentRefs>[number],
): GalleryMediaItem {
  return {
    id: attachment?.id ?? src,
    contentPath: attachment?.openPath ?? src,
    openPath: attachment?.openPath,
    downloadPath: attachment?.downloadPath,
    contentType: attachment?.contentType ?? "",
    originalFilename: name?.trim() ? name : "image",
  };
}

function uniqueAttachmentRefs(refs: AttachmentRef[]): AttachmentRef[] {
  return refs.filter(
    (ref, index) =>
      refs.findIndex(
        (candidate) =>
          (ref.id && candidate.id === ref.id) || candidate.url === ref.url,
      ) === index,
  );
}

const resolveInlineChatImageSrc = (src: string): string =>
  withArtifactThumbnailSize(src, 1024) ?? src;

export function TaskChatMessageBody({ item, text = item.text, testId, onImageClick, replayPartial = false, children }: {
  item: TaskChatMessageItem;
  text?: string;
  /** The text on screen is not whole yet, so replays mask it (see `chatReplayContent`). */
  replayPartial?: boolean;
  testId?: string;
  onImageClick?: (src: string) => void;
  children?: ReactNode;
}) {
  const questions = item.questionReceipt && questionSetForInteraction(item.questionReceipt);
  const response = item.questionReceipt && questions && questionResponseForInteraction(item.questionReceipt, questions);
  const human = item.author === "human";
  const ownMessage = human && item.isCurrentUser === true;
  const progress = human || item.channel === "progress" || (item.interstitial && item.channel !== "final");
  return (
    <div
      data-conversation-text={ownMessage ? "human" : progress ? "progress" : "final"}
      data-reply-run={item.author === "agent" && !item.optimistic && item.origin !== "fast_response"
        && (item.origin === "comment" || item.channel === "final") ? item.sourceRunId : undefined}
      data-testid={testId ?? (human ? "task-chat-human-bubble" : "task-chat-agent-bubble")}
      className={cn(
        uiStyle("min-w-0 max-w-full break-words py-2 text-sm", "min-w-0 max-w-full break-words py-2 text-copy"),
        ownMessage
          ? `max-w-(--pct-85) rounded-2xl ${uiStyle("rounded-br-sm", "rounded-br-tail")} bg-(--liveness-blue) px-3.5 text-white`
          : "w-full bg-transparent px-1 text-foreground",
      )}
    >
      {questions && response ? <div data-testid="question-answer-receipt" className="grid gap-2">
        <p>Answered questions</p>
        <QuestionResponseSummary onAccent={ownMessage} questionSet={questions} response={response} />
      </div> : <MarkdownBody className={ownMessage ? "paperclip-markdown-on-accent" : undefined}
        softBreaks linkIssueReferences inlineImageLayout="thread" resolveImageSrc={resolveInlineChatImageSrc} onImageClick={onImageClick}
        replayContent={chatReplayContent({ sourceChannel: item.sourceChannel, partial: replayPartial || item.streaming })}>
        {text}
      </MarkdownBody>}
      {children}
    </div>
  );
}

export function TaskChatBubble(props: TaskChatBubbleProps) {
  const email = useEmailComment(props.item.id);
  return email ?? <TaskChatBubbleContent {...props} />;
}
const MESSAGE_FOOTER_HOVER_CLASS =
  "transition-opacity motion-reduce:transition-none opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100";

function TaskChatBubbleContent({
  item,
  animateEntry = true,
  queuedAction,
  queuedLabel = "Queued",
  attachedTurn,
  afterBody,
  hideAgentIdentity = false,
  actions,
  attachments = [],
  onTryAgainNoLiveExecutionPath,
  tryAgainNoLiveExecutionPathPending,
  replayPartial = false,
}: TaskChatBubbleProps) {
  const readRef = useAgentChatRead(item.id, item.createdAtIso, item.author === "agent" && !item.optimistic);
  const coordinator = useCoordinatorPresentation();
  const projectChatAgentName = useContext(ProjectChatLaneAgentContext);
  const steeringReceipt = useContext(SteeringReceiptLabels)?.get(item.id);
  const recordedTimestamp = item.createdAtIso ?? (typeof item.atMs === "number" && Number.isFinite(item.atMs) ? new Date(item.atMs) : null);
  const timestamp = coordinator && recordedTimestamp && !item.optimistic
    ? <CoordinatorRelativeTime value={recordedTimestamp} /> : item.timestamp;
  const { enabled: artifactsV1 } = useArtifactsV1Enabled();
  const openText = useContext(TextAttachmentContext);
  const runFileCards = useContext(RunFileCardsContext);
  // Task attachments share the page gallery; standalone images retain the bubble viewer.
  const openIssueGallery = useContext(IssueGalleryContext);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  // Keep MarkdownBody's memo boundary intact when only the live tail changes.
  // A fresh callback here reparses every historical response on every update.
  const openImage = useCallback((src: string) => {
    const cleanSrc = stripArtifactThumbnailSize(src);
    if (!openIssueGallery?.(cleanSrc)) setLightboxSrc(cleanSrc);
  }, [openIssueGallery]);
  if (item.interstitial) {
    // Interstitial updates are ephemeral (PAP-361): while streaming the text
    // lives on the live parent row's line (TaskChatStatusItem.selfTalk), and
    // once finished it renders nowhere — the run log / classic transcript
    // remain the archive. Never rendered as a bubble.
    return null;
  }

  if (item.author === "system") {
    // Collapsed humanized one-liner, expandable to the full detail (PAP-443).
    return (
      <TaskChatSystemNotice
        item={item}
        onTryAgainNoLiveExecutionPath={onTryAgainNoLiveExecutionPath}
        tryAgainNoLiveExecutionPathPending={tryAgainNoLiveExecutionPathPending}
      />
    );
  }

  const isHuman = item.author === "human";
  const isOwnMessage = isHuman && item.isCurrentUser === true;
  const sentFromIMessage = isHuman && item.sourceChannel === "imessage-photon";
  // Short notes before the timestamp: the message ran as a swarm, or came from iMessage.
  const footerNotes = [
    isHuman && item.nativeCommand === "swarm" ? "Swarm" : null,
    sentFromIMessage ? "Sent from iMessage" : null,
    isHuman && steeringReceipt ? steeringReceipt : null,
  ].filter((note): note is string => note !== null);
  const footerLine = (
    <>
      {footerNotes.map((note, index) => (
        <span key={note} data-testid={note === "Swarm" ? "task-chat-swarm-marker" : undefined}>
          {index > 0 ? " · " : null}{note}
        </span>
      ))}
      {footerNotes.length > 0 && timestamp ? " · " : null}
      {timestamp}
    </>
  );
  // Non-image file references ("[name](/api/attachments/…/content)") render as
  // attachment chips under the bubble; link-only lines leave the body text.
  const { refs: linkedRefs, text: bodyWithoutAttachmentLinks } =
    item.questionReceipt ? { refs: [], text: item.text } : extractAttachmentRefs(item.text);
  const {
    bodyText,
    inlineImageRefs,
    promotedImageRefs,
  } = item.questionReceipt
    ? { bodyText: bodyWithoutAttachmentLinks, inlineImageRefs: [], promotedImageRefs: [] }
    : partitionMessageImageEmbeds(bodyWithoutAttachmentLinks);
  const hydrationAttachments = item.referencedAttachments?.length
    ? [...attachments, ...item.referencedAttachments]
    : attachments;
  const taskAttachmentIds = new Set(attachments.map((attachment) => attachment.id.toLowerCase()));
  const canOpenInTextPanel = (ref: AttachmentRef) =>
    Boolean(
      openText &&
        ref.id &&
        taskAttachmentIds.has(ref.id.toLowerCase()) &&
        !(ref.openPath ?? ref.url).toLowerCase().startsWith("/api/assets/") &&
        isTextAttachment({ contentType: ref.contentType ?? "", originalFilename: ref.name }),
    );
  const hydratedLinkedRefs = hydrateAttachmentRefs(linkedRefs, hydrationAttachments);
  const hydratedInlineRefs = hydrateAttachmentRefs(inlineImageRefs, hydrationAttachments);
  const hydratedEmbeddedRefs = hydrateAttachmentRefs(
    promotedImageRefs,
    hydrationAttachments,
  );
  const inlineImageUrls = new Set(hydratedInlineRefs.map((ref) => ref.url));
  const inlineImageIds = new Set(
    hydratedInlineRefs
      .map((ref) => ref.id ?? attachmentIdFromUrl(ref.url))
      .filter((id): id is string => Boolean(id)),
  );
  const notInlineImage = (ref: AttachmentRef) => {
    if (inlineImageUrls.has(ref.url)) return false;
    const id = ref.id ?? attachmentIdFromUrl(ref.url);
    return !(id && inlineImageIds.has(id));
  };
  const boundAttachmentRefs: AttachmentRef[] = sortAttachmentsChronologically(
    attachments.filter((attachment) => attachment.issueCommentId === item.id),
  ).map((attachment) => ({
      id: attachment.id,
      name: attachment.originalFilename?.trim() || "attachment",
      url: attachment.contentPath,
      contentType: attachment.contentType,
      byteSize: attachment.byteSize,
      openPath: attachment.openPath,
      downloadPath: attachment.downloadPath,
    }));
  const notRunFileCard = (ref: AttachmentRef) => {
    const id = ref.id ?? attachmentIdFromUrl(ref.url);
    return !(item.author === "agent" && item.sourceRunId && id && runFileCards.get(id) === item.sourceRunId);
  };
  const imageRefs = uniqueAttachmentRefs([
    ...hydratedEmbeddedRefs,
    ...hydratedLinkedRefs.filter(isImageAttachment),
    ...boundAttachmentRefs.filter(isImageAttachment),
  ]).filter((ref) => notRunFileCard(ref) && notInlineImage(ref));
  const attachmentRefs = uniqueAttachmentRefs([
    ...hydratedLinkedRefs.filter((ref) => !isImageAttachment(ref)),
    ...boundAttachmentRefs.filter((ref) => !isImageAttachment(ref)),
  ]).filter(notRunFileCard);
  const mediaRefs = uniqueAttachmentRefs([
    ...hydratedInlineRefs,
    ...imageRefs,
    ...attachmentRefs.filter((ref) => isVideoLikeOutput(ref.contentType, ref.name)),
  ]);
  const matchesLightboxSrc = (ref: AttachmentRef, targetSrc: string) =>
    stripArtifactThumbnailSize(ref.url) === targetSrc ||
    (ref.openPath ? stripArtifactThumbnailSize(ref.openPath) === targetSrc : false);
  const galleryItems: GalleryMediaItem[] =
    lightboxSrc !== null && !mediaRefs.some((ref) => matchesLightboxSrc(ref, lightboxSrc))
      ? // A clicked image the extractor missed (e.g. inline HTML) still gets a
        // single-item lightbox rather than nothing.
        [galleryItemForMedia(lightboxSrc)]
      : mediaRefs.map((ref) => galleryItemForMedia(ref.url, ref.name, ref));
  const lightboxIndex =
    lightboxSrc === null
      ? -1
      : Math.max(0, mediaRefs.findIndex((ref) => matchesLightboxSrc(ref, lightboxSrc)));
  const startedTasks = item.startedTasks?.length || item.messagedTasks?.length
    ? <StartedTaskRows tasks={item.startedTasks ?? []} messaged={item.messagedTasks} /> : null;
  const overlapsOwnBubble =
    isOwnMessage &&
    bodyText.length > 0 &&
    (artifactsV1 || (imageRefs.length === 0 && attachmentRefs.length === 0));
  const sourceTask = item.chatMessage
    ? (item.sourceTask ?? {
        id: item.chatMessage.sourceTaskId,
        issueId: item.chatMessage.sourceTaskId,
        identifier: item.chatMessage.sourceTaskIdentifier,
        title: item.chatMessage.sourceTaskIdentifier,
      })
    : undefined;
  return (
    <div
      data-conversation-message={isHuman ? "human" : "agent"}
      ref={readRef}
      className={cn(
        "group/message flex w-full min-w-0 flex-col gap-1",
        animateEntry && "tc-enter-bubble",
        isOwnMessage ? "items-end" : "items-start",
      )}
    >
      {isHuman && sourceTask ? <FromTaskLine task={sourceTask} /> : null}
      {isHuman && !item.isCurrentUser && item.actorProfileAttribution ? (
        <span className="px-1" data-testid="task-chat-human-identity" data-author-user-id={item.authorUserId}>
          <ActorProfileIdentity attribution={item.actorProfileAttribution} />
        </span>
      ) : isHuman && !item.isCurrentUser && item.authorName ? (
        <span className={uiStyle("px-1 text-sm font-semibold text-foreground", "px-1 text-label font-label text-foreground")} data-testid="task-chat-human-identity" data-author-user-id={item.authorUserId}>
          <Identity name={item.authorName} avatarUrl={paperclipHumanAvatarUrl(item.authorAvatarUrl)} size="default" className="gap-2" />
        </span>
      ) : null}
      {isOwnMessage && projectChatAgentName ? (
        <span className="px-1 text-xs text-muted-foreground" data-testid="project-chat-recipient-label">
          To {projectChatAgentName}
        </span>
      ) : null}
      {isHuman && item.replyTo ? (
        <MessageReplyLine target={item.replyTo} side={isOwnMessage ? "right" : "left"} />
      ) : null}
      {!isHuman && !hideAgentIdentity && item.isTailOpening ? (
        <FastResponseIdentityHeader item={item} sourceTask={sourceTask} coordinator={coordinator} />
      ) : !isHuman && item.authorName && !hideAgentIdentity ? (
        <div className="flex w-full min-w-0 flex-col">
          <AgentReplyReference
            reportedTasks={item.reportedTasks}
            replyTo={item.replyTo}
            sourceTask={sourceTask}
            reserveSpace={coordinator}
          />
          <TaskChatAgentIdentity
            agentName={item.authorName}
            agentIcon={item.agentIcon}
            agent={item.agent}
          />
        </div>
      ) : !isHuman && !hideAgentIdentity ? (
        <AgentReplyReference
          reportedTasks={item.reportedTasks}
          replyTo={item.replyTo}
          sourceTask={sourceTask}
        />
      ) : null}
      {bodyText.length > 0 ? (
        <TaskChatMessageBody item={item} text={bodyText} onImageClick={openImage} replayPartial={replayPartial}>
          <StandaloneSchemaBlockList markdown={item.text} schemaBlocks={item.schemaBlocks} />
          <CommentKvLabelsBar kvLabels={item.kvLabels} />
        </TaskChatMessageBody>
      ) : item.schemaBlocks?.length || (item.kvLabels && Object.keys(item.kvLabels).length > 0) ? (
        <div className="w-full px-1 py-1">
          <StandaloneSchemaBlockList markdown={item.text} schemaBlocks={item.schemaBlocks} />
          <CommentKvLabelsBar kvLabels={item.kvLabels} />
        </div>
      ) : null}
      {item.deliveryFailed ? (
        <p role="status" className="px-1 text-xs text-destructive">
          This answer was saved but did not reach the agent. Send a message to continue.
        </p>
      ) : null}
      {!artifactsV1 && imageRefs.length > 0 ? (
        <div
          className="flex max-w-(--pct-85) flex-col gap-2"
          data-testid="task-chat-bubble-media"
        >
          <span className="text-xs text-muted-foreground">
            Images · {imageRefs.length}
          </span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {imageRefs
              .slice(0, imageRefs.length > 4 ? 3 : 4)
              .map((ref, index) => {
                const rawPreviewSrc = ref.openPath ?? ref.url;
                const previewSrc = withArtifactThumbnailSize(rawPreviewSrc, 512) ?? rawPreviewSrc;
                return (
                  <button
                    key={ref.url}
                    type="button"
                    className="group aspect-video min-w-0 overflow-hidden rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Open ${ref.name || `image ${index + 1}`}`}
                    onClick={() => openImage(ref.url)}
                  >
                    <img
                      src={previewSrc}
                      alt={ref.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover transition-transform group-hover:scale-(--s-1_02)"
                    />
                  </button>
                );
              })}
            {imageRefs.length > 4 ? (
              <button
                type="button"
                className={`aspect-video min-w-0 rounded-md bg-muted ${uiStyle("text-sm font-semibold", "text-label font-label")} text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring`}
                aria-label={`Open ${imageRefs.length - 3} more screenshots`}
                onClick={() => openImage(imageRefs[3].url)}
              >
                +{imageRefs.length - 3}
              </button>
            ) : null}
          </div>
          <span className="truncate text-xs text-muted-foreground">
            {imageRefs.map((ref) => ref.name || "image").join(" · ")}
          </span>
        </div>
      ) : null}
      {!artifactsV1 && attachmentRefs.length > 0 ? (
        <div className="flex max-w-(--pct-85) flex-col gap-2">
          <span className="text-xs text-muted-foreground">
            Files · {attachmentRefs.length}
          </span>
          <AttachmentGroup data-testid="task-chat-bubble-attachments">
            {attachmentRefs.map((ref) => {
              const kind = fileKindForAttachment(ref);
              const KindIcon = kind.icon;
              const size = formatFileSize(ref.byteSize);
              const video = isVideoLikeOutput(ref.contentType, ref.name);
              return (
                <Attachment key={ref.url} size="sm">
                  <AttachmentMedia className={video ? "aspect-video group-data-[size=sm]/attachment:w-20" : undefined}>
                    {video ? <ArtifactPreview artifact={{ title: ref.name, contentPath: ref.openPath ?? ref.url, mediaKind: "video" }} /> : <KindIcon aria-hidden />}
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle className="max-w-48">
                      {ref.name}
                    </AttachmentTitle>
                    <AttachmentDescription className="max-w-48">
                      {size ? `${kind.label} · ${size}` : kind.label}
                    </AttachmentDescription>
                  </AttachmentContent>
                  <AttachmentTrigger
                    aria-label={`Open ${ref.name}`}
                    onClick={video ? () => openImage(ref.url) : undefined}
                    render={video ? <button type="button" /> :
                      <a
                        href={safeNavigableUrl(ref.openPath ?? ref.url) ?? undefined}
                        onClick={(event) => {
                          if (canOpenInTextPanel(ref) && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                            event.preventDefault(); openText?.(ref.id!, ref.name);
                          }
                        }}
                        target="_blank"
                        rel="noreferrer"
                      />
                    }
                  />
                </Attachment>
              );
            })}
          </AttachmentGroup>
        </div>
      ) : null}
      {!isHuman && item.verificationCaveats?.length ? (
        <div
          className={`mx-1 w-(--sz-calc-7) rounded-md border ${uiStyle("border-amber-500/25 bg-amber-500/5", "border-warning/30 bg-warning-surface")} px-3 py-2 text-xs`}
          data-testid="task-chat-verification-caveats"
        >
          <p className={uiStyle("font-medium text-amber-800 dark:text-amber-200", "font-medium text-warning")}>
            Verification caveat
          </p>
          <ul className="mt-1 space-y-1 text-muted-foreground">
            {item.verificationCaveats.map((caveat, index) => (
              <li key={`${caveat.commandOrCheck}:${index}`}>
                <span className="font-mono text-foreground">
                  {caveat.commandOrCheck}
                </span>
                {caveat.reasonCode
                  ? ` · ${caveat.reasonCode.replaceAll("_", " ")}`
                  : ""}
                {caveat.detail ? (
                  <span className="block">{caveat.detail}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {afterBody ? null : startedTasks}
      {afterBody && <div className="self-stretch">{afterBody}</div>}
      {afterBody ? startedTasks : null}
      {coordinator && recordedTimestamp && attachedTurn ? <span className="px-1 text-(length:--text-micro) text-muted-foreground"><CoordinatorRelativeTime value={recordedTimestamp!} /></span> : null}
      {item.hasContinuation ? (
        <div className="flex min-h-7 w-full items-center gap-2 px-1">
          <MessageReactions
            messageId={item.id}
            reactions={item.reactions}
            className="min-w-0 px-0"
          />
        </div>
      ) : item.optimistic ? (
        <span className="flex min-h-7 items-center gap-1 px-1 text-(length:--text-micro) text-muted-foreground">
          <span>{item.optimistic === "queued" ? queuedLabel : "Sending…"}</span>
          {item.optimistic === "queued" ? queuedAction : null}
        </span>
      ) : attachedTurn ? (
        // The settled turn takes over the footer line: timestamp + "✓ Worked"
        // summary, always visible; expanding stretches beneath the bubble. The
        // copy/👍/👎 actions (PAP-413) ride the turn's summary row via its
        // `leading` slot — not this wrapper — so they stay anchored to the
        // summary line when the tool history expands beneath it.
        <div
          className="self-stretch"
          data-testid="task-chat-bubble-attached-turn"
        >
          {attachedTurn}
        </div>
      ) : isOwnMessage ? (
        <div className="flex min-h-7 w-full items-center justify-end gap-1.5">
          <div
            data-testid="task-chat-bubble-footer"
            className={cn(
              "flex min-h-7 shrink-0 items-center justify-end gap-1",
              MESSAGE_FOOTER_HOVER_CLASS,
            )}
          >
            {item.pageContext ? (
              <SentFromContextBadge context={item.pageContext} />
            ) : null}
            {timestamp || footerNotes.length > 0 ? (
              <span className="px-1 text-(length:--text-micro) text-muted-foreground">
                {footerLine}
              </span>
            ) : null}
            <div className="flex items-center gap-0.5">
              <UndoMessageButton messageId={item.id} />
              <TaskChatBubbleActions copyText={item.text} shareItemId={item.id} message={item} />
            </div>
          </div>
          <MessageReactions
            messageId={item.id}
            reactions={item.reactions}
            overlapBubble={overlapsOwnBubble}
            className="min-w-0 justify-end"
          />
        </div>
      ) : (
        <div className="flex min-h-7 w-full items-center gap-2 px-1">
          <MessageReactions
            messageId={item.id}
            reactions={item.reactions}
            className="min-w-0 px-0"
          />
          {actions ? (
            <div
              data-testid="task-chat-bubble-footer"
              className={cn(
                "ml-auto flex min-h-7 shrink-0 items-center justify-end gap-1.5",
                MESSAGE_FOOTER_HOVER_CLASS,
              )}
            >
              {timestamp ? (
                <span className="text-(length:--text-micro) text-muted-foreground">
                  {timestamp}
                </span>
              ) : null}
              {actions}
            </div>
          ) : timestamp || footerNotes.length > 0 ? (
            <div
              data-testid="task-chat-bubble-footer"
              className={cn(
                "ml-auto flex min-h-7 shrink-0 items-center justify-end gap-1",
                MESSAGE_FOOTER_HOVER_CLASS,
              )}
            >
              {item.author === "human" ? <ChatShareMessageButton itemId={item.id} /> : null}
              <span
                tabIndex={0}
                className="rounded-sm text-(length:--text-micro) text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {footerLine}
              </span>
            </div>
          ) : null}
        </div>
      )}
      {artifactsV1 && imageRefs.length + attachmentRefs.length > 0 ? (
        // Artifacts V1 (doc/plans/2026-10-22-artifacts-mvp-v1.md): the files a message produced hang under its
        // footer, 12px below, as rows inline at equal widths, wrapping past three. Pictures and video open the
        // gallery, text opens a text tab when the panel offers one, anything else opens in a new tab.
        <div className="w-full pt-2" data-testid="task-chat-bubble-artifacts-v1">
          <ArtifactRowGroup>
            {[...imageRefs, ...attachmentRefs].map((ref) => {
              const subject = subjectFromAttachmentRef(ref);
              const picture = isImageAttachment(ref) || isVideoLikeOutput(ref.contentType, ref.name);
              const textTab = canOpenInTextPanel(ref);
              if (picture) return <ArtifactRow key={ref.url} subject={subject} onClick={() => openImage(ref.url)} style={inlineRowStyle} />;
              // A text file keeps its link (modifier clicks, copying the address) while a plain click opens the text tab.
              if (textTab) return <ArtifactRow key={ref.url} subject={subject} href={ref.openPath ?? ref.url} external onClick={() => openText?.(ref.id!, ref.name)} style={inlineRowStyle} />;
              return <ArtifactRow key={ref.url} subject={subject} href={ref.openPath ?? ref.url} external style={inlineRowStyle} />;
            })}
          </ArtifactRowGroup>
        </div>
      ) : null}
      {lightboxSrc !== null && lightboxIndex >= 0 ? (
        <ImageGalleryModal
          items={galleryItems}
          initialIndex={lightboxIndex}
          open
          onOpenChange={(open) => {
            if (!open) setLightboxSrc(null);
          }}
        />
      ) : null}
    </div>
  );
}
