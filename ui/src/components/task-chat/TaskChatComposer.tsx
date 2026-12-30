import { createUuid } from "@/lib/uuid";
import { useCurrentAccountGuard } from "@/hooks/useAccountBoundMutation";
import { ComposerFileDropTarget } from "./ComposerFileDropTarget";
import { ComposerStopButton } from "./ComposerStopButton";
import { ComposerDictationButton } from "./ComposerDictationButton";
import { AgentAvatar } from "../AgentAvatar";
import { acceptRestoredDrafts, mergeRestoredText, type RestoredDraft } from "@/lib/composer-restore";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
} from "react";
import { useVisibleWelcomeEntry } from "@/lib/onboarding-chat";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { ProjectChatRecipientPicker } from "@/components/project-chat/ProjectChatRecipientPicker";
import { useProjectChatLaneSlot } from "@/components/project-chat/project-chat-feed";
import { projectChatQuote, useProjectChatRecipient, type ProjectChatComposerHandle } from "@/components/project-chat/project-chat-room";
import { cn } from "@/lib/utils";
import { taskChatComposerSurfaceClasses } from "./composer-surface";
import { useComposerStop } from "@/hooks/useComposerStop";
import { useComposerSubmitKey } from "@/hooks/useComposerSubmitKey";
import { useAgentPrewarm, useMentionedSkillKeys } from "@/hooks/useAgentPrewarm";
import { isSelectionInsideList } from "@/lib/list-selection";
import { useStreamlinedTaskChatPresentation } from "./presentation-mode";
import {
  DRAFT_DEBOUNCE_MS,
  clearDraft,
  loadDraft,
  loadDraftAttachments,
  saveDraft,
  saveDraftAttachments,
  loadDraftSubmission,
  replayableRequest,
  saveDraftSubmission,
  clearDraftSubmission,
  settleDraftSubmission,
  type ComposerDraftSubmission,
  type ComposerSendRequest,
} from "@/lib/composer-draft";
import { classifySendFailure, type SendOutcome } from "@/lib/pending-send";
import { describeError, errorStatus } from "@/api/errors";
import { useAutoResend } from "@/hooks/useDurableSubmit";
import { useDraftOwner } from "@/hooks/useDraftOwner";
import { useRequestOwnerBinding } from "@/hooks/useRequestOwnerBinding";
import { useReplyDraft } from "./MessageThreadControls";
import type { TaskChatReplyTarget } from "./task-chat-model";
import { useSpeechDictation } from "@/hooks/useSpeechDictation";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { appendDictatedText, dictationPreviewCssContent } from "@/lib/speech-dictation";
import { PendingSendNotice } from "@/components/PendingSendNotice";
import {
  ArrowUp,
  RotateCw,
  Square,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Loader2,
  UserRound,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import { fileKindForName, formatFileSize, isImageAttachment } from "./task-chat-attachments";
import {
  LazyMarkdownEditor,
  type MarkdownEditorRef,
  type LazyMarkdownEditorProps,
} from "@/components/LazyMarkdownEditor";
import { nextWorkMode } from "@/lib/work-mode-meta";
import { trackRecentAssigneeSelection } from "@/lib/recent-assignees";
import {
  InlineEntitySelector,
  type InlineEntityOption,
} from "@/components/InlineEntitySelector";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import type { MentionOption } from "@/components/MarkdownEditor";
import type { IssueAttachment, IssueWorkMode } from "@paperclipai/shared";
import type { RunnerGoalCapability } from "@paperclipai/shared";
import { antigravitySwarmAvailable, SWARM_REQUEST_MAX_CHARS } from "@paperclipai/shared";
import { useAntigravitySwarmSetting } from "@/hooks/useAntigravitySwarmSetting";
import { parseRunnerGoalCommand, parseSwarmCommand, planSubmission, startsComposerCommand, swarmRunSettingsRefusal, type RunnerGoalComposerCommand } from "./composer-commands";
import type { ActionCommandOption } from "@/context/EditorAutocompleteContext";
import { TaskChatComposerTakeoverActionsContext } from "./TaskChatComposerTakeoverContext";
import { useTakeoverScrollScrub } from "./useTakeoverScrollScrub";
import { useCompactComposerFlip } from "./useCompactComposerFlip";

import { TaskChatPausedTakeover, type TaskComposerPause } from "./TaskChatPausedTakeover";
import { ComposerImageAttachments, type ComposerImageAttachment } from "./ComposerImageAttachments";
import { ComposerRunSettingsPicker } from "./ComposerRunSettingsPicker";
import { TaskChatComposerBar } from "./TaskChatComposerBar";
import { ComposerAddMenu, ComposerModeChip, ComposerPrivacyChip } from "./ComposerAddMenu";
import { supportsComposerModel, type ComposerRunSettings } from "./composer-run-settings";
import { useCoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import type { Agent, IssueAssigneeAdapterOverrides } from "@paperclipai/shared";

/** Structurally identical to IssueChatThread's module-private CommentReassignment. */
export interface CommentReassignment {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}

export interface TaskChatComposerPendingItem {
  id: string;
  label: string;
  /** Distinguishing excerpt rendered ahead of the shared label when batch items collide. */
  detail?: string;
  active: boolean;
}

export interface TaskChatComposerTakeover {
  /** The composer owns the deep link while the mobile timeline omits its duplicate. */
  anchoredInteractionId?: string;
  id: string;
  /** Changes each time the person asks to open this request, so a folded card unfolds even when it is already current. */
  openRequest?: number;
  label: string;
  pendingCount: number;
  /** 0-based index of the active item in the pending batch, when applicable. */
  pendingIndex?: number;
  /** Compact queue items for jumping directly between pending approvals. */
  pendingItems?: TaskChatComposerPendingItem[];
  content: ReactNode;
  /** Hides the takeover without resolving it; the pending indicator can reopen it. */
  onDismiss: () => void;
  onSkip: () => Promise<void> | void;
  onShowPrevious?: () => void;
  onShowNext?: () => void;
  onSelectPending?: (id: string) => void;
  /** Places Skip inside a structured question form's action row. */
  inlineSkip?: boolean;
  hideLabel?: boolean;
  /** Some decision surfaces already provide a non-accept path of their own. */
  hideSkip?: boolean;
  /** Content manages its own internal scroll region so the outer takeover pins chrome without double-scrolling. */
  selfScrolling?: boolean;
}

interface HeldMessage {
  body: string;
  replyTo: TaskChatReplyTarget | null;
}

interface TaskChatComposerProps {
  onAdd?: (
    body: string,
    reopen?: boolean,
    reassignment?: CommentReassignment,
    attachmentIds?: string[],
    clientRequestId?: string,
    runSettings?: ComposerRunSettings,
    /** A native command the user started with a leading `/name`; only "swarm" exists. */
    nativeCommand?: "swarm",
  ) => Promise<void> | void;
  /** New tasks share the editor and controls, but retain their draft until creation succeeds. */
  creation?: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: (body: string, mode: IssueWorkMode, settings: ComposerRunSettings | null) => Promise<void>;
    submitLabel: string;
    errorAction?: string;
    canSubmitWithoutBody?: boolean;
    awaitingConfirmation?: boolean;
    header?: ReactNode;
    details?: ReactNode;
    contextBar?: ReactNode;
    submitDisabled?: boolean;
    /** Lock the editor, e.g. while a submitted create waits to resend. */
    readOnly?: boolean;
    privacy?: { private: boolean; inherited?: string; onChange: (value: boolean) => void };
    onSelectFiles: (files: File[]) => void;
    images?: ComposerImageAttachment[];
    onRemoveImage?: (id: string) => void;
    runSettings: ComposerRunSettings | null;
    onRunSettingsChange: (settings: ComposerRunSettings | null) => void;
  };
  confirmedSubmissionIds?: ReadonlySet<string>;
  onStop?: () => Promise<void>;
  confirmedStoppedRunIds?: ReadonlySet<string>;
  stopPending?: boolean;
  stopScope?: "leaf" | "subtree";
  workMode: IssueWorkMode;
  onWorkModeChange?: (mode: IssueWorkMode) => Promise<void> | void;
  disabled?: boolean;
  disabledReason?: string | null;
  placeholder?: string;
  /** Preferred upload path: attaches the file to the task (mirrors legacy). */
  onAttachImage?: (file: File) => Promise<IssueAttachment | void>;
  onImageUpload?: (file: File) => Promise<string>;
  /** Mentionable entities for the editor's @-autocomplete. */
  mentions?: MentionOption[];
  currentIssueId?: string | null;
  enableReassign?: boolean;
  conversationMode?: boolean;
  reassignOptions?: InlineEntityOption[];
  agentMap?: ReadonlyMap<string, import("../AgentAvatar").AvatarAgent & { icon?: string | null }>;
  modelAgents?: ReadonlyMap<string, Agent>;
  companyId?: string | null;
  assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
  userProfileMap?: ReadonlyMap<
    string,
    { label: string; image: string | null }
  > | null;
  currentAssigneeValue?: string;
  suggestedAssigneeValue?: string;
  onPendingAssigneeChange?: (value: string | null) => void;
  issueStatus?: string;
  /** Mobile document-flow host: 16px editor text so iOS doesn't zoom on focus. */
  mobile?: boolean;
  compactWhenEmpty?: boolean;
  /** Storage key used to restore, persist, and clear this task's text draft. */
  draftKey?: string;
  /** When set, the main composer temporarily edits this queued message. */
  queuedEdit?: { commentId: string; body: string; stale?: boolean } | null;
  onSaveQueuedEdit?: (commentId: string, body: string) => Promise<void>;
  onCancelQueuedEdit?: () => void;
  pause?: TaskComposerPause | null;
  takeover?: TaskChatComposerTakeover | null;
  onWelcomeChoicesRevealed?: () => void;
  pendingTakeover?: {
    count: number;
    label?: string;
    onOpen: () => void;
  } | null;
  runnerGoalCapability?: RunnerGoalCapability | null;
  onRunnerGoalCommand?: (
    command: RunnerGoalComposerCommand,
  ) => Promise<void> | void;
  onRunnerGoalReassign?: (
    reassignment: CommentReassignment,
  ) => Promise<void> | void;
}

export { parsePlanCommand, parseRunnerGoalCommand } from "./composer-commands";
export type { ParsedRunnerGoalCommand, RunnerGoalComposerCommand } from "./composer-commands";

function identityInitials(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase();
}

function AssigneeIdentityAvatar({
  assigneeValue,
  label,
  agentMap,
  userProfileMap,
  placement,
  size = 16,
}: {
  assigneeValue: string;
  label: string;
  agentMap: ReadonlyMap<string, import("../AgentAvatar").AvatarAgent & { icon?: string | null }> | undefined;
  userProfileMap:
    | ReadonlyMap<string, { label: string; image: string | null }>
    | null
    | undefined;
  placement: "trigger" | "option";
  size?: 16 | 24;
}) {
  if (assigneeValue.startsWith("agent:")) {
    const agentId = assigneeValue.slice("agent:".length);
    const icon = agentMap?.get(agentId)?.icon ?? "bot";
    return (
      <span
        className="shrink-0"
        data-assignee-identity={assigneeValue}
        data-assignee-trigger-icon={placement === "trigger" ? icon : undefined}
        data-assignee-option-icon={
          placement === "option" ? assigneeValue : undefined
        }
      >
        <AgentAvatar agent={agentMap?.get(agentId) ?? { id: agentId }} size={size} />
      </span>
    );
  }

  if (assigneeValue.startsWith("user:")) {
    const userId = assigneeValue.slice("user:".length);
    const profile = userProfileMap?.get(userId);
    const resolvedLabel = profile?.label ?? label;
    return (
      <Avatar
        size={size >= 24 ? "sm" : "xs"}
        className="shrink-0"
        data-assignee-identity={assigneeValue}
        data-assignee-trigger-avatar={
          placement === "trigger" ? userId : undefined
        }
        data-assignee-option-avatar={
          placement === "option" ? assigneeValue : undefined
        }
      >
        {profile?.image ? <AvatarImage src={profile.image} alt="" /> : null}
        <AvatarFallback>{identityInitials(resolvedLabel)}</AvatarFallback>
      </Avatar>
    );
  }

  return null;
}

/** v7 per-mode placeholder copy; `{agent}` is the pending assignee's name. */
function modePlaceholder(mode: IssueWorkMode, agentName: string, mobile: boolean): string {
  if (mobile) {
    if (mode === "planning") return `Plan with ${agentName}…`;
    if (mode === "ask") return `Ask ${agentName}…`;
    return `Work with ${agentName}`;
  }
  switch (mode) {
    case "planning":
      return `Plan with ${agentName} — shapes the plan doc, no code changes…`;
    case "ask":
      return `Ask ${agentName} a question — read-only, nothing runs…`;
    default:
      return `Work with ${agentName}`;
  }
}

type ComposerAttachment = {
  id: string;
  attachmentId?: string;
  inline?: boolean;
  contentType?: string;
  name: string;
  size?: number;
  status: "uploading" | "attached" | "error";
  error?: string;
  /** Set once uploaded; the submit path appends `[name](contentPath)` lines. */
  contentPath?: string;
  /**
   * The picked file, kept after a failed upload so the chip can offer Retry.
   * Uploads are not deduped by the server, so they never resend on their own.
   */
  file?: File;
};

type QueuedEditBackup = {
  body: string;
  attachments: ComposerAttachment[];
  pendingMode: IssueWorkMode | null;
  pendingAssignee: string | null;
};

/** Local duplicate of IssueChatThread's module-private helper (same rule). */
function shouldImplicitlyReopenComment(
  issueStatus: string | undefined,
  assigneeValue: string,
) {
  const resumesToTodo =
    issueStatus === "done" ||
    issueStatus === "cancelled" ||
    issueStatus === "blocked";
  return resumesToTodo && assigneeValue.startsWith("agent:");
}

function parseAssigneeValue(value: string): CommentReassignment | undefined {
  if (!value) return { assigneeAgentId: null, assigneeUserId: null };
  if (value.startsWith("agent:")) {
    const id = value.slice("agent:".length);
    return id ? { assigneeAgentId: id, assigneeUserId: null } : undefined;
  }
  if (value.startsWith("user:")) {
    const id = value.slice("user:".length);
    return id ? { assigneeAgentId: null, assigneeUserId: id } : undefined;
  }
  return undefined;
}

function escapeMarkdownLabel(name: string): string {
  return name.replace(/[[\]]/g, "\\$&");
}

// The editor needs every character. The surrounding controls only need the
// transitions that affect Send, Stop, the paused conversation and swarm hint.
function draftKind(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "empty";
  if (trimmed === "/new") return "reset";
  return parseSwarmCommand(value)?.request ? "swarm" : "text";
}

function createReplyDraft(initial: string) {
  const listeners = new Set<() => void>();
  let text = initial;
  let kind = draftKind(initial);
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: () => text,
    controls: () => kind,
    write(value: string) {
      if (text === value) return;
      text = value;
      kind = draftKind(value);
      for (const notify of listeners) notify();
    },
  };
}

function ComposerEditor({ draft, value, companyId, assigneeAgentId, prewarmEnabled, ...props }: Omit<LazyMarkdownEditorProps, "value"> & {
  draft: ReturnType<typeof createReplyDraft>;
  companyId?: string | null;
  assigneeAgentId: string | null;
  prewarmEnabled: boolean;
  value?: string;
  ref: React.Ref<MarkdownEditorRef>;
}) {
  const reply = useSyncExternalStore(draft.subscribe, draft.read, draft.read);
  const body = value ?? reply;
  const mentionedSkillKeys = useMentionedSkillKeys([body], companyId);
  useAgentPrewarm({
    agentId: assigneeAgentId,
    companyId,
    issueId: props.currentIssueId ?? null,
    mentionedSkillKeys,
    source: "composer",
    enabled: prewarmEnabled,
    onlyOnMentionedSkills: true,
  });
  return <LazyMarkdownEditor {...props} value={body} />;
}

const RECIPIENT_WAITS_FOR_CONFIRMATION = "The recipient changes as soon as your last message is confirmed.";

export function TaskChatComposer({
  onAdd,
  creation,
  confirmedSubmissionIds,
  onStop,
  confirmedStoppedRunIds,
  stopPending = false,
  workMode,
  onWorkModeChange,
  disabled = false,
  disabledReason,
  placeholder,
  onAttachImage,
  onImageUpload,
  currentIssueId,
  mentions,
  enableReassign = false,
  conversationMode = false,
  reassignOptions,
  agentMap,
  modelAgents,
  companyId,
  assigneeAdapterOverrides,
  userProfileMap,
  currentAssigneeValue = "",
  suggestedAssigneeValue,
  onPendingAssigneeChange,
  issueStatus,
  mobile = false,
  compactWhenEmpty = false,
  draftKey,
  queuedEdit = null,
  onSaveQueuedEdit,
  onCancelQueuedEdit,
  pause = null,
  takeover = null,
  onWelcomeChoicesRevealed,
  pendingTakeover = null,
  runnerGoalCapability = null,
  onRunnerGoalCommand,
  onRunnerGoalReassign,
}: TaskChatComposerProps) {
  const streamlined = useStreamlinedTaskChatPresentation();
  const submitKey = useComposerSubmitKey({ mobile });
  const stopControl = useComposerStop(onStop, stopPending, confirmedStoppedRunIds);
  const [draft] = useState(() => createReplyDraft(draftKey ? loadDraft(draftKey) : ""));
  const replyKind = useSyncExternalStore(draft.subscribe, draft.controls, draft.controls);
  const kind = creation ? draftKind(creation.value) : replyKind;
  const hasText = kind !== "empty";
  const [submitting, setSubmitting] = useState(false);
  const [uncertainSubmission, setUncertainSubmission] =
    useState<ComposerDraftSubmission | null>(() =>
      draftKey ? loadDraftSubmission(draftKey) : null,
    );
  const mountedTaskKey = useRef(draftKey);
  useEffect(() => {
    mountedTaskKey.current = draftKey;
    setUncertainSubmission(draftKey ? loadDraftSubmission(draftKey) : null);
    return () => {
      mountedTaskKey.current = undefined;
    };
  }, [draftKey]);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [takeoverHeaderClaimed, setTakeoverHeaderClaimed] = useState(false);
  const takeoverBodyId = useId();
  const [takeoverCollapsed, setTakeoverCollapsed] = useState(false);
  const [takeoverHeaderSlot, setTakeoverHeaderSlot] =
    useState<HTMLElement | null>(null);
  const [takeoverControlsSlot, setTakeoverControlsSlot] =
    useState<HTMLElement | null>(null);
  const [pendingModeOverride, setPendingMode] = useState<IssueWorkMode | null>(null);
  const modeChoiceGeneration = useRef(0);
  const sentModeGeneration = useRef(0);
  const sentAssignee = useRef<string | null>(null);
  const sentRunSettings = useRef<ComposerRunSettings | null>(null);
  const replyDraft = useReplyDraft();
  const sentModeChoice = useRef<{ attemptId: string; generation: number } | null>(null);
  const pendingMode = creation ? workMode : pendingModeOverride ?? workMode;
  const [pendingAssignee, setPendingAssignee] = useState<string | null>(null);
  const coordinator = useCoordinatorPresentation();
  const [localRunSettings, setLocalRunSettings] = useState<ComposerRunSettings | null>(null);
  const runSettings = creation ? creation.runSettings : localRunSettings;
  const setRunSettings = creation ? creation.onRunSettingsChange : setLocalRunSettings;
  const previousRunSettingsScope = useRef({ draftKey, currentAssigneeValue });
  useEffect(() => {
    if (
      previousRunSettingsScope.current.draftKey === draftKey
      && previousRunSettingsScope.current.currentAssigneeValue === currentAssigneeValue
    ) {
      return;
    }
    previousRunSettingsScope.current = { draftKey, currentAssigneeValue };
    setLocalRunSettings(null);
  }, [draftKey, currentAssigneeValue]);
  const [actionError, setActionError] = useState<string | null>(null);
  const attachmentDescriptionId = useId();
  const [attachments, setAttachmentState] = useState<ComposerAttachment[]>(
    () =>
      draftKey
        ? loadDraftAttachments(draftKey).map((item) => ({
            ...item,
            id: `receipt:${item.attachmentId}`,
            status: "attached",
          }))
        : [],
  );
  const attachmentsRef = useRef(attachments);
  // Keep upload receipts durable while the optimistic message owns the preview.
  // A rejected or uncertain send returns these same attachments to the draft.
  const [sendingAttachmentIds, setSendingAttachmentIds] = useState<ReadonlySet<string> | null>(null);
  function setAttachments(
    update:
      | ComposerAttachment[]
      | ((previous: ComposerAttachment[]) => ComposerAttachment[]),
  ) {
    const next =
      typeof update === "function" ? update(attachmentsRef.current) : update;
    attachmentsRef.current = next;
    setAttachmentState(next);
    const pending = pendingDraftRef.current;
    if (pending && pending.draftKey === draftKey) {
      saveDraftAttachments(pending.draftKey, next
        .filter(item => item.status === "attached" && item.attachmentId)
        .map(item => ({ ...item, inline: item.inline === true })), pending.attemptId);
    }
  }
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const sendDeliveredRef = useRef(false);
  const pendingAssigneeRef = useRef(pendingAssignee);
  pendingAssigneeRef.current = pendingAssignee;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<MarkdownEditorRef>(null);
  const bodyRef = useRef(creation?.value ?? draft.read());
  if (creation) bodyRef.current = creation.value;
  function setBody(value: string) {
    bodyRef.current = value;
    draft.write(value);
  }
  // Only the account that made a request may replay it.
  const draftOwner = useDraftOwner();
  const isCurrentAccount = useCurrentAccountGuard();
  const pendingDraftRef = useRef<{
    draftKey: string;
    attemptId: string;
    submittedBody: string;
    submittedAttachmentIds: string[];
    request: ComposerSendRequest;
    requestOwner?: string;
  } | null>(null);
  const markRequestUnbound = useRequestOwnerBinding({
    draftKey, owner: draftOwner, uncertainSubmission, setUncertainSubmission, pendingDraftRef,
  });
  const [heldMessages, setHeldMessages] = useState<readonly HeldMessage[]>([]);
  const heldMessagesRef = useRef(heldMessages);
  function updateHeldMessages(next: readonly HeldMessage[]) {
    if (!next.length && !heldMessagesRef.current.length) return;
    heldMessagesRef.current = next;
    setHeldMessages(next);
  }
  const [heldBehindFailure, setHeldBehindFailure] = useState(false);
  const failedTextRef = useRef<string | null>(null);
  function holdBehindFailure(failedText: string | null) {
    failedTextRef.current = failedText;
    setHeldBehindFailure(failedText !== null);
  }
  function heldText() {
    return heldMessagesRef.current.map(message => message.body);
  }
  function unsentText() {
    const text = draftText();
    const failedText = failedTextRef.current ?? "";
    const failedLength = text.startsWith(failedText) ? failedText.length : text.length;
    return [text.slice(0, failedLength), ...heldText(), text.slice(failedLength).replace(/^\n\n/, "")]
      .filter(Boolean).join("\n\n");
  }
  function heldReplyTarget() {
    return heldMessagesRef.current.find(message => message.replyTo)?.replyTo ?? null;
  }
  function moveHeldToDraft() {
    const target = heldReplyTarget();
    const text = unsentText();
    updateHeldMessages([]);
    holdBehindFailure(null);
    replyDraft?.restore(target);
    setDraftText(text);
  }
  function draftText() {
    return queuedEditBackupRef.current?.body ?? bodyRef.current;
  }
  function setDraftText(value: string) {
    if (queuedEditBackupRef.current) queuedEditBackupRef.current.body = value;
    else setBody(value);
  }
  function setDraftFiles(update: (previous: ComposerAttachment[]) => ComposerAttachment[]) {
    const edit = queuedEditBackupRef.current;
    if (edit) edit.attachments = update(edit.attachments);
    else setAttachments(update);
  }
  function changeBody(value: string) {
    bodyRef.current = value;
    if (creation) {
      creation.onChange(value);
      return;
    }
    setBody(value);
    const pending = pendingDraftRef.current;
    if (!pending || pending.draftKey !== draftKey ||
        loadDraftSubmission(pending.draftKey)?.attemptId !== pending.attemptId) return;
    // Keep text typed during delivery durable too. Navigation may happen before
    // either the request promise or the matching live server receipt arrives.
    const unsent = unsentText();
    saveDraft(pending.draftKey,
      unsent ? `${pending.submittedBody}\n\n${unsent}` : pending.submittedBody,
      pending.attemptId);
    saveDraftSubmission(pending.draftKey, {
      attemptId: pending.attemptId, reviewed: false,
      nextDraftOffset: pending.submittedBody.length + (unsent ? 2 : 0),
      submittedAttachmentIds: pending.submittedAttachmentIds,
      request: pending.request,
      requestOwner: pending.requestOwner,
    });
  }
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queuedEditRef = useRef(queuedEdit);
  queuedEditRef.current = queuedEdit;
  const queuedEditBackupRef = useRef<QueuedEditBackup | null>(null);
  const previousQueuedEditIdRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    setTakeoverBusy(false);
    setTakeoverError(null);
    setTakeoverCollapsed(false);
  }, [takeover?.id]);

  useEffect(() => {
    const previousId = previousQueuedEditIdRef.current;
    const nextEdit = queuedEdit;
    const nextId = nextEdit?.commentId ?? null;
    // A save error belongs to the edit that produced it.
    if (previousId !== nextId) setActionError(null);

    if (nextEdit && previousId !== nextId) {
      if (!queuedEditBackupRef.current) {
        queuedEditBackupRef.current = {
          body: bodyRef.current,
          attachments: attachmentsRef.current,
          pendingMode: pendingModeOverride,
          pendingAssignee: pendingAssigneeRef.current,
        };
        if (draftKey) saveDraft(draftKey, unsentText());
      }
      if (draftTimer.current) {
        clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
      bodyRef.current = nextEdit.body;
      setBody(nextEdit.body);
      setAttachments([]);
      requestAnimationFrame(() => editorRef.current?.focus());
    } else if (!nextId && previousId) {
      const backup = queuedEditBackupRef.current;
      if (backup) {
        bodyRef.current = backup.body;
        setBody(backup.body);
        setAttachments(backup.attachments);
        setPendingMode(backup.pendingMode);
        setPendingAssignee(backup.pendingAssignee);
        if (draftKey) saveDraft(draftKey, unsentText());
      }
      queuedEditBackupRef.current = null;
      requestAnimationFrame(() => editorRef.current?.focus());
    }

    previousQueuedEditIdRef.current = nextId;
  }, [draftKey, pendingModeOverride, queuedEdit]);

  const loadedDraftKeyRef = useRef<string | null>(null);

  useEffect(() => {
    updateHeldMessages([]);
    holdBehindFailure(null);
    loadedDraftKeyRef.current = null;
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey || queuedEdit || loadedDraftKeyRef.current === draftKey) return;
    loadedDraftKeyRef.current = draftKey;
    bodyRef.current = loadDraft(draftKey);
    setBody(bodyRef.current);
  }, [draftKey, queuedEdit]);

  useEffect(() => {
    if (!draftKey) return;
    setAttachments(
      loadDraftAttachments(draftKey).map((item) => ({
        ...item,
        id: `receipt:${item.attachmentId}`,
        status: "attached",
      })),
    );
  }, [draftKey]);

  useEffect(() => {
    if (
      !draftKey ||
      queuedEdit ||
      submitting ||
      uncertainSubmission ||
      attachments !== attachmentsRef.current
    )
      return;
    saveDraftAttachments(
      draftKey,
      attachments
        .filter((item) => item.status === "attached" && item.attachmentId)
        .map((item) => ({
          attachmentId: item.attachmentId,
          name: item.name,
          size: item.size,
          inline: item.inline === true,
          contentType: item.contentType,
          contentPath: item.contentPath,
        })),
    );
  }, [attachments, draftKey, queuedEdit, submitting]);

  useEffect(() => {
    if (!draftKey || queuedEdit || submitting) {
      if (draftTimer.current) {
        clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
      return;
    }
    const scheduleSave = () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        saveDraft(draftKey, unsentText());
      }, DRAFT_DEBOUNCE_MS);
    };
    scheduleSave();
    return draft.subscribe(scheduleSave);
  }, [draft, creation?.value, draftKey, queuedEdit, submitting]);

  useEffect(() => {
    return () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
      if (draftKey && !queuedEditRef.current && !submittingRef.current)
        saveDraft(draftKey, unsentText());
    };
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey) return;
    const flushDraft = () => {
      if (!queuedEditRef.current && !submittingRef.current)
        saveDraft(draftKey, unsentText());
    };
    window.addEventListener("beforeunload", flushDraft);
    window.addEventListener("pagehide", flushDraft);
    return () => {
      window.removeEventListener("beforeunload", flushDraft);
      window.removeEventListener("pagehide", flushDraft);
    };
  }, [draftKey]);

  const projectRecipient = useProjectChatRecipient();
  const awaitingConfirmation = Boolean(creation?.awaitingConfirmation) || Boolean(replayableRequest(uncertainSubmission, draftOwner));
  const projectChatHandle: ProjectChatComposerHandle = {
    blockedReason() {
      if (queuedEdit) return "Finish editing your message before you change who it goes to.";
      if (uncertainSubmission && !awaitingConfirmation) return "Your last message isn't confirmed yet. Send it again or discard it before you change who it goes to.";
      if (heldBehindFailure && heldMessagesRef.current.length) return "Send your waiting messages before you change who they go to.";
      if (attachmentsRef.current.some((item) => !sendingAttachmentIds?.has(item.id)))
        return "Remove the attached files before you change who the message goes to.";
      return null;
    },
    acceptsText: () => !queuedEdit && !uncertainSubmission && !awaitingConfirmation,
    sending: () => submittingRef.current || heldMessagesRef.current.length > 0 || awaitingConfirmation,
    announceWait() {
      if (awaitingConfirmation) setActionError(RECIPIENT_WAITS_FOR_CONFIRMATION);
    },
    refuse: setActionError,
    takeText() {
      const target = replyDraft?.take();
      const text = creation ? creation.value : unsentText();
      if (draftTimer.current) clearTimeout(draftTimer.current);
      draftTimer.current = null;
      changeBody("");
      editorRef.current?.clear();
      if (draftKey) saveDraft(draftKey, "");
      return target ? `${projectChatQuote(target.authorName, target.excerpt)}${text}` : text;
    },
    addText(text) {
      changeBody([bodyRef.current.trimEnd(), text].filter(Boolean).join("\n\n"));
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    focus() {
      editorRef.current?.focus();
      return inputWrapRef.current?.contains(document.activeElement) ?? false;
    },
  };
  const projectChatHandleRef = useRef(projectChatHandle);
  projectChatHandleRef.current = projectChatHandle;
  const registerProjectComposer = projectRecipient?.registerComposer;
  useEffect(() => registerProjectComposer?.(projectChatHandleRef), [registerProjectComposer]);
  const composerSettled = !submitting && heldMessages.length === 0 && !awaitingConfirmation;
  const lastSendRefused = Boolean(actionError) && actionError !== RECIPIENT_WAITS_FOR_CONFIRMATION;
  const flushProjectRecipient = projectRecipient?.flush;
  useEffect(() => {
    if (composerSettled) flushProjectRecipient?.(!lastSendRefused);
  }, [composerSettled, flushProjectRecipient, lastSendRefused]);

  const acceptRestoredDraft = useRef((_draft: RestoredDraft) => {});
  acceptRestoredDraft.current = (restored) => {
    const files = restored.attachments.map((item) => ({
      ...item, id: `receipt:${item.attachmentId}`, status: "attached" as const,
    }));
    const withFiles = (current: ComposerAttachment[]) => [
      ...files, ...current.filter((item) => !files.some((file) => file.attachmentId === item.attachmentId)),
    ];
    const edit = queuedEditBackupRef.current;
    if (edit) {
      edit.body = mergeRestoredText(restored.text, edit.body);
      edit.attachments = withFiles(edit.attachments);
      return;
    }
    const body = mergeRestoredText(restored.text, bodyRef.current);
    changeBody(body);
    setAttachments(withFiles);
    if (draftKey && !pendingDraftRef.current) saveDraft(draftKey, unsentText());
    requestAnimationFrame(() => editorRef.current?.focus());
  };
  useEffect(() => {
    if (!draftKey || creation) return;
    return acceptRestoredDrafts(draftKey, (restored) => acceptRestoredDraft.current(restored));
  }, [Boolean(creation), draftKey]);

  const canAcceptFiles =
    !pause &&
    !queuedEdit &&
    !uncertainSubmission &&
    Boolean(creation || onAttachImage || onImageUpload);
  const showAssignee = Boolean(
    enableReassign && reassignOptions && reassignOptions.length > 0,
  );
  const assigneeValue = creation || conversationMode ? currentAssigneeValue : pendingAssignee ?? suggestedAssigneeValue ?? currentAssigneeValue;
  const showConversationModel = coordinator && conversationMode && supportsComposerModel(modelAgents?.get(assigneeValue.slice(6)));
  const swarmSetting = useAntigravitySwarmSetting();
  // A light hint that the message will start a swarm (the server decides on send).
  // A bare /swarm is refused on send, so it gets no hint.
  const showSwarmHint = !creation && !queuedEdit && !conversationMode && assigneeValue.startsWith("agent:") &&
    antigravitySwarmAvailable(modelAgents?.get(assigneeValue.slice(6)), swarmSetting, pendingMode) &&
    kind === "swarm";
  const assigneeAgentId = assigneeValue.startsWith("agent:")
    ? assigneeValue.slice("agent:".length)
    : null;
  const assigneeAgentName = assigneeAgentId
    ? (agentMap?.get(assigneeAgentId)?.name ?? modelAgents?.get(assigneeAgentId)?.name)
    : undefined;
  const assigneeLabel =
    reassignOptions?.find((o) => o.id === assigneeValue)?.label
    ?? assigneeAgentName
    ?? "Unassigned";
  const assigneeName =
    assigneeLabel === "Unassigned" ? "the agent" : assigneeLabel;
  const effectivePlaceholder = queuedEdit
    ? "Edit queued message…"
    : (placeholder ?? modePlaceholder(pendingMode, assigneeName, mobile));
  const goalUnavailable = runnerGoalCapability?.availability !== "available";
  const hasRunnerGoalCapability = runnerGoalCapability !== null;
  const runnerGoalVerified = runnerGoalCapability?.verified;
  const runnerGoalReason = runnerGoalCapability?.reason;
  const hasCreation = Boolean(creation);
  const hasWorkModeChange = Boolean(onWorkModeChange);
  const hasQueuedEdit = Boolean(queuedEdit);
  const editorActionCommands = useMemo<ActionCommandOption[]>(() => {
    if (conversationMode) {
      return [{
        id: "action:new",
        kind: "action",
        command: "new",
        name: "New session",
        description: "Start fresh context here, preserving conversation history.",
        aliases: ["new"],
        disabled,
      }];
    }
    const planCommandOption: ActionCommandOption = {
      id: "action:plan",
      kind: "action",
      command: "plan",
      name: "Plan",
      description: "Plan before acting. Nothing changes until you accept the plan.",
      aliases: ["plan", "planning"],
    };
    if (hasCreation) {
      return hasWorkModeChange ? [planCommandOption] : [];
    }
    const goalCommandOption: ActionCommandOption = {
      id: "action:goal",
      kind: "action",
      command: "goal",
      name: "Goal",
      description:
        !hasRunnerGoalCapability || runnerGoalVerified === false
          ? "Support will be verified when the session starts."
          : "Pursue work across turns.",
      aliases: ["goal", "pursue", "continue"],
      disabled: goalUnavailable && hasRunnerGoalCapability,
      disabledReason:
        runnerGoalReason ??
        "Session goals are unsupported by this agent.",
    };
    // A queued edit keeps its exact text, so /plan cannot select Plan mode there.
    return hasWorkModeChange && !hasQueuedEdit
      ? [planCommandOption, goalCommandOption]
      : [goalCommandOption];
  }, [
    conversationMode,
    disabled,
    goalUnavailable,
    hasCreation,
    hasQueuedEdit,
    hasRunnerGoalCapability,
    hasWorkModeChange,
    runnerGoalReason,
    runnerGoalVerified,
  ]);

  function updatePendingAssignee(value: string | null) {
    setPendingAssignee(value);
    onPendingAssigneeChange?.(value);
  }

  function changeMode(mode: IssueWorkMode) {
    modeChoiceGeneration.current += 1;
    setPendingMode(mode);
    if (creation) void onWorkModeChange?.(mode);
  }

  function settleSentMode(attemptId: string) {
    const choice = sentModeChoice.current;
    if (choice?.attemptId !== attemptId) return;
    if (modeChoiceGeneration.current === choice.generation) setPendingMode(null);
    sentModeChoice.current = null;
  }

  async function uploadImage(file: File): Promise<string> {
    const id = createUuid();
    setAttachments((prev) => [
      ...prev,
      {
        id,
        name: file.name,
        size: file.size,
        contentType: file.type,
        file,
        status: "uploading",
      },
    ]);
    try {
      const attachment = onAttachImage ? await onAttachImage(file) : undefined;
      const url = onAttachImage
        ? attachment?.contentPath
        : await onImageUpload?.(file);
      if (!url) throw new Error("Upload did not return a file URL");
      if (!attachmentsRef.current.some((item) => item.id === id))
        throw new Error("Attachment was removed");
      setAttachments((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                attachmentId: attachment?.id,
                contentPath: url,
                status: "attached",
              }
            : item,
        ),
      );
      return url;
    } catch (err) {
      setAttachments((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                status: "error",
                error: describeError(err, { action: "upload the file" }).body,
                file,
              }
            : item,
        ),
      );
      throw err;
    }
  }

  /** Non-image files: attach to the task and track in the chip row. */
  async function attachNonImageFile(file: File) {
    const id = `${file.name}:${file.size}:${file.lastModified}:${Math.random().toString(36).slice(2)}`;
    setAttachments((prev) => [
      ...prev,
      { id, name: file.name, size: file.size, contentType: file.type, status: "uploading" },
    ]);
    try {
      if (!onAttachImage) {
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: "error",
                  error: "This file type cannot be attached here",
                }
              : item,
          ),
        );
        return;
      }
      const attachment = await onAttachImage(file);
      if (!attachment?.contentPath)
        throw new Error("Upload did not return a file URL");
      const name = attachment?.originalFilename ?? file.name;
      setAttachments((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                name,
                attachmentId: attachment?.id,
                status: "attached",
                contentPath: attachment?.contentPath,
              }
            : item,
        ),
      );
    } catch (err) {
      setAttachments((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                status: "error",
                error: describeError(err, { action: "upload the file" }).body,
                file,
              }
            : item,
        ),
      );
    }
  }

  /** Retry a failed upload from its kept file; only ever on an explicit click. */
  function retryUpload(attachment: ComposerAttachment) {
    const file = attachment.file;
    if (!file) return;
    setAttachments((prev) => prev.filter((item) => item.id !== attachment.id));
    void attachPickedFile(file);
  }

  async function attachPickedFile(file: File) {
    if (!file.type.startsWith("image/")) {
      await attachNonImageFile(file);
      return;
    }
    await uploadImage(file).catch(() => undefined);
  }

  function handleFileInputChange(evt: ChangeEvent<HTMLInputElement>) {
    const files = evt.target.files;
    if (files && files.length > 0) {
      if (creation) {
        creation.onSelectFiles(Array.from(files));
        evt.target.value = "";
        return;
      }
      void (async () => {
        for (const file of Array.from(files)) await attachPickedFile(file);
      })();
    }
    evt.target.value = "";
  }

  function prepareGoal() {
    const current = bodyRef.current.trim();
    changeBody(/^\/goal(?:\s|$)/.test(current) ? current : `/goal ${current}`);
    setActionError(null);
    requestAnimationFrame(() => editorRef.current?.focus());
  }

  function handlePasteCapture(evt: ReactClipboardEvent<HTMLDivElement>) {
    if (!canAcceptFiles || disabled || creation?.readOnly) return;
    const files = Array.from(evt.clipboardData?.files ?? []);
    if (files.length === 0) return;
    evt.preventDefault();
    evt.stopPropagation();
    if (creation) {
      creation.onSelectFiles(files);
      return;
    }
    for (const file of files) void attachPickedFile(file);
  }

  function isImage(item: ComposerAttachment) {
    return isImageAttachment({ name: item.name, url: item.contentPath ?? "", contentType: item.contentType });
  }

  const attachedRefs = attachments.filter(
    (item) => item.status === "attached" && item.contentPath && !item.inline,
  );
  const draftAttachments = attachments.filter(item => !sendingAttachmentIds?.has(item.id));
  const imageAttachments = draftAttachments.filter(item => isImage(item) && !item.inline);
  const visibleAttachments = draftAttachments.filter(
    (item) => (!item.inline || item.status !== "attached") && !isImage(item),
  );
  // Sending mid-upload would silently drop the pending file from the comment;
  // sending past a failed chip would discard the file the user selected and
  // clear its error state, so both hold submission until resolved or removed.
  const canShowStop =
    !queuedEdit &&
    Boolean(onStop || stopControl.stopping);
  const hasDraftContent =
    hasText || attachments.length > 0;
  const showStop =
    canShowStop &&
    !submitting &&
    !hasDraftContent;
  const showSecondaryStop =
    canShowStop && !showStop;
  const uploadPending = attachments.some((item) => item.status === "uploading");
  const uploadFailed = attachments.some((item) => item.status === "error");
  const canSendNext = hasText && canHoldMessage();
  const takeoverVisible = Boolean(takeover && !pause);
  const { element: takeoverElement, playing: revealChoices } = useVisibleWelcomeEntry<HTMLElement>(
    Boolean(onWelcomeChoicesRevealed), takeoverVisible,
  );
  const reducedMotion = usePrefersReducedMotion();
  const takeoverHeaderRef = useRef<HTMLDivElement | null>(null);
  const takeoverBodyRef = useRef<HTMLDivElement | null>(null);
  const docked = useProjectChatLaneSlot()?.docked ?? true;
  const { scrubbedCompact, expandFromScrub } = useTakeoverScrollScrub({
    active: takeoverVisible && docked,
    mobile,
    reducedMotion,
    manualCollapsed: takeoverCollapsed,
    takeoverKey: takeover?.id ?? null,
    takeoverRef: takeoverElement,
    headerRef: takeoverHeaderRef,
    bodyRef: takeoverBodyRef,
  });
  const previousOpenRequestRef = useRef(takeover?.openRequest);
  useLayoutEffect(() => {
    if (previousOpenRequestRef.current === takeover?.openRequest) return;
    previousOpenRequestRef.current = takeover?.openRequest;
    if (takeover?.openRequest === undefined) return;
    setTakeoverCollapsed(false);
    expandFromScrub();
  }, [takeover?.openRequest, expandFromScrub]);
  useLayoutEffect(() => {
    if (revealChoices && reducedMotion) onWelcomeChoicesRevealed?.();
  }, [revealChoices, reducedMotion, onWelcomeChoicesRevealed]);
  const previousTakeoverVisibleRef = useRef(takeoverVisible);
  useEffect(() => {
    if (previousTakeoverVisibleRef.current && !takeoverVisible && !queuedEdit) {
      requestAnimationFrame(() => editorRef.current?.focus());
    }
    previousTakeoverVisibleRef.current = takeoverVisible;
  }, [queuedEdit, takeoverVisible]);

  const canResetPausedConversation = conversationMode && !queuedEdit && kind === "reset" && attachments.length === 0;
  const [compactExpanded, setCompactExpanded] = useState(false);
  const openOverlayCountRef = useRef(0);
  const handleOverlayOpenChange = (open: boolean) => {
    openOverlayCountRef.current = Math.max(0, openOverlayCountRef.current + (open ? 1 : -1));
  };
  const pointerInsideSurfaceRef = useRef(false);
  const clearPointerInsideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markPointerInsideSurface = () => {
    if (clearPointerInsideTimerRef.current) {
      clearTimeout(clearPointerInsideTimerRef.current);
      clearPointerInsideTimerRef.current = null;
    }
    pointerInsideSurfaceRef.current = true;
  };
  useEffect(() => {
    const scheduleClearPointerInside = () => {
      if (!pointerInsideSurfaceRef.current) return;
      if (clearPointerInsideTimerRef.current) clearTimeout(clearPointerInsideTimerRef.current);
      clearPointerInsideTimerRef.current = setTimeout(() => {
        clearPointerInsideTimerRef.current = null;
        pointerInsideSurfaceRef.current = false;
      }, 0);
    };
    window.addEventListener("pointerup", scheduleClearPointerInside, true);
    window.addEventListener("pointercancel", scheduleClearPointerInside, true);
    window.addEventListener("mouseup", scheduleClearPointerInside, true);
    return () => {
      if (clearPointerInsideTimerRef.current) {
        clearTimeout(clearPointerInsideTimerRef.current);
        clearPointerInsideTimerRef.current = null;
      }
      window.removeEventListener("pointerup", scheduleClearPointerInside, true);
      window.removeEventListener("pointercancel", scheduleClearPointerInside, true);
      window.removeEventListener("mouseup", scheduleClearPointerInside, true);
    };
  }, []);
  useEffect(() => {
    setCompactExpanded(false);
  }, [draftKey]);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const inputWrapRef = useRef<HTMLDivElement | null>(null);
  const addSlotRef = useRef<HTMLDivElement | null>(null);
  const rightSlotRef = useRef<HTMLDivElement | null>(null);
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);
  const dictation = useSpeechDictation({
    onFinalText: (text) => changeBody(appendDictatedText(bodyRef.current, text)),
  });
  const canBeCompact = Boolean(
    compactWhenEmpty &&
    !creation &&
    !pause &&
    !queuedEdit &&
    !hasDraftContent &&
    pendingMode === "standard" &&
    !uncertainSubmission &&
    !actionError &&
    !stopControl.error &&
    !pendingTakeover &&
    !(takeover && !takeoverVisible) &&
    !(disabled && disabledReason) &&
    // The single-line bar clips the live preview and has no room for the error row.
    !dictation.listening &&
    !dictation.error,
  );
  const isCompact = canBeCompact && !compactExpanded;
  const { captureSnapshot: captureCompactFlip } = useCompactComposerFlip({
    isCompact,
    reducedMotion,
    surfaceRef,
    inputRef: inputWrapRef,
    addRef: addSlotRef,
    rightRef: rightSlotRef,
    sendRef: sendButtonRef,
  });
  function expandCompactComposer(focusEditor = false) {
    if (!isCompact) return;
    captureCompactFlip();
    setCompactExpanded(true);
    if (focusEditor) requestAnimationFrame(() => editorRef.current?.focus());
  }
  function collapseCompactComposer() {
    if (!compactExpanded || !canBeCompact || openOverlayCountRef.current > 0) return;
    captureCompactFlip();
    setCompactExpanded(false);
  }
  useEffect(() => {
    if (!compactExpanded || !canBeCompact) return;
    const handleOutsidePointerDown = (event: PointerEvent | MouseEvent) => {
      const target = event.target as Node | null;
      if (target && surfaceRef.current?.contains(target)) return;
      collapseCompactComposer();
    };
    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    document.addEventListener("mousedown", handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
      document.removeEventListener("mousedown", handleOutsidePointerDown, true);
    };
  }, [compactExpanded, canBeCompact]);

  const editorReadOnly = disabled || !!uncertainSubmission || Boolean(creation && (submitting || creation.readOnly));
  // A pause replaces the whole composer (see the early return below), including the stop control.
  const pauseHidesComposer = Boolean(pause && (!conversationMode || queuedEdit));
  const cancelDictation = dictation.cancel;
  // The composer re-renders on every interim result, so the draft ref is current here
  // without subscribing the whole composer to each keystroke.
  const dictationPreview = dictation.listening ? dictationPreviewCssContent(bodyRef.current, dictation.interimText) : null;
  useEffect(() => {
    if (editorReadOnly || pauseHidesComposer) cancelDictation();
  }, [cancelDictation, editorReadOnly, pauseHidesComposer]);
  // Opening or leaving a queued-message edit, or moving to another task, swaps
  // the draft in place. Late speech must not land in the replacement draft.
  const queuedEditId = queuedEdit?.commentId ?? null;
  useEffect(() => {
    cancelDictation();
  }, [cancelDictation, draftKey, queuedEditId]);

  function canHoldMessage() {
    return submitting && !creation && !queuedEdit && !uncertainSubmission && Boolean(onAdd) &&
      Boolean(bodyRef.current.trim()) &&
      (!draftKey || sendDeliveredRef.current || pendingDraftRef.current?.draftKey === draftKey) &&
      !bodyRef.current.trimStart().startsWith("/") &&
      !startsComposerCommand(bodyRef.current) &&
      attachmentsRef.current.every((item) => sendingAttachmentIds?.has(item.id)) &&
      sentModeGeneration.current === modeChoiceGeneration.current &&
      pendingAssigneeRef.current === sentAssignee.current &&
      runSettings === sentRunSettings.current;
  }

  async function submit(held?: HeldMessage) {
    if (disabled || (pause && !canResetPausedConversation)) return;
    // Late speech results must not land in the composer after the draft is sent.
    // A held message is sent from its own copy, so dictation into the draft carries on.
    if (held === undefined) {
      if (dictation.listening && dictation.interimText) {
        changeBody(appendDictatedText(bodyRef.current, dictation.interimText));
      }
      cancelDictation();
    }
    if (creation) {
      // A swarm is started from a comment on an existing task; never create an ordinary task from it.
      if (!creation.errorAction && parseSwarmCommand(bodyRef.current)) {
        setActionError("Create the task first, then send /swarm in a comment on it.");
        return;
      }
      // Only a composer that offers Plan mode reads /plan; elsewhere it stays text.
      const plan = onWorkModeChange
        ? planSubmission(bodyRef.current, Boolean(creation.canSubmitWithoutBody && creation.images?.length))
        : ({ kind: "none" } as const);
      if (plan.kind === "switch_mode" && !submittingRef.current) {
        changeMode("planning");
        creation.onChange("");
        editorRef.current?.clear();
        return;
      }
      if (submittingRef.current || uploadPending || uploadFailed || creation.submitDisabled || (!bodyRef.current.trim() && !creation.canSubmitWithoutBody)) return;
      submittingRef.current = true;
      setSubmitting(true);
      setActionError(null);
      try {
        await creation.onSubmit(plan.kind === "send" ? plan.text : bodyRef.current, plan.kind === "send" ? "planning" : pendingMode, runSettings);
      } catch (error) {
        setActionError(describeError(error, { action: creation.errorAction ?? "create the task" }).body);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
      return;
    }
    if (!onAdd) return;
    if (held === undefined && canHoldMessage()) {
      updateHeldMessages([...heldMessagesRef.current, { body: bodyRef.current, replyTo: replyDraft?.take() ?? null }]);
      changeBody("");
      editorRef.current?.clear();
      return;
    }
    const retained =
      draftKey && !queuedEdit ? loadDraftSubmission(draftKey) : null;
    if (retained && !submitting) {
      setUncertainSubmission(retained);
      return;
    }
    const submittedBody = held?.body ?? bodyRef.current;
    const submittedAttachments = held === undefined ? attachmentsRef.current : [];
    const submittedRefs = held === undefined ? attachedRefs : [];
    const submittedRunSettings = held === undefined ? runSettings : null;
    const submittedAssignee = pendingAssigneeRef.current;
    const submittedModeGeneration = held === undefined ? modeChoiceGeneration.current : sentModeGeneration.current;
    // Plan mode belongs to tasks; a queued edit keeps its exact text.
    const planCommand = queuedEdit || conversationMode || !onWorkModeChange
      ? ({ kind: "none" } as const)
      : planSubmission(submittedBody, attachedRefs.length > 0);
    if (planCommand.kind === "switch_mode") {
      changeMode("planning");
      bodyRef.current = "";
      if (draftKey) clearDraft(draftKey);
      setBody("");
      editorRef.current?.clear();
      return;
    }
    const sendMode = held !== undefined ? workMode : planCommand.kind === "send" ? "planning" : pendingMode;
    // A queued edit keeps its exact text; everywhere else a leading /swarm is a request.
    const swarmCommand = queuedEdit ? null : parseSwarmCommand(submittedBody);
    if (swarmCommand && !swarmCommand.request) {
      setActionError("Write what the swarm should do after /swarm.");
      return;
    }
    if (swarmCommand && swarmCommand.request.length > SWARM_REQUEST_MAX_CHARS) {
      setActionError(`This swarm request is too long. Keep what follows /swarm under ${SWARM_REQUEST_MAX_CHARS.toLocaleString("en-US")} characters.`);
      return;
    }
    const swarmSettingsRefusal = swarmCommand ? swarmRunSettingsRefusal(runSettings) : null;
    if (swarmSettingsRefusal) {
      setActionError(swarmSettingsRefusal);
      return;
    }
    if (swarmCommand && showAssignee && assigneeValue !== currentAssigneeValue) {
      setActionError("Send /swarm without changing the assignee.");
      return;
    }
    const trimmed = swarmCommand ? swarmCommand.request : planCommand.kind === "send" ? planCommand.text : submittedBody.trim();
    const goalCommand = queuedEdit
      ? ({ matched: false } as const)
      : parseRunnerGoalCommand(submittedBody);
    if (goalCommand.matched && conversationMode) {
      setActionError("Create a separate task for work that needs an ongoing execution goal.");
      return;
    }
    if (goalCommand.matched) {
      if ("error" in goalCommand) {
        setActionError(goalCommand.error);
        return;
      }
      if (attachmentsRef.current.length > 0) {
        setActionError("Remove attachments before using /goal.");
        return;
      }
      if (!onRunnerGoalCommand) {
        setActionError(
          runnerGoalCapability?.reason ??
            "Session goals are unsupported by this agent.",
        );
        return;
      }
      if (
        runnerGoalCapability &&
        runnerGoalCapability.availability !== "available"
      ) {
        setActionError(
          runnerGoalCapability.reason ??
            "Session goals are unsupported by this agent.",
        );
        return;
      }
      try {
        const hasReassignment =
          showAssignee && assigneeValue !== currentAssigneeValue;
        if (hasReassignment && goalCommand.command.action !== "focus") {
          const reassignment = parseAssigneeValue(assigneeValue);
          if (!reassignment?.assigneeAgentId || !onRunnerGoalReassign) {
            setActionError("Select an agent before starting a session goal.");
            return;
          }
          await onRunnerGoalReassign(reassignment);
          updatePendingAssignee(null);
        }
        await onRunnerGoalCommand(goalCommand.command);
        setActionError(null);
        bodyRef.current = "";
        if (draftTimer.current) clearTimeout(draftTimer.current);
        draftTimer.current = null;
        if (draftKey) clearDraft(draftKey);
        setBody("");
        editorRef.current?.clear();
      } catch (error) {
        setActionError(
          error instanceof Error
            ? error.message
            : "The goal action could not be applied.",
        );
      }
      return;
    }
    if (
      (!trimmed && submittedRefs.length === 0) ||
      (held === undefined && (uploadPending || uploadFailed)) ||
      submitting ||
      uncertainSubmission ||
      disabled
    )
      return;

    const refLines = submittedRefs
      .map((item) => `${isImage(item) ? "!" : ""}[${escapeMarkdownLabel(item.name)}](${item.contentPath})`)
      .join("\n");
    // A queued edit must preserve the complete Markdown source. Normal sends
    // keep the longstanding trimmed-body behavior.
    const fullBody = queuedEdit
      ? submittedBody
      : [trimmed, refLines].filter(Boolean).join("\n\n");
    const hasReassignment =
      held === undefined && showAssignee && assigneeValue !== currentAssigneeValue;
    const reassignment = hasReassignment
      ? parseAssigneeValue(assigneeValue)
      : undefined;
    const reopen = shouldImplicitlyReopenComment(issueStatus, assigneeValue)
      ? true
      : undefined;

    // The thread renders the outgoing comment optimistically, so remove its
    // text from the composer at the same time. The editor remains writable for
    // the next draft while the request is pending.
    if (!queuedEdit) holdBehindFailure(null);
    if (held === undefined) setBody("");
    const replyTo = held ? held.replyTo : queuedEdit ? null : replyDraft?.take() ?? null;
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    if (draftKey && !queuedEdit) {
      if (
        submittedAttachments.some(
          (item) => item.status === "attached" && item.attachmentId,
        )
      )
        saveDraft(draftKey, submittedBody);
      else if (held === undefined) clearDraft(draftKey);
    }
    if (held === undefined) {
      sentModeGeneration.current = submittedModeGeneration;
      sentAssignee.current = submittedAssignee;
      sentRunSettings.current = runSettings;
    }
    setSendingAttachmentIds(new Set(submittedAttachments.map(item => item.id)));
    sendDeliveredRef.current = false;
    setSubmitting(true);
    // A new send replaces the previous refusal.
    setActionError(null);
    let attemptId: string | null = null;
    let request: ComposerSendRequest | null = null;
    const requestOwner = draftOwner;
    try {
      if (queuedEdit) {
        if (!onSaveQueuedEdit) return;
        setActionError(null);
        try {
          await onSaveQueuedEdit(queuedEdit.commentId, fullBody);
        } catch (error) {
          // A rejected edit keeps its text below; say why it was not saved.
          if (mountedTaskKey.current === draftKey && queuedEditRef.current?.commentId === queuedEdit.commentId)
            setActionError(describeError(error, { action: "save this queued message" }).body);
          throw error;
        }
        onCancelQueuedEdit?.();
        return;
      }
      if (sendMode !== workMode && onWorkModeChange) {
        await onWorkModeChange(sendMode);
      }
      const retainedAfterMode = draftKey ? loadDraftSubmission(draftKey) : null;
      if (retainedAfterMode) {
        setUncertainSubmission(retainedAfterMode);
        const unsent = unsentText();
        replyDraft?.restore(replyTo ?? heldReplyTarget());
        updateHeldMessages([]);
        setDraftText(unsent ? `${submittedBody}\n\n${unsent}` : submittedBody);
        return;
      }
      attemptId = createUuid();
      if (requestOwner === undefined) markRequestUnbound(attemptId);
      // IDs come only from this composer's upload receipts, never from parsing
      // arbitrary Markdown. A removed inline image no longer selects its receipt.
      const attachmentIds = [
        ...new Set(
          submittedAttachments
            .filter(
              (item) =>
                item.status === "attached" &&
                item.attachmentId &&
                (!item.inline ||
                  (item.contentPath &&
                    submittedBody.includes(item.contentPath))),
            )
            .map((item) => item.attachmentId!),
        ),
      ];
      const replyToCommentId = replyTo?.id;
      replyDraft?.assign(attemptId, replyTo);
      // The exact request is stored before it is sent, so a lost response or
      // an outage can resend it with the same ID instead of losing it.
      request = {
        body: fullBody,
        ...(reopen === undefined ? {} : { reopen }),
        ...(reassignment ? { reassignment } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(submittedRunSettings ? { runSettings: submittedRunSettings as unknown as Record<string, unknown> } : {}),
        ...(swarmCommand ? { nativeCommand: "swarm" as const } : {}),
        ...(replyToCommentId ? { replyToCommentId } : {}),
      };
      if (draftKey) {
        saveDraft(draftKey, submittedBody);
        saveDraftSubmission(draftKey, { attemptId, reviewed: false, request, requestOwner });
        pendingDraftRef.current = { draftKey, attemptId, submittedBody, submittedAttachmentIds: attachmentIds, request, requestOwner };
        changeBody(bodyRef.current);
      }
      sentModeChoice.current = { attemptId, generation: submittedModeGeneration };
      if (swarmCommand) {
        await onAdd(fullBody, reopen, reassignment, attachmentIds.length ? attachmentIds : undefined, attemptId, undefined, "swarm");
      } else if (submittedRunSettings) {
        await onAdd(fullBody, reopen, reassignment, attachmentIds.length ? attachmentIds : undefined, attemptId, submittedRunSettings);
      } else {
        await onAdd(fullBody, reopen, reassignment, attachmentIds.length ? attachmentIds : undefined, attemptId);
      }
      // Navigation does not invalidate the server receipt. Settle the captured
      // task before checking whether this composer is still on screen.
      if (draftKey) settleDraftSubmission(draftKey, attemptId,
        mountedTaskKey.current === draftKey ? unsentText() : undefined);
      if (mountedTaskKey.current !== draftKey) return;
      sendDeliveredRef.current = true;
      settleSentMode(attemptId);
      const submittedIds = new Set(submittedAttachments.map((item) => item.id));
      setDraftFiles((current) =>
        current.filter((item) => !submittedIds.has(item.id)),
      );
      if (held === undefined) {
        if (pendingAssigneeRef.current === submittedAssignee) updatePendingAssignee(null);
        setRunSettings(null);
        sentAssignee.current = null;
        sentRunSettings.current = null;
      }
      if (
        !bodyRef.current.trim() &&
        !inputWrapRef.current?.contains(document.activeElement)
      ) {
        captureCompactFlip();
        setCompactExpanded(false);
      }
    } catch (error) {
      if (mountedTaskKey.current !== draftKey) return;
      if (queuedEdit) {
        const typed = bodyRef.current;
        setBody(typed ? `${submittedBody}\n\n${typed}` : submittedBody);
        return;
      }
      const nextDraft = draftText();
      const waiting = heldText();
      const resendable = Boolean(attemptId && request && classifySendFailure(error) === "pending");
      const draftTarget = replyDraft?.get() ?? null;
      const plainMessage = !submittedAttachments.length && !swarmCommand && !submittedRunSettings &&
        !hasReassignment && sendMode === workMode;
      const keepApart = !resendable && (held !== undefined
        ? Boolean(nextDraft || (draftTarget && draftTarget.id !== replyTo?.id))
        : plainMessage && draftTarget !== null && draftTarget.id !== replyTo?.id);
      if (!resendable && !keepApart) replyDraft?.restore(replyTo);
      // Not delivered, or not known to be: keep it and resend with the same
      // ID when the connection allows. The server dedupes by that ID.
      if (attemptId && request && classifySendFailure(error) === "pending") {
        const uncertain = {
          attemptId, reviewed: false,
          nextDraftOffset: submittedBody.length + (nextDraft || waiting.length ? 2 : 0),
          submittedAttachmentIds: submittedAttachments.flatMap(item => item.attachmentId ? [item.attachmentId] : []),
          request,
          requestOwner,
        };
        setUncertainSubmission(uncertain);
        if (draftKey && loadDraftSubmission(draftKey)?.attemptId === attemptId)
          saveDraftSubmission(draftKey, uncertain);
      } else if (draftKey && attemptId)
        clearDraftSubmission(draftKey, attemptId);
      // A refusal (for example /swarm while the task is in Plan mode) stays
      // under the restored text until dismissed or the next send; a toast alone
      // disappears before it can be read.
      const status = errorStatus(error);
      if (status !== null && status >= 400 && status < 500 && classifySendFailure(error) === "rejected") {
        setActionError(describeError(error).body);
      }
      if (keepApart) {
        updateHeldMessages([held ?? { body: submittedBody, replyTo }, ...heldMessagesRef.current]);
        holdBehindFailure("");
        if (draftKey) saveDraft(draftKey, unsentText(), attemptId ?? undefined);
        return;
      }
      // Restore the failed message for retry without discarding a next draft
      // that was entered while the request was pending.
      const restoredBody = nextDraft
        ? `${submittedBody}\n\n${nextDraft}`
        : submittedBody;
      if (draftTimer.current) {
        clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
      if (draftKey) saveDraft(draftKey, [submittedBody, ...waiting, nextDraft].filter(Boolean).join("\n\n"), attemptId ?? undefined);
      setDraftText(restoredBody);
      if (waiting.length) holdBehindFailure(submittedBody);
    } finally {
      if (pendingDraftRef.current?.attemptId === attemptId) pendingDraftRef.current = null;
      setSendingAttachmentIds(null);
      setSubmitting(false);
    }
  }

  useEffect(() => {
    if (!heldMessages.length || submitting || disabled || pause || queuedEdit || uncertainSubmission || heldBehindFailure) return;
    const [next, ...rest] = heldMessages;
    updateHeldMessages(rest);
    void submit(next);
  });

  /** A confirmed receipt for the retained send: drop its text, keep any next draft. */
  const settledSubmissionIds = useRef(new Set<string>());
  function settleUncertainSubmission(submission: ComposerDraftSubmission) {
    const settlementKey = JSON.stringify([draftKey, submission.attemptId]);
    if (settledSubmissionIds.current.has(settlementKey)) return;
    settledSubmissionIds.current.add(settlementKey);
    settleSentMode(submission.attemptId);
    const nextDraft = submission.nextDraftOffset === undefined
      ? "" : draftText().slice(submission.nextDraftOffset);
    if (draftKey) settleDraftSubmission(draftKey, submission.attemptId,
      [...heldText(), nextDraft].filter(Boolean).join("\n\n"));
    holdBehindFailure(null);
    setUncertainSubmission(null);
    setActionError(null);
    setDraftText(nextDraft);
    const submittedIds = submission.submittedAttachmentIds;
    setDraftFiles(current => submittedIds
      ? current.filter(item => !item.attachmentId || !submittedIds.includes(item.attachmentId))
      : []);
  }

  useEffect(() => {
    if (!uncertainSubmission || !confirmedSubmissionIds?.has(uncertainSubmission.attemptId)) return;
    settleUncertainSubmission(uncertainSubmission);
  }, [confirmedSubmissionIds, draftKey, uncertainSubmission]);

  async function resendUncertainSubmission(): Promise<SendOutcome> {
    if (!isCurrentAccount()) return "pending";
    const submission = uncertainSubmission;
    const request = replayableRequest(submission, draftOwner);
    if (!submission || !request || !onAdd) return "rejected";
    const taskKey = draftKey;
    replyDraft?.replay(submission.attemptId, request.replyToCommentId);
    const args = [
      request.body,
      request.reopen,
      request.reassignment,
      request.attachmentIds,
      submission.attemptId,
    ] as const;
    try {
      if (request.nativeCommand === "swarm") await onAdd(...args, undefined, "swarm");
      else if (request.runSettings) await onAdd(...args, request.runSettings as unknown as ComposerRunSettings);
      else await onAdd(...args);
    } catch (error) {
      if (!isCurrentAccount()) return "pending";
      const failure = classifySendFailure(error);
      if (settledSubmissionIds.current.has(JSON.stringify([taskKey, submission.attemptId]))) return failure;
      if (failure === "rejected") {
        // A definitive answer: the text is already back in the editor.
        if (taskKey) clearDraftSubmission(taskKey, submission.attemptId);
        if (mountedTaskKey.current === taskKey) {
          replyDraft?.restoreAttempt(submission.attemptId);
          setUncertainSubmission(null);
          setActionError(describeError(error, { action: "send this message" }).body);
        }
      }
      return failure;
    }
    if (mountedTaskKey.current === taskKey) settleUncertainSubmission(submission);
    else if (taskKey) settleDraftSubmission(taskKey, submission.attemptId);
    return "sent";
  }

  const resendSourceId = useId();
  const autoResend = useAutoResend({
    sourceId: `task-chat-composer:${resendSourceId}`,
    active: Boolean(replayableRequest(uncertainSubmission, draftOwner)) && !submitting,
    resend: resendUncertainSubmission,
  });

  /** Stop resending; the text stays in the editor to edit or send again. */
  function cancelUncertainSubmission() {
    if (!uncertainSubmission) return;
    settledSubmissionIds.current.add(JSON.stringify([draftKey, uncertainSubmission.attemptId]));
    if (draftKey) clearDraftSubmission(draftKey, uncertainSubmission.attemptId);
    replyDraft?.restoreAttempt(uncertainSubmission.attemptId);
    setUncertainSubmission(null);
  }

  function skipTakeover() {
    if (!takeover) return;
    setTakeoverBusy(true);
    setTakeoverError(null);
    Promise.resolve(takeover.onSkip()).catch((cause) => {
      setTakeoverBusy(false);
      setTakeoverError(
        cause instanceof Error
          ? cause.message
          : "This request could not be skipped.",
      );
    });
  }

  const takeoverSkipButton = takeover ? (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={takeoverBusy}
      onClick={skipTakeover}
    >
      {takeoverBusy ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      ) : null}
      Skip
    </Button>
  ) : null;

  const takeoverCompact = takeoverCollapsed || scrubbedCompact;
  const mobileSummary = mobile && takeoverCompact;
  const toggleTakeoverExpanded = () => {
    if (scrubbedCompact && !takeoverCollapsed) {
      expandFromScrub();
      return;
    }
    setTakeoverCollapsed((collapsed) => {
      if (collapsed) expandFromScrub();
      return !collapsed;
    });
  };

  if (pause && pauseHidesComposer) {
    return <TaskChatPausedTakeover {...pause} hasDraft={hasText || attachments.length > 0} />;
  }

  return (
    <div className={cn("flex min-w-0 flex-col", creation?.contextBar ? "gap-0" : "gap-2")}>
      {docked ? <ComposerFileDropTarget
        enabled={canAcceptFiles && !disabled && !submitting && !creation?.readOnly}
        newTask={Boolean(creation)}
        onFiles={(files) => {
          if (creation) creation.onSelectFiles(files);
          else for (const file of files) void attachPickedFile(file);
        }}
      /> : null}
      {takeoverVisible && takeover ? (
        <section
          id={takeover.anchoredInteractionId ? `interaction-${takeover.anchoredInteractionId}` : undefined}
          data-interaction-id={takeover.anchoredInteractionId}
          data-decision-card
          data-testid="task-chat-composer-takeover"
          data-scrubbed-compact={scrubbedCompact ? "true" : undefined}
          className={cn(
            "relative rounded-xl border border-border bg-card shadow-sm",
            mobileSummary ? "px-3 py-2" : "p-(--sz-18px)",
            scrubbedCompact && "cursor-pointer hover:border-foreground/25",
            onWelcomeChoicesRevealed && (revealChoices ? "tc-onboarding-choices" : "invisible"),
            mobile || takeover.selfScrolling ? "flex flex-col overflow-hidden" : "overflow-y-auto scrollbar-auto-hide",
            mobile ? "max-h-(--tc-mobile-interaction-card-max-h) overscroll-y-contain" : "max-h-(--tc-interaction-card-max-h) overscroll-y-contain",
          )}
          ref={takeoverElement}
          inert={Boolean(onWelcomeChoicesRevealed) && !revealChoices}
          data-onboarding-choices-animation={onWelcomeChoicesRevealed ? "true" : undefined}
          onClick={scrubbedCompact ? expandFromScrub : undefined}
          onAnimationEnd={event => {
            if (revealChoices && event.target === event.currentTarget && document.visibilityState === "visible") {
              onWelcomeChoicesRevealed?.();
            }
          }}
          aria-label={mobileSummary ? "Pending decision" : takeover.label}
        >
          <div
            ref={takeoverHeaderRef}
            className={cn(
              "flex min-w-0 shrink-0 items-center gap-2",
              takeoverCompact
                ? null
                : !mobile && takeover.hideLabel && takeover.pendingCount === 1
                  ? "absolute right-0 top-0 z-10"
                  : "mb-3",
            )}
            data-testid="task-chat-composer-takeover-header"
          >
            {(mobileSummary || scrubbedCompact) && <CircleHelp aria-hidden className={cn("tc-question-icon shrink-0 text-muted-foreground", mobileSummary ? "size-5" : "size-4")} />}
            <div className="min-w-0 flex-1">
              {mobileSummary && <div className="text-xs text-muted-foreground">Pending decision</div>}
              {mobileSummary ? (
                <div className="truncate text-sm font-medium">{takeover.label}</div>
              ) : !takeoverHeaderClaimed || scrubbedCompact ? (
                takeoverCompact || !takeover.hideLabel ? (
                  <strong className="block truncate text-sm font-medium text-foreground">
                    {takeover.label}
                  </strong>
                ) : takeover.pendingCount > 1 && typeof takeover.pendingIndex === "number" && takeover.pendingIndex >= 0 ? (
                  <span
                    className="block truncate text-xs font-medium tabular-nums text-muted-foreground"
                    data-testid="task-chat-composer-takeover-progress"
                  >
                    {takeover.pendingIndex + 1} of {takeover.pendingCount}
                  </span>
                ) : null
              ) : null}
              <div
                ref={setTakeoverHeaderSlot}
                className={cn("flex min-w-0 items-center", (mobileSummary || scrubbedCompact) && "hidden")}
                data-testid="task-chat-composer-takeover-title-slot"
              />
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1" onClick={scrubbedCompact ? (event) => event.stopPropagation() : undefined}>
              {takeover.pendingCount > 1 && !mobileSummary ? (
                <div className="flex shrink-0 items-center gap-0.5" data-testid="task-chat-composer-takeover-batch-nav">
                  {(!takeover.hideLabel || takeoverCompact) && typeof takeover.pendingIndex === "number" && takeover.pendingIndex >= 0 ? (
                    <span
                      className="px-1 text-xs font-medium tabular-nums text-muted-foreground"
                      data-testid="task-chat-composer-takeover-progress"
                    >
                      {takeover.pendingIndex + 1} of {takeover.pendingCount}
                    </span>
                  ) : null}
                  {takeover.onShowPrevious ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label="Previous pending input"
                      onClick={takeover.onShowPrevious}
                    >
                      <ChevronLeft aria-hidden />
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={takeover.onShowNext}>
                    {takeover.pendingCount} pending
                  </Button>
                  {takeover.onShowNext ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label="Next pending input"
                      onClick={takeover.onShowNext}
                    >
                      <ChevronRight aria-hidden />
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div ref={setTakeoverControlsSlot} className={cn("flex shrink-0 items-center", takeoverCompact && "hidden")} data-testid="task-chat-composer-takeover-controls-slot" />
              {mobile ? (
                <Button type="button" size="sm" variant="outline" className="h-11 w-fit"
                  aria-controls={takeoverBodyId}
                  aria-expanded={!takeoverCompact}
                  onClick={toggleTakeoverExpanded}>
                  {takeoverCompact ? "See more" : "See less"}
                </Button>
              ) : (
                <Button type="button" size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground"
                  aria-label={takeoverCompact ? `Expand ${takeover.label}` : `Collapse ${takeover.label}`}
                  aria-expanded={!takeoverCompact}
                  onClick={toggleTakeoverExpanded}>
                  {takeoverCompact ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
                </Button>
              )}
              <Button type="button" size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground"
                hidden={mobileSummary} aria-label={`Dismiss ${takeover.label}`} disabled={takeoverBusy} onClick={takeover.onDismiss}>
                <X aria-hidden />
              </Button>
            </div>
          </div>
          {takeover.pendingItems && takeover.pendingItems.length > 1 && !takeoverCompact && !mobileSummary ? (
            <div
              role="navigation"
              aria-label="Pending queue"
              data-testid="task-chat-composer-pending-queue"
              className="mb-3 flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-auto-hide"
            >
              {takeover.pendingItems.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.detail ? `${item.detail} (${item.label})` : item.label}
                  aria-current={item.active ? "step" : undefined}
                  onClick={() => takeover.onSelectPending?.(item.id)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    item.detail ? "max-w-64" : "max-w-44",
                    item.active
                      ? "border-border bg-selected font-medium text-foreground"
                      : "border-transparent bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <span className="shrink-0 tabular-nums opacity-75">{idx + 1}.</span>
                  {item.detail ? (
                    <>
                      <span data-testid="pending-queue-item-detail" className="min-w-0 flex-1 truncate">
                        {item.detail}
                      </span>
                      <span className="max-w-24 shrink-0 truncate opacity-70">
                        · {item.label}
                      </span>
                    </>
                  ) : (
                    <span className="truncate">{item.label}</span>
                  )}
                </button>
              ))}
            </div>
          ) : null}
          <div ref={takeoverBodyRef} id={takeoverBodyId} className={cn(
            takeover.selfScrolling
              ? "flex min-h-0 flex-initial flex-col"
              : !mobile && takeover.hideLabel && takeover.pendingCount === 1 ? "pr-8" : "pr-1",
            mobile && !takeover.selfScrolling && "min-h-0 overflow-y-auto overscroll-y-contain pb-1",
            takeoverCollapsed && "hidden",
          )}
            data-testid="task-chat-composer-takeover-body">
            <TaskChatComposerTakeoverActionsContext.Provider
              value={{
                mobile,
                skipButton: takeover.inlineSkip && !takeover.hideSkip && takeoverSkipButton ? takeoverSkipButton : null,
                dismiss: takeover.onDismiss,
                headerSlot: takeoverHeaderSlot,
                controlsSlot: takeoverControlsSlot,
                setHeaderClaimed: setTakeoverHeaderClaimed,
              }}
            >
              {takeover.content}
            </TaskChatComposerTakeoverActionsContext.Provider>
          </div>
          {takeoverError && !takeoverCompact ? <p className="mt-2 text-sm text-destructive" role="alert">{takeoverError}</p> : null}
          {!takeover.inlineSkip && !takeover.hideSkip && !takeoverCompact ? (
            <div className="mt-3 flex items-center justify-end gap-2">{takeoverSkipButton}</div>
          ) : null}
        </section>
      ) : null}
      {creation?.contextBar ? (
        <TaskChatComposerBar
          className="flex h-11 min-w-0 items-center gap-2 px-2.5"
          data-testid="task-chat-composer-context"
          role="group"
          aria-label="Task project and worktrees"
        >
          {creation.contextBar}
        </TaskChatComposerBar>
      ) : null}
      {heldMessages.length ? (
        <ul aria-label={heldBehindFailure ? "Messages waiting to be sent" : "Messages being sent"} className="mb-2 flex flex-col items-end gap-1" data-testid="task-chat-composer-held">
          {heldMessages.map((message, index) => (
            <li key={index} className="max-w-full truncate rounded-md bg-muted px-3 py-1.5 text-sm text-muted-foreground">
              {message.body}
            </li>
          ))}
          {heldBehindFailure && !uncertainSubmission ? (
            <li className="flex gap-1">
              <Button type="button" size="sm" variant="ghost" onClick={moveHeldToDraft}>Move to draft</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => holdBehindFailure(null)}>Send now</Button>
            </li>
          ) : null}
        </ul>
      ) : null}
      <div
        ref={surfaceRef}
        data-editor-autocomplete-anchor=""
        data-composer-compact={isCompact ? "true" : undefined}
        className={taskChatComposerSurfaceClasses(mobile, streamlined, isCompact)}
        onPointerDownCapture={markPointerInsideSurface}
        onMouseDownCapture={markPointerInsideSurface}
        onBlurCapture={(e) => {
          if (pointerInsideSurfaceRef.current) return;
          const nextTarget = e.relatedTarget as Node | null;
          if (nextTarget && surfaceRef.current?.contains(nextTarget)) return;
          collapseCompactComposer();
        }}
        onKeyDownCapture={(e) => {
        if (e.target instanceof Node && !surfaceRef.current?.contains(e.target)) return;
        if (e.key === "Escape" && compactExpanded && canBeCompact && openOverlayCountRef.current === 0) {
          e.preventDefault();
          collapseCompactComposer();
          if (document.activeElement instanceof HTMLElement && surfaceRef.current?.contains(document.activeElement)) {
            document.activeElement.blur();
          }
          return;
        }
        // Capture mode shortcuts on the wrapper so they work while the rich
        // editor is focused and win over Lexical/browser bindings. Match the
        // period by key and code because hardware keyboards on iOS can omit
        // `code` for Cmd+Period.
        if (disabled || queuedEdit) return;
        const isPeriod = e.key === "." || e.code === "Period";
        const isShiftTab = e.key === "Tab" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
        // Let Shift+Tab dedent list items when the caret is inside a list;
        // outside lists it continues to cycle the pending work mode.
        const isModeShortcut =
          (isPeriod && (e.metaKey || e.ctrlKey)) ||
          (isShiftTab && !isSelectionInsideList(e.target));
        if (isModeShortcut) {
          e.preventDefault();
          e.stopPropagation();
          changeMode(nextWorkMode(pendingMode));
        }
      }}
        onPasteCapture={handlePasteCapture}
      >
        {creation?.header}
        {uncertainSubmission ? (
          <PendingSendNotice
            className="mb-3"
            noun="message"
            persisted={Boolean(draftKey && loadDraftSubmission(draftKey)?.attemptId === uncertainSubmission.attemptId && replayableRequest(loadDraftSubmission(draftKey), draftOwner))}
            resending={autoResend.resending}
            stalled={autoResend.stalled}
            onResendNow={replayableRequest(uncertainSubmission, draftOwner) ? autoResend.resendNow : undefined}
            onCancel={cancelUncertainSubmission}
          />
        ) : null}
      {!takeoverVisible && (pendingTakeover || takeover) ? (
        <button
          type="button"
          className="mb-2 flex w-full items-center gap-2 rounded-md bg-muted/50 px-2.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={pendingTakeover?.onOpen}
          data-testid="task-chat-pending-input-indicator"
        >
          <CircleHelp className="tc-question-icon h-4 w-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            {pendingTakeover?.label ?? takeover?.label ?? "Pending input"}
          </span>
          <span className="shrink-0 font-medium">
            {pendingTakeover?.count ?? takeover?.pendingCount ?? 1} pending
          </span>
        </button>
      ) : null}
          {pause && conversationMode ? (
            <div className="space-y-2">
              <TaskChatPausedTakeover {...pause} hasDraft={hasText || attachments.length > 0} />
              <p className="text-xs text-muted-foreground">Send /new to start a fresh session and resume this conversation.</p>
            </div>
          ) : null}
          <ComposerImageAttachments
            images={creation?.images ?? imageAttachments}
            disabled={disabled || !!uncertainSubmission || submitting || creation?.readOnly}
            onPreviewOpenChange={handleOverlayOpenChange}
            onRemove={(id) => {
              if (creation) creation.onRemoveImage?.(id);
              else setAttachments(current => current.filter(item => item.id !== id));
            }}
            onRetry={creation ? undefined : (id) => {
              const image = attachments.find(item => item.id === id);
              if (image) retryUpload(image);
            }}
          />
          <div className={cn(isCompact && "flex items-center gap-2")}>
          <div
            ref={inputWrapRef}
            data-testid="task-chat-composer-input"
            // Unsent speech must stay out of session replay, which keeps `style`
            // values. The no-capture class arrives and leaves in the same commit
            // as the transcript variable, so replay skips every change to it.
            className={cn(
              isCompact ? "order-2 flex min-h-8 min-w-0 flex-1 cursor-text items-center" : "min-h-(--sz-48px)",
              dictationPreview && ["paperclip-dictation-preview", ANALYTICS_NO_CAPTURE_CLASS],
            )}
            style={dictationPreview ? ({ "--dictation-preview": dictationPreview } as CSSProperties) : undefined}
            onClick={() => {
              if (isCompact) expandCompactComposer(true);
            }}
            onFocusCapture={() => {
              if (isCompact) expandCompactComposer(false);
            }}
          >
            <ComposerEditor
              draft={draft}
              companyId={companyId}
              prewarmEnabled={!creation && !disabled}
              assigneeAgentId={assigneeAgentId}
              ref={editorRef}
              deferLoad="idle-or-focus"
              value={creation?.value}
              onChange={changeBody}
              placeholder={
                disabled
                  ? (disabledReason ?? "Composer disabled")
                  : isCompact
                    ? "Send a message"
                    : effectivePlaceholder
              }
              readOnly={editorReadOnly}
              mentions={mentions}
              taskMentionCompanyId={companyId}
              currentIssueId={currentIssueId}
              actionCommands={editorActionCommands}
              onSubmit={() => void submit()}
              submitKey={submitKey}
              fileDropTarget="parent"
              bordered={false}
              className={cn(isCompact && "w-full", disabled && "opacity-60")}
              contentClassName={
                isCompact
                  ? mobile
                    ? "h-8 max-h-8 min-h-8 overflow-hidden px-1 py-0 text-base leading-8 scrollbar-auto-hide"
                    : "h-8 max-h-8 min-h-8 overflow-hidden px-1 py-0 text-sm leading-8 scrollbar-auto-hide"
                  : mobile
                    ? "max-h-(--tc-composer-editor-max-height) min-h-(--sz-48px) overflow-y-auto px-1 py-1 text-base scrollbar-auto-hide"
                    : "max-h-(--sz-28dvh) min-h-(--sz-48px) overflow-y-auto px-1 py-1 text-sm scrollbar-auto-hide"
              }
            />
          </div>

          {/* The rich editor draws the preview inline with CSS. If it fell back to a
              plain textarea, CSS cannot draw there, so this line shows it instead. */}
          {dictationPreview ? (
            <p
              className={cn("paperclip-dictation-fallback truncate px-1 text-sm text-muted-foreground", ANALYTICS_NO_CAPTURE_CLASS)}
              aria-hidden
              data-testid="task-chat-composer-dictation-fallback"
            >
              {dictation.interimText}
            </p>
          ) : null}
          {/* The preview is drawn with CSS, which assistive technology does not read. */}
          <p className={cn("sr-only", ANALYTICS_NO_CAPTURE_CLASS)} aria-live="polite">{dictation.listening ? dictation.interimText : ""}</p>
          {dictation.error ? (
            <div className="flex items-start gap-1 px-1">
              <p className="min-w-0 flex-1 text-xs text-destructive" role="alert" data-testid="task-chat-composer-dictation-error">
                {dictation.error}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-muted-foreground"
                aria-label="Dismiss"
                onClick={dictation.clearError}
              >
                <X aria-hidden />
              </Button>
            </div>
          ) : null}

          {actionError ? (
            <div className="flex items-start gap-1 px-1">
              <p
                className="min-w-0 flex-1 text-xs text-destructive"
                role="alert"
                data-testid={creation ? "task-chat-create-error" : queuedEdit ? "task-chat-queued-edit-error" : "task-chat-goal-error"}
              >
                {actionError}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-muted-foreground"
                aria-label="Dismiss"
                data-testid="task-chat-composer-error-dismiss"
                onClick={() => setActionError(null)}
              >
                <X aria-hidden />
              </Button>
            </div>
          ) : showSwarmHint ? (
            <p className="px-1 text-xs text-muted-foreground" data-testid="task-chat-swarm-hint">
              Sends as a swarm: helpers work on this together in the task folder.
            </p>
          ) : null}

          {visibleAttachments.length > 0 ? (
            <AttachmentGroup
              className={cn("mb-1 px-1", visibleAttachments.some((item) => item.status === "error") && "flex-wrap")}
              data-testid="task-chat-composer-attachments"
            >
              {visibleAttachments.map((attachment, index) => {
                const kind = fileKindForName(attachment.name);
                const KindIcon = kind.icon;
                const sizeLabel = formatFileSize(attachment.size);
                const failed = attachment.status === "error";
                const errorId = failed ? `${attachmentDescriptionId}-${index}` : undefined;
                return (
                  <Attachment
                    key={attachment.id}
                    size="sm"
                    state={
                      attachment.status === "uploading"
                        ? "uploading"
                        : attachment.status === "error"
                          ? "error"
                          : "done"
                    }
                  >
                    <AttachmentMedia>
                      {attachment.status === "uploading" ? (
                        <Loader2 className="animate-spin" aria-hidden />
                      ) : (
                        <KindIcon aria-hidden />
                      )}
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle className="max-w-48">
                        {attachment.name}
                      </AttachmentTitle>
                      <AttachmentDescription
                        id={errorId}
                        role={failed ? "alert" : undefined}
                        className={failed ? "overflow-visible text-clip whitespace-normal wrap-anywhere" : "max-w-48"}
                      >
                        {attachment.status === "uploading"
                          ? "Uploading…"
                          : failed
                            ? (attachment.error ?? "Upload failed")
                            : [kind.label, sizeLabel]
                                .filter(Boolean)
                                .join(" · ")}
                      </AttachmentDescription>
                    </AttachmentContent>
                    <AttachmentActions>
                      {failed && attachment.file ? (
                        <AttachmentAction
                          aria-label={`Retry ${attachment.name}`}
                          aria-describedby={errorId}
                          disabled={!!uncertainSubmission}
                          onClick={() => retryUpload(attachment)}
                        >
                          <RotateCw aria-hidden />
                        </AttachmentAction>
                      ) : null}
                      <AttachmentAction
                        aria-label={`Remove ${attachment.name}`}
                        aria-describedby={errorId}
                        disabled={!!uncertainSubmission}
                        onClick={() =>
                          setAttachments((prev) =>
                            prev.filter((item) => item.id !== attachment.id),
                          )
                        }
                      >
                        <X aria-hidden />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Attachment>
                );
              })}
            </AttachmentGroup>
          ) : null}

          {creation?.details}

          <div
            className={isCompact ? "contents" : cn("mt-2 flex items-center gap-x-2 gap-y-3", mobile && !queuedEdit ? "flex-nowrap" : "flex-wrap")}
            data-testid="task-chat-composer-actions"
          >
            <div ref={addSlotRef} className={isCompact ? "order-1 flex shrink-0 items-center" : "flex min-w-0 max-w-full items-center gap-2"}>
            {canAcceptFiles ? (
              <input ref={fileInputRef} type="file" className="hidden" multiple onChange={handleFileInputChange} />
            ) : null}
            <ComposerAddMenu
              privacy={creation?.privacy}
              mode={pendingMode}
              onModeChange={!queuedEdit && onWorkModeChange ? changeMode : undefined}
              onAttachFile={canAcceptFiles ? () => fileInputRef.current?.click() : undefined}
              onGoal={!queuedEdit && !conversationMode && attachments.length === 0 &&
                runnerGoalCapability?.availability === "available" && onRunnerGoalCommand
                ? prepareGoal : undefined}
              disabled={disabled || !!uncertainSubmission || Boolean(creation?.readOnly)}
              mobile={mobile}
              triggerTestId="task-chat-composer-add"
              menuTestId="task-chat-composer-add-menu"
              onOpenChange={handleOverlayOpenChange}
            />
            {creation?.privacy?.private ? <ComposerPrivacyChip inherited={creation.privacy.inherited} onRemove={() => creation.privacy!.onChange(false)} disabled={disabled} /> : null}
            {queuedEdit ? (
              <span className="px-1 text-xs font-medium text-muted-foreground">
                {queuedEdit.stale
                  ? "Queued message changed"
                  : "Editing queued message"}
              </span>
            ) : (
              <ComposerModeChip mode={pendingMode} onRemove={onWorkModeChange ? () => changeMode("standard") : undefined}
                disabled={disabled || !!uncertainSubmission} testId="task-chat-composer-mode" mobile={mobile} />
            )}
            </div>

            <div ref={rightSlotRef} className={isCompact ? "order-3 flex shrink-0 items-center gap-1.5" : cn("ml-auto flex min-w-0 max-w-full items-center gap-2", mobile && !queuedEdit && "flex-1 justify-end")}>

            {projectRecipient && !queuedEdit ? (
              <ProjectChatRecipientPicker compact={isCompact} onOpenChange={handleOverlayOpenChange} />
            ) : null}
            {(showAssignee || (showConversationModel && !(isCompact && projectRecipient))) && !queuedEdit && companyId && modelAgents ? (
              <ComposerRunSettingsPicker
                companyId={companyId}
                assigneeValue={assigneeValue}
                currentAssigneeValue={currentAssigneeValue}
                options={reassignOptions ?? []}
                agents={modelAgents}
                overrides={assigneeAdapterOverrides}
                settings={runSettings}
                rememberTaskSettings={Boolean(creation)}
                onSettingsChange={setRunSettings}
                onAssigneeChange={updatePendingAssignee}
                allowAssigneeChange={showAssignee && !conversationMode}
                compactAvatarOnly={isCompact}
                onOpenChange={handleOverlayOpenChange}
                renderAssigneeIdentity={(value, label, placement) =>
                  value ? (
                    <AssigneeIdentityAvatar
                      assigneeValue={value}
                      label={label}
                      agentMap={agentMap}
                      userProfileMap={userProfileMap}
                      placement={placement}
                      size={isCompact && placement === "trigger" ? 24 : 16}
                    />
                  ) : null
                }
                disabled={disabled}
                mobile={mobile}
              />
            ) : showAssignee && !queuedEdit ? (
              <InlineEntitySelector
                value={assigneeValue}
                options={reassignOptions ?? []}
                placeholder="Assignee"
                mobileTitle="Select assignee"
                noneLabel="No assignee"
                searchPlaceholder="Search assignees…"
                emptyMessage="No matches."
                onOpenChange={handleOverlayOpenChange}
                onChange={(value) => {
                  if (value && companyId) trackRecentAssigneeSelection(value, companyId);
                  updatePendingAssignee(value);
                }}
                disabled={disabled}
                triggerTestId="task-chat-composer-assignee"
                className={isCompact
                  ? "size-8 justify-center rounded-full border-0 bg-transparent p-0 shadow-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-0"
                  : "h-8 gap-1.5 border-0 bg-transparent px-2.5 text-xs shadow-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-0"}
                renderTriggerValue={(option) => {
                  if (isCompact) {
                    return option?.id ? (
                      <AssigneeIdentityAvatar
                        assigneeValue={option.id}
                        label={assigneeLabel}
                        agentMap={agentMap}
                        userProfileMap={userProfileMap}
                        placement="trigger"
                        size={24}
                      />
                    ) : (
                      <UserRound className="size-4 text-muted-foreground" aria-hidden />
                    );
                  }
                  return (
                    <>
                      <AssigneeIdentityAvatar
                        assigneeValue={option?.id ?? ""}
                        label={assigneeLabel}
                        agentMap={agentMap}
                        userProfileMap={userProfileMap}
                        placement="trigger"
                      />
                      <span className="max-w-40 truncate">{assigneeLabel}</span>
                      <ChevronDown
                        className="h-3 w-3 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    </>
                  );
                }}
                renderOption={(option) => {
                  return (
                    <>
                      <AssigneeIdentityAvatar
                        assigneeValue={option.id}
                        label={option.label}
                        agentMap={agentMap}
                        userProfileMap={userProfileMap}
                        placement="option"
                      />
                      <span className="truncate">{option.label}</span>
                    </>
                  );
                }}
              />
            ) : isCompact && conversationMode && !projectRecipient && !queuedEdit && assigneeValue ? (
              <span
                data-testid="task-chat-composer-assignee"
                title={assigneeLabel}
                className="flex size-8 shrink-0 items-center justify-center rounded-full"
              >
                <AssigneeIdentityAvatar
                  assigneeValue={assigneeValue}
                  label={assigneeLabel}
                  agentMap={agentMap}
                  userProfileMap={userProfileMap}
                  placement="trigger"
                  size={24}
                />
              </span>
            ) : null}

            {queuedEdit ? (
              <button
                type="button"
                onClick={onCancelQueuedEdit}
                disabled={submitting}
                className="h-8 shrink-0 rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
            ) : null}
            {dictation.supported ? (
              <ComposerDictationButton
                listening={dictation.listening}
                disabled={editorReadOnly}
                onToggle={() => {
                  // Starting dictation expands the compact bar; snapshot it so the change animates.
                  if (isCompact) captureCompactFlip();
                  dictation.toggle();
                }}
                testId="task-chat-composer-dictate"
              />
            ) : null}
            {showSecondaryStop ? (
              <ComposerStopButton
                stopping={stopControl.stopping}
                disabled={disabled}
                onStop={() => void stopControl.stop()}
                variant="secondary"
                testId="task-chat-composer-stop"
              />
            ) : null}
            {(!isCompact || showStop) ? (
            <button
              ref={sendButtonRef}
              type="button"
              onClick={() => void (showStop ? stopControl.stop() : submit())}
              disabled={
                showStop
                  ? disabled || stopControl.stopping
                  : disabled ||
                    (Boolean(pause) && !canResetPausedConversation) ||
                    (submitting && !canSendNext) ||
                    !!uncertainSubmission ||
                    uploadPending ||
                    uploadFailed ||
                    Boolean(creation?.submitDisabled) ||
                    (!hasText && attachedRefs.length === 0 && !creation?.canSubmitWithoutBody)
              }
              title={
                showStop
                  ? stopControl.stopping
                    ? "Stopping…"
                    : "Stop response"
                  : queuedEdit
                    ? queuedEdit.stale
                      ? "Queue as new message"
                      : "Save queued message"
                    : uploadPending
                      ? "Waiting for upload to finish"
                      : uploadFailed
                        ? "Remove the failed attachment to send"
                        : `${creation?.submitLabel ?? "Send"} (${submitKey === "mod-enter" ? "⌘/Ctrl+Enter" : "Enter"})`
              }
              aria-label={
                showStop
                  ? stopControl.stopping
                    ? "Stopping…"
                    : "Stop"
                  : queuedEdit
                    ? queuedEdit.stale
                      ? "Queue as new message"
                      : "Save queued message"
                    : creation?.submitLabel ?? "Send"
              }
              aria-busy={submitting && !canSendNext}
              className={cn(
                "flex size-8 min-h-8 min-w-8 shrink-0 aspect-square items-center justify-center rounded-full transition-transform hover:scale-105 disabled:scale-100",
                streamlined
                  ? "bg-foreground text-background disabled:bg-foreground disabled:text-background disabled:opacity-100"
                  : "bg-primary text-primary-foreground disabled:bg-muted disabled:text-muted-foreground",
              )}
              data-testid={
                showStop ? "task-chat-composer-stop" : "task-chat-composer-send"
              }
              data-slot="icon-button"
            >
              {(submitting && !canSendNext) || (showStop && stopControl.stopping) ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : showStop ? (
                <Square className="h-4 w-4 fill-current" aria-hidden />
              ) : (
                <ArrowUp className="h-4 w-4" aria-hidden />
              )}
            </button>
            ) : null}
            </div>
          </div>
          </div>
          {stopControl.error ? (
            <p role="alert" className="text-xs text-destructive">
              {stopControl.error}
            </p>
          ) : null}
      </div>
    </div>
  );
}
