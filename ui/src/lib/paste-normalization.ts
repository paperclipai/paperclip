import { $insertDataTransferForRichText } from "@lexical/clipboard";
import { $isLinkNode, TOGGLE_LINK_COMMAND } from "@lexical/link";
import { createRootEditorSubscription$, realmPlugin } from "@mdxeditor/editor";
import {
  $addUpdateTag,
  $getSelection,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_CRITICAL,
  PASTE_COMMAND,
  PASTE_TAG,
  type LexicalNode,
} from "lexical";
import { looksLikeMarkdownPaste } from "./markdownPaste";
import { parseMentionChipHref } from "./mention-chips";
import { normalizeMarkdown } from "./normalize-markdown";
import { extractPastedLinkUrl } from "./paste-link";

function isMentionLinkNode(node: LexicalNode | null): boolean {
  return $isLinkNode(node) && parseMentionChipHref(node.getURL()) !== null;
}

function isNonMentionLinkNode(node: LexicalNode): boolean {
  return $isLinkNode(node) && parseMentionChipHref(node.getURL()) === null;
}

/**
 * MDXEditor/Lexical plugin that intercepts paste events to:
 * 1. Apply Slack-style paste-to-link when a valid URL is pasted over selected text
 *    (trimming surrounding whitespace, preserving inline code and mention chips).
 * 2. Replace selected text normally when non-URL content is pasted.
 * 3. Normalize multi-line indentation when pasting from terminals or consoles.
 */
export const pasteNormalizationPlugin = realmPlugin({
  init(realm) {
    realm.pub(createRootEditorSubscription$, [
      (editor) => {
        let skipNext = false;

        return editor.registerCommand(
          PASTE_COMMAND,
          (event) => {
            if (skipNext) {
              skipNext = false;
              return false;
            }

            const clipboardData =
              event instanceof ClipboardEvent ? event.clipboardData : null;
            if (!clipboardData || Array.from(clipboardData.types).includes("Files")) return false;

            const text = clipboardData.getData("text/plain");
            if (!text) return false;

            const html = clipboardData.getData("text/html");

            // Markdown-looking pastes are handled by MarkdownEditor.tsx via
            // insertMarkdown(), so the plugin only owns the plain-text fallback.
            if (!html && looksLikeMarkdownPaste(text)) return false;

            const cleaned = normalizeMarkdown(text);
            const selection = $getSelection();
            if ($isRangeSelection(selection) && !selection.isCollapsed()) {
              const nodes = selection.getNodes();
              const touchesMention = nodes.some(
                (node) => isMentionLinkNode(node) || isMentionLinkNode(node.getParent()),
              );
              const allSimpleOrLink = nodes.every(
                (node) =>
                  $isLineBreakNode(node)
                  || ($isTextNode(node) && node.isSimpleText())
                  || isNonMentionLinkNode(node),
              );
              const textNodes = nodes.filter($isTextNode);
              const isInlineCode = textNodes.length > 0 && textNodes.every((node) => node.hasFormat("code"));
              const pastedUrl = !isInlineCode && !touchesMention ? extractPastedLinkUrl(cleaned) : null;

              if (pastedUrl && allSimpleOrLink && textNodes.length > 0) {
                $addUpdateTag(PASTE_TAG);
                editor.dispatchCommand(TOGGLE_LINK_COMMAND, { url: pastedUrl });
                event.preventDefault();
                return true;
              }

              if (
                !pastedUrl
                && nodes.every((node) => $isLineBreakNode(node) || ($isTextNode(node) && node.isSimpleText()))
              ) {
                $addUpdateTag(PASTE_TAG);
                // Use the native rich-paste insertion path before LinkPlugin can
                // mistake the plain-text flavor of this payload for a link URL.
                if (html) $insertDataTransferForRichText(clipboardData, selection, editor);
                else selection.insertRawText(cleaned);
                event.preventDefault();
                return true;
              }
            }
            if (html || cleaned === text) return false;

            // Prevent the original paste from being processed
            if (event instanceof ClipboardEvent) {
              event.preventDefault();
            }

            // Re-dispatch with cleaned data so MDXEditor's handler processes it
            const dt = new DataTransfer();
            dt.setData("text/plain", cleaned);
            const newEvent = new ClipboardEvent("paste", {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
            });

            skipNext = true;
            editor.dispatchCommand(PASTE_COMMAND, newEvent);
            return true;
          },
          COMMAND_PRIORITY_CRITICAL,
        );
      },
    ]);
  },
});
