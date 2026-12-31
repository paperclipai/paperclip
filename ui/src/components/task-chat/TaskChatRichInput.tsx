import { useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Plus } from "lucide-react";
import {
  LazyMarkdownEditor,
  type MarkdownEditorRef,
  type MentionOption,
} from "@/components/LazyMarkdownEditor";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { taskChatComposerPaddingClass } from "./composer-surface";
import { useTaskChatComposerTakeoverActions } from "./TaskChatComposerTakeoverContext";

interface TaskChatRichInputProps {
  /** The plain text field's id. */
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  imagePreviewHandler?: (src: string) => Promise<string>;
  imageUploadHandler?: (file: File) => Promise<string>;
  mentions?: MentionOption[];
  disabled?: boolean;
  autoFocus?: boolean;
  onSubmit?: () => void;
  onUploadingChange?: (uploading: boolean) => void;
  ariaLabelledBy?: string;
  testId?: string;
  attachAriaLabel?: string;
  showImageAttachControls?: boolean;
  questionAnswer?: boolean;
  plainText?: boolean;
  /**
   * The actions of a field that has the message box's place. The surrounding
   * surface then owns the background and padding.
   */
  footer?: ReactNode;
  /** Shown between the text and the footer. */
  error?: string | null;
}

/** Composer-grade rich text field for takeover answers and revision notes. */
export function TaskChatRichInput({
  id,
  value,
  onChange,
  placeholder,
  imageUploadHandler,
  imagePreviewHandler,
  mentions,
  disabled = false,
  autoFocus = false,
  onSubmit,
  onUploadingChange,
  ariaLabelledBy,
  testId = "task-chat-rich-input",
  attachAriaLabel = "Attach image",
  showImageAttachControls = false,
  questionAnswer = false,
  plainText = false,
  footer,
  error,
}: TaskChatRichInputProps) {
  const mobile = useTaskChatComposerTakeoverActions()?.mobile ?? false;
  const editorRef = useRef<MarkdownEditorRef>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadCountRef = useRef(0);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Defer mounting MarkdownEditor for untouched empty fields without autoFocus.
  // Non-empty saved drafts mount eagerly so rich markdown renders and clicks
  // land at the exact caret position instead of jumping to rootEnd.
  // A field with a footer gets focus as it mounts. Replacing its text box after
  // that would drop the focus for a frame, and a phone's keyboard with it.
  const shouldLazyMount = !autoFocus && value.length === 0 && footer === undefined;
  const [editorMounted, setEditorMounted] = useState(() => !shouldLazyMount);
  const [focusOnMount, setFocusOnMount] = useState(false);

  useEffect(() => {
    if (!shouldLazyMount && !editorMounted) {
      setEditorMounted(true);
    }
  }, [editorMounted, shouldLazyMount]);

  useEffect(() => {
    if (!editorMounted) return;
    if (!autoFocus && !focusOnMount) return;
    const frame = requestAnimationFrame(() => {
      editorRef.current?.focus();
      setFocusOnMount(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, editorMounted, focusOnMount]);

  function activateEditor() {
    if (disabled) return;
    setFocusOnMount(true);
    setEditorMounted(true);
  }

  function updateUploading(next: boolean) {
    setUploading(next);
    onUploadingChange?.(next);
  }

  async function uploadImage(file: File): Promise<string> {
    if (!imageUploadHandler) throw new Error("Image uploads are unavailable.");
    uploadCountRef.current += 1;
    updateUploading(true);
    setUploadError(null);
    try {
      return await imageUploadHandler(file);
    } catch (error) {
      setUploadError(
        error instanceof Error
          ? error.message
          : "The image could not be uploaded.",
      );
      throw error;
    } finally {
      uploadCountRef.current = Math.max(0, uploadCountRef.current - 1);
      if (uploadCountRef.current === 0) updateUploading(false);
    }
  }

  async function chooseImage(file: File | null) {
    if (!file) return;
    try {
      const url = await uploadImage(file);
      const alt = (file.name || "image").replace(/[[\]]/g, "\\$&");
      const markdown = `\n\n![${alt}](${url})\n\n`;
      if (editorRef.current) {
        editorRef.current.insertMarkdown(markdown);
      } else {
        const nextValue = `${latestValueRef.current}${markdown}`;
        latestValueRef.current = nextValue;
        onChange(nextValue);
        setFocusOnMount(true);
        setEditorMounted(true);
      }
    } catch {
      // uploadImage owns the visible error state.
    }
  }

  function handlePlaceholderDragOver(event: React.DragEvent<HTMLTextAreaElement>) {
    if (!imageUploadHandler || disabled) return;
    const items = event.dataTransfer?.items;
    const hasImage = items
      ? Array.from(items).some((item) => item.kind === "file" && item.type.startsWith("image/"))
      : Array.from(event.dataTransfer?.files ?? []).some((file) => file.type.startsWith("image/"));
    if (hasImage) {
      event.preventDefault();
    }
  }

  function handlePlaceholderDrop(event: React.DragEvent<HTMLTextAreaElement>) {
    if (!imageUploadHandler || disabled) return;
    const imageFiles = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (imageFiles.length === 0) return;
    event.preventDefault();
    void (async () => {
      for (const file of imageFiles) {
        await chooseImage(file);
      }
    })();
  }

  const bare = footer !== undefined;
  const bareTextClass = cn(
    "max-h-(--tc-composer-editor-max-height)",
    mobile ? "min-h-6 text-base" : "min-h-(--sz-48px) text-sm",
  );
  const errorNotice = error ? (
    <p className="mt-1 text-xs text-destructive" role="alert">{error}</p>
  ) : null;
  const footerRowClass = cn("flex min-w-0 flex-wrap items-center gap-1", mobile ? "mt-1" : "mt-2");

  if (plainText) {
    const field = <Textarea id={id} aria-labelledby={ariaLabelledBy} data-testid={testId} value={value}
      rows={bare ? 1 : undefined}
      className={bare ? cn("resize-none rounded-none border-0 bg-transparent p-0 shadow-none focus-visible:ring-0 dark:bg-transparent", bareTextClass) : undefined}
      autoFocus={autoFocus} disabled={disabled} placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onSubmit?.();
        }
      }} />;
    return bare ? <>{field}{errorNotice}<div className={footerRowClass}>{footer}</div></> : field;
  }
  const contentHeightClass = questionAnswer ? "min-h-(--sz-48px)" : "min-h-(--sz-72px)";
  const showAttach = Boolean(imageUploadHandler && (questionAnswer || showImageAttachControls));
  return (
    <div
      className={cn(
        !bare && "rounded-md bg-muted/35",
        !bare && (questionAnswer ? taskChatComposerPaddingClass(mobile) : "px-3 py-2"),
      )}
      role="group"
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      data-question-answer={(questionAnswer && !bare) || undefined}
      onClick={(event) => {
        if (editorMounted || disabled) return;
        const target = event.target;
        if (target instanceof Element && target.closest("button, input")) return;
        activateEditor();
      }}
    >
      {editorMounted ? (
        <LazyMarkdownEditor
          ref={editorRef}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          imagePreviewHandler={imagePreviewHandler}
          imageUploadHandler={imageUploadHandler ? uploadImage : undefined}
          mentions={mentions}
          readOnly={disabled}
          onSubmit={onSubmit}
          bordered={false}
          contentClassName={cn(
            "overflow-y-auto px-0 py-0 scrollbar-auto-hide",
            bare ? bareTextClass : cn("max-h-(--sz-28dvh) text-sm", contentHeightClass),
          )}
        />
      ) : (
        <textarea
          aria-labelledby={ariaLabelledBy}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          rows={bare ? 1 : 2}
          className={cn(
            "block w-full resize-none border-0 bg-transparent px-0 py-0 text-foreground placeholder:text-muted-foreground outline-none overflow-y-auto scrollbar-auto-hide disabled:cursor-not-allowed disabled:opacity-50",
            bare ? bareTextClass : cn("max-h-(--sz-28dvh) text-sm", contentHeightClass),
          )}
          onFocus={() => activateEditor()}
          onChange={(event) => {
            onChange(event.target.value);
            activateEditor();
          }}
          onDragOver={handlePlaceholderDragOver}
          onDrop={handlePlaceholderDrop}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSubmit?.();
            }
          }}
        />
      )}
      {bare ? errorNotice : null}
      {bare || showAttach ? (
        <div className={bare ? footerRowClass : cn("flex", questionAnswer ? "mt-2" : "mt-1")}>
          {showAttach ? <><input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              void chooseImage(event.target.files?.[0] ?? null);
              event.target.value = "";
            }}
          />
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={cn(
              "size-8 text-muted-foreground hover:text-foreground dark:hover:bg-accent",
              bare ? cn("-ml-2 mr-1", mobile && "size-11") : !questionAnswer && "-ml-3",
            )}
            aria-label={attachAriaLabel}
            title="Attach image"
            disabled={disabled || uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? (
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
            ) : (
              <Plus aria-hidden className="size-4" />
            )}
          </Button></> : null}
          {footer}
        </div>
      ) : null}
      {uploadError ? (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {uploadError}
        </p>
      ) : null}
    </div>
  );
}
