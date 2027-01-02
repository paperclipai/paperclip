import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ImageGalleryModal, type GalleryMediaItem } from "@/components/ImageGalleryModal";
import { stripArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";

interface DocumentImageGalleryInput {
  containerRef: RefObject<HTMLElement | null>;
  imageSelector: string;
  documentKey: string;
  revisionId?: string;
  documentIssueId?: string;
  currentIssueId?: string;
  isolateUrl?: boolean;
}

function toGalleryItems(images: HTMLImageElement[]): GalleryMediaItem[] {
  return images.map((element, index) => ({
    id: String(index),
    contentPath: stripArtifactThumbnailSize(element.getAttribute("src")!),
    downloadPath: stripArtifactThumbnailSize(element.getAttribute("src")!),
    contentType: "image/*",
    originalFilename: element.alt || `Image ${index + 1}`,
  }));
}

export function useDocumentImageGallery({
  containerRef,
  imageSelector,
  documentKey,
  revisionId,
  documentIssueId,
  currentIssueId,
  isolateUrl = false,
}: DocumentImageGalleryInput) {
  const location = useLocation();
  const navigate = useNavigate();
  const locationRef = useRef(location);
  locationRef.current = location;
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [items, setItems] = useState<GalleryMediaItem[]>([]);
  const [localImage, setLocalImage] = useState<number | undefined>(undefined);

  const readTarget = useCallback((hash: string) => {
    const target = parseDocumentAnnotationHash(hash);
    return target?.documentKey === documentKey
      && target.revisionId === revisionId
      && (target.documentIssueId ?? currentIssueId) === (documentIssueId ?? currentIssueId)
      ? target
      : null;
  }, [currentIssueId, documentIssueId, documentKey, revisionId]);
  const image = isolateUrl ? localImage : readTarget(location.hash)?.image;

  useEffect(() => {
    setLocalImage(undefined);
  }, [documentKey, revisionId, documentIssueId, isolateUrl]);

  const readImages = useCallback(
    () => Array.from(containerRef.current?.querySelectorAll<HTMLImageElement>(imageSelector) ?? [])
      .filter((element) => Boolean(element.getAttribute("src"))),
    [containerRef, imageSelector],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!image || !container) return;
    let signature: string | null = null;
    const read = () => {
      const images = readImages();
      const nextSignature = JSON.stringify(images.map((element) => [element.getAttribute("src"), element.alt]));
      if (nextSignature === signature) return;
      signature = nextSignature;
      setItems(toGalleryItems(images));
      if (!returnFocusRef.current?.isConnected) returnFocusRef.current = images[image - 1] ?? null;
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "alt"] });
    return () => observer.disconnect();
  }, [containerRef, image, readImages]);

  const updateImage = useCallback((index?: number) => {
    const nextImage = index === undefined ? undefined : index + 1;
    if (isolateUrl) {
      setLocalImage(nextImage);
      return;
    }
    const current = locationRef.current;
    const target = readTarget(current.hash);
    const hash = buildDocumentAnnotationHash({
      ...(target ?? { documentKey, threadId: null, commentId: null }),
      revisionId,
      documentIssueId: target ? target.documentIssueId : documentIssueId,
      image: nextImage,
    });
    navigate({ pathname: current.pathname, search: current.search, hash }, { replace: true, state: current.state });
  }, [documentIssueId, documentKey, isolateUrl, navigate, readTarget, revisionId]);

  const openImage = useCallback((element: HTMLImageElement, returnFocusTo: HTMLElement = element) => {
    const index = readImages().indexOf(element);
    if (index < 0) return;
    returnFocusRef.current = returnFocusTo;
    updateImage(index);
  }, [readImages, updateImage]);

  const gallery = (
    <ImageGalleryModal
      items={items}
      initialIndex={(image ?? 1) - 1}
      open={Boolean(image && image <= items.length)}
      onIndexChange={updateImage}
      onOpenChange={(open) => {
        if (!open) updateImage();
      }}
      returnFocusRef={returnFocusRef}
    />
  );

  return { gallery, openImage };
}
