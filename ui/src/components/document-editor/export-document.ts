import type { Editor } from "@tiptap/core";
import { DOMSerializer } from "@tiptap/pm/model";
import { documentSchema } from "./schema/document-schema";
import { parseMarkdownBlocks } from "./markdown/parse-markdown";

export type ExportFormat = "markdown" | "html" | "text";

const FORMATS: Record<ExportFormat, { extension: string; type: string }> = {
  markdown: { extension: "md", type: "text/markdown" },
  html: { extension: "html", type: "text/html" },
  text: { extension: "txt", type: "text/plain" },
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function documentHtml(title: string, markdown: string): string {
  const { blocks } = parseMarkdownBlocks(documentSchema, markdown);
  const serializer = DOMSerializer.fromSchema(documentSchema);
  const body = document.implementation.createHTMLDocument("").body;
  for (const { node } of blocks) body.append(serializer.serializeNode(node, { document: body.ownerDocument }));
  for (const image of body.querySelectorAll<HTMLElement>("img[src], video[src]")) {
    image.setAttribute("src", new URL(image.getAttribute("src")!, window.location.href).href);
  }
  for (const details of body.querySelectorAll("details")) details.setAttribute("open", "");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${body.innerHTML}</body></html>`;
}

function documentText(editor: Editor): string {
  const { doc } = editor.state;
  return doc.textBetween(0, doc.content.size, "\n\n", (leaf) =>
    leaf.type.name === "hardBreak" ? "\n" : String(leaf.attrs.label ?? leaf.attrs.value ?? leaf.attrs.alt ?? leaf.attrs.source ?? ""),
  );
}

export function downloadDocument(editor: Editor, markdown: string, title: string, format: ExportFormat) {
  const { extension, type } = FORMATS[format];
  const content = format === "markdown" ? markdown : format === "html" ? documentHtml(title, markdown) : documentText(editor);
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${title.replace(/[^\p{L}\p{N} _.-]+/gu, "").trim() || "document"}.${extension}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function printDocument(markdown: string, title: string) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.className = "document-print-frame";
  frame.sandbox.add("allow-same-origin", "allow-modals");
  frame.srcdoc = documentHtml(title, markdown);
  frame.addEventListener("load", () => {
    frame.contentWindow?.addEventListener("afterprint", () => frame.remove());
    frame.contentWindow?.print();
  });
  document.body.append(frame);
}
