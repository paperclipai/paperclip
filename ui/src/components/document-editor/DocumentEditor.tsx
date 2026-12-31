import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EditorContent } from "@tiptap/react";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import type { MentionOption } from "@/components/MarkdownEditor";
import { TooltipProvider } from "@/components/ui/tooltip";
import { isComposerSubmitEvent } from "@/lib/composer-submit";
import type { ComposerSubmitKey } from "@/lib/composer-submit";
import { FILE_DROP_TARGET_ATTRIBUTE } from "@/lib/file-drop-target";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { DocumentEditorContext, type DocumentEditorEnvironment, type OpenDocumentImage } from "./document-editor-context";
import { insertFiles, insertMarkdown } from "./extensions/clipboard";
import { createDocumentExtensions } from "./extensions/document-extensions";
import type { DocumentKeymapHandlers } from "./extensions/document-keymap";
import type { TriggerMenuHandlers } from "./extensions/trigger-menu";
import { readHeadings } from "./headings";
import { readOpenConversation, storeOpenConversation } from "./review/open-conversation";
import { LivePeople } from "./live/LivePeople";
import type { LiveDocumentBinding } from "./live/live-document-session";
import { useLiveDocument, useLiveSession } from "./live/use-live-document";
import { reviewState } from "./review/review-plugin";
import type { TextRange } from "./review/text-map";
import { threadKind, isOwnThread, type DocumentEditorMode, type DocumentReviewController } from "./review/types";
import { dispatchReview, useReviewAnchors } from "./review/use-review-anchors";
import { useSuggestionSync } from "./review/use-suggestion-sync";
import { useThreadActions, type ThreadDraft } from "./review/use-thread-actions";
import { DEFAULT_PAGE_SETTINGS, type PageSettings } from "./schema/format-options";
import { BlockHandle } from "./ui/BlockHandle";
import { BottomToolbar } from "./ui/BottomToolbar";
import { CommentComposer } from "./ui/CommentComposer";
import { CommentsPanel } from "./ui/CommentsPanel";
import { DocumentTopBar, type DocumentEditorChrome } from "./ui/DocumentTopBar";
import { HeadingRail, OutlineList, scrollToPosition } from "./ui/HeadingRail";
import { isSafeHref, LinkEditor } from "./ui/LinkEditor";
import { MarginMarkers, MarginThreads, ThreadPopover, type MarginItem } from "./ui/MarginThreads";
import { SelectionToolbar } from "./ui/SelectionToolbar";
import { ShortcutsDialog } from "./ui/ShortcutsDialog";
import { TableControls } from "./ui/TableControls";
import { ThreadCard } from "./ui/ThreadCard";
import { TriggerMenuPanel } from "./ui/TriggerMenuPanel";
import { useDocumentContent } from "./use-document-content";
import { usePageSettings } from "./use-page-settings";
import "./document-editor.css";

export interface DocumentEditorRef {
  focus: () => void;
  insertMarkdown: (markdown: string) => void;
  clear: () => void;
}

export interface DocumentFocusTarget {
  threadId?: string | null;
  commentId?: string | null;
  heading?: string | null;
}

export interface DocumentEditorProps {
  value: string;
  onChange: (markdown: string, previous?: string) => void;
  mode?: DocumentEditorMode;
  readOnly?: boolean;
  layout?: "page" | "embedded";
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
  bordered?: boolean;
  onBlur?: () => void;
  onSubmit?: () => void;
  submitKey?: ComposerSubmitKey;
  imageUploadHandler?: (file: File) => Promise<string>;
  onDropFile?: (file: File) => Promise<void>;
  resolveMediaSource?: (source: string) => string | null;
  openImage?: OpenDocumentImage;
  mentions?: MentionOption[];
  companyId?: string | null;
  currentIssueId?: string | null;
  taskPrefixes?: readonly string[];
  openHref?: (href: string) => void;
  resolveHref?: (href: string) => string | null;
  headingHref?: (slug: string) => string;
  review?: DocumentReviewController;
  onFlush?: () => Promise<boolean>;
  focusTarget?: DocumentFocusTarget | null;
  documentRef?: string;
  chrome?: DocumentEditorChrome;
  live?: LiveDocumentBinding;
}

const WIDE_WIDTH = 1040;
const PANEL_WIDTH = 760;
const COMPOSER_ID = "new-comment";
const OUTLINE_KEY = "paperclip:document-outline-pinned";

const NO_THREADS: readonly DocumentAnnotationThreadWithComments[] = [];

function openExternal(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

function readOutlinePreference(): boolean {
  try {
    return window.localStorage.getItem(OUTLINE_KEY) === "true";
  } catch {
    return false;
  }
}

export const DocumentEditor = forwardRef<DocumentEditorRef, DocumentEditorProps>(function DocumentEditor(
  {
    value,
    onChange,
    mode = "editing",
    readOnly = false,
    layout = "embedded",
    ariaLabel = "Document",
    placeholder = "Write, or type / for commands",
    className,
    bordered = false,
    onBlur,
    onSubmit,
    submitKey = "mod-enter",
    imageUploadHandler,
    onDropFile,
    resolveMediaSource,
    openImage,
    mentions,
    companyId,
    currentIssueId,
    taskPrefixes,
    openHref,
    resolveHref,
    headingHref,
    review,
    onFlush,
    focusTarget,
    documentRef,
    chrome,
    live: liveBinding,
  },
  ref,
) {
  const isEditable = !readOnly && mode !== "viewing";
  const isSuggesting = mode === "suggesting" && Boolean(review?.createSuggestion);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [openedConversation] = useState(() => readOpenConversation(documentRef));
  const [isPanelOpen, setIsPanelOpen] = useState(openedConversation.isPanelOpen);
  const [panelComposer, setPanelComposer] = useState<{ asksAgent: boolean } | null>(null);
  const [isMarginHidden, setIsMarginHidden] = useState(false);
  const [isOutlinePinned, setIsOutlinePinned] = useState(readOutlinePreference);
  const [isLinkOpen, setIsLinkOpen] = useState(false);
  const [areShortcutsOpen, setAreShortcutsOpen] = useState(false);
  const [toolbarFocusRequest, setToolbarFocusRequest] = useState(0);
  const [focusedThreadId, setFocusedThreadId] = useState(openedConversation.threadId);
  const [focusedCommentId, setFocusedCommentId] = useState<string | null>(null);
  const [composer, setComposer] = useState<{ asksAgent: boolean } | null>(null);
  const [uploads, setUploads] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadPosition = useRef<number | undefined>(undefined);
  const triggerHandlers = useRef<TriggerMenuHandlers>({ onKeyDown: () => false });
  const keymapHandlers = useRef<DocumentKeymapHandlers | null>(null);
  const latest = useRef({ placeholder, taskPrefixes, onSubmit, onBlur, value, onFlush });
  latest.current = { placeholder, taskPrefixes, onSubmit, onBlur, value, onFlush };
  const filesHandler = useRef<(files: File[], position?: number) => boolean>(() => false);

  const [extensions] = useState(() => createDocumentExtensions({
    keymap: () => keymapHandlers.current!,
    trigger: () => triggerHandlers.current,
    onFiles: (files, position) => filesHandler.current(files, position),
    placeholder: () => latest.current.placeholder,
    taskPrefixes: () => latest.current.taskPrefixes,
  }));

  const settledRef = useRef<(thread: DocumentAnnotationThreadWithComments) => boolean>(() => true);
  const allThreads = review?.threads ?? NO_THREADS;
  const [settledVersion, setSettledVersion] = useState(0);
  const openThreads = useMemo(
    () => allThreads.filter((thread) => thread.status === "open" && settledRef.current(thread)),
    [allThreads, settledVersion],
  );
  const own = useMemo(
    () => (isSuggesting
      ? openThreads.flatMap((thread) =>
        threadKind(thread) === "suggestion" && thread.suggestion && isOwnThread(thread, review!.currentUserId)
          ? [{ id: thread.id, patch: thread.suggestion }]
          : [],
      )
      : []),
    [isSuggesting, openThreads, review],
  );
  const ownIds = useMemo(() => new Set(own.map(({ id }) => id)), [own]);
  const sync = useSuggestionSync(own, review);
  const contentMode = isSuggesting ? "suggesting" : mode === "viewing" ? "viewing" : "editing";
  const liveSession = useLiveSession(liveBinding);
  const isLive = useCallback(() => liveSession?.isLive ?? false, [liveSession]);
  const { editor, host, getSource, getBase, getMarkdown } = useDocumentContent({
    value,
    onChange,
    mode: contentMode,
    isEditable,
    ariaLabel,
    own,
    sync,
    extensions,
    isLive,
  });
  const live = useLiveDocument({ session: liveSession, binding: liveBinding, editor, host, mode: contentMode });
  const pageSettings = usePageSettings(editor) ?? (DEFAULT_PAGE_SETTINGS as PageSettings);

  const flush = useCallback(
    async () => (await sync.flush()) && (await (latest.current.onFlush?.() ?? Promise.resolve(true))),
    [sync],
  );
  const changeMode = useCallback(
    async (next: DocumentEditorMode) => {
      if (await sync.flush()) chrome?.onModeChange(next);
    },
    [chrome, sync],
  );
  const focusThread = useCallback((threadId: string | null) => {
    setFocusedThreadId(threadId);
    setFocusedCommentId(null);
    if (threadId) setComposer(null);
  }, []);
  const actions = useThreadActions({
    editor,
    review,
    getValue: () => (isLive() ? getSource().markdown : latest.current.value),
    getMarkdown,
    getBase: () => getBase() ?? (isLive() ? getSource() : null),
    flush,
    onFocusThread: focusThread,
  });
  settledRef.current = actions.isUnsettled;
  useEffect(() => setSettledVersion((version) => version + 1), [actions.isUnsettled]);

  const isReviewHidden = !review || (mode === "viewing" && !readOnly && !isPanelOpen);
  const placement = useReviewAnchors({
    editor,
    threads: openThreads,
    isHidden: isReviewHidden,
    getSource,
    getBaseSource: getBase,
    ownSuggestionIds: ownIds,
  });

  useLayoutEffect(() => {
    if (!root) return;
    const measure = () => setWidth(root.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [root]);

  const closeComposer = useCallback(() => {
    setComposer(null);
    if (!editor || editor.isDestroyed) return;
    dispatchReview(editor, { pendingRange: null });
    if (!editor.view.hasFocus()) editor.view.focus();
  }, [editor]);

  const startComment = useCallback((range: TextRange, asksAgent: boolean) => {
    if (!editor || !review || review.disabledReason) return;
    focusThread(null);
    dispatchReview(editor, { pendingRange: range });
    setComposer({ asksAgent });
  }, [editor, focusThread, review]);

  const startSelectionComment = (asksAgent: boolean) => {
    if (!editor || !review) return;
    const { from, to, empty } = editor.state.selection;
    if (!empty) {
      startComment({ from, to }, asksAgent);
      return;
    }
    setPanelComposer({ asksAgent });
    setIsPanelOpen(true);
  };

  const togglePanel = (open: boolean) => {
    setIsPanelOpen(open);
    if (!open) setPanelComposer(null);
  };

  useEffect(() => {
    if (editor && !editor.isDestroyed) dispatchReview(editor, { focusedThreadId });
  }, [editor, focusedThreadId]);

  useEffect(() => {
    storeOpenConversation(documentRef, { threadId: focusedThreadId, isPanelOpen });
  }, [documentRef, focusedThreadId, isPanelOpen]);

  const handledTarget = useRef<string | null>(null);
  useEffect(() => {
    if (!editor || !focusTarget) return;
    const key = JSON.stringify(focusTarget);
    if (handledTarget.current === key) return;
    if (focusTarget.threadId) {
      const thread = allThreads.find(({ id }) => id === focusTarget.threadId);
      if (!thread) return;
      handledTarget.current = key;
      setFocusedThreadId(thread.id);
      setFocusedCommentId(focusTarget.commentId ?? null);
      const position = placement.positions.get(thread.id);
      if (position === undefined) setIsPanelOpen(true);
      else scrollToPosition(editor, position, "center");
      return;
    }
    handledTarget.current = key;
    const heading = readHeadings(editor.state.doc).find(({ slug }) => slug === focusTarget.heading);
    if (heading) requestAnimationFrame(() => scrollToPosition(editor, heading.position));
  }, [allThreads, editor, focusTarget, placement]);

  const followHref = useCallback((href: string) => {
    if (href.startsWith("#") && editor) {
      const slug = decodeURIComponent(href.slice(1));
      const heading = readHeadings(editor.state.doc).find((entry) => entry.slug === slug);
      if (heading) {
        scrollToPosition(editor, heading.position);
        return;
      }
    }
    (openHref ?? openExternal)(href);
  }, [editor, openHref]);

  const environment = useMemo<DocumentEditorEnvironment>(() => ({
    isEditable,
    uploadFile: imageUploadHandler ?? null,
    resolveMediaSource: resolveMediaSource ?? ((source) => source),
    openImage: openImage ?? null,
    mentions: mentions ?? [],
    openHref: followHref,
    resolveHref: resolveHref ?? ((href) => (isSafeHref(href) ? href : null)),
    headingHref: headingHref ?? null,
    reportError: setError,
  }), [followHref, headingHref, imageUploadHandler, isEditable, mentions, openImage, resolveHref, resolveMediaSource]);

  filesHandler.current = (files, position) => {
    if (!editor || !isEditable || (!imageUploadHandler && !onDropFile)) return false;
    setError(null);
    void insertFiles(editor, files, {
      position,
      upload: imageUploadHandler ?? (() => Promise.reject(new Error("Files can't be added to this document."))),
      onOtherFile: onDropFile,
      onError: setError,
      onBusyChange: (delta) => setUploads((count) => count + delta),
    });
    return true;
  };
  const pickFile = useCallback((accept: string) => {
    if (!fileInput.current || !editor) return;
    uploadPosition.current = editor.state.selection.from;
    fileInput.current.accept = accept;
    fileInput.current.click();
  }, [editor]);

  keymapHandlers.current = {
    openLinkEditor: () => setIsLinkOpen(isEditable),
    openComment: () => startSelectionComment(false),
    toggleComments: () => {
      if (review) togglePanel(!isPanelOpen);
    },
    toggleMarginComments: () => setIsMarginHidden((hidden) => !hidden),
    openShortcuts: () => setAreShortcutsOpen(true),
    openToolbar: () => setToolbarFocusRequest((request) => request + 1),
    submit: () => {
      if (!latest.current.onSubmit) return false;
      latest.current.onSubmit();
      return true;
    },
    openHref: followHref,
  };

  useImperativeHandle(ref, () => ({
    focus: () => editor?.commands.focus(),
    insertMarkdown: (markdown) => {
      if (editor && isEditable) insertMarkdown(editor, markdown);
    },
    clear: () => editor?.commands.clearContent(true),
  }), [editor, isEditable]);

  const isWide = layout === "page" ? width >= WIDE_WIDTH : width >= WIDE_WIDTH - 60;
  const canDecide = Boolean(review?.acceptSuggestions && review.decideSuggestion) && !readOnly && mode !== "viewing";
  const card = {
    canDecide,
    onAccept: (threadId: string) => actions.accept([threadId]),
    onSend: actions.reply,
    focusedCommentId,
  };
  const marginThreads = isReviewHidden || isMarginHidden || isPanelOpen
    ? []
    : openThreads.filter((thread) => placement.positions.has(thread.id));
  const renderCard = (thread: DocumentAnnotationThreadWithComments) => (
    <ThreadCard
      {...card}
      thread={thread}
      review={review!}
      isFocused={thread.id === focusedThreadId}
      isDetached={placement.missing.has(thread.id)}
      onFocus={() => focusThread(thread.id)}
    />
  );
  const composerItem: MarginItem | null = composer && editor
    ? {
      id: COMPOSER_ID,
      position: reviewState(editor.state).pendingRange?.from ?? 0,
      isFocused: true,
      content: (
        <div className="space-y-2 rounded-lg border bg-popover p-3 text-popover-foreground shadow-(--shadow-menu)" data-testid="document-comment-composer">
          <p className="text-sm font-medium">Add a comment</p>
          <CommentComposer
            placeholder="Comment"
            submitLabel="Comment"
            askAgent={review?.askAgent}
            startsWithAgent={composer.asksAgent}
            autoFocus
            onSubmit={actions.commentOnSelection}
            onCancel={closeComposer}
          />
        </div>
      ),
    }
    : null;
  const focusedThread = openThreads.find(({ id }) => id === focusedThreadId) ?? null;
  const popoverItem = composerItem ?? (
    focusedThread && placement.positions.has(focusedThread.id) && !isPanelOpen && !isReviewHidden
      ? { id: focusedThread.id, position: placement.positions.get(focusedThread.id)!, content: renderCard(focusedThread) }
      : null
  );
  const showsMargin = isWide && !isPanelOpen;
  const hasMargin = showsMargin && (marginThreads.length > 0 || composerItem !== null);
  const orderOf = useCallback(
    (threadId: string) => placement.positions.get(threadId) ?? Number.MAX_SAFE_INTEGER,
    [placement],
  );
  const canAsk = Boolean(review?.askAgent?.agents.length);
  const canComment = Boolean(review && !review.disabledReason);

  const reactToSelection = (emoji: string) => {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    void actions.commentOnRange({ from, to }, emoji).catch((failure: unknown) =>
      setError(failure instanceof Error ? failure.message : "The reaction was not added."),
    );
  };

  const statusError = sync.status === "error" ? "Your suggestions were not saved." : error;

  return (
    <TooltipProvider delayDuration={400}>
      <DocumentEditorContext.Provider value={environment}>
        <div
          ref={setRoot}
          className={cn("document-editor", ANALYTICS_MASK_CLASS, bordered && "rounded-md border", className)}
          data-layout={layout}
          data-mode={mode}
          data-margin={hasMargin || undefined}
          data-heading-font={pageSettings.headingFont}
          data-body-font={pageSettings.bodyFont}
          data-full-width={pageSettings.wide || undefined}
          data-testid="document-editor"
          {...(isEditable && (imageUploadHandler || onDropFile) ? { [FILE_DROP_TARGET_ATTRIBUTE]: "" } : {})}
          onKeyDownCapture={(event) => {
            if (!onSubmit || submitKey === "mod-enter" || !isComposerSubmitEvent(event, submitKey)) return;
            event.preventDefault();
            event.stopPropagation();
            onSubmit();
          }}
          onBlur={(event) => {
            const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
            if (event.currentTarget.contains(next) || next?.closest("[data-document-floating]")) return;
            latest.current.onBlur?.();
          }}
        >
          {editor && chrome ? (
            <DocumentTopBar
              editor={editor}
              mode={mode}
              chrome={{
                ...chrome,
                people: <LivePeople editor={editor} live={live} />,
                onModeChange: (next) => void changeMode(next),
              }}
              commentCount={review ? openThreads.length : null}
              isPanelOpen={isPanelOpen}
              onPanelOpenChange={togglePanel}
              isMarginHidden={isMarginHidden}
              onMarginHiddenChange={setIsMarginHidden}
              isOutlinePinned={isOutlinePinned}
              onOutlinePinnedChange={(pinned) => {
                setIsOutlinePinned(pinned);
                try {
                  window.localStorage.setItem(OUTLINE_KEY, String(pinned));
                } catch {
                  return;
                }
              }}
              onOpenShortcuts={() => setAreShortcutsOpen(true)}
              getMarkdown={() => (isSuggesting ? latest.current.value : getMarkdown())}
            />
          ) : null}
          <div className="document-body">
            {editor && isOutlinePinned && chrome && width >= PANEL_WIDTH ? (
              <nav className="document-outline" aria-label="Outline"><OutlineList editor={editor} /></nav>
            ) : editor && layout === "page" && width >= PANEL_WIDTH ? <HeadingRail editor={editor} /> : null}
            <div className="document-main">
              <div
                ref={setPage}
                className="document-page"
                onClick={(event) => {
                  const target = event.target instanceof Element ? event.target : null;
                  const content = editor?.view.dom;
                  if (!target || !content?.contains(target)) return;
                  const link = target.closest<HTMLAnchorElement>("a[href]");
                  const task = target.closest<HTMLElement>(".document-task-reference[data-href]");
                  if ((link || task) && (event.metaKey || event.ctrlKey || !isEditable)) {
                    event.preventDefault();
                    followHref(link?.getAttribute("href") ?? task!.dataset.href!);
                    return;
                  }
                  const threadId = target.closest<HTMLElement>("[data-thread-id]")?.dataset.threadId ?? null;
                  if (threadId !== focusedThreadId) focusThread(threadId);
                }}
              >
                <EditorContent editor={editor} />
                {editor && page ? (
                  <>
                    <BlockHandle editor={editor} host={page} onComment={canComment ? (range) => startComment(range, false) : undefined} />
                    {isEditable ? (
                      <TableControls
                        editor={editor}
                        host={page}
                        onComment={canComment ? (position) => {
                          const $position = editor.state.doc.resolve(position);
                          startComment({ from: $position.start(), to: $position.end() }, false);
                        } : undefined}
                      />
                    ) : null}
                    {!showsMargin ? (
                      <MarginMarkers
                        editor={editor}
                        host={page}
                        items={marginThreads.map((thread) => ({
                          id: thread.id,
                          position: placement.positions.get(thread.id)!,
                          isFocused: thread.id === focusedThreadId,
                        }))}
                        onFocus={focusThread}
                      />
                    ) : null}
                  </>
                ) : null}
              </div>
              {statusError || uploads > 0 ? (
                <div className="document-notice" role={statusError ? "alert" : "status"} data-tone={statusError ? "error" : undefined}>
                  <span>{statusError ?? "Uploading…"}</span>
                  {statusError ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (sync.status === "error") void sync.flush();
                        else setError(null);
                      }}
                    >
                      {sync.status === "error" ? "Try again" : "Dismiss"}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {editor && isEditable ? (
                <BottomToolbar
                  editor={editor}
                  canUpload={Boolean(imageUploadHandler)}
                  pickFile={pickFile}
                  onAsk={canAsk && canComment ? () => startSelectionComment(true) : undefined}
                  onOpenShortcuts={() => setAreShortcutsOpen(true)}
                  showPageSettings={layout === "page"}
                />
              ) : null}
            </div>
            {editor && page && hasMargin ? (
              <MarginThreads
                editor={editor}
                host={page}
                items={[
                  ...marginThreads.map((thread) => ({
                    id: thread.id,
                    position: placement.positions.get(thread.id)!,
                    isFocused: !composerItem && thread.id === focusedThreadId,
                    content: renderCard(thread),
                  })),
                  ...(composerItem ? [composerItem] : []),
                ]}
              />
            ) : null}
            {review && isPanelOpen ? (
              <div className="document-panel-dock" data-overlay={width < PANEL_WIDTH || undefined}>
                <CommentsPanel
                  {...card}
                  review={review}
                  focusedThreadId={focusedThreadId}
                  missingThreadIds={placement.missing}
                  orderOf={orderOf}
                  isComposing={panelComposer !== null}
                  startsWithAgent={panelComposer?.asksAgent ?? false}
                  onFocusThread={(threadId) => {
                    focusThread(threadId);
                    const position = placement.positions.get(threadId);
                    if (editor && position !== undefined) scrollToPosition(editor, position, "center");
                  }}
                  onCommentOnDocument={actions.commentOnDocument}
                  onAcceptAll={() =>
                    actions.accept(
                      openThreads.filter((thread) => threadKind(thread) === "suggestion" && !placement.missing.has(thread.id)).map(({ id }) => id),
                    ).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "The suggestions were not accepted."))
                  }
                  onClose={() => togglePanel(false)}
                />
              </div>
            ) : null}
          </div>
          {editor ? (
            <>
              {!composer ? (
                <SelectionToolbar
                  editor={editor}
                  isEditable={isEditable}
                  focusRequest={toolbarFocusRequest}
                  actions={{
                    onLink: () => setIsLinkOpen(true),
                    ...(canComment
                      ? {
                        onComment: () => startSelectionComment(false),
                        onReact: reactToSelection,
                        ...(canAsk ? { onAsk: () => startSelectionComment(true) } : {}),
                      }
                      : {}),
                  }}
                />
              ) : null}
              <LinkEditor editor={editor} isEditable={isEditable} isOpen={isLinkOpen} onOpenChange={setIsLinkOpen} />
              {isEditable ? (
                <TriggerMenuPanel
                  editor={editor}
                  handlersRef={triggerHandlers}
                  mentions={mentions}
                  companyId={companyId}
                  currentIssueId={currentIssueId}
                  pickFile={pickFile}
                />
              ) : null}
              {(!showsMargin) && popoverItem ? (
                <ThreadPopover
                  editor={editor}
                  item={popoverItem}
                  onClose={composerItem ? closeComposer : () => focusThread(null)}
                />
              ) : null}
              <ShortcutsDialog open={areShortcutsOpen} onOpenChange={setAreShortcutsOpen} />
            </>
          ) : null}
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            aria-hidden
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length > 0) filesHandler.current(files, uploadPosition.current);
            }}
          />
        </div>
      </DocumentEditorContext.Provider>
    </TooltipProvider>
  );
});

export type { DocumentEditorChrome, ThreadDraft };
