import { createContext, useContext } from "react";
import type { MentionOption } from "@/components/MarkdownEditor";

export type UploadDocumentFile = (file: File) => Promise<string>;

export type OpenDocumentImage = (image: HTMLImageElement, returnFocusTo?: HTMLElement) => void;

export interface DocumentEditorEnvironment {
  isEditable: boolean;
  uploadFile: UploadDocumentFile | null;
  resolveMediaSource: (source: string) => string | null;
  openImage: OpenDocumentImage | null;
  mentions: readonly MentionOption[];
  openHref: (href: string) => void;
  resolveHref: (href: string) => string | null;
  headingHref: ((slug: string) => string) | null;
  reportError: (message: string) => void;
}

export const DocumentEditorContext = createContext<DocumentEditorEnvironment>({
  isEditable: false,
  uploadFile: null,
  resolveMediaSource: (source) => source,
  openImage: null,
  mentions: [],
  openHref: () => undefined,
  resolveHref: (href) => href,
  headingHref: null,
  reportError: () => undefined,
});

export function useDocumentEditorEnvironment(): DocumentEditorEnvironment {
  return useContext(DocumentEditorContext);
}
