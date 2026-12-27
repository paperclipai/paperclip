import { ImageOff } from "lucide-react";

export function RecordUnresolvedImagePlaceholder({
  src,
  alt,
  title,
}: {
  src: string;
  alt: string;
  title?: string;
}) {
  return (
    <span
      data-unresolved-markdown-image="true"
      data-unresolved-markdown-image-src={src}
      title={title}
      className="my-2 flex items-start gap-2.5 rounded-md border border-dashed border-border/80 bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground"
    >
      <ImageOff className="mt-0.5 size-4 shrink-0 text-muted-foreground/80" aria-hidden="true" />
      <span className="min-w-0 flex-1 space-y-0.5">
        {alt.trim() ? (
          <span className="block font-medium text-foreground/85">{alt}</span>
        ) : null}
        <span className="block truncate font-mono text-xs text-muted-foreground">
          {src}
        </span>
        <span className="block text-xs text-muted-foreground/80">
          Relative image path — attach a matching image or link an asset record to preview.
        </span>
      </span>
    </span>
  );
}
