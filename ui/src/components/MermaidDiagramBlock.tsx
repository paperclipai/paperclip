import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { cn } from "../lib/utils";
import { ImageGalleryModal, type GalleryMediaItem } from "./ImageGalleryModal";

let mermaidLoaderPromise: Promise<typeof import("mermaid").default> | null = null;

function loadMermaid() {
  if (!mermaidLoaderPromise) {
    mermaidLoaderPromise = import("mermaid").then((module) => module.default);
  }
  return mermaidLoaderPromise;
}

export function MermaidDiagramBlock({ source, darkMode }: { source: string; darkMode: boolean }) {
  const renderId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    setSvg(null);
    setError(null);
    setGalleryOpen(false);

    loadMermaid()
      .then(async (mermaid) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: darkMode ? "dark" : "default",
          fontFamily: "inherit",
          suppressErrorRendering: true,
        });
        const rendered = await mermaid.render(`paperclip-mermaid-${renderId}`, source);
        if (!active) return;
        setSvg(rendered.svg);
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Failed to render Mermaid diagram.";
        setError(message);
      });

    return () => {
      active = false;
    };
  }, [darkMode, renderId, source]);

  const galleryItem = useMemo<GalleryMediaItem>(
    () => ({
      id: `mermaid-${renderId}`,
      contentPath: "",
      contentType: "image/svg+xml",
      originalFilename: "Mermaid diagram",
      zoomable: true,
    }),
    [renderId],
  );

  const handleOpenGallery = useCallback(() => {
    if (!svg) return;
    setGalleryOpen(true);
  }, [svg]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      handleOpenGallery();
    },
    [handleOpenGallery],
  );

  const renderGalleryDiagram = useCallback(() => {
    if (!svg) return null;
    return (
      <div
        data-gallery-content
        data-testid="mermaid-gallery-diagram"
        className="paperclip-mermaid-gallery"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }, [svg]);

  if (!svg) {
    return (
      <div className="paperclip-mermaid">
        <p className={cn("paperclip-mermaid-status", error && "paperclip-mermaid-status-error")}>
          {error ? `Unable to render Mermaid diagram: ${error}` : "Rendering Mermaid diagram..."}
        </p>
        <pre className="paperclip-mermaid-source">
          <code className="language-mermaid">{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <>
      <div
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-label="Expand Mermaid diagram"
        title="Click to expand and zoom"
        className="paperclip-mermaid paperclip-mermaid-interactive group relative cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={handleOpenGallery}
        onKeyDown={handleKeyDown}
      >
        <span aria-hidden="true" className="paperclip-mermaid-expand-hint">
          <Maximize2 className="h-3.5 w-3.5" />
        </span>
        <div dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
      {galleryOpen ? (
        <ImageGalleryModal
          items={[galleryItem]}
          initialIndex={0}
          open={galleryOpen}
          onOpenChange={setGalleryOpen}
          returnFocusRef={triggerRef}
          renderContent={renderGalleryDiagram}
          title="Mermaid diagram"
        />
      ) : null}
    </>
  );
}
