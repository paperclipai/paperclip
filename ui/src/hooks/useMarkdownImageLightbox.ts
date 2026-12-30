import { useCallback, useRef, useState } from "react";
import type { GalleryMediaItem } from "@/components/ImageGalleryModal";

interface LightboxState {
  items: GalleryMediaItem[];
  index: number;
}

function buildGalleryItem(src: string, alt: string | null | undefined, index: number): GalleryMediaItem {
  return {
    id: `${index}:${src}`,
    contentPath: src,
    downloadPath: src,
    contentType: "image/*",
    originalFilename: alt?.trim() || `Image ${index + 1}`,
  };
}

/**
 * Provides click-to-enlarge gallery state for inline images rendered by
 * MarkdownBody inside a container ref.
 */
export function useMarkdownImageLightbox() {
  const containerRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLImageElement | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const openImage = useCallback((src: string, element: HTMLImageElement) => {
    const images = Array.from(
      containerRef.current?.querySelectorAll<HTMLImageElement>(".paperclip-markdown img[src]") ?? [],
    ).filter((img) => Boolean(img.getAttribute("src")));

    const index = images.indexOf(element);
    returnFocusRef.current = element;

    if (index >= 0) {
      setLightbox({
        items: images.map((img, imgIndex) =>
          buildGalleryItem(img.getAttribute("src")!, img.alt, imgIndex),
        ),
        index,
      });
      return;
    }

    setLightbox({
      items: [buildGalleryItem(src, element.alt, 0)],
      index: 0,
    });
  }, []);

  const closeLightbox = useCallback(() => {
    setLightbox(null);
  }, []);

  return {
    containerRef,
    returnFocusRef,
    lightbox,
    openImage,
    closeLightbox,
  };
}
