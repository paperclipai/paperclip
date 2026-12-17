import { useEffect, useRef, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import {
  MarkdownEditor,
  type MarkdownEditorRef,
  type MentionOption,
} from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { taskChatComposerPaddingClass } from "./composer-surface";
import { useTaskChatComposerTakeoverActions } from "./TaskChatComposerTakeoverContext";

interface TaskChatRichInputProps {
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
}

/** Composer-grade rich text field for takeover answers and revision notes. */
export function TaskChatRichInput({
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
}: TaskChatRichInputProps) {
  const mobile = useTaskChatComposerTakeoverActions()?.mobile ?? false;
  const editorRef = useRef<MarkdownEditorRef>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadCountRef = useRef(0);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => editorRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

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
      editorRef.current?.insertMarkdown(`\n\n![${alt}](${url})\n\n`);
    } catch {
      // uploadImage owns the visible error state.
    }
  }

  if (plainText) {
    return <Textarea aria-labelledby={ariaLabelledBy} data-testid={testId} value={value}
      autoFocus={autoFocus} disabled={disabled} placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onSubmit?.();
        }
      }} />;
  }
  return (
    <div
      className={cn(
        "rounded-md bg-muted/35",
        questionAnswer ? taskChatComposerPaddingClass(mobile) : "px-3 py-2",
      )}
      role="group"
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      data-question-answer={questionAnswer || undefined}
    >
      <MarkdownEditor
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
          "max-h-(--sz-28dvh) overflow-y-auto px-0 py-0 text-sm scrollbar-auto-hide",
          questionAnswer ? "min-h-(--sz-48px)" : "min-h-(--sz-72px)",
        )}
      />
      {imageUploadHandler && (questionAnswer || showImageAttachControls) ? (
        <div className={cn("flex", questionAnswer ? "mt-2" : "mt-1")}>
          <input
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
              !questionAnswer && "-ml-3",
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
          </Button>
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
