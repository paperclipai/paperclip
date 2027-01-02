import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "../lib/utils";
import { withStyleNonce } from "../lib/content-security-policy";
import { ImageGalleryModal, type GalleryMediaItem } from "./ImageGalleryModal";

let mermaidLoaderPromise: Promise<typeof import("mermaid").default> | null = null;

function loadMermaid() {
  if (!mermaidLoaderPromise) {
    mermaidLoaderPromise = import("mermaid").then((module) => module.default);
  }
  return mermaidLoaderPromise;
}

export function MermaidDiagramBlock({
  source,
  darkMode,
  replayContent = "customer",
}: {
  source: string;
  darkMode: boolean;
  replayContent?: "customer" | "work";
}) {
  const renderId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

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
        // The diagram styles itself with a <style> element; the page policy
        // admits it only with the page nonce.
        setSvg(withStyleNonce(rendered.svg));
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

  const replayPrivacyClass =
    replayContent === "work" ? ANALYTICS_WORK_CONTENT_CLASS : ANALYTICS_MASK_CLASS;

  const renderGalleryDiagram = useCallback(() => {
    if (!svg) return null;
    return (
      <div
        data-gallery-content
        data-testid="mermaid-gallery-diagram"
        className={cn("paperclip-mermaid-gallery", replayPrivacyClass)}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }, [replayPrivacyClass, svg]);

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
      <button
        ref={triggerRef}
        type="button"
        aria-label="Expand Mermaid diagram"
        title="Click to expand and zoom"
        className="paperclip-mermaid paperclip-mermaid-interactive group relative block w-full text-left cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={handleOpenGallery}
      >
        <span aria-hidden="true" className="paperclip-mermaid-expand-hint">
          <Maximize2 className="h-3.5 w-3.5" />
        </span>
        <span className="block" dangerouslySetInnerHTML={{ __html: svg }} />
      </button>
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
