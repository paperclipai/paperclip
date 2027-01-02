import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { AlignCenter, AlignLeft, AlignRight, Captions, Maximize2, Trash2 } from "lucide-react";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { RecordUnresolvedImagePlaceholder } from "@/components/records/RecordUnresolvedImagePlaceholder";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useDocumentEditorEnvironment } from "../document-editor-context";

const ALIGNMENTS = [
  ["left", "Align left", AlignLeft],
  ["center", "Align center", AlignCenter],
  ["right", "Align right", AlignRight],
] as const;
const MIN_WIDTH = 80;
const PAGE_WIDTH = 720;

function MediaToolbar({ node, updateAttributes, deleteNode }: Pick<NodeViewProps, "node" | "updateAttributes" | "deleteNode">) {
  const isImage = node.type.name === "image";
  const field = isImage ? "alt" : "title";
  return (
    <span className="document-media-toolbar" contentEditable={false}>
      {ALIGNMENTS.map(([align, label, Icon]) => {
        const isActive = (node.attrs.align ?? "left") === align;
        return (
          <Button
            key={align}
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            title={label}
            aria-pressed={isActive}
            className={cn(isActive && "bg-selected")}
            onClick={() => updateAttributes({ align: align === "left" ? null : align })}
          >
            <Icon aria-hidden />
          </Button>
        );
      })}
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Description" title="Description">
            <Captions aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="space-y-2 p-3">
          <Label htmlFor={`media-${field}`}>Description</Label>
          <Input
            id={`media-${field}`}
            defaultValue={node.attrs[field] ?? ""}
            placeholder="What this shows"
            onBlur={(event) => updateAttributes({ [field]: event.target.value.trim() || (isImage ? "" : null) })}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
        </PopoverContent>
      </Popover>
      <Button type="button" variant="ghost" size="icon-xs" aria-label="Delete" title="Delete" onClick={deleteNode}>
        <Trash2 aria-hidden />
      </Button>
    </span>
  );
}

export function MediaView(props: NodeViewProps) {
  const { node, selected, updateAttributes } = props;
  const { isEditable, openImage, resolveMediaSource } = useDocumentEditorEnvironment();
  const frameRef = useRef<HTMLSpanElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const isImage = node.type.name === "image";
  const width = draftWidth ?? (Number(node.attrs.width) || null);
  const source = resolveMediaSource(String(node.attrs.src));
  const previewWidth = (Number(node.attrs.width) || PAGE_WIDTH) * window.devicePixelRatio;

  const showImage = () => {
    if (imageRef.current) openImage?.(imageRef.current, openButtonRef.current ?? undefined);
  };

  const startResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const frame = frameRef.current;
    if (!frame) return;
    const startX = event.clientX;
    const startWidth = frame.getBoundingClientRect().width;
    const limit = frame.closest(".ProseMirror")?.getBoundingClientRect().width ?? startWidth;
    let next = startWidth;
    const move = (moved: PointerEvent) => {
      next = Math.round(Math.min(limit, Math.max(MIN_WIDTH, startWidth + moved.clientX - startX)));
      setDraftWidth(next);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      setDraftWidth(null);
      updateAttributes({ width: String(next) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  return (
    <NodeViewWrapper
      as={isImage ? "span" : "div"}
      className="document-media"
      data-align={node.attrs.align ?? undefined}
      data-selected={selected || undefined}
    >
      <span ref={frameRef} className="document-media-frame" style={width ? { width } : undefined}>
        {source === null ? (
          <RecordUnresolvedImagePlaceholder
            src={String(node.attrs.src)}
            alt={String(node.attrs.alt ?? "")}
            title={node.attrs.title ?? undefined}
          />
        ) : isImage ? (
          <img
            ref={imageRef}
            src={withArtifactThumbnailSize(source, previewWidth) ?? undefined}
            loading="lazy"
            decoding="async"
            alt={node.attrs.alt}
            title={node.attrs.title ?? undefined}
            draggable={isEditable}
            data-drag-handle
            data-opens={(openImage && !isEditable) || undefined}
            onClick={isEditable ? undefined : showImage}
            onDoubleClick={isEditable ? showImage : undefined}
          />
        ) : (
          <video src={source} title={node.attrs.title ?? undefined} controls preload="none" />
        )}
        {isImage && source !== null && openImage ? (
          <Button
            ref={openButtonRef}
            type="button"
            variant="secondary"
            size="icon-xs"
            className="document-media-open"
            contentEditable={false}
            aria-label={node.attrs.alt ? `Open image: ${node.attrs.alt}` : "Open image"}
            title="Open image"
            onClick={showImage}
          >
            <Maximize2 aria-hidden />
          </Button>
        ) : null}
        {isEditable && selected ? (
          <>
            <MediaToolbar {...props} />
            <span
              className="document-media-resize"
              role="separator"
              aria-label="Resize"
              aria-orientation="vertical"
              onPointerDown={startResize}
            />
          </>
        ) : null}
      </span>
    </NodeViewWrapper>
  );
}
