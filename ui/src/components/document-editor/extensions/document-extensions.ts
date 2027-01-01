import type { Extensions } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { CodeBlockView } from "../nodes/CodeBlockView";
import { DateChipView, DropdownChipView, MentionChipView } from "../nodes/ChipViews";
import { RawBlockView, TableOfContentsView } from "../nodes/BlockViews";
import { MediaView } from "../nodes/MediaViews";
import { DocumentImage, DocumentVideo, RawBlock, TableOfContents, Toggle, ToggleSummary } from "../schema/block-nodes";
import { DocumentCodeBlock, documentSchemaExtensions } from "../schema/document-schema";
import { DateChip, DropdownChip, MentionChip } from "../schema/inline-nodes";
import { DocumentCollab } from "../live/collab";
import { DocumentRemoteCursors } from "../live/remote-cursors";
import { DocumentReview } from "../review/review-plugin";
import { DocumentClipboard } from "./clipboard";
import { DocumentCollapse } from "./collapse";
import { DocumentKeymap, type DocumentKeymapHandlers } from "./document-keymap";
import { PreservedSelection } from "./preserved-selection";
import { DocumentReferences } from "./references";
import { TriggerMenu, type TriggerMenuHandlers } from "./trigger-menu";

export interface DocumentExtensionHandlers {
  keymap: () => DocumentKeymapHandlers;
  trigger: () => TriggerMenuHandlers;
  onFiles: (files: File[], position?: number) => boolean;
  placeholder: () => string;
  taskPrefixes: () => readonly string[] | undefined;
}

export function createDocumentExtensions(handlers: DocumentExtensionHandlers): Extensions {
  return [
    ...documentSchemaExtensions({
      replacements: [
        DocumentCodeBlock.extend({ addNodeView: () => ReactNodeViewRenderer(CodeBlockView) }),
        DateChip.extend({ addNodeView: () => ReactNodeViewRenderer(DateChipView) }),
        DropdownChip.extend({ addNodeView: () => ReactNodeViewRenderer(DropdownChipView) }),
        MentionChip.extend({ addNodeView: () => ReactNodeViewRenderer(MentionChipView) }),
        DocumentImage.extend({ addNodeView: () => ReactNodeViewRenderer(MediaView) }),
        DocumentVideo.extend({ addNodeView: () => ReactNodeViewRenderer(MediaView) }),
        TableOfContents.extend({ addNodeView: () => ReactNodeViewRenderer(TableOfContentsView) }),
        Toggle.extend({
          parseHTML: () => [{ tag: "details" }, { tag: "div[data-toggle]" }],
          renderHTML: ({ HTMLAttributes }) => ["div", mergeAttributes(HTMLAttributes, { "data-toggle": "" }), 0],
        }),
        ToggleSummary.extend({
          parseHTML: () => [{ tag: "summary" }, { tag: "div[data-toggle-summary]" }],
          renderHTML: ({ HTMLAttributes }) => ["div", mergeAttributes(HTMLAttributes, { "data-toggle-summary": "" }), 0],
        }),
        RawBlock.extend({ addNodeView: () => ReactNodeViewRenderer(RawBlockView) }),
      ],
    }),
    TriggerMenu.configure({ handlers: handlers.trigger }),
    DocumentKeymap.configure({ handlers: handlers.keymap }),
    DocumentCollapse,
    DocumentCollab,
    DocumentRemoteCursors,
    DocumentReview,
    DocumentReferences.configure({ taskPrefixes: handlers.taskPrefixes }),
    DocumentClipboard.configure({ onFiles: handlers.onFiles }),
    PreservedSelection.configure({ className: "document-blurred-selection" }),
    Placeholder.configure({
      showOnlyCurrent: true,
      includeChildren: true,
      placeholder: ({ editor, node }) => {
        if (node.type.name === "heading") return `Heading ${node.attrs.level}`;
        if (node.type.name === "toggleSummary") return "Toggle title";
        if (node.type.name !== "paragraph") return "";
        return editor.isEmpty ? handlers.placeholder() : "Type / for commands";
      },
    }),
  ];
}
