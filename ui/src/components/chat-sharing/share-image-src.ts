import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";

/**
 * Sources for the images inside a shared message, at the size they are shown.
 * A message can hold an image at `/api/attachments/<id>/content`; without a
 * size the browser downloads the whole file for a small picture.
 *
 * Both are module constants so that the markdown renderer gets the same
 * function on every render.
 */

/** The preview in the share form: a narrow, short, scrolling panel. */
export const resolveExcerptImageSrc = (src: string): string => withArtifactThumbnailSize(src, 512) ?? src;

/** Shared messages on their page and in a conversation between people: as wide as a chat message. */
export const resolveSharedMessageImageSrc = (src: string): string => withArtifactThumbnailSize(src, 1024) ?? src;
