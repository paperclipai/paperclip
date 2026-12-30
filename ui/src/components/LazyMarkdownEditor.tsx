import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import type {
  MarkdownEditorProps,
  MarkdownEditorRef,
  MentionOption,
} from "./MarkdownEditor";
import { applyTextareaListKeyDown } from "../lib/textarea-list-editing";
import { applyTextareaPasteLink } from "../lib/paste-link";
import { FILE_DROP_TARGET_ATTRIBUTE } from "../lib/file-drop-target";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import {
  hasAgentChatPainted,
  isAgentChatRoute,
  whenAgentChatPainted,
} from "@/hooks/useChatInitialLoadSettled";
import { cn } from "../lib/utils";

export type { MarkdownEditorProps, MarkdownEditorRef, MentionOption };

type MarkdownEditorComponent = typeof import("./MarkdownEditor")["MarkdownEditor"];

let loadedEditor: MarkdownEditorComponent | null = null;
let loadPromise: Promise<MarkdownEditorComponent> | null = null;
const loadListeners = new Set<() => void>();

/**
 * Dynamically load the heavy MDXEditor/Lexical/CodeMirror bundle on demand.
 * Subsequent calls reuse the resolved module so repeat mounts are synchronous.
 */
export function loadMarkdownEditor(): Promise<MarkdownEditorComponent> {
  if (loadedEditor) return Promise.resolve(loadedEditor);
  if (!loadPromise) {
    loadPromise = import("./MarkdownEditor")
      .then((mod) => {
        loadedEditor = mod.MarkdownEditor;
        for (const listener of loadListeners) listener();
        return mod.MarkdownEditor;
      })
      .catch((error) => {
        loadPromise = null;
        throw error;
      });
  }
  return loadPromise;
}

/** Test-only helper to clear the cached lazy module between test cases. */
export function __resetLazyMarkdownEditorForTest() {
  loadedEditor = null;
  loadPromise = null;
  loadListeners.clear();
}

export interface LazyMarkdownEditorProps extends MarkdownEditorProps {
  /**
   * Controls when the rich MarkdownEditor chunk starts loading:
   * - `"immediate"` (default): start loading on mount while rendering an
   *   interactive textarea shell until the chunk arrives.
   * - `"idle-or-focus"`: paint the interactive textarea shell first and load
   *   the rich editor chunk on user interaction (pointerdown/focus/typing) or
   *   after first paint idle so initial route render stays fast.
   */
  deferLoad?: "immediate" | "idle-or-focus";
}

function isSubmitKeyEvent(
  event: KeyboardEvent<HTMLTextAreaElement>,
  submitKey: "enter" | "mod-enter",
  composing: boolean,
): boolean {
  if (
    event.key !== "Enter" ||
    composing ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  if (submitKey === "enter") return true;
  return event.metaKey || event.ctrlKey;
}

/**
 * Clean post-paint settle delay on `/chats/:agentRef` before idle-upgrading
 * the lightweight `<textarea>` shell to the full `MarkdownEditor` chunk.
 * Explicit user interaction (pointerdown, focus, typing, drop, `ref.focus()`)
 * still upgrades immediately with zero delay.
 */
export const AGENT_CHAT_POST_PAINT_IDLE_DELAY_MS = 500;

function schedulePostPaintIdle(callback: () => void): () => void {
  let cancelled = false;
  let rafId: number | null = null;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let delayTimerId: ReturnType<typeof setTimeout> | null = null;
  let cancelPaintWait: (() => void) | null = null;
  const run = () => {
    if (!cancelled) callback();
  };

  const scheduleIdleNow = () => {
    if (cancelled) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(run, { timeout: 400 });
    } else {
      timerId = setTimeout(run, 120);
    }
  };

  const scheduleIdleAfterFrame = (minDelayMs: number) => {
    if (cancelled) return;
    const afterFrame = () => {
      if (cancelled) return;
      if (minDelayMs > 0) {
        delayTimerId = setTimeout(() => {
          delayTimerId = null;
          scheduleIdleNow();
        }, minDelayMs);
      } else {
        scheduleIdleNow();
      }
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        afterFrame();
      });
    } else {
      timerId = setTimeout(run, minDelayMs);
    }
  };

  // On agent-chat routes, keep the lightweight `<textarea>` shell through
  // first paint AND a clean post-paint settle window so downloading/parsing
  // MarkdownEditor never competes with initial paint or `load`. Explicit user
  // interaction (focus, pointerdown, typing, drop, ref.focus) still loads
  // immediately.
  const onAgentChat =
    typeof window !== "undefined" && isAgentChatRoute(window.location.pathname);
  if (onAgentChat && !hasAgentChatPainted()) {
    cancelPaintWait = whenAgentChatPainted(() => {
      cancelPaintWait = null;
      scheduleIdleAfterFrame(AGENT_CHAT_POST_PAINT_IDLE_DELAY_MS);
    });
  } else {
    scheduleIdleAfterFrame(onAgentChat ? AGENT_CHAT_POST_PAINT_IDLE_DELAY_MS : 0);
  }

  return () => {
    cancelled = true;
    cancelPaintWait?.();
    cancelPaintWait = null;
    if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
    }
    if (idleId !== null && typeof window !== "undefined") {
      const win = window as Window & { cancelIdleCallback?: (id: number) => void };
      win.cancelIdleCallback?.(idleId);
    }
    if (delayTimerId !== null) {
      clearTimeout(delayTimerId);
    }
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  };
}

export const LazyMarkdownEditor = forwardRef<MarkdownEditorRef, LazyMarkdownEditorProps>(
  function LazyMarkdownEditor(props, ref) {
    const {
      deferLoad = "immediate",
      value,
      onChange,
      ariaLabel,
      placeholder,
      className,
      contentClassName,
      onBlur,
      imageUploadHandler,
      onDropFile,
      fileDropTarget = "editor",
      bordered = true,
      onSubmit,
      submitKey = "mod-enter",
      readOnly = false,
      ...restProps
    } = props;

    const [Editor, setEditor] = useState<MarkdownEditorComponent | null>(() => loadedEditor);
    const [isEditorReady, setIsEditorReady] = useState(false);
    const isEditorReadyRef = useRef(isEditorReady);
    const [uploadError, setUploadError] = useState<string | null>(null);
    const editorContainerRef = useRef<HTMLDivElement>(null);
    const innerRef = useRef<MarkdownEditorRef>(null);
    const fallbackRef = useRef<HTMLTextAreaElement>(null);
    const focusedFallbackRef = useRef(false);
    const pendingFocusRef = useRef(false);
    const composingRef = useRef(false);
    const pendingUpgradeRef = useRef(false);
    const loadingStartedRef = useRef(Boolean(loadedEditor));
    const mountedRef = useRef(true);
    const latestValueRef = useRef(value);
    latestValueRef.current = value;
    const latestOnChangeRef = useRef(onChange);
    latestOnChangeRef.current = onChange;
    const latestReadOnlyRef = useRef(readOnly);
    latestReadOnlyRef.current = readOnly;

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const applyLoadedEditor = useCallback((mod: MarkdownEditorComponent) => {
      if (!mountedRef.current) return;
      if (composingRef.current) {
        pendingUpgradeRef.current = true;
        return;
      }
      pendingUpgradeRef.current = false;
      setEditor((current: MarkdownEditorComponent | null) => current ?? mod);
    }, []);

    const startLoading = useCallback(() => {
      if (loadedEditor) {
        applyLoadedEditor(loadedEditor);
        return;
      }
      if (loadingStartedRef.current) return;
      loadingStartedRef.current = true;
      void loadMarkdownEditor()
        .then((mod) => {
          applyLoadedEditor(mod);
        })
        .catch(() => {
          // Keep the interactive textarea fallback usable if the chunk fails to load.
          loadingStartedRef.current = false;
        });
    }, [applyLoadedEditor]);

    useEffect(() => {
      if (Editor) return;
      if (loadedEditor) {
        applyLoadedEditor(loadedEditor);
        return;
      }
      const onLoaded = () => {
        if (loadedEditor) {
          applyLoadedEditor(loadedEditor);
        }
      };
      loadListeners.add(onLoaded);
      if (deferLoad === "immediate") {
        startLoading();
        return () => {
          loadListeners.delete(onLoaded);
        };
      }
      const cancelIdle = schedulePostPaintIdle(() => {
        startLoading();
      });
      return () => {
        loadListeners.delete(onLoaded);
        cancelIdle();
      };
    }, [Editor, applyLoadedEditor, deferLoad, startLoading]);

    const showReadyEditor = useCallback(() => {
      if (isEditorReadyRef.current || composingRef.current) return;
      if (!editorContainerRef.current?.querySelector("[contenteditable], textarea")) return;
      isEditorReadyRef.current = true;
      setIsEditorReady(true);
    }, []);

    useLayoutEffect(() => {
      const container = editorContainerRef.current;
      if (!Editor || isEditorReady || !container) return;
      showReadyEditor();
      const observer = new MutationObserver(() => flushSync(showReadyEditor));
      observer.observe(container, { childList: true, subtree: true });
      return () => observer.disconnect();
    }, [Editor, isEditorReady, showReadyEditor]);

    useLayoutEffect(() => {
      if (!isEditorReady) return;
      if (!focusedFallbackRef.current && !pendingFocusRef.current) return;
      focusedFallbackRef.current = false;
      pendingFocusRef.current = false;
      innerRef.current?.focus();
    }, [isEditorReady]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (isEditorReadyRef.current && innerRef.current) {
            innerRef.current.focus();
            return;
          }
          pendingFocusRef.current = true;
          fallbackRef.current?.focus();
          startLoading();
        },
        insertMarkdown: (markdown: string) => {
          if (latestReadOnlyRef.current) return;
          if (isEditorReadyRef.current && innerRef.current) {
            innerRef.current.insertMarkdown(markdown);
            return;
          }
          const textarea = fallbackRef.current;
          const current = latestValueRef.current;
          const isFocused = Boolean(
            textarea && typeof document !== "undefined" && document.activeElement === textarea,
          );
          const start = isFocused ? (textarea!.selectionStart ?? current.length) : current.length;
          const end = isFocused ? (textarea!.selectionEnd ?? current.length) : current.length;
          const next = `${current.slice(0, start)}${markdown}${current.slice(end)}`;
          latestValueRef.current = next;
          latestOnChangeRef.current(next);
          if (textarea && isFocused) {
            const caret = start + markdown.length;
            requestAnimationFrame(() => {
              if (fallbackRef.current) {
                fallbackRef.current.setSelectionRange(caret, caret);
              }
            });
          }
        },
        clear: () => {
          if (isEditorReadyRef.current && innerRef.current) {
            innerRef.current.clear();
            return;
          }
          latestValueRef.current = "";
          latestOnChangeRef.current("");
        },
      }),
      [startLoading],
    );

    const canDropFile = fileDropTarget !== "parent" && Boolean(imageUploadHandler || onDropFile);

    function handleDragOver(event: DragEvent<HTMLTextAreaElement>) {
      if (!canDropFile || readOnly) return;
      const items = event.dataTransfer?.items;
      const hasFile = items
        ? Array.from(items).some((item) => item.kind === "file")
        : (event.dataTransfer?.files?.length ?? 0) > 0;
      if (hasFile) {
        event.preventDefault();
      }
    }

    function handleDrop(event: DragEvent<HTMLTextAreaElement>) {
      if (!canDropFile || readOnly) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      setUploadError(null);
      startLoading();
      void (async () => {
        for (const file of files) {
          if (file.type.startsWith("image/") && imageUploadHandler) {
            try {
              const url = await imageUploadHandler(file);
              const alt = (file.name || "image").replace(/[[\]]/g, "\\$&");
              const markdown = `\n\n![${alt}](${url})\n\n`;
              if (isEditorReadyRef.current && innerRef.current) {
                innerRef.current.insertMarkdown(markdown);
              } else {
                const next = `${latestValueRef.current}${markdown}`;
                latestValueRef.current = next;
                latestOnChangeRef.current(next);
              }
            } catch (error) {
              if (mountedRef.current) {
                setUploadError(
                  error instanceof Error && error.message
                    ? error.message
                    : "Failed to upload image",
                );
              }
            }
          } else if (onDropFile) {
            try {
              await onDropFile(file);
            } catch (error) {
              if (mountedRef.current) {
                setUploadError(
                  error instanceof Error && error.message
                    ? error.message
                    : "Failed to upload file",
                );
              }
            }
          }
        }
      })();
    }

    const editorImageUploadHandler = useCallback(
      async (file: File) => {
        setUploadError(null);
        return imageUploadHandler!(file);
      },
      [imageUploadHandler],
    );

    const editorDropFileHandler = useCallback(
      async (file: File) => {
        setUploadError(null);
        return onDropFile!(file);
      },
      [onDropFile],
    );

    const uploadErrorNotice = uploadError ? (
      <p className="mt-1 px-1 text-xs text-destructive" role="alert">
        {uploadError}
      </p>
    ) : null;

    const richEditor = Editor ? (
      <div ref={editorContainerRef} className={isEditorReady ? "contents" : "hidden"}>
        <Editor
          ref={innerRef}
          value={value}
          onChange={(next) => {
            if (isEditorReadyRef.current) onChange(next);
          }}
          ariaLabel={ariaLabel}
          placeholder={placeholder}
          className={className}
          contentClassName={contentClassName}
          onBlur={onBlur}
          imageUploadHandler={imageUploadHandler ? editorImageUploadHandler : undefined}
          onDropFile={onDropFile ? editorDropFileHandler : undefined}
          fileDropTarget={fileDropTarget}
          bordered={bordered}
          onSubmit={onSubmit}
          submitKey={submitKey}
          readOnly={readOnly}
          {...restProps}
        />
      </div>
    ) : null;

    return (
      <>
        {isEditorReady ? null : (
          <div
            {...(canDropFile && !readOnly ? { [FILE_DROP_TARGET_ATTRIBUTE]: "" } : {})}
            className={cn(
              "relative paperclip-mdxeditor-scope",
              ANALYTICS_MASK_CLASS,
              bordered ? "rounded-md border border-border bg-transparent" : "bg-transparent",
              className,
            )}
          >
            <textarea
              ref={fallbackRef}
              aria-label={ariaLabel ?? "editable markdown"}
              data-testid="lazy-markdown-editor-fallback"
              data-placeholder={placeholder ?? ""}
              value={value}
              placeholder={placeholder}
              readOnly={readOnly}
              rows={1}
              onPointerDown={() => {
                if (!readOnly) startLoading();
              }}
              onFocus={() => {
                focusedFallbackRef.current = true;
                if (!readOnly) startLoading();
              }}
              onBlur={() => {
                focusedFallbackRef.current = false;
                pendingFocusRef.current = false;
                onBlur?.();
              }}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                if (pendingUpgradeRef.current && loadedEditor) {
                  applyLoadedEditor(loadedEditor);
                }
                showReadyEditor();
              }}
              onChange={(event) => {
                if (readOnly) return;
                onChange(event.target.value);
                startLoading();
              }}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              onPaste={(event) => {
                if (readOnly) return;
                const pastedText = event.clipboardData?.getData("text/plain");
                if (!pastedText) return;
                const textarea = event.currentTarget;
                const next = applyTextareaPasteLink(
                  {
                    value,
                    selectionStart: textarea.selectionStart ?? value.length,
                    selectionEnd: textarea.selectionEnd ?? value.length,
                  },
                  pastedText,
                );
                if (!next) return;
                event.preventDefault();
                onChange(next.value);
                startLoading();
                requestAnimationFrame(() => {
                  if (fallbackRef.current) {
                    fallbackRef.current.setSelectionRange(next.selectionStart, next.selectionEnd);
                  }
                });
              }}
              onKeyDown={(event) => {
                if (readOnly) return;
                if (onSubmit && isSubmitKeyEvent(event, submitKey, composingRef.current)) {
                  event.preventDefault();
                  event.stopPropagation();
                  onSubmit();
                  return;
                }
                const textarea = event.currentTarget;
                const next = applyTextareaListKeyDown(
                  {
                    value,
                    selectionStart: textarea.selectionStart ?? value.length,
                    selectionEnd: textarea.selectionEnd ?? value.length,
                  },
                  {
                    key: event.key,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                    ctrlKey: event.ctrlKey,
                    altKey: event.altKey,
                    isComposing: composingRef.current || event.nativeEvent.isComposing,
                    keyCode: event.keyCode,
                  },
                  { submitKey },
                );
                if (!next) return;
                event.preventDefault();
                onChange(next.value);
                requestAnimationFrame(() => {
                  if (fallbackRef.current) {
                    fallbackRef.current.setSelectionRange(next.selectionStart, next.selectionEnd);
                  }
                });
              }}
              className={cn(
                "block w-full resize-none border-0 bg-transparent text-foreground placeholder:text-muted-foreground outline-none",
                bordered ? "min-h-(--sz-12rem) px-3 py-2 text-sm" : "px-1 py-1 text-sm",
                contentClassName,
              )}
            />
          </div>
        )}
        {richEditor}
        {uploadErrorNotice}
      </>
    );
  },
);
