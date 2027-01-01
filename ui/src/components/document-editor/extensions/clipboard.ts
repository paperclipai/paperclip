import { Extension, type Editor } from "@tiptap/core";
import { Fragment, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { looksLikeMarkdownPaste, normalizePastedMarkdown } from "@/lib/markdownPaste";
import { parseMarkdownBlocks } from "../markdown/parse-markdown";
import { serializeBlock } from "../markdown/serialize-markdown";

const INLINE_MARKDOWN = /\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)/;

export function markdownSlice(editor: Editor, markdown: string): Slice {
  const { schema } = editor;
  const nodes = parseMarkdownBlocks(schema, normalizePastedMarkdown(markdown)).blocks.map(({ node }) => node);
  const fragment = Fragment.from(nodes);
  const first = nodes[0];
  const last = nodes.at(-1);
  if (nodes.length === 1 && first?.type.name === "paragraph") return new Slice(fragment, 1, 1);
  return new Slice(fragment, first?.type.name === "paragraph" ? 1 : 0, last?.type.name === "paragraph" ? 1 : 0);
}

export function insertMarkdown(editor: Editor, markdown: string) {
  editor.view.dispatch(editor.state.tr.replaceSelection(markdownSlice(editor, markdown)).scrollIntoView());
}

function markdownFromSlice(slice: Slice): string {
  const blocks: ProseMirrorNode[] = [];
  slice.content.forEach((node) => blocks.push(node));
  if (blocks.length === 1 && blocks[0]!.isTextblock && slice.openStart > 0 && slice.openEnd > 0) {
    return blocks[0]!.textBetween(0, blocks[0]!.content.size, "\n", (leaf) =>
      leaf.type.spec.linebreakReplacement ? "\n" : String(leaf.attrs.label ?? leaf.attrs.value ?? ""),
    );
  }
  return blocks
    .map((node) => {
      if (node.isInline) return node.text ?? String(node.attrs.label ?? node.attrs.value ?? "");
      if (["listItem", "taskItem", "tableRow", "tableCell", "tableHeader"].includes(node.type.name)) {
        return node.textBetween(0, node.content.size, "\n");
      }
      return serializeBlock(node);
    })
    .filter(Boolean)
    .join("\n\n");
}

export function cleanPastedHtml(html: string): string {
  const parsed = document.implementation.createHTMLDocument("");
  parsed.body.innerHTML = html;
  for (const element of parsed.body.querySelectorAll<HTMLElement>("b[style*='font-weight:normal'], b[style*='font-weight: normal']")) {
    element.replaceWith(...element.childNodes);
  }
  for (const cell of parsed.body.querySelectorAll<HTMLElement>("td, th")) {
    const blocks = Array.from(cell.querySelectorAll<HTMLElement>("p, div, li, h1, h2, h3, h4, h5, h6"));
    blocks.forEach((block, index) => {
      if (index > 0) block.before(parsed.createElement("br"));
      block.replaceWith(...block.childNodes);
    });
    for (const list of cell.querySelectorAll("ul, ol")) list.replaceWith(...list.childNodes);
  }
  return parsed.body.innerHTML;
}

export async function insertFiles(
  editor: Editor,
  files: readonly File[],
  options: {
    position?: number;
    upload: (file: File) => Promise<string>;
    onOtherFile?: (file: File) => Promise<void>;
    onError: (message: string) => void;
    onBusyChange?: (delta: 1 | -1) => void;
  },
) {
  if (options.position !== undefined) editor.commands.setTextSelection(options.position);
  for (const file of files) {
    const isImage = file.type.startsWith("image/");
    const isVideo = file.type.startsWith("video/");
    options.onBusyChange?.(1);
    try {
      if (!isImage && !isVideo && options.onOtherFile) {
        await options.onOtherFile(file);
        continue;
      }
      const src = await options.upload(file);
      if (editor.isDestroyed) return;
      const name = file.name || (isImage ? "Image" : "File");
      if (isImage) {
        const { $from, empty } = editor.state.selection;
        const startsOwnLine = empty && $from.parent.type.name === "paragraph" && $from.parent.content.size === 0;
        const insertion = editor.chain().focus().insertContent({ type: "image", attrs: { src, alt: name.replace(/\.[^.]+$/, "") } });
        (startsOwnLine ? insertion.splitBlock() : insertion).run();
      } else if (isVideo) {
        editor.chain().focus().insertContent({ type: "video", attrs: { src, title: name } }).run();
      } else {
        editor.chain().focus().insertContent([{ type: "text", text: name, marks: [{ type: "link", attrs: { href: src } }] }]).run();
      }
    } catch (error) {
      options.onError(error instanceof Error && error.message ? error.message : `Could not upload ${file.name}`);
    } finally {
      options.onBusyChange?.(-1);
    }
  }
}

export const DocumentClipboard = Extension.create<{ onFiles: (files: File[], position?: number) => boolean }>({
  name: "documentClipboard",
  addOptions() {
    return { onFiles: () => false };
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    return [
      new Plugin({
        key: new PluginKey("documentClipboard"),
        props: {
          clipboardTextSerializer: markdownFromSlice,
          transformPastedHTML: cleanPastedHtml,
          handlePaste: (view, event) => {
            const files = Array.from(event.clipboardData?.files ?? []);
            const html = event.clipboardData?.getData("text/html") ?? "";
            if (files.length > 0 && !html.includes("<table") && options.onFiles(files)) return true;
            const text = event.clipboardData?.getData("text/plain") ?? "";
            const isCode = view.state.selection.$from.parent.type.spec.code;
            if (!text || isCode || html.includes("data-pm-slice")) return false;
            const isFromCodeEditor = /vscode-editor-data|<meta[^>]*>\s*<pre|<div[^>]*font-family:[^>]*mono/i.test(html);
            if (html && !isFromCodeEditor) return false;
            if (!looksLikeMarkdownPaste(text) && !INLINE_MARKDOWN.test(text)) return false;
            view.dispatch(
              view.state.tr.replaceSelection(markdownSlice(editor, text)).scrollIntoView().setMeta("paste", true),
            );
            return true;
          },
          handleDrop: (view, event, _slice, moved) => {
            const files = Array.from(event.dataTransfer?.files ?? []);
            if (moved || files.length === 0) return false;
            const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
            return options.onFiles(files, position);
          },
        },
      }),
    ];
  },
});
