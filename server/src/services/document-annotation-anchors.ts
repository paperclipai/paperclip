import {
  anchorSnapshotToSelector,
  locateDocumentSuggestion,
  remapDocumentAnchor,
  verifyDocumentAnchorSelector,
  type CreateDocumentAnnotationThread,
  type DocumentAnnotationAnchorSnapshot,
  type DocumentAnnotationThread,
  type DocumentSuggestionPatch,
  type DocumentSuggestionPatchInput,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

function suggestionAnchor(patch: DocumentSuggestionPatch): DocumentAnnotationAnchorSnapshot {
  return {
    selectedText: patch.original,
    prefixText: patch.prefix,
    suffixText: patch.suffix,
    normalizedStart: 0,
    normalizedEnd: 0,
    markdownStart: patch.start,
    markdownEnd: patch.start + patch.original.length,
  };
}

export function threadAnchorSnapshot(
  thread: Pick<
    DocumentAnnotationThread,
    | "selectedText"
    | "prefixText"
    | "suffixText"
    | "normalizedStart"
    | "normalizedEnd"
    | "markdownStart"
    | "markdownEnd"
  >,
): DocumentAnnotationAnchorSnapshot {
  return {
    selectedText: thread.selectedText,
    prefixText: thread.prefixText,
    suffixText: thread.suffixText,
    normalizedStart: thread.normalizedStart,
    normalizedEnd: thread.normalizedEnd,
    markdownStart: thread.markdownStart,
    markdownEnd: thread.markdownEnd,
  };
}

export function placeSuggestion(markdown: string, input: DocumentSuggestionPatchInput) {
  const located = locateDocumentSuggestion(markdown, input);
  if (!located.ok) {
    throw unprocessable(
      located.reason === "missing"
        ? "The original text of this suggestion, with the text around it, is not in the current document revision"
        : "The original text of this suggestion appears more than once. Add prefix or suffix text",
      { reason: located.reason },
    );
  }
  const anchor = suggestionAnchor(located.patch);
  return { ...anchor, suggestion: located.patch, anchorSelector: anchorSnapshotToSelector(anchor) };
}

export function placeNewThread(markdown: string, input: CreateDocumentAnnotationThread) {
  const kind = input.kind ?? "comment";
  if (kind === "suggestion") return { kind, ...placeSuggestion(markdown, input.suggestion!) };
  if (kind === "document") {
    const anchor: DocumentAnnotationAnchorSnapshot = {
      selectedText: "",
      prefixText: "",
      suffixText: "",
      normalizedStart: 0,
      normalizedEnd: 0,
      markdownStart: 0,
      markdownEnd: 0,
    };
    return { kind, ...anchor, suggestion: null, anchorSelector: anchorSnapshotToSelector(anchor) };
  }
  const verification = verifyDocumentAnchorSelector({ markdown, selector: input.selector! });
  if (!verification.ok || !verification.anchor) {
    throw unprocessable("Annotation anchor does not match the current document revision", {
      reason: verification.reason,
    });
  }
  return { kind, ...verification.anchor, suggestion: null, anchorSelector: input.selector! };
}

export function remapThreadAnchor(thread: DocumentAnnotationThread, nextMarkdown: string) {
  const previousAnchor = threadAnchorSnapshot(thread);
  if (thread.kind === "document") {
    return {
      previousAnchor,
      nextAnchor: previousAnchor,
      suggestion: null,
      anchorState: "active" as const,
      anchorConfidence: "exact" as const,
      failureReason: null,
    };
  }
  if (thread.kind === "suggestion" && thread.suggestion) {
    const located = locateDocumentSuggestion(nextMarkdown, thread.suggestion);
    return {
      previousAnchor,
      nextAnchor: located.ok ? suggestionAnchor(located.patch) : null,
      suggestion: located.ok ? located.patch : thread.suggestion,
      anchorState: located.ok ? ("active" as const) : ("orphaned" as const),
      anchorConfidence: located.ok ? ("exact" as const) : ("missing" as const),
      failureReason: located.ok ? null : located.reason,
    };
  }
  const remap = remapDocumentAnchor({ previousAnchor, nextMarkdown });
  return {
    previousAnchor,
    nextAnchor: remap.anchor,
    suggestion: null,
    anchorState: remap.anchorState,
    anchorConfidence: remap.confidence,
    failureReason: remap.anchor ? null : remap.reason,
  };
}
