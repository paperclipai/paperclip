import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

const loadMarkdownEditor = () =>
  import("@/components/MarkdownEditor").then((module) => ({ default: module.MarkdownEditor }));

const LazyMarkdownEditor = lazy(loadMarkdownEditor);

export function preloadMarkdownEditor(): void {
  void loadMarkdownEditor();
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".svg"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".ogg"]);
const PDF_EXTENSIONS = new Set([".pdf"]);

export type InstructionFileViewKind = "markdown" | "text" | "image" | "video" | "audio" | "pdf" | "binary";
export type InstructionViewMode = "raw" | "edit" | "source";

function fileExtension(pathValue: string): string {
  const filename = pathValue.split("/").at(-1) ?? pathValue;
  const dotIndex = filename.lastIndexOf(".");
  return dotIndex >= 0 ? filename.slice(dotIndex).toLowerCase() : "";
}

export function isImageInstructionFile(pathValue: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(pathValue));
}

export function isSvgInstructionFile(pathValue: string): boolean {
  return fileExtension(pathValue) === ".svg";
}

export function classifyInstructionFile(input: {
  path: string;
  binary?: boolean;
  markdown?: boolean;
  allowMediaPreview?: boolean;
}): InstructionFileViewKind {
  const ext = fileExtension(input.path);
  if (input.allowMediaPreview !== false) {
    if (IMAGE_EXTENSIONS.has(ext)) return "image";
    if (VIDEO_EXTENSIONS.has(ext)) return "video";
    if (AUDIO_EXTENSIONS.has(ext)) return "audio";
    if (PDF_EXTENSIONS.has(ext)) return "pdf";
  }
  if (input.binary) return "binary";
  if (input.markdown ?? ext === ".md") return "markdown";
  return "text";
}

function formatByteSize(bytes?: number): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isInteractiveClickTarget(target: EventTarget | null, container: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest("a, button, input, textarea, select, [role='button'], .paperclip-mention-chip");
  return Boolean(interactive && interactive !== container);
}

export interface AgentInstructionFileViewProps {
  filePath: string;
  kind: InstructionFileViewKind;
  mode: InstructionViewMode;
  value: string;
  size?: number;
  rawUrl: string;
  downloadUrl: string;
  autoFocus?: boolean;
  editorSkeleton: ReactNode;
  onEnterEdit: () => void;
  onEditorInteract: () => void;
  onMarkdownChange: (next: string) => void;
  onTextChange: (next: string) => void;
  onUploadImage?: (file: File) => Promise<string>;
  resolveRelativeAssetUrl?: (relativePath: string) => string;
}

function resolveBundleRelativePath(currentFilePath: string, assetSrc: string): string | null {
  const trimmed = assetSrc.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(trimmed)) return null;
  const cleanSrc = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!cleanSrc) return null;
  let decodedSrc: string;
  try {
    decodedSrc = decodeURIComponent(cleanSrc);
  } catch {
    return null;
  }
  if (!decodedSrc || decodedSrc.startsWith("/") || decodedSrc.includes("\\") || decodedSrc.includes("\0")) {
    return null;
  }
  const baseSegments = currentFilePath.split("/").slice(0, -1);
  for (const segment of decodedSrc.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (baseSegments.length === 0) return null;
      baseSegments.pop();
    } else {
      baseSegments.push(segment);
    }
  }
  return baseSegments.length > 0 ? baseSegments.join("/") : null;
}

export function AgentInstructionFileView({
  filePath,
  kind,
  mode,
  value,
  size,
  rawUrl,
  downloadUrl,
  autoFocus = false,
  editorSkeleton,
  onEnterEdit,
  onEditorInteract,
  onMarkdownChange,
  onTextChange,
  onUploadImage,
  resolveRelativeAssetUrl,
}: AgentInstructionFileViewProps) {
  const resolveImageSrc = useMemo(
    () =>
      resolveRelativeAssetUrl
        ? (src: string) => {
            const relativePath = resolveBundleRelativePath(filePath, src);
            return relativePath ? resolveRelativeAssetUrl(relativePath) : null;
          }
        : undefined,
    [filePath, resolveRelativeAssetUrl],
  );
  const imagePreviewHandler = useMemo(
    () =>
      resolveImageSrc
        ? async (src: string) => resolveImageSrc(src) ?? src
        : undefined,
    [resolveImageSrc],
  );
  const [imageError, setImageError] = useState(false);
  useEffect(() => {
    setImageError(false);
  }, [filePath, rawUrl]);

  const sizeLabel = formatByteSize(size);
  const svgEditable = kind === "image" && isSvgInstructionFile(filePath) && mode === "edit";

  if (kind === "image" && !svgEditable) {
    return (
      <div className="space-y-4 px-(--agent-identity-panel-gap) py-5" data-testid="instructions-image-preview">
        {imageError ? (
          <p className="text-sm text-muted-foreground">
            Unable to preview this image in the browser. Download it to inspect its contents.
          </p>
        ) : (
          <div className="flex min-h-60 items-center justify-center rounded-md border border-border bg-background/60 p-4">
            <img
              src={rawUrl}
              alt={filePath}
              className="max-h-96 max-w-full rounded object-contain"
              onError={() => setImageError(true)}
            />
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{sizeLabel ? `${filePath} · ${sizeLabel}` : filePath}</span>
          <a
            className="inline-flex items-center gap-1.5 text-sm text-primary underline underline-offset-2"
            href={downloadUrl}
            download
          >
            <Download className="size-3.5" aria-hidden />
            Download {filePath}
          </a>
        </div>
      </div>
    );
  }

  if (kind === "video") {
    return (
      <div className="space-y-4 px-(--agent-identity-panel-gap) py-5" data-testid="instructions-video-preview">
        <div className="flex items-center justify-center rounded-md border border-border bg-background/60 p-4">
          <video controls src={rawUrl} className="max-h-96 max-w-full rounded" />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{sizeLabel ? `${filePath} · ${sizeLabel}` : filePath}</span>
          <a
            className="inline-flex items-center gap-1.5 text-sm text-primary underline underline-offset-2"
            href={downloadUrl}
            download
          >
            <Download className="size-3.5" aria-hidden />
            Download {filePath}
          </a>
        </div>
      </div>
    );
  }

  if (kind === "audio") {
    return (
      <div className="space-y-4 px-(--agent-identity-panel-gap) py-5" data-testid="instructions-audio-preview">
        <audio controls src={rawUrl} className="w-full max-w-md" />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{sizeLabel ? `${filePath} · ${sizeLabel}` : filePath}</span>
          <a
            className="inline-flex items-center gap-1.5 text-sm text-primary underline underline-offset-2"
            href={downloadUrl}
            download
          >
            <Download className="size-3.5" aria-hidden />
            Download {filePath}
          </a>
        </div>
      </div>
    );
  }

  if (kind === "pdf") {
    return (
      <div className="space-y-4 px-(--agent-identity-panel-gap) py-5" data-testid="instructions-pdf-preview">
        <iframe
          src={rawUrl}
          title={filePath}
          className="h-96 w-full rounded-md border border-border bg-background"
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{sizeLabel ? `${filePath} · ${sizeLabel}` : filePath}</span>
          <a
            className="inline-flex items-center gap-1.5 text-sm text-primary underline underline-offset-2"
            href={downloadUrl}
            download
          >
            <Download className="size-3.5" aria-hidden />
            Download {filePath}
          </a>
        </div>
      </div>
    );
  }

  if (kind === "binary") {
    return (
      <div className="space-y-3 px-(--agent-identity-panel-gap) py-5">
        <p className="text-sm text-muted-foreground">
          This file is preserved with the agent directory. Download it to view its contents.
        </p>
        <a className="text-sm text-primary underline" href={downloadUrl} download>
          Download {filePath}
        </a>
      </div>
    );
  }

  if (kind === "markdown" && mode !== "source") {
    if (mode === "edit") {
      return (
        <div
          data-testid="instructions-markdown-editor"
          className="agent-instruction-markdown-editor px-(--agent-identity-panel-gap) pb-(--agent-identity-panel-gap) pt-1"
          onPointerDownCapture={onEditorInteract}
          onKeyDownCapture={onEditorInteract}
          onInputCapture={onEditorInteract}
          onPasteCapture={onEditorInteract}
          onDropCapture={onEditorInteract}
        >
          <Suspense fallback={<div className="py-5">{editorSkeleton}</div>}>
            <LazyMarkdownEditor
              key={filePath}
              value={value}
              onChange={onMarkdownChange}
              ariaLabel="Instruction file editor"
              placeholder="Write instructions in Markdown… Type / to insert a skill"
              bordered={false}
              formattingToolbar
              imageUploadHandler={onUploadImage}
              imagePreviewHandler={imagePreviewHandler}
              className="min-h-(--sz-420px)"
              contentClassName="min-h-(--sz-420px)"
            />
          </Suspense>
        </div>
      );
    }

    return (
      <div
        role="button"
        tabIndex={0}
        aria-label={`Edit ${filePath} contents`}
        data-testid="instructions-markdown-preview"
        className="cursor-text outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onMouseEnter={preloadMarkdownEditor}
        onFocus={preloadMarkdownEditor}
        onClick={(event) => {
          if (isInteractiveClickTarget(event.target, event.currentTarget)) return;
          if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
          onEnterEdit();
        }}
        onKeyDown={(event) => {
          if (isInteractiveClickTarget(event.target, event.currentTarget)) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onEnterEdit();
          }
        }}
      >
        {value.trim() ? (
          <div className={cn("min-h-(--sz-420px) p-(--agent-identity-panel-gap)", ANALYTICS_MASK_CLASS)}>
            <MarkdownBody resolveImageSrc={resolveImageSrc}>{value}</MarkdownBody>
          </div>
        ) : (
          <p className="min-h-(--sz-420px) p-(--agent-identity-panel-gap) text-sm text-muted-foreground">
            This instruction file is empty.
          </p>
        )}
      </div>
    );
  }

  if (mode !== "raw") {
    return (
      <textarea
        aria-label="Instruction file editor"
        data-testid="instructions-text-editor"
        autoFocus={autoFocus}
        value={value}
        spellCheck={false}
        onChange={(event) => onTextChange(event.target.value)}
        className="block min-h-(--sz-420px) w-full field-sizing-content resize-none bg-transparent p-(--agent-identity-panel-gap) font-mono text-xs leading-5 whitespace-pre-wrap text-foreground outline-none"
        placeholder="File contents"
      />
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Edit ${filePath} contents`}
      className="cursor-text outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => onEnterEdit()}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onEnterEdit();
        }
      }}
    >
      {value.trim() ? (
        <pre
          data-testid="instructions-raw-source"
          className={cn(
            "block min-h-(--sz-420px) w-full overflow-x-auto p-(--agent-identity-panel-gap) font-mono text-xs leading-5 whitespace-pre-wrap break-words text-muted-foreground",
            ANALYTICS_MASK_CLASS,
          )}
        >
          {value}
        </pre>
      ) : (
        <p className="min-h-(--sz-420px) p-(--agent-identity-panel-gap) text-sm text-muted-foreground">
          This instruction file is empty.
        </p>
      )}
    </div>
  );
}
